import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { ENTERPRISE_HTML } from "../ui/enterpriseHtml.js";
import { z } from "zod";
import type { GatewaySession } from "../auth/oauthSession.js";
import type { GatewayConfig } from "../config/upstreamConfig.js";
import type { AuthorityReader } from "../daemonManagement/jobs/service.js";
import { freshness, ManagementError, type StoredReport } from "../daemonManagement/model.js";
import { currentGrants, enterpriseAccess } from "../domain/enterpriseAccess.js";

const query = z.object({
  organization: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/).optional(),
  event: z.uuid().optional(),
}).strict();

function sessionCookie(header: string | undefined) {
  const cookies = header?.split(";").map(s => s.trim()).filter(s => s.startsWith("tg_session=")) ?? [];
  try { return cookies.length === 1 ? decodeURIComponent(cookies[0]!.slice(11)) : ""; }
  catch { return ""; }
}

export class EnterpriseReader {
  constructor(private readonly pool: Pool) {}

  async events(tenant: string, organization: string, userId?: string, event?: string) {
    const result = await this.pool.query(
      `SELECT l.request_id AS event_id, l.user_id, l.tool_name, l.status, l.created_at,
              l.enterprise_context->>'revision' AS revision, l.enterprise_context->>'reason' AS reason
         FROM tool_usage_logs l JOIN users u ON u.id=l.user_id
        WHERE u.tenant_id=$1 AND l.enterprise_context IS NOT NULL
          AND l.enterprise_context->>'organization'=$2
          AND ($3::text IS NULL OR l.user_id=$3) AND ($4::text IS NULL OR l.request_id=$4)
        ORDER BY l.created_at DESC, l.id DESC LIMIT 50`,
      [tenant, organization, userId ?? null, event ?? null]);
    return result.rows;
  }

  async reports(issuer: string, tenant: string, organization: string) {
    const result = await this.pool.query<StoredReport>(
      `SELECT identity, report, receipt FROM daemon_management_heads
        WHERE issuer=$1 AND tenant=$2 AND identity->>'organization'=$3 AND sequence>0
        ORDER BY key LIMIT 101`, [issuer, tenant, organization]);
    return {
      truncated: result.rows.length > 100,
      devices: result.rows.slice(0, 100).map(row => ({
        device: row.identity.device, subject: row.identity.subject, version: row.identity.version,
        observed_at: row.report.observed_at, received_at: row.receipt.received_at, freshness: freshness(row),
        connection: row.report.status.connection, policy: row.report.status.policy ?? null,
        execution: row.report.status.execution?.state ?? "unverified",
      })),
    };
  }
}

interface Options {
  config: GatewayConfig;
  tenant: string;
  issuer: string;
  origin: string;
  resolveSession(id: string): Promise<GatewaySession | undefined>;
  userId(session: GatewaySession): Promise<string>;
  grants(id: string): Promise<string[]>;
  reader: Pick<EnterpriseReader, "events" | "reports">;
  authority?: AuthorityReader | undefined;
}

export function registerEnterpriseRoutes(app: FastifyInstance, options: Options) {
  const policy = options.config.enterprisePolicy;
  if (!policy) return;
  app.get("/enterprise", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const id = sessionCookie(request.headers.cookie);
    const session = id ? await options.resolveSession(id) : undefined;
    if (!session || session.tenantId !== options.tenant) return reply.redirect("/api/v1/auth/login");
    return reply.type("text/html; charset=utf-8").send(ENTERPRISE_HTML);
  });
  app.post("/api/v1/enterprise/overview", { bodyLimit: 1024 }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (request.headers.origin !== options.origin || request.headers["x-requested-with"] !== "tools-gateway") {
      return reply.code(403).send({ error: "invalid_origin" });
    }
    const input = query.safeParse(request.body);
    if (!input.success || Object.keys(request.query as object).length) return reply.code(400).send({ error: "invalid_request" });
    const id = sessionCookie(request.headers.cookie);
    try {
      const session = id ? await options.resolveSession(id) : undefined;
      if (!session || session.tenantId !== options.tenant) return reply.code(401).send({ error: "unauthorized" });
      const { organization, event } = input.data;
      const base = { schema_version: 1, revision: policy.revision };
      if (organization !== undefined) {
        const denied = () => reply.code(403).send({ error: "organization_access_denied" });
        if (!options.authority || !session.serviceAccessVersion) return denied();
        const current = await options.authority.authority(session.subject, organization);
        if (current.role !== "ORG_ADMIN" || !current.authorized || current.tenant_id !== options.tenant
          || current.subject !== session.subject || current.organization_id !== organization
          || current.user_version !== String(session.userVersion)
          || current.service_access_version !== String(session.serviceAccessVersion)) return denied();
        const org = policy.organizations.find(item => item.id === organization);
        if (!org) return denied();
        const [events, reports] = await Promise.all([
          options.reader.events(options.tenant, organization, undefined, event),
          options.reader.reports(options.issuer, options.tenant, organization),
        ]);
        return { ...base, view: "organization", organization, events, reports, assigned_users: org.userIds.length,
          tools: org.upstreams.flatMap(source => source.tools.map(tool => ({
            name: source.prefix + "." + tool.name, requires: tool.requires,
          }))) };
      }

      const userId = await options.userId(session);
      const access = enterpriseAccess(options.config, userId);
      if (!access?.organization) return { schema_version: 1, view: "personal", administration: !!options.authority };
      const patterns = await options.grants(userId);
      const grants = currentGrants(options.config, { userId, systemRole: "USER", toolPatterns: patterns,
        scopes: patterns.map(pattern => "tool:" + pattern) });
      return { ...base, view: "employee", administration: !!options.authority, organization: access.organization,
        tools: access.catalog(grants), events: await options.reader.events(options.tenant, access.organization, userId, event) };
    } catch (error) {
      if (error instanceof ManagementError && error.status === 403) return reply.code(403).send({ error: "organization_access_denied" });
      return reply.code(503).send({ error: "enterprise_state_unavailable" });
    }
  });
}
