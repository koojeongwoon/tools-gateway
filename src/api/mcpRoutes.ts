import { randomUUID } from "node:crypto";
import { currentGrants, enterpriseAccess } from "../domain/enterpriseAccess.js";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuditLogger } from "../audit/auditLogger.js";
import { bearerToken } from "../auth/keyVerifier.js";
import type { McpOAuthConfig, McpOAuthVerifier } from "../auth/mcpOAuthVerifier.js";
import type { RequestToolRegistryBuilder } from "../application/requestToolRegistryBuilder.js";
import type { GatewayConfig } from "../config/upstreamConfig.js";
import { ToolAccessPolicy } from "../domain/toolAccessPolicy.js";
import { createGatewayProtocolServer, createGatewayServer } from "../server/createGatewayServer.js";

import type { JevGuardrail } from "../policy/jevGuardrail.js";
import type { JevVirtualRouter } from "../jev/jevVirtualRouter.js";

export interface McpRoutesOptions {
  config: GatewayConfig;
  oauthConfig: McpOAuthConfig;
  oauthVerifier: Pick<McpOAuthVerifier, "verify">;
  requestToolRegistryBuilder: Pick<RequestToolRegistryBuilder, "build">;
  auditLogger?: AuditLogger | undefined;
  jevGuardrail?: JevGuardrail | undefined;
  jevVirtualRouter?: JevVirtualRouter | undefined;
}

export function resolveMcpNamingDelimiter(request: FastifyRequest): string {
  const query = request.query as Record<string, string> | undefined;
  const queryDelimiter = query?.delimiter;
  const naming = query?.naming;
  const headerDelimiter = request.headers["x-mcp-delimiter"] as string | undefined;
  const userAgent = (request.headers["user-agent"] as string) || "";

  if (queryDelimiter === "_" || headerDelimiter === "_" || naming === "underscore" || naming === "flat") {
    return "_";
  }
  if (/antigravity/i.test(userAgent)) {
    return "_";
  }
  return ".";
}

const protocolMethods = new Set([
  "server/discover", "initialize", "notifications/initialized", "ping", "subscriptions/listen",
]);

async function serveMcpRequest(request: FastifyRequest, reply: FastifyReply, createServer: () => McpServer) {
  if (reply.raw.destroyed) return;
  // Fastify already parsed up to 24 MiB. Pass the object directly to the SDK
  // instead of re-encoding all attachments in a second HTTP request body.
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined || key.startsWith(":")) continue;
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(key, entry);
    } else headers.set(key, value);
  }
  const abort = new AbortController();
  const onDisconnect = () => abort.abort();
  reply.raw.once("close", onDisconnect);
  reply.raw.once("finish", () => reply.raw.off("close", onDisconnect));
  const incoming = new Request(`${request.protocol}://${request.host || "localhost"}${request.url}`, {
    method: request.method, headers, signal: abort.signal,
  });
  const handler = createMcpHandler(createServer, { maxSubscriptions: 0 });
  try {
    const response = await handler.fetch(incoming, { parsedBody: request.body });
    // Fastify applies CORS and streams SSE. Keep the handler alive until flush.
    if (!reply.raw.destroyed) await reply.send(response);
  } finally {
    await handler.close();
  }
}

