import { mcpCallback } from "../auth/webMcpAuthorization.js";
import type { WebMcpDelegation } from "../application/webMcpDelegation.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { can, type Grants, type Menu } from "../domain/gatewayPermissions.js";
import { z } from "zod";
import type { CatalogManagement } from "../application/catalogManagement.js";
import type { GatewaySession } from "../auth/oauthSession.js";
import { CatalogError } from "../domain/catalogPublication.js";
import type { ElicitationSettings } from "../application/elicitationSettings.js";
import type { TaskManagement } from "../application/taskManagement.js";
import { TASKS_HTML } from "../ui/tasksHtml.js";
import { ELICITATION_HTML } from "../ui/elicitationHtml.js";
import { CATALOG_HTML } from "../ui/catalogHtml.js";
import { sessionCookie } from "./sessionCookie.js";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("connectMcp"), destination: z.enum(["/tasks", "/catalog", "/"]) }).strict(),
  z.object({ action: z.literal("disconnectMcp") }).strict(),
  z.object({ action: z.literal("servers") }).strict(),
  z.object({ action: z.literal("taskSettings") }).strict(),
  z.object({ action: z.literal("probeTasks"), id }).strict(),
  z.object({ action: z.literal("saveTasks"), id, version: hash, enabled: z.boolean() }).strict(),
  z.object({ action: z.literal("taskHistory") }).strict(),
  z.object({ action: z.literal("taskControl"), id: z.string().uuid(), operation: z.enum(["refresh", "cancel"]) }).strict(),
  z.object({ action: z.literal("inputSettings") }).strict(),
  z.object({ action: z.literal("saveInput"), id, version: hash, form: z.boolean(),
    domains: z.array(z.string().min(1).max(253)).max(16) }).strict(),
  z.object({ action: z.literal("inspect"), id }).strict(),
  z.object({ action: z.literal("publish"), id, version: hash, keys: z.array(hash).max(256) }).strict(),
]);

interface Options {
  access?(request: FastifyRequest): Grants;
  tenant: string;
  origin: string;
  resolveSession(id: string): Promise<GatewaySession | undefined>;
  userId(session: GatewaySession): Promise<string>;
  delegation?: Pick<WebMcpDelegation, "begin" | "complete" | "access" | "connected" | "disconnect">;
  elicitation?: Pick<ElicitationSettings, "list" | "save">;
  tasks?: Pick<TaskManagement, "settings" | "history" | "control" | "inspect">;
  catalog: Pick<CatalogManagement, "list" | "inspect" | "save">;
}

