import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { InputSetting, InputSettingsStore, ServerPolicy, SettingsSnapshot } from "../application/elicitationSettings.js";
import { customConfig, type CustomMcpUpstream } from "../application/requestToolRegistryBuilder.js";
import { catalogServer, CatalogError, type CatalogServer } from "../domain/catalogPublication.js";

type Row = InputSetting & CustomMcpUpstream & { admin: boolean; personal: boolean };

export class PostgresInputSettings implements InputSettingsStore {
  constructor(private readonly pool: Pool, private readonly tenant: string) {}

  async read(userId: string, id?: string): Promise<SettingsSnapshot> {
    const { rows } = await this.pool.query<Row>(
      `SELECT u.system_role = 'ADMIN' AS admin, s.* FROM users u LEFT JOIN LATERAL (
         SELECT p.source_id AS id, false AS personal, NULL::text AS "toolPrefix", NULL::text AS "endpointUrl",
                NULL::timestamptz AS "updatedAt", p.signature, p.revision, p.form, p.domains, p.tasks
           FROM mcp_elicitation_policies p
          WHERE p.tenant_id = u.tenant_id AND NOT p.personal AND ($3::text IS NULL OR p.source_id=$3)
         UNION ALL
         SELECT c.id, true, c.tool_prefix, c.endpoint_url, c.updated_at, p.signature, p.revision, p.form, p.domains, p.tasks
           FROM user_mcp_upstreams c
           LEFT JOIN mcp_elicitation_policies p ON p.personal AND p.tenant_id=u.tenant_id AND p.custom_id=c.id
          WHERE c.user_id=u.id AND c.is_enabled AND ($3::text IS NULL OR c.id=$3)
       ) s ON TRUE
       WHERE u.id=$1 AND u.tenant_id=$2 AND u.is_active AND u.lifecycle_status='ACTIVE' ORDER BY s.id`,
      [userId, this.tenant, id ?? null]);
    if (!rows[0]) throw new CatalogError(403, "inactive_account");
    const snapshot: SettingsSnapshot = { admin: rows[0].admin, custom: [], stored: new Map() };
    for (const row of rows) {
      if (!row.id) continue;
      if (row.personal) snapshot.custom.push({ id: row.id, updatedAt: row.updatedAt, toolPrefix: row.toolPrefix,
        endpointUrl: row.endpointUrl, isEnabled: true });
      if (row.revision) snapshot.stored.set((row.personal ? "personal:" : "shared:") + row.id,
        { signature: row.signature, revision: row.revision, form: row.form, domains: row.domains, tasks: row.tasks ?? undefined });
    }
    return snapshot;
  }

  async write(userId: string, server: CatalogServer, expected: string | undefined, policy: ServerPolicy) {
    const { personal, signature, upstream: { id } } = server;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const actor = await client.query(
        `SELECT 1 FROM users WHERE id=$1 AND tenant_id=$2 AND is_active AND lifecycle_status='ACTIVE'
         AND ($3::boolean OR system_role='ADMIN') FOR SHARE`, [userId, this.tenant, personal]);
      if (!actor.rowCount) throw new CatalogError(403, "access_changed");
      if (personal) {
        const owned = await client.query<CustomMcpUpstream>(
          `SELECT id, tool_prefix AS "toolPrefix", endpoint_url AS "endpointUrl", updated_at AS "updatedAt"
             FROM user_mcp_upstreams WHERE id=$1 AND user_id=$2 AND is_enabled FOR SHARE`, [id, userId]);
        const row = owned.rows[0];
        if (!row || catalogServer(customConfig(row), true, row.updatedAt).signature !== signature) {
          throw new CatalogError(409, "version_conflict");
        }
      }
      const revision = randomUUID();
      const result = await client.query(
        `INSERT INTO mcp_elicitation_policies
           (tenant_id,personal,source_id,custom_id,signature,revision,form,domains,updated_by,tasks)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$11)
         ON CONFLICT (tenant_id,personal,source_id) DO UPDATE SET
           signature=EXCLUDED.signature, revision=EXCLUDED.revision, form=EXCLUDED.form,
           domains=EXCLUDED.domains, tasks=EXCLUDED.tasks, updated_by=EXCLUDED.updated_by, updated_at=clock_timestamp()
         WHERE mcp_elicitation_policies.revision=$10`,
        [this.tenant, personal, id, personal ? id : null, signature, revision, policy.form, policy.domains,
          userId, expected ?? null, policy.tasks ?? null]);
      if (!result.rowCount) throw new CatalogError(409, "version_conflict");
      await client.query("COMMIT");
      return { ...policy, signature, revision };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally { client.release(); }
  }
}
