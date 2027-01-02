import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { AccessError, clientProfile, clientProfiles, type Profile } from "../domain/clientPolicy.js";
import {
  canPrepareClients,
  maximum,
  menus,
  normalize,
  personalRole,
  type Grants,
  type Role,
  type RolePolicy,
} from "../domain/gatewayPermissions.js";

export interface ApprovalTarget {
  scope: string;
  revision: string;
  userId: string;
  clientId: string;
  tool: string;
  fingerprint: string;
}
export type ApprovalResult = { state: "approved" | "rejected" } | { state: "pending"; id: string };
export interface Profiles {
  revision: string | null;
  clients: Profile[];
}
export interface SetupOwner {
  scope: string;
  userId: string;
  role: Role;
}

function policyJson(value: Profile[] | Grants) {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > 900_000) throw new AccessError(422, "policy_limit");
  return json;
}

export class GatewayAccessStore {
  constructor(
    private readonly pool: Pool,
    private readonly tenant: string,
  ) {}

  async identity(userId: string) {
    const result = await this.pool.query<{ system_role: string }>(
      `SELECT system_role FROM users WHERE tenant_id=$1 AND id=$2 AND is_active AND lifecycle_status='ACTIVE'`,
      [this.tenant, userId],
    );
    if (!result.rows[0]) throw new AccessError(403, "inactive_user");
    return result.rows[0].system_role;
  }

  private async read(scope: string) {
    const result = await this.pool.query<{ revision: string; document: unknown }>(
      "SELECT revision,document FROM gateway_access_policies WHERE tenant_id=$1 AND scope=$2",
      [this.tenant, scope],
    );
    return result.rows[0];
  }

  async role(role: Role): Promise<RolePolicy> {
    const row = await this.read("role:" + role);
    if (!row) return { role, grants: { ...maximum[role] }, revision: null };
    const source = row.document as Grants;
    const grants: Grants = {};
    for (const menu of menus) {
      const flags = normalize(role, menu, source[menu] ?? "");
      if (flags) grants[menu] = flags;
    }
    return { role, grants, revision: row.revision };
  }

  async profiles(scope: string): Promise<Profiles> {
    const row = await this.read(scope);
    return row
      ? { revision: row.revision, clients: clientProfiles.parse(row.document) }
      : { revision: null, clients: [] };
  }

  // Only the editor needs the entire document. A signed request gets at most its own profile.
  async forClient(scope: string, clientId: string | undefined) {
    const {
      rows: [row],
    } = await this.pool.query<{ revision: string; profile: unknown }>(
      `SELECT revision, (SELECT value FROM jsonb_array_elements(document) WHERE value->>'clientId'=$3) AS profile
       FROM gateway_access_policies WHERE tenant_id=$1 AND scope=$2`,
      [this.tenant, scope, clientId ?? null],
    );
    return {
      revision: row?.revision ?? null,
      candidate: row?.profile == null ? undefined : clientProfile.parse(row.profile),
    };
  }