export function registerCatalogRoutes(app: FastifyInstance, options: Options) {
  const shutdown = new AbortController();
  app.addHook("preClose", async () => shutdown.abort());
  const authenticate = async (cookie?: string) => {
    const id = sessionCookie(cookie);
    const session = id ? await options.resolveSession(id) : undefined;
    if (!session || session.tenantId !== options.tenant) return;
    const login = { id, session };
    const actor = { userId: await options.userId(session),
      mcpToken: async (signal: AbortSignal) => options.delegation?.access(login, signal) };
    return { actor, login };
  };
  const callback = z.object({
    state: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
    code: z.string().min(1).max(2048).optional(), error: z.string().max(256).optional(),
  });
  if (options.delegation) {
    const delegation = options.delegation;
    app.get(mcpCallback, async (request, reply) => {
      reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
      const query = callback.safeParse(request.query);
      if (!query.success) return reply.redirect("/tasks?mcp=expired");
      try {
        const current = await authenticate(request.headers.cookie);
        if (!current) return reply.redirect("/api/v1/auth/login");
        const { code, state, error } = query.data;
        return reply.redirect(await delegation.complete(current.login, state, error === undefined ? code : undefined));
      } catch { return reply.redirect("/tasks?mcp=failed"); }
    });
  }
  const page = (url: string, menu: Menu, html: string) => app.get(url, async (request, reply) => {
    reply.header("cache-control", "no-store");
    try {
      if (!await authenticate(request.headers.cookie)) return reply.redirect("/api/v1/auth/login");
      const grants = options.access?.(request);
      let output = html;
      if (grants) {
        if (!can(grants, menu, "U")) output = output.replace('<html lang="ko">', '<html lang="ko" data-readonly="true">');
        if (!can(grants,"catalog")) output = output.replace(/<a href="\/catalog">[^<]+<\/a>/g, "");
        if (!can(grants,"elicitation")) output = output.replace(/<a href="\/elicitation">[^<]+<\/a>/g, "");
      }
      return reply.type("text/html; charset=utf-8").send(output);
    } catch {
      return reply.code(503).send({ error: "catalog_unavailable" });
    }
  });
  page("/catalog", "catalog", CATALOG_HTML);
  if (options.tasks) page("/tasks", "tasks", TASKS_HTML);
  if (options.elicitation) page("/elicitation", "elicitation", ELICITATION_HTML);
  app.post("/api/v1/catalog", { bodyLimit: 20 * 1024 }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (request.headers.origin !== options.origin || request.headers["x-requested-with"] !== "tools-gateway") {
      return reply.code(403).send({ error: "invalid_origin" });
    }
    const input = command.safeParse(request.body);
    if (!input.success || Object.keys(request.query as object).length) return reply.code(400).send({ error: "invalid_request" });
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    reply.raw.once("close", disconnect);
    const signal = AbortSignal.any([controller.signal, shutdown.signal]);
    try {
      const current = await authenticate(request.headers.cookie);
      if (!current) return reply.code(401).send({ error: "unauthorized" });
      const { actor, login } = current;
      const mcp = async () => !options.delegation ? "disabled"
        : await options.delegation.connected(login) ? "connected" : "disconnected";
      signal.throwIfAborted();
      const action = input.data;
      const management = () => {
        if (!options.tasks) throw new CatalogError(404, "unavailable");
        return options.tasks;
      };
      switch (action.action) {
        case "connectMcp":
          if (!options.delegation) throw new CatalogError(404, "unavailable");
          return await options.delegation.begin(login, action.destination);
        case "disconnectMcp":
          if (!options.delegation) throw new CatalogError(404, "unavailable");
          await options.delegation.disconnect(login);
          return { disconnected: true };
        case "taskSettings":
          return { mcp: await mcp(), servers: (await management().settings.list(actor.userId))
            .map(({ id, prefix, personal, tasks, version, changed }) => ({ id, prefix, personal, tasks, version, changed })) };
        case "probeTasks": return { support: await management().inspect(actor, action.id, signal) };
        case "saveTasks": {
          const saved = await management().settings.setTasks(actor.userId, action.id, action.version, action.enabled);
          return { enabled: saved.tasks, version: saved.version };
        }
        case "taskHistory": return { history: await management().history(actor.userId) };
        case "taskControl": return await management().control(actor, action.id, action.operation, signal, request.log);
        case "inputSettings":
          if (!options.elicitation) throw new CatalogError(404, "unavailable");
          return { servers: await options.elicitation.list(actor.userId) };
        case "saveInput":
          if (!options.elicitation) throw new CatalogError(404, "unavailable");
          return await options.elicitation.save(actor.userId, action.id, action.version,
            { form: action.form, domains: action.domains });
        case "servers": return { mcp: await mcp(), servers: await options.catalog.list(actor) };
        case "inspect": return await options.catalog.inspect(actor, action.id, signal);
        case "publish": return await options.catalog.save(actor, action.id, action.version, action.keys, signal);
      }
    } catch (error) {
      if (error instanceof CatalogError) return reply.code(error.status).send({ error: error.reason });
      return reply.code(503).send({ error: "catalog_unavailable" });
    } finally {
      reply.raw.off("close", disconnect);
    }
  });
}
