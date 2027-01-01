import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { GatewayAccessStore, Profiles } from "../database/gatewayAccessStore.js";
import type { AccessInventory, Inventory } from "../application/accessInventory.js";
import {
  AccessError,
  clientName,
  clientProfiles,
  oauthClientId,
  toolName,
  type Profile,
} from "../domain/clientPolicy.js";
import {
  can,
  labels,
  maximum,
  menus,
  modes,
  normalize,
  roleNames,
  roles,
  type Grants,
  type Menu,
  type ToolGroup,
  type ToolView,
} from "../domain/gatewayPermissions.js";
import type { Actor } from "./managementAccess.js";

const revision = z.uuid().nullable();
const create = z.object({ revision, clientId: oauthClientId, name: clientName, activate: z.boolean() }).strict();
const rename = z.object({ revision, name: clientName }).strict();
const remove = z.object({ revision }).strict();
const update = z
  .object({ revision, role: z.enum(roles), grants: z.record(z.string(), z.string().max(4)) })
  .strict();
const target = z.object({ id: z.uuid(), tool: toolName }).strict();
const edit = z
  .object({
    revision: z.uuid(),
    changes: z
      .array(
        target.extend({
          mode: z.enum(["ask", "allow", "deny"]),
        }),
      )
      .min(1)
      .max(2048),
  })
  .strict();
const response = z.object({ approve: z.boolean() }).strict();
const invalid = () => new AccessError(400, "invalid_request");
const conflict = () => new AccessError(409, "access_changed");
const denied = () => new AccessError(403, "menu_denied");

function parse<T>(schema: z.ZodType<T>, data: unknown) {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw invalid();
  return parsed.data;
}
function routeId(request: FastifyRequest) {
  return parse(z.uuid(), (request.params as { id: string }).id);
}
const publicClients = (profiles: Profiles) =>
  profiles.clients.map(({ id, name, clientId }) => ({ id, name, clientId }));

function findClient(profiles: Profiles, id: string) {
  const client = profiles.clients.find((item) => item.id === id);
  if (!client) throw new AccessError(404, "client_missing");
  return client;
}

function toolView(profiles: Profiles, inventory: Inventory): ToolView {
  const { sources, connection } = inventory;
  const groups: ToolGroup[] = sources.map(({ signature: _, ...group }) => group);
  const rules: ToolView["rules"] = [];
  // Keep previous grants revocable when discovery is temporarily unavailable.
  const missing = new Map<string, ToolGroup>();
  for (const client of profiles.clients) {
    for (const rule of client.rules) {
      const prefix = rule.tool.split(".", 1)[0]!;
      const original = sources.find((s) => s.prefix === prefix);
      let group = groups.find((g) => g.prefix === prefix);
      if (!group) {
        group = missing.get(prefix) ?? {
          id: "missing:" + prefix,
          prefix,
          kind: "shared",
          state: "unavailable",
          tools: [],
        };
        missing.set(prefix, group);
      }
      if (!group.tools.some((t) => t.name === rule.tool)) {
        group.tools.push({ name: rule.tool, title: rule.tool.slice(prefix.length + 1), available: false });
      }
      rules.push({
        id: client.id,
        tool: rule.tool,
        mode: rule.mode,
        ...(original?.signature !== rule.signature && { stale: true }),
      });
    }
  }
  return {
    revision: profiles.revision,
    clients: publicClients(profiles),
    connection,
    rules,
    groups: [...groups, ...missing.values()],
  };
}

type AccessStore = Pick<
  GatewayAccessStore,
  "profiles" | "save" | "seen" | "role" | "changes" | "calls" | "pending" | "respond"
>;
interface Options {
  store: AccessStore;
  inventory: Pick<AccessInventory, "read">;
  actor(request: FastifyRequest): Actor;
}