  private async transaction<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
    const tx = await this.pool.connect();
    try {
      await tx.query("BEGIN");
      const result = await work(tx);
      await tx.query("COMMIT");
      return result;
    } catch (error) {
      await tx.query("ROLLBACK");
      throw error;
    } finally {
      tx.release();
    }
  }

  async save(
    scope: string,
    actor: string,
    expected: string | null,
    value: Profile[] | Grants,
    description: string,
  ) {
    // Only activation may create the first live client policy.
    if (expected === null && Array.isArray(value)) throw new AccessError(409, "setup_required");
    const json = policyJson(value);
    const revision = randomUUID();
    return this.transaction(async (tx) => {
      const owner = await tx.query(
        `SELECT 1 FROM users WHERE tenant_id=$1 AND id=$2 AND is_active AND lifecycle_status='ACTIVE'
         AND (NOT $3::boolean OR system_role='ADMIN') FOR SHARE`,
        [this.tenant, actor, scope.startsWith("role:")],
      );
      if (!owner.rowCount) throw new AccessError(403, "menu_denied");
      // A role using the default grants has no persisted row to lock yet.
      if (scope.startsWith("role:") && expected === null)
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 21))", [
          JSON.stringify([this.tenant, scope]),
        ]);
      const params = [this.tenant, scope, revision, actor, json];
      const result =
        expected === null
          ? await tx.query(
              `INSERT INTO gateway_access_policies(tenant_id,scope,revision,updated_by,document)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
              params,
            )
          : await tx.query(
              `UPDATE gateway_access_policies SET revision=$3,updated_by=$4,document=$5,updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND scope=$2 AND revision=$6`,
              [...params, expected],
            );
      if (!result.rowCount) throw new AccessError(409, "access_changed");
      await this.record(tx, scope, actor, description);
      return revision;
    });
  }

  async setup(scope: string, userId: string): Promise<Profiles> {
    const {
      rows: [row],
    } = await this.pool.query<{ revision: string; document: unknown }>(
      "SELECT revision,document FROM gateway_client_setups WHERE tenant_id=$1 AND scope=$2 AND owner_id=$3",
      [this.tenant, scope, userId],
    );
    return row
      ? { revision: row.revision, clients: clientProfiles.parse(row.document) }
      : { revision: null, clients: [] };
  }

  // A first policy has no row to lock. Serialize only setup writes for this
  // tenant + scope, including the first save in a different manager's tab.
  private async lockSetup(tx: PoolClient, { scope, userId, role }: SetupOwner, expected: string | null) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 21))", [
      JSON.stringify([this.tenant, scope]),
    ]);
    const owner = await tx.query<{ system_role: string }>(
      `SELECT system_role FROM users WHERE tenant_id=$1 AND id=$2 AND is_active AND lifecycle_status='ACTIVE' FOR SHARE`,
      [this.tenant, userId],
    );
    const system = owner.rows[0]?.system_role;
    if (
      !system ||
      (role === "manager"
        ? !scope.startsWith("organization:")
        : role !== personalRole(system) || scope !== "user:" + userId)
    )
      throw new AccessError(403, "menu_denied");
    await tx.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 21))", [
      JSON.stringify([this.tenant, "role:" + role]),
    ]);
    const policy = await tx.query<{ document: Grants }>(
      "SELECT document FROM gateway_access_policies WHERE tenant_id=$1 AND scope=$2 FOR SHARE",
      [this.tenant, "role:" + role],
    );
    if (!canPrepareClients(policy.rows[0]?.document ?? maximum[role]))
      throw new AccessError(403, "menu_denied");
    const active = await tx.query("SELECT 1 FROM gateway_access_policies WHERE tenant_id=$1 AND scope=$2", [
      this.tenant,
      scope,
    ]);
    if (active.rowCount) throw new AccessError(409, "setup_active");
    const current = await tx.query<{ revision: string }>(
      "SELECT revision FROM gateway_client_setups WHERE tenant_id=$1 AND scope=$2 AND owner_id=$3 FOR UPDATE",
      [this.tenant, scope, userId],
    );
    if ((current.rows[0]?.revision ?? null) !== expected) throw new AccessError(409, "setup_changed");
  }

  async saveSetup(owner: SetupOwner, expected: string | null, clients: Profile[]) {
    const json = policyJson(clients);
    return this.transaction(async (tx) => {
      await this.lockSetup(tx, owner, expected);
      const key = [this.tenant, owner.scope, owner.userId];
      if (!clients.length) {
        await tx.query(
          "DELETE FROM gateway_client_setups WHERE tenant_id=$1 AND scope=$2 AND owner_id=$3",
          key,
        );
        return null;
      }
      const revision = randomUUID();
      await tx.query(
        `INSERT INTO gateway_client_setups(tenant_id,scope,owner_id,revision,document)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (tenant_id,scope,owner_id) DO UPDATE SET
         revision=EXCLUDED.revision,document=EXCLUDED.document,updated_at=clock_timestamp()`,
        [...key, revision, json],
      );
      return revision;
    });
  }

  async activateSetup(
    owner: SetupOwner,
    expected: string,
    reviewed: ReadonlySet<string>,
    description: string,
  ) {
    const { scope, userId } = owner;
    const revision = randomUUID();
    return this.transaction(async (tx) => {
      await this.lockSetup(tx, owner, expected);
      // Check for a newly observed app after any wait for the setup lock.
      if ((await this.seen(scope, tx)).some((c) => !reviewed.has(c.clientId)))
        throw new AccessError(409, "setup_seen_changed");
      // Copy precisely the reviewed document. No empty active state and no
      // partial writes, even when the audit insert fails.
      const result = await tx.query(
        `INSERT INTO gateway_access_policies(tenant_id,scope,revision,updated_by,document)
         SELECT tenant_id,scope,$5,owner_id,document FROM gateway_client_setups
         WHERE tenant_id=$1 AND scope=$2 AND owner_id=$3 AND revision=$4
         ON CONFLICT DO NOTHING`,
        [this.tenant, scope, userId, expected, revision],
      );
      if (!result.rowCount) throw new AccessError(409, "setup_changed");
      await this.record(tx, scope, userId, description);
      await tx.query("DELETE FROM gateway_client_setups WHERE tenant_id=$1 AND scope=$2", [
        this.tenant,
        scope,
      ]);
      return revision;
    });
  }

  private async record(tx: PoolClient, scope: string, actor: string, description: string) {
    await tx.query(
      `INSERT INTO gateway_access_changes(tenant_id,scope,actor_id,description)
      VALUES ($1,$2,$3,$4)`,
      [this.tenant, scope, actor, description],
    );
  }

  async observe(scope: string, clientId: string) {
    await this.pool.query(
      `INSERT INTO gateway_client_observations (tenant_id,scope,client_id)
      SELECT $1::varchar,$2::text,$3::varchar WHERE NOT EXISTS (
        SELECT 1 FROM gateway_client_observations WHERE tenant_id=$1 AND scope=$2 AND client_id=$3
        AND last_seen >= now()-interval '5 minutes'
      ) ON CONFLICT (tenant_id,scope,client_id) DO UPDATE
      SET last_seen=clock_timestamp() WHERE gateway_client_observations.last_seen < now()-interval '5 minutes'`,
      [this.tenant, scope, clientId],
    );
  }

  async seen(scope: string, db: Pool | PoolClient = this.pool) {
    return (
      await db.query<{ clientId: string; lastSeen: Date }>(
        `SELECT client_id AS "clientId",last_seen AS "lastSeen" FROM gateway_client_observations
       WHERE tenant_id=$1 AND scope=$2 AND last_seen > now()-interval '30 days'
       ORDER BY last_seen DESC, client_id LIMIT 64`,
        [this.tenant, scope],
      )
    ).rows;
  }

  async changes(scope: string, admin: boolean) {
    return (
      await this.pool.query(
        `SELECT id,actor_id AS actor,description,created_at AS "createdAt" FROM gateway_access_changes
       WHERE tenant_id=$1 AND (scope=$2 OR ($3 AND scope LIKE 'role:%')) ORDER BY id DESC LIMIT 100`,
        [this.tenant, scope, admin],
      )
    ).rows;
  }

  async calls(user: string) {
    return (
      await this.pool.query(
        `SELECT l.id,l.tool_name AS tool,l.oauth_client_id AS "clientId",l.status,l.status_code AS code,
              l.duration_ms AS duration,l.created_at AS "createdAt"
       FROM tool_usage_logs l JOIN users u ON u.id=l.user_id
       WHERE u.tenant_id=$1 AND u.id=$2 ORDER BY l.created_at DESC,l.id DESC LIMIT 100`,
        [this.tenant, user],
      )
    ).rows;
  }

  // An approval never queues work. One matching retry consumes the decision.
  async attempt(target: ApprovalTarget): Promise<ApprovalResult> {
    const { scope, revision, userId, clientId, tool, fingerprint } = target;
    return this.transaction(async (tx) => {
      // Serialize only this user's pending requests, including the outstanding limit.
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 20))", [userId]);
      const policy = await tx.query(
        `SELECT 1 FROM gateway_access_policies
        WHERE tenant_id=$1 AND scope=$2 AND revision=$3 FOR SHARE`,
        [this.tenant, scope, revision],
      );
      if (!policy.rowCount) throw new AccessError(409, "access_changed");
      const key = [this.tenant, userId, fingerprint];
      await tx.query(
        `DELETE FROM gateway_execution_approvals
        WHERE tenant_id=$1 AND user_id=$2 AND fingerprint=$3 AND expires_at <= clock_timestamp()`,
        key,
      );
      const row = (
        await tx.query<{ id: string; state: "pending" | "approved" | "rejected" }>(
          `SELECT id,state FROM gateway_execution_approvals WHERE tenant_id=$1 AND user_id=$2 AND fingerprint=$3
         AND state <> 'consumed' AND scope=$4 AND revision=$5 AND client_id=$6 AND tool=$7 FOR UPDATE`,
          [...key, scope, revision, clientId, tool],
        )
      ).rows[0];
      if (row) {
        if (row.state === "pending") return { state: "pending", id: row.id };
        const result = await tx.query(
          `UPDATE gateway_execution_approvals SET state='consumed'
          WHERE id=$1 AND expires_at>clock_timestamp()`,
          [row.id],
        );
        return { state: result.rowCount ? row.state : "rejected" };
      }
      const id = randomUUID();
      const result = await tx.query(
        `INSERT INTO gateway_execution_approvals (tenant_id,user_id,fingerprint,scope,revision,client_id,tool,id)
         SELECT $1::varchar,$2::varchar,$3::char(64),$4::text,$5::uuid,$6::varchar,$7::text,$8::uuid WHERE
          (SELECT count(*) FROM gateway_execution_approvals WHERE tenant_id=$1 AND user_id=$2
            AND state <> 'consumed' AND expires_at>clock_timestamp() AND revision=$5) < 32`,
        [...key, scope, revision, clientId, tool, id],
      );
      if (!result.rowCount) throw new AccessError(429, "approval_limit");
      return { state: "pending", id };
    });
  }

  async pending(scope: string, user: string) {
    return (
      await this.pool.query(
        `SELECT a.id,a.client_id AS "clientId",a.tool,a.created_at AS "createdAt",a.expires_at AS "expiresAt"
       FROM gateway_execution_approvals a JOIN gateway_access_policies p USING(tenant_id,scope,revision)
       WHERE a.tenant_id=$1 AND a.scope=$2 AND a.user_id=$3 AND a.state='pending'
         AND a.expires_at>clock_timestamp() ORDER BY a.created_at DESC LIMIT 32`,
        [this.tenant, scope, user],
      )
    ).rows;
  }

  async respond(scope: string, user: string, id: string, approve: boolean) {
    return this.transaction(async (tx) => {
      const row = (
        await tx.query<{ tool: string; client_id: string }>(
          `UPDATE gateway_execution_approvals a SET state=$5 FROM gateway_access_policies p
         WHERE a.tenant_id=$1 AND a.scope=$2 AND a.user_id=$3 AND a.id=$4 AND a.state='pending'
           AND a.expires_at>clock_timestamp() AND p.tenant_id=a.tenant_id AND p.scope=a.scope AND p.revision=a.revision
         RETURNING a.tool,a.client_id`,
          [this.tenant, scope, user, id, approve ? "approved" : "rejected"],
        )
      ).rows[0];
      if (!row) throw new AccessError(409, "approval_expired");
      await this.record(
        tx,
        scope,
        user,
        [row.client_id, row.tool, approve ? "1회 승인" : "거절", id].join(" · "),
      );
    });
  }

  async prune() {
    await this.pool.query("DELETE FROM gateway_execution_approvals WHERE expires_at <= now()");
    await this.pool.query(
      "DELETE FROM gateway_client_observations WHERE last_seen <= now()-interval '30 days'",
    );
  }
}
