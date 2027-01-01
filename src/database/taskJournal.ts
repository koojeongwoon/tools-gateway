import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { EnvelopeCrypto, EncryptedSecret } from "../crypto/envelopeCrypto.js";
import { TASK_LIMITS, TaskBusy, type TaskJournal, type TaskProgress, type TaskRecord,
  type TaskSummary, type TaskTarget } from "../domain/tasks.js";

type Stored = Omit<TaskRecord, "remote"> & { remote: EncryptedSecret };

/** PostgreSQL leases fence stale updates. No DB connection spans a network call. */
export class PostgresTaskJournal implements TaskJournal {
  constructor(
    private readonly pool: Pool,
    private readonly tenant: string,
    private readonly cipher: EnvelopeCrypto,
    private readonly limits = TASK_LIMITS,
  ) {}

  async reserve(target: TaskTarget) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('gateway/mcp/tasks'),hashtext($1))", [this.tenant]);
      const id = randomUUID();
      const saved = await client.query(
        `WITH live AS (
           SELECT owner_id, source_id, status FROM mcp_tasks WHERE tenant_id=$1
         ), counts AS (
           SELECT count(*) AS active, count(*) FILTER (WHERE owner_id=$2) AS owned,
                  count(*) FILTER (WHERE source_id=$3) AS shared
           FROM live WHERE status IN ('creating','working','input_required')
         )
         INSERT INTO mcp_tasks(tenant_id, owner_id, source_id, prefix, tool, signature, modes, id, expires_at, oauth_client_id)
         SELECT $1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '2 minutes',$13 FROM counts
         WHERE active < $9 AND owned < $10 AND shared < $11 AND (SELECT count(*) FROM live) < $12
           AND EXISTS (SELECT 1 FROM users WHERE id=$2 AND tenant_id=$1 AND is_active AND lifecycle_status='ACTIVE')`,
        [this.tenant, target.owner, target.source, target.prefix, target.tool, target.signature, target.modes, id,
          this.limits.active, this.limits.perUser, this.limits.perSource, this.limits.retained, target.oauthClientId ?? null]);
      await client.query("COMMIT");
      return saved.rowCount ? id : undefined;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  async commit(owner: string, id: string, remote: string, state: TaskProgress) {
    const encrypted = this.cipher.encrypt(JSON.stringify([this.tenant, owner, id, remote]));
    const saved = await this.pool.query(
      `UPDATE mcp_tasks SET remote=$4, status=$5, expires_at=$6, progress=$7, checked_at=clock_timestamp()
       WHERE tenant_id=$1 AND owner_id=$2 AND id=$3 AND status='creating'
         AND LEAST(expires_at,$6) > clock_timestamp()`,
      [this.tenant, owner, id, encrypted, state.status, state.expires, state.progress]);
    if (!saved.rowCount) throw new Error("Expired task reservation");
  }

  async discard(owner: string, id: string) {
    await this.pool.query("DELETE FROM mcp_tasks WHERE tenant_id=$1 AND owner_id=$2 AND id=$3 AND status='creating'",
      [this.tenant, owner, id]);
  }

  async acquire(owner: string, id: string): Promise<TaskRecord | undefined> {
    const result = await this.pool.query<Stored>(
      `UPDATE mcp_tasks SET lease=$4, lease_until=clock_timestamp()+interval '45 seconds'
       WHERE tenant_id=$1 AND owner_id=$2 AND id=$3 AND remote IS NOT NULL AND expires_at>clock_timestamp()
         AND (lease_until IS NULL OR lease_until < clock_timestamp())
       RETURNING id, owner_id AS owner, oauth_client_id AS "oauthClientId", source_id AS source, prefix, tool, signature, modes,
                 remote, status, progress, lease, created_at AS created, expires_at AS expires`,
      [this.tenant, owner, id, randomUUID()]);
    const row = result.rows[0];
    if (!row) {
      const exists = await this.pool.query(
        `SELECT 1 FROM mcp_tasks WHERE tenant_id=$1 AND owner_id=$2 AND id=$3
          AND remote IS NOT NULL AND expires_at>clock_timestamp()`, [this.tenant, owner, id]);
      if (exists.rowCount) throw new TaskBusy();
      return;
    }
    try {
      const [tenant, user, local, remote] = JSON.parse(this.cipher.decrypt(row.remote));
      if (tenant !== this.tenant || user !== owner || local !== id || typeof remote !== "string") {
        throw new Error("Task binding mismatch");
      }
      return { ...row, remote };
    } catch {
      // A replica with an outdated key must not monopolize the lease.
      await this.release(row).catch(() => {});
      throw new Error("Cannot open upstream task");
    }
  }

  async release(record: Pick<TaskRecord, "owner" | "id" | "lease">, state?: TaskProgress) {
    const saved = await this.pool.query(
      `UPDATE mcp_tasks SET lease=NULL, lease_until=NULL, status=COALESCE($5,status),
          expires_at=LEAST(expires_at,$6), progress=COALESCE($7,progress),
          checked_at=CASE WHEN $5::text IS NULL THEN checked_at ELSE clock_timestamp() END
        WHERE tenant_id=$1 AND owner_id=$2 AND id=$3 AND lease=$4 AND expires_at>clock_timestamp()`,
      [this.tenant, record.owner, record.id, record.lease, state?.status, state?.expires, state?.progress]);
    if (!saved.rowCount) throw new Error("Task lease lost");
  }

  async history(owner: string) {
    const result = await this.pool.query<TaskSummary>(
      `SELECT id, tool, status, progress, created_at AS created, checked_at AS checked, expires_at AS expires
       FROM mcp_tasks WHERE tenant_id=$1 AND owner_id=$2 AND remote IS NOT NULL AND expires_at>clock_timestamp()
       ORDER BY created_at DESC LIMIT 100`, [this.tenant, owner]);
    return result.rows;
  }

  async prune() {
    await this.pool.query(
      `DELETE FROM mcp_tasks WHERE id IN (SELECT id FROM mcp_tasks
       WHERE tenant_id=$1 AND expires_at<=clock_timestamp() ORDER BY expires_at LIMIT 256 FOR UPDATE SKIP LOCKED)`,
      [this.tenant]);
  }
}