/** HTTP adapter for the Gateway-owned MCP protocol endpoint. */
export function registerMcpRoutes(app: FastifyInstance, options: McpRoutesOptions): void {
  const policy = options.config.enterprisePolicy;
  const managedUsers = policy && new Set(policy.organizations.flatMap(org => org.userIds));
  if (policy) {
    if (!options.oauthConfig.serviceAccessEnforcementEnabled || !options.auditLogger) {
      throw new Error("Enterprise access requires service access enforcement and audit logging");
    }
    for (const upstream of options.config.upstreams) {
      if (policy.organizations.some(org => org.upstreams.some(entry => entry.prefix === upstream.toolPrefix))
        && (upstream.auth.mode !== "gateway-delegation" || upstream.auth.targetTenantId !== options.oauthConfig.tenantId)) {
        throw new Error("Enterprise delegation must target the configured tenant");
      }
    }
  }
  app.get(new URL(options.oauthConfig.resourceMetadataUrl).pathname, async (_request, reply) =>
    reply.type("application/json").send({
      resource: options.oauthConfig.resource,
      authorization_servers: [options.oauthConfig.authorizationServer],
      scopes_supported: [options.oauthConfig.requiredScope],
      bearer_methods_supported: ["header"],
      ...(policy ? { tools_gateway: { schema_version: 1, connection_id: "tools-gateway",
        device_proof: "unsupported", authorization: "per_request" } } : {}),
    }));

  app.post("/mcp", { bodyLimit: 24 * 1024 * 1024 }, async (request, reply) => {
    const token = bearerToken(request.headers.authorization);
    const principal = token ? await options.oauthVerifier.verify(token, managedUsers) : undefined;
    if (!principal) {
      return reply
        .header(
          "WWW-Authenticate",
          `Bearer resource_metadata="${options.oauthConfig.resourceMetadataUrl}", scope="${options.oauthConfig.requiredScope}"`,
        )
        .code(401)
        .send({ error: "Unauthorized" });
    }

    const access = enterpriseAccess(options.config, principal.userId);
    const requestId = access?.organization ? randomUUID() : request.id;
    const delimiter = resolveMcpNamingDelimiter(request);
    const grants = access && currentGrants(options.config, principal);
    const managed = access?.organization ? {
      organization: access.organization, revision: access.revision,
      async recheck(name: string) {
        const latest = token && await options.oauthVerifier.verify(token, managedUsers);
        if (!latest || latest.userId !== principal.userId || !access.allows(name)
          || !currentGrants(options.config, latest).allows(name)) {
          throw Object.assign(new Error("tool is not allowed by gateway policy"), { statusCode: 403, code: "ENTERPRISE_ACCESS_CHANGED" });
        }
      },
    } : undefined;
    const body = request.body as { method?: unknown; params?: { name?: unknown } } | undefined;
    let requestedTool: string | undefined;
    if (managed && access && grants) {
      reply.raw.setHeader("X-Gateway-Event-Id", requestId);
      if (body?.method === "tools/call") {
        const name = typeof body.params?.name === "string" ? access.resolveCall(body.params.name, delimiter) : undefined;
        requestedTool = name;
        if (!name || !access.allows(name) || !grants.allows(name)) {
          const reason = name && grants.allows(name) ? "device_proof_unavailable" : "permission_denied";
          options.auditLogger!.log({ requestId, userId: principal.userId, toolName: name ?? "gateway.unlisted",
            status: "FORBIDDEN", statusCode: 403, durationMs: 0,
            enterprise: { organization: managed.organization, revision: managed.revision, reason } });
          return reply.code(403).send({ error: reason, event_id: requestId });
        }
      }
    }
    if (typeof body?.method === "string" && protocolMethods.has(body.method)) {
      return serveMcpRequest(request, reply, createGatewayProtocolServer);
    }
    const requestToolRegistry = await options.requestToolRegistryBuilder.build(principal, request.log, token,
      access && grants ? { access, grants, requestedTool } : undefined).catch(error => {
        if (!managed) throw error;
        return undefined;
      });
    if (!requestToolRegistry || (requestedTool && !requestToolRegistry.registry.getRouteMap().has(requestedTool))) {
      await requestToolRegistry?.close();
      if (managed && requestedTool) {
        options.auditLogger!.log({ requestId, userId: principal.userId, toolName: requestedTool,
          status: "ERROR", statusCode: 503, durationMs: 0,
          enterprise: { organization: managed.organization, revision: managed.revision, reason: "upstream_unavailable" } });
      }
      return reply.code(503).send({ error: "upstream_unavailable", event_id: requestId });
    }
    // Schema registration can throw before a transport exists. Bind the
    // request-owned connections to the response as soon as we acquire them.
    const closeRegistry = () => requestToolRegistry.close().catch(() => {
      request.log.warn("Failed to close MCP request registry");
    });
    if (reply.raw.destroyed) return closeRegistry();
    reply.raw.once("close", closeRegistry);

    const virtualTools = options.jevVirtualRouter ? ["gateway.smart_dispatch"] : [];
    const accessPolicy = new ToolAccessPolicy({
      globalConfig: {
        default: "deny",
        allow: [
          ...options.config.toolPolicy.allow,
          ...virtualTools,
          ...requestToolRegistry.activeCustomPrefixes.map((prefix) => `${prefix}.*`),
        ],
        deny: options.config.toolPolicy.deny,
      },
      principal,
      restriction: access?.allows,
    });
    const requestContext = {
      requestId,
      ...(managed ? { enterprise: { organization: managed.organization, revision: managed.revision } } : {}),
      userId: principal.userId,
      ...(principal.apiKeyId ? { apiKeyId: principal.apiKeyId } : {}),
      ipAddress: request.ip,
      userAgent: managed ? undefined : request.headers["user-agent"],
    };

    await serveMcpRequest(request, reply, () => createGatewayServer(
      requestToolRegistry.registry,
      accessPolicy,
      undefined,
      options.auditLogger,
      requestContext,
      options.jevGuardrail,
      options.jevVirtualRouter,
      options.config.upstreams.filter(upstream => upstream.enabled && upstream.payloadContract === "agent-tools-cli-v1")
        .map(upstream => ({ upstreamId: upstream.id, toolPrefix: upstream.toolPrefix })),
      { delimiter, ...(managed ? { managed } : {}) },
    ));
  });

  for (const method of ["GET", "DELETE"] as const) {
    app.route({
      method,
      url: "/mcp",
      handler: async (_request, reply) => reply.code(405).send({ error: "Method Not Allowed" }),
    });
  }
}
