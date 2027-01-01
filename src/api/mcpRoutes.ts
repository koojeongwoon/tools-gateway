import type { TaskRelay } from "../application/taskRelay.js";
import { forbidden, type ClientToolAccess } from "../application/clientToolAccess.js";
import { executionMode } from "../domain/clientPolicy.js";
import type { GatewayTasks } from "../server/tasks.js";
import { fitsInputBudget, ticketPattern } from "../domain/elicitation.js";
import type { ElicitationRelay } from "../application/elicitation.js";
import { randomUUID } from "node:crypto";
import { currentGrants } from "../domain/enterpriseAccess.js";
import type { CatalogReader } from "../application/catalogManagement.js";
import { CatalogService } from "../application/catalogService.js";
import { CatalogSubscriptions, type ChangeFilter } from "../application/catalogSubscriptions.js";
import { ToolInvocationContext } from "../domain/toolInvocationContext.js";
import { GatewayDiscovery } from "../application/gatewayDiscovery.js";
import { registerCatalogHandlers } from "../server/catalogHandlers.js";
import { requestLifetime, serveMcpRequest, withRegistry, type ListenRequest } from "./mcpHttp.js";
import { MCP_BODY_LIMIT, mcpBodyBudget } from "./mcpBodyBudget.js";
import { LegacyCancellation } from "./legacyCancellation.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AuditLogger } from "../audit/auditLogger.js";
import { bearerToken } from "../auth/keyVerifier.js";
import type { McpOAuthConfig, McpOAuthVerifier } from "../auth/mcpOAuthVerifier.js";
import type { RequestToolRegistryBuilder } from "../application/requestToolRegistryBuilder.js";
import type { GatewayConfig } from "../config/upstreamConfig.js";
import { createGatewayProtocolServer, createGatewayServer } from "../server/createGatewayServer.js";

import type { JevGuardrail } from "../policy/jevGuardrail.js";
import type { JevVirtualRouter } from "../jev/jevVirtualRouter.js";

