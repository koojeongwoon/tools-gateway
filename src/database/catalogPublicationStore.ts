import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { CatalogState, PublicationStore } from "../application/catalogManagement.js";
import { customConfig, type CustomMcpUpstream } from "../application/requestToolRegistryBuilder.js";
import { catalogServer, CatalogError, type CatalogServer, type Publication, type Selection } from "../domain/catalogPublication.js";

type Row = {
  admin: boolean;
  id: string | null;
  toolPrefix: string | null;
  endpointUrl: string;
  updatedAt: string;
  signature: string;
  revision: string | null;
  selections: Selection[];
};

export class PostgresPublicationStore implements PublicationStore {
  constructor(private readonly pool: Pool, private readonly tenant: string, private readonly sharedIds: string[]) {}

  async load(userId: string, management: boolean, sourceId?: string): Promise<CatalogState> {
    // One snapshot, including an actor row even if all publications are empty.
    // An MCP request never reads unconfigured personal endpoints or their credentials.
    const result = await this.pool.query<Row>(
      `SELECT u.system_role = 'ADMIN' AS admin, s.*
         FROM users u LEFT JOIN LATERAL (
           SELECT p.source_id AS id, NULL::text AS "toolPrefix", NULL::text AS "endpointUrl",
                  NULL::timestamptz AS "updatedAt", p.signature, p.revision, p.selections
             FROM mcp_catalog_publications p
            WHERE p.tenant_id = u.tenant_id AND NOT p.personal AND p.source_id = ANY($3::text[])
              AND ($5::text IS NULL OR p.source_id = $5)
              AND (NOT $4::boolean OR u.system_role = 'ADMIN')
           UNION ALL
           SELECT c.id, c.tool_prefix, c.endpoint_url, c.updated_at, p.signature, p.revision, p.selections
             FROM user_mcp_upstreams c
             LEFT JOIN mcp_catalog_publications p ON p.custom_id = c.id AND p.tenant_id = u.tenant_id AND p.personal
            WHERE c.user_id = u.id AND c.is_enabled AND ($5::text IS NULL OR c.id = $5)
              AND ($4 OR jsonb_array_length(p.selections) > 0)
         ) s ON TRUE
        WHERE u.id = $1 AND u.tenant_id = $2 AND u.is_active AND u.lifecycle_status = 'ACTIVE'
        ORDER BY s.id`, [userId, this.tenant, this.sharedIds, management, sourceId ?? null]);
    const actor = result.rows[0];
    if (!actor) throw new CatalogError(403, "inactive_account");
    const state: CatalogState = { admin: actor.admin, sharedPolicies: new Map(), personalPolicies: new Map(), custom: [] };
    for (const row of result.rows) {
      if (!row.id) continue;
      if (row.toolPrefix) state.custom.push({
        id: row.id, toolPrefix: row.toolPrefix, endpointUrl: row.endpointUrl, updatedAt: row.updatedAt, isEnabled: true,
      });
      if (row.revision) (row.toolPrefix ? state.personalPolicies : state.sharedPolicies).set(row.id, {
        revision: row.revision, signature: row.signature, selections: row.selections,
      });
    }
    return state;
  }

  async replace(userId: string, server: CatalogServer, expected: string | undefined, selections: Selection[]): Promise<Publication> {
    const { upstream: { id }, personal, signature } = server;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize only policy writers for this scope. Never keep a transaction open during discovery.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [JSON.stringify(["mcp-catalog", this.tenant, personal ? userId : null])]);
      const actor = await client.query(
        `SELECT 1 FROM users WHERE id=$1 AND tenant_id=$2 AND is_active AND lifecycle_status='ACTIVE'
           AND ($3::boolean OR system_role='ADMIN') FOR SHARE`, [userId, this.tenant, personal]);
      if (!actor.rowCount) throw new CatalogError(403, "access_changed");
      if (personal) {
        const owned = await client.query<CustomMcpUpstream>(
          `SELECT id, tool_prefix AS "toolPrefix", endpoint_url AS "endpointUrl", updated_at AS "updatedAt"
             FROM user_mcp_upstreams WHERE id=$1 AND user_id=$2 AND is_enabled FOR SHARE`, [id, userId]);
        const current = owned.rows[0];
        if (!current || catalogServer(customConfig(current), true, current.updatedAt).signature !== signature) {
          throw new CatalogError(409, "version_conflict");
        }
      } else if (!this.sharedIds.includes(id)) {
        throw new CatalogError(404, "unknown_server");
      }
      const usage = await client.query(
        `SELECT COALESCE(sum(jsonb_array_length(p.selections)), 0)::int AS items,
                count(*) FILTER (WHERE jsonb_array_length(p.selections) > 0)::int AS sources
           FROM mcp_catalog_publications p
          WHERE p.tenant_id=$1 AND p.personal=$2 AND p.source_id<>$3
            AND (CASE WHEN p.personal THEN EXISTS (
              SELECT 1 FROM user_mcp_upstreams c WHERE c.id=p.custom_id AND c.user_id=$4 AND c.is_enabled
            ) ELSE p.source_id=ANY($5::text[]) END)`, [this.tenant, personal, id, userId, this.sharedIds]);
      if (selections.length > 0 && (usage.rows[0].items + selections.length > 256 || usage.rows[0].sources >= 16)) {
        throw new CatalogError(422, "selection_limit");
      }
      const revision = randomUUID();
      const written = await client.query(
        `INSERT INTO mcp_catalog_publications (tenant_id, personal, source_id, custom_id, signature, revision, selections, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (tenant_id, personal, source_id) DO UPDATE
           SET signature=EXCLUDED.signature, revision=EXCLUDED.revision, selections=EXCLUDED.selections,
               updated_by=EXCLUDED.updated_by, updated_at=clock_timestamp()
         WHERE mcp_catalog_publications.revision=$9`,
        [this.tenant, personal, id, personal ? id : null, signature, revision, JSON.stringify(selections), userId, expected ?? null]);
      if (!written.rowCount) throw new CatalogError(409, "version_conflict");
      await client.query("COMMIT");
      return { signature, revision, selections };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
}