export function registerAccessRoutes(app: FastifyInstance, options: Options) {
  const { store } = options;
  const shutdown = new AbortController();
  app.addHook("preClose", async () => shutdown.abort());
  function route(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    handler: (
      actor: Actor,
      req: FastifyRequest,
      reply: FastifyReply,
      inventory: () => Promise<Inventory>,
    ) => Promise<unknown>,
  ) {
    app.route({
      method,
      url: "/api/v1/access" + path,
      bodyLimit: 512 * 1024,
      handler: async (request, reply) => {
        const controller = new AbortController();
        const disconnect = () => controller.abort();
        reply.raw.once("close", disconnect);
        try {
          if (Object.keys(request.query as object).length) throw invalid();
          const actor = options.actor(request);
          return await handler(actor, request, reply, async () => {
            const inventory = await options.inventory.read(
              actor.userId,
              actor.login,
              request.log,
              AbortSignal.any([controller.signal, shutdown.signal]),
            );
            // Network discovery can be slow enough for an administrator to revoke access.
            await actor.recheck("tools", method === "PUT" ? "U" : "R");
            return inventory;
          });
        } catch (error) {
          if (error instanceof AccessError) return reply.code(error.status).send({ error: error.reason });
          request.log.warn({ path }, "Gateway access operation failed");
          return reply.code(503).send({ error: "access_unavailable" });
        } finally {
          reply.raw.off("close", disconnect);
        }
      },
    });
  }
  route("GET", "", async (actor) => actor.context);
  route("GET", "/roles", async () => Promise.all(roles.map((role) => store.role(role))));
  route("PUT", "/roles", async ({ userId }, req) => {
    const input = parse(update, req.body);
    const { role } = input;
    const before = await store.role(role);
    if (before.revision !== input.revision) throw conflict();
    const grants: Grants = {};
    for (const [key, flags] of Object.entries(input.grants)) {
      if (!Object.hasOwn(labels, key)) throw invalid();
      const menu = key as Menu;
      if (normalize(role, menu, flags) !== flags) throw denied();
      if (flags) grants[menu] = flags;
    }
    if (role === "admin" && grants.roles !== maximum.admin.roles) throw denied();
    const diff = menus
      .filter((m) => before.grants[m] !== grants[m])
      .map((m) => labels[m] + " " + (before.grants[m] || "—") + " → " + (grants[m] || "—"));
    if (!diff.length) return before;
    const version = await store.save(
      "role:" + role,
      userId,
      input.revision,
      grants,
      roleNames[role] + " · " + diff.join(", "),
    );
    return { role, revision: version, grants };
  });
  route("GET", "/clients", async ({ scope, context }) => {
    const profiles = await store.profiles(scope);
    return {
      revision: profiles.revision,
      clients: publicClients(profiles),
      seen: can(context.grants, "clients", "C") ? await store.seen(scope) : [],
    };
  });
  route("POST", "/clients", async ({ scope, userId, context }, req, reply) => {
    const input = parse(create, req.body);
    const profiles = await store.profiles(scope);
    if (profiles.revision !== input.revision) throw conflict();
    if (!profiles.revision && (!input.activate || !can(context.grants, "tools", "U"))) throw denied();
    if (profiles.clients.some((c) => c.clientId === input.clientId || c.name === input.name)) {
      throw new AccessError(409, "client_exists");
    }
    if (profiles.clients.length >= 64) throw new AccessError(422, "policy_limit");
    const client: Profile = { id: randomUUID(), name: input.name, clientId: input.clientId, rules: [] };
    const version = await store.save(
      scope,
      userId,
      profiles.revision,
      [...profiles.clients, client],
      client.name + " · 클라이언트 등록 · " + client.clientId,
    );
    reply.code(201);
    return { id: client.id, revision: version };
  });
  route("PUT", "/clients/:id", async ({ scope, userId }, req) => {
    const input = parse(rename, req.body);
    const profiles = await store.profiles(scope);
    if (profiles.revision !== input.revision) throw conflict();
    const client = findClient(profiles, routeId(req));
    if (profiles.clients.some((c) => c.id !== client.id && c.name === input.name))
      throw new AccessError(409, "client_exists");
    const old = client.name;
    client.name = input.name;
    return {
      revision: await store.save(
        scope,
        userId,
        input.revision,
        profiles.clients,
        old + " → " + client.name + " · 표시 이름 변경",
      ),
    };
  });
  route("DELETE", "/clients/:id", async ({ scope, userId }, req) => {
    const input = parse(remove, req.body);
    const profiles = await store.profiles(scope);
    if (profiles.revision !== input.revision) throw conflict();
    const client = findClient(profiles, routeId(req));
    return {
      revision: await store.save(
        scope,
        userId,
        input.revision,
        profiles.clients.filter((c) => c !== client),
        client.name + " · 클라이언트 삭제 · " + client.clientId,
      ),
    };
  });
  route("POST", "/tools", async ({ scope }, req, _reply, inventory) => {
    parse(z.object({}).strict(), req.body);
    const [profiles, catalog] = await Promise.all([store.profiles(scope), inventory()]);
    return toolView(profiles, catalog);
  });
  route("PUT", "/tools", async ({ scope, userId }, req, _reply, inventory) => {
    const input = parse(edit, req.body);
    const profiles = await store.profiles(scope);
    if (profiles.revision !== input.revision) throw conflict();
    const sources = input.changes.some((item) => item.mode !== "deny") ? (await inventory()).sources : [];
    const changed = new Set<string>();
    const details: string[] = [];
    for (const item of input.changes) {
      const key = item.id + ":" + item.tool;
      if (changed.has(key)) throw invalid();
      changed.add(key);
      const client = findClient(profiles, item.id);
      const existing = client.rules.find((r) => r.tool === item.tool);
      client.rules = client.rules.filter((r) => r.tool !== item.tool);
      if (item.mode !== "deny") {
        const source = sources.find((s) => s.tools.some((t) => t.available && t.name === item.tool));
        if (!source || source.state !== "ready") throw new AccessError(403, "tool_unavailable");
        client.rules.push({ tool: item.tool, signature: source.signature, mode: item.mode });
      } else if (!existing) throw invalid();
      details.push(
        client.name + " · " + item.tool + " " + modes[existing?.mode ?? "deny"] + " → " + modes[item.mode],
      );
    }
    if (!clientProfiles.safeParse(profiles.clients).success) throw new AccessError(422, "policy_limit");
    return { revision: await store.save(scope, userId, profiles.revision, profiles.clients, details.join("\n")) };
  });
  route("POST", "/check", async ({ scope }, req, _reply, inventory) => {
    const { id, tool } = parse(target, req.body);
    const client = findClient(await store.profiles(scope), id);
    const source = (await inventory()).sources.find((s) => s.tools.some((t) => t.name === tool && t.available));
    const rule = client.rules.find((r) => r.tool === tool && r.signature === source?.signature);
    return { mode: rule?.mode ?? "deny", available: !!source };
  });
  route("GET", "/calls", async ({ userId }) => store.calls(userId));
  route("GET", "/changes", async ({ scope, context }) => store.changes(scope, context.role === "admin"));
  route("GET", "/approvals", async ({ scope, userId }) => store.pending(scope, userId));
  route("POST", "/approvals/:id", async ({ scope, userId }, req) => {
    await store.respond(scope, userId, routeId(req), parse(response, req.body).approve);
    return { decided: true };
  });
}
