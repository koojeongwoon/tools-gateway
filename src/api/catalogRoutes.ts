import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { CatalogManagement } from "../application/catalogManagement.js";
import type { GatewaySession } from "../auth/oauthSession.js";
import { CatalogError } from "../domain/catalogPublication.js";
import { CATALOG_HTML } from "../ui/catalogHtml.js";
import { sessionCookie } from "./sessionCookie.js";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("servers") }).strict(),
  z.object({ action: z.literal("inspect"), id }).strict(),
  z.object({ action: z.literal("publish"), id, version: hash, keys: z.array(hash).max(256) }).strict(),
]);

interface Options {
  tenant: string;
  origin: string;
  resolveSession(id: string): Promise<GatewaySession | undefined>;
  userId(session: GatewaySession): Promise<string>;
  catalog: Pick<CatalogManagement, "list" | "inspect" | "save">;
}

export function registerCatalogRoutes(app: FastifyInstance, options: Options) {
  const shutdown = new AbortController();
  app.addHook("preClose", async () => shutdown.abort());
  const authenticate = async (cookie?: string) => {
    const id = sessionCookie(cookie);
    const session = id ? await options.resolveSession(id) : undefined;
    if (!session || session.tenantId !== options.tenant) return;
    return { userId: await options.userId(session), token: session.iamAccessToken };
  };
  app.get("/catalog", async (request, reply) => {
    reply.header("cache-control", "no-store");
    try {
      if (!await authenticate(request.headers.cookie)) return reply.redirect("/api/v1/auth/login");
      return reply.type("text/html; charset=utf-8").send(CATALOG_HTML);
    } catch {
      return reply.code(503).send({ error: "catalog_unavailable" });
    }
  });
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
      const actor = await authenticate(request.headers.cookie);
      if (!actor) return reply.code(401).send({ error: "unauthorized" });
      signal.throwIfAborted();
      const action = input.data;
      switch (action.action) {
        case "servers": return { servers: await options.catalog.list(actor) };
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
