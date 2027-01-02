import type { FastifyInstance, FastifyRequest } from "fastify";
import type { GatewaySession } from "../auth/oauthSession.js";
import type { GatewayConfig } from "../config/upstreamConfig.js";
import type { AuthorityReader } from "../daemonManagement/jobs/service.js";
import type { GatewayAccessStore } from "../database/gatewayAccessStore.js";
import { AccessError, clientScope } from "../domain/clientPolicy.js";
import { enterpriseAccess } from "../domain/enterpriseAccess.js";
import { loginUrl, pathMenu } from "../domain/consoleRoutes.js";
import {
  can,
  personalRole,
  type AccessContext,
  type Menu,
  type Role,
  type Verb,
} from "../domain/gatewayPermissions.js";
import { CONSOLE_HTML } from "../ui/consoleHtml.js";
import { sessionCookie } from "./sessionCookie.js";

type Requirement = readonly [Menu, Verb];
const routes: Record<string, Requirement> = {
  "GET /api/v1/keys": ["keys", "R"],
  "POST /api/v1/keys": ["keys", "C"],
  "GET /api/v1/keys/options": ["keys", "C"],
  "DELETE /api/v1/keys/:keyId": ["keys", "D"],
  "GET /api/v1/permissions": ["permissions", "R"],
  "GET /api/v1/upstreams": ["servers", "R"],
  "POST /api/v1/upstreams": ["servers", "C"],
  "PUT /api/v1/upstreams/:id": ["servers", "U"],
  "DELETE /api/v1/upstreams/:id": ["servers", "D"],
  "POST /api/v1/enterprise/overview": ["enterprise", "R"],
  "GET /api/v1/daemon-management/devices": ["devices", "R"],
  "GET /api/v1/daemon-management/jobs": ["jobs", "R"],
  "POST /api/v1/daemon-management/jobs": ["jobs", "C"],
  "GET /api/v1/access/roles": ["roles", "R"],
  "PUT /api/v1/access/roles": ["roles", "U"],
  "GET /api/v1/access/clients": ["clients", "R"],
  "POST /api/v1/access/clients": ["clients", "C"],
  "PUT /api/v1/access/clients/:id": ["clients", "U"],
  "DELETE /api/v1/access/clients/:id": ["clients", "D"],
  "PUT /api/v1/access/setup/clients": ["clients", "C"],
  "PUT /api/v1/access/setup/tools": ["tools", "U"],
  "POST /api/v1/access/setup/activate": ["clients", "C"],
  "POST /api/v1/access/tools": ["tools", "R"],
  "PUT /api/v1/access/tools": ["tools", "U"],
  "POST /api/v1/access/check": ["tools", "R"],
  "GET /api/v1/access/calls": ["calls", "R"],
  "GET /api/v1/access/changes": ["changes", "R"],
  "GET /api/v1/access/approvals": ["approvals", "R"],
  "POST /api/v1/access/approvals/:id": ["approvals", "U"],
};
const actions: Record<string, Requirement> = {
  servers: ["catalog", "R"],
  inspect: ["catalog", "R"],
  publish: ["catalog", "U"],
  taskSettings: ["tasks", "R"],
  probeTasks: ["tasks", "R"],
  taskHistory: ["tasks", "R"],
  saveTasks: ["tasks", "U"],
  taskControl: ["tasks", "U"],
  inputSettings: ["elicitation", "R"],
  saveInput: ["elicitation", "U"],
};

interface AccessOptions {
  config: GatewayConfig;
  tenant: string;
  origin: string;
  service: string;
  store: Pick<GatewayAccessStore, "identity" | "role">;
  resolveSession(id: string): Promise<GatewaySession | undefined>;
  userId(session: GatewaySession): Promise<string>;
  authority?: AuthorityReader | undefined;
  devices: boolean;
  jobs: boolean;
}

export interface Actor {
  login: { id: string; session: GatewaySession };
  context: AccessContext;
  userId: string;
  scope: string;
  recheck(menu: Menu, verb: Verb, additional?: Requirement): Promise<void>;
}