export interface McpRoutesOptions {
  config: GatewayConfig;
  clientAccess?: Pick<ClientToolAccess, "bind" | "approve">;
  subscriptions?: CatalogSubscriptions;
  catalogReader?: CatalogReader;
  elicitation?: ElicitationRelay;
  tasks?: TaskRelay;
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

const catalogMethods = new Set(["resources/list", "resources/templates/list", "resources/read", "prompts/list", "prompts/get"]);

function isId(value: unknown): value is string | number {
  return (typeof value === "string" && value.length <= 256) || typeof value === "number";
}

/** HTTP adapter for the Gateway-owned MCP protocol endpoint. */
export function registerMcpRoutes(app: FastifyInstance, options: McpRoutesOptions): void {
  const subscriptions = options.subscriptions ?? new CatalogSubscriptions();
  const cancellations = new LegacyCancellation();
  app.addHook("preClose", async () => subscriptions.shutdown());
  const contracts = options.config.upstreams.filter(upstream => upstream.enabled && upstream.payloadContract === "agent-tools-cli-v1")
    .map(upstream => ({ upstreamId: upstream.id, toolPrefix: upstream.toolPrefix }));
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

  app.post("/mcp", { bodyLimit: MCP_BODY_LIMIT, preParsing: mcpBodyBudget() }, async (request, reply) => {
    const token = bearerToken(request.headers.authorization);
    const identity = token ? await options.oauthVerifier.verify(token, managedUsers) : undefined;
    if (!identity || !token) {
      return reply
        .header(
          "WWW-Authenticate",
          `Bearer resource_metadata="${options.oauthConfig.resourceMetadataUrl}", scope="${options.oauthConfig.requiredScope}"`,
        )
        .code(401)
        .send({ error: "Unauthorized" });
    }

    const delimiter = resolveMcpNamingDelimiter(request);
    const body = request.body as {
      method?: unknown; id?: unknown; jsonrpc?: unknown;
      params?: { name?: unknown; uri?: unknown; requestId?: unknown; notifications?: ChangeFilter;
        requestState?: unknown; inputResponses?: unknown };
    } | undefined;
    const method = typeof body?.method === "string" ? body.method : "";
    const clients = options.clientAccess;
    const principal = clients ? await clients.bind(identity, ["tools/list", "tools/call", "initialize",
      "server/discover"].includes(method)).catch(() => undefined) : identity;
    if (!principal) return reply.code(503).send({ error: "access_unavailable" });
    const { requestState, inputResponses } = body?.params ?? {};
    if (method === "tasks/update") {
      if (requestState !== undefined || !inputResponses || typeof inputResponses !== "object"
        || Array.isArray(inputResponses) || !fitsInputBudget(inputResponses)) {
        return reply.code(400).send({ error: "invalid_input" });
      }
    } else if (requestState !== undefined || inputResponses !== undefined) {
      if (!["tools/call", "resources/read", "prompts/get"].includes(method)
          || typeof requestState !== "string" || !ticketPattern.test(requestState)
          || !inputResponses || typeof inputResponses !== "object" || Array.isArray(inputResponses)
          || !fitsInputBudget(inputResponses)) {
        return reply.code(400).send({ error: "invalid_input" });
      }
    }
    const needsCatalog = catalogMethods.has(method) || method === "server/discover" ||
      method === "initialize" || method === "subscriptions/listen";
    const discovery = await GatewayDiscovery.forRequest({
      config: options.config, requestToolRegistryBuilder: options.requestToolRegistryBuilder,
      smartDispatch: !!options.jevVirtualRouter, catalogReader: options.catalogReader,
    }, principal, delimiter, needsCatalog).catch(() => undefined);
    if (!discovery) return reply.code(503).send({ error: "catalog_unavailable" });
    const { access, grants, catalog, canListen } = discovery;
    const requestId = access?.organization ? randomUUID() : request.id;
    const reverify = async () => {
      const latest = await options.oauthVerifier.verify(token, managedUsers);
      if (!latest || latest.userId !== principal.userId || latest.oauthClientId !== principal.oauthClientId) {
        throw new Error("Access expired");
      }
      return clients ? clients.bind(latest) : latest;
    };
    const managed = access?.organization ? {
      organization: access.organization, revision: access.revision,
      async recheck(name: string) {
        const latest = await options.oauthVerifier.verify(token, managedUsers);
        if (!latest || latest.userId !== principal.userId || !access.allows(name)
          || !currentGrants(options.config, latest).allows(name)) {
          throw Object.assign(new Error("tool is not allowed by gateway policy"), { statusCode: 403, code: "ENTERPRISE_ACCESS_CHANGED" });
        }
      },
    } : undefined;
    let requestedTool: string | undefined;
    let requestedPrefix: string | undefined;
    if (method === "tools/call" && principal.clientPolicy) {
      const matches = [...principal.clientPolicy.rules.keys()].filter(name =>
        name.replaceAll(".", delimiter) === body?.params?.name);
      if (matches.length !== 1) {
        options.auditLogger?.log({ requestId, userId: principal.userId, oauthClientId: principal.oauthClientId,
          toolName: "gateway.unlisted", status: "FORBIDDEN", statusCode: 403, durationMs: 0,
          ...(managed && { enterprise: { organization: managed.organization, revision: managed.revision,
            reason: "permission_denied" } }) });
        return reply.code(403).send({ error: "client_tool_denied", event_id: requestId });
      }
      if (matches[0] !== "gateway.smart_dispatch") requestedPrefix = matches[0]!.split(".", 1)[0];
    }
    if (managed && access) {
      reply.raw.setHeader("X-Gateway-Event-Id", requestId);
      if (body?.method === "tools/call") {
        const name = typeof body.params?.name === "string" ? access.resolveCall(body.params.name, delimiter) : undefined;
        requestedTool = name;
        if (!name || !access.allows(name) || !grants.allows(name)) {
          const reason = name && grants.allows(name) ? "device_proof_unavailable" : "permission_denied";
          options.auditLogger!.log({ requestId, userId: principal.userId, oauthClientId: principal.oauthClientId, toolName: name ?? "gateway.unlisted",
            status: "FORBIDDEN", statusCode: 403, durationMs: 0,
            enterprise: { organization: managed.organization, revision: managed.revision, reason } });
          return reply.code(403).send({ error: reason, event_id: requestId });
        }
      }
    }
    if (reply.raw.destroyed) return;
    const legacy = !request.headers["mcp-method"] && !request.headers["mcp-protocol-version"]?.toString().startsWith("2026-");
    if (method === "notifications/cancelled" && legacy && body?.jsonrpc === "2.0"
        && body.id === undefined && isId(body.params?.requestId)) {
      cancellations.cancel(token, body.params.requestId);
      return reply.code(202).send();
    }
    const legacyId = legacy && isId(body?.id) && ["tools/call", "prompts/get", "resources/read"].includes(method)
      ? body.id : undefined;
    const lifetime = requestLifetime(reply, cancellations, token, legacyId);
    const { signal } = lifetime;
    let listen: ListenRequest | undefined;
    try {
      if (method === "subscriptions/listen" && canListen) {
        const filter = body?.params?.notifications ?? {};
        const lease = subscriptions.acquire(principal.userId);
        if (lease) listen = { lease, sample: signal => discovery.sample(reverify, token, request.log, filter, signal) };
      }
      const requestContext = {
        requestId, userId: principal.userId, apiKeyId: principal.apiKeyId, oauthClientId: principal.oauthClientId,
        ...(managed && { enterprise: { organization: managed.organization, revision: managed.revision } }),
        ipAddress: request.ip, userAgent: managed ? undefined : request.headers["user-agent"],
      };
      const tasks: GatewayTasks | undefined = options.tasks ? { relay: options.tasks, actor: {
        principal, token, context: requestContext, signal, log: request.log, verify: reverify,
        modes: { form: false, url: false },
      } } : undefined;
      const protocol = (modern: boolean) => createGatewayProtocolServer(modern && canListen, catalog,
        modern ? tasks : undefined);
      const catalogRequest = catalogMethods.has(method) && (method.startsWith("resources/")
        ? catalog.resources.length > 0 : catalog.prompts.length > 0);
      if (!catalogRequest && method !== "tools/list" && method !== "tools/call") {
        return await serveMcpRequest(request, reply, signal, protocol, listen);
      }
      const catalogSources = catalogRequest
        ? discovery.catalogSources(method, method === "resources/read" ? body?.params?.uri : body?.params?.name)
        : undefined;
      const view = await options.requestToolRegistryBuilder.build(principal, request.log, token,
        access ? { access, grants, requestedTool } : undefined,
        { signal, catalogSources, requestedPrefix, list: method === "tools/list" }).catch(error => {
          if (!managed && !signal.aborted) throw error;
          return undefined;
        });
      if (signal.aborted) return await view?.close();
      if (!view || (requestedTool && !view.registry.getRouteMap().has(requestedTool))) {
        await view?.close();
        if (managed && requestedTool) {
          options.auditLogger!.log({ requestId, userId: principal.userId, oauthClientId: principal.oauthClientId, toolName: requestedTool,
            status: "ERROR", statusCode: 503, durationMs: 0,
            enterprise: { organization: managed.organization, revision: managed.revision, reason: "upstream_unavailable" } });
        }
        return reply.code(503).send({ error: "upstream_unavailable", event_id: requestId });
      }
      await withRegistry(view, signal, request, async () => {
        if (tasks) tasks.actor.personalSignatures = view.personalSignatures;
        const elicit = options.elicitation?.bind({ principal, context: requestContext, verify: reverify,
          personalSignatures: view.personalSignatures });
        if (catalogRequest) {
          const service = new CatalogService(view.registry, catalog,
            new ToolInvocationContext({ requestContext, auditLogger: options.auditLogger }),
            async binding => discovery.recheck(await reverify(), binding));
          return await serveMcpRequest(request, reply, signal, modern => {
            const server = protocol(modern);
            registerCatalogHandlers(server, service, signal, elicit);
            return server;
          });
        }
        const accessPolicy = discovery.policy(view.activeCustomPrefixes);
        const clientGate = clients && {
          needsApproval: (name: string) => executionMode(principal, name) === "ask",
          approve: (name: string, args: Record<string, unknown>) => clients.approve(principal, name, args),
          async check(name: string) {
            const latest = await reverify().catch(() => { throw forbidden(); });
            if (principal.clientPolicy?.revision !== latest.clientPolicy?.revision) throw forbidden();
            const current = await GatewayDiscovery.forRequest({
              config: options.config, requestToolRegistryBuilder: options.requestToolRegistryBuilder,
              smartDispatch: !!options.jevVirtualRouter,
            }, latest, delimiter, false);
            if (!current.policy(view.activeCustomPrefixes).allows(name)) throw forbidden();
            const route = view.registry.getRouteMap().get(name);
            const signature = route && view.personalSignatures?.get(route.upstreamId);
            if (signature && latest.clientPolicy && latest.clientPolicy.rules.get(name)?.signature !== signature) {
              throw forbidden();
            }
          },
        };
        await serveMcpRequest(request, reply, signal, modern => createGatewayServer(
          view.registry, accessPolicy, undefined, options.auditLogger, requestContext,
          options.jevGuardrail, options.jevVirtualRouter, contracts,
          { delimiter, signal, elicit, clientGate, tasks: modern ? tasks : undefined, ...(managed ? { managed } : {}) },
        ));
      });
    } finally {
      lifetime.dispose();
      await listen?.lease.release();
    }
  });

  for (const method of ["GET", "DELETE"] as const) {
    app.route({
      method,
      url: "/mcp",
      handler: async (_request, reply) => reply.code(405).send({ error: "Method Not Allowed" }),
    });
  }
}