export async function resolveActor(options: AccessOptions, cookie: string | undefined): Promise<Actor> {
  const id = sessionCookie(cookie);
  const session = id && (await options.resolveSession(id));
  if (!session || session.tenantId !== options.tenant) throw new AccessError(401, "unauthorized");
  const userId = await options.userId(session);
  const system = await options.store.identity(userId);
  const organization = enterpriseAccess(options.config, userId)?.organization;
  let role: Role = personalRole(system);
  if (organization) {
    role = "member";
    if (options.authority && session.serviceAccessVersion) {
      const proof = await options.authority.authority(session.subject, organization).catch(() => undefined);
      if (
        proof?.authorized &&
        proof.role === "ORG_ADMIN" &&
        proof.subject === session.subject &&
        proof.tenant_id === options.tenant &&
        proof.organization_id === organization &&
        proof.client_id === options.service &&
        proof.user_version === String(session.userVersion) &&
        proof.service_access_version === String(session.serviceAccessVersion)
      )
        role = "manager";
    }
  }
  const grants = { ...(await options.store.role(role)).grants };
  if (!options.config.enterprisePolicy) delete grants.enterprise;
  if (!options.devices) delete grants.devices;
  if (!options.jobs) delete grants.jobs;
  const scope = clientScope(userId, organization);
  return {
    login: { id, session },
    userId,
    scope,
    async recheck(menu, verb, additional) {
      const latest = await resolveActor(options, cookie);
      if (
        latest.scope !== scope ||
        latest.userId !== userId ||
        latest.context.role !== role ||
        !can(latest.context.grants, menu, verb) ||
        (additional && !can(latest.context.grants, ...additional))
      )
        throw new AccessError(403, "menu_denied");
    },
    context: { role, name: session.name || session.email, grants, ...(organization && { organization }) },
  };
}

// The same effective matrix protects direct console URLs and their APIs.
// Device-signed endpoints and the OAuth-protected /mcp endpoint use independent verifiers.
export function registerManagementAccess(app: FastifyInstance, options: AccessOptions) {
  const actors = new WeakMap<FastifyRequest, Actor>();
  app.addHook("preHandler", async (request, reply) => {
    const path = request.routeOptions.url ?? "";
    const method = request.method === "HEAD" ? "GET" : request.method;
    if (method === "OPTIONS") return;
    const route = method + " " + path;
    const catalog = route === "POST /api/v1/catalog";
    const page = method === "GET" ? pathMenu(path) : undefined;
    let requirement: Requirement | undefined = page ? [page, "R"] : routes[route];
    if (
      !requirement &&
      (!path.startsWith("/api/v1/") ||
        path.startsWith("/api/v1/auth/") ||
        route === "POST /api/v1/daemon-management/reports" ||
        route === "GET /api/v1/daemon-management/jobs/pending")
    )
      return;
    reply.header("cache-control", "no-store");
    const origin = request.headers.origin;
    if (
      (origin && origin !== options.origin) ||
      (method !== "GET" &&
        (origin !== options.origin || request.headers["x-requested-with"] !== "tools-gateway"))
    ) {
      return reply.code(403).send({ error: "invalid_origin" });
    }
    try {
      const actor = await resolveActor(options, request.headers.cookie);
      actors.set(request, actor);
      if (route === "GET /api/v1/access") return;
      const grants = actor.context.grants;
      if (catalog) {
        const body = request.body as { action?: unknown; destination?: unknown } | null;
        if (body?.action === "disconnectMcp") return; // always allow revoking one's own session
        if (body?.action === "connectMcp") {
          requirement = [
            body.destination === "/" || body.destination === "/tools"
              ? "tools"
              : body.destination === "/tasks"
                ? "tasks"
                : "catalog",
            "R",
          ];
        } else if (typeof body?.action === "string" && Object.hasOwn(actions, body.action)) {
          requirement = actions[body.action];
        }
      }
      if (!requirement || !can(grants, ...requirement)) throw new AccessError(403, "menu_denied");
    } catch (error) {
      if (error instanceof AccessError) {
        if (error.status === 401 && page) return reply.redirect(loginUrl(request.url));
        if (error.status === 403 && page && request.headers.accept?.includes("text/html")) {
          // The shell contains no user data. Let the user navigate to an allowed
          // page without rendering the denied view or requesting its data.
          return reply.code(403).type("text/html; charset=utf-8").send(CONSOLE_HTML);
        }
        return reply.code(error.status).send({ error: error.reason });
      }
      return reply.code(503).send({ error: "access_unavailable" });
    }
  });
  return (request: FastifyRequest) => {
    const actor = actors.get(request);
    if (!actor) throw new AccessError(401, "unauthorized");
    return actor;
  };
}
