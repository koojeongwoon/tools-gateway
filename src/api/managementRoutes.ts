import type { GatewayConfig } from "../config/upstreamConfig.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ApiKeyService } from "./apiKeyService.js";
import type { CustomUpstreamService } from "./customUpstreamService.js";
import type { OAuthSessionStore, GatewaySession } from "../auth/oauthSession.js";
import { CONSOLE_HTML, registerConsoleAssets } from "../ui/consoleHtml.js";
import { consoleReturn, menuPath } from "../domain/consoleRoutes.js";
import { menus } from "../domain/gatewayPermissions.js";
import { registerGatewayResourceRoutes } from "./gatewayResourceRoutes.js";

export function registerManagementRoutes(
  app: FastifyInstance,
  sessions: OAuthSessionStore,
  apiKeys: ApiKeyService,
  upstreams: CustomUpstreamService,
  toolCatalog: () => readonly string[],
  config?: GatewayConfig,
  authenticatedActor?: (request: FastifyRequest) => {userId: string},
): void {
  registerConsoleAssets(app);
  // Feature-specific pages are registered with their APIs only when enabled.
  // The same preHandler enforces R on every console path, including HEAD.
  if (authenticatedActor) {
    for (const menu of menus) {
      if (["catalog", "elicitation", "tasks", "enterprise"].includes(menu)) continue;
      app.get(menuPath(menu), async (request, reply) => {
        authenticatedActor(request);
        return reply.header("cache-control", "no-store").type("text/html; charset=utf-8").send(CONSOLE_HTML);
      });
    }
  }
  // 메인 접속 시 비로그인 상태면 테넌트 SSO 로그인 화면으로 즉시 리다이렉트
  app.get("/", async (request, reply) => {
    const sessionId = cookieValue(request, "tg_session");
    if (!sessionId) {
      const { authorizationUrl } = await sessions.beginLogin();
      return reply.redirect(authorizationUrl);
    }
    const principal = await sessions.resolve(sessionId);
    if (!principal) {
      const { authorizationUrl } = await sessions.beginLogin();
      return reply.redirect(authorizationUrl);
    }
    reply.header("cache-control", "no-store").type("text/html; charset=utf-8");
    return reply.send(CONSOLE_HTML);
  });

  app.get("/api/v1/auth/login", async (request, reply) => {
    const { next } = request.query as { next?: unknown };
    const { authorizationUrl } = await sessions.beginLogin(consoleReturn(next));
    reply.header("cache-control", "no-store");
    return reply.redirect(authorizationUrl);
  });

  app.get("/api/v1/auth/sso-callback", async (request, reply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    const query = request.query as { code?: string; state?: string; error?: string };
    if (query.error || !query.code || !query.state) {
      return reply.code(400).send({ error: "Invalid SSO callback" });
    }
    try {
      const { sessionId, principal, returnTo } = await sessions.completeLogin(query.code, query.state);
      await apiKeys.ensureLocalUser(principal);
      const previous = cookieValue(request, "tg_session");
      if (previous && previous !== sessionId) await sessions.revoke(previous);
      reply.header("set-cookie", sessionCookie(sessionId));
      return reply.redirect(consoleReturn(returnTo));
    } catch {
      request.log.warn("SSO callback failed");
      return reply.code(401).send({ error: "SSO authentication failed" });
    }
  });

  app.get("/api/v1/auth/me", async (request, reply) => {
    const sessionId = cookieValue(request, "tg_session");
    if (!sessionId) return reply.code(401).send({ authenticated: false });
    const principal = await sessions.resolve(sessionId);
    if (!principal) return reply.code(401).send({ authenticated: false });
    const userId = await apiKeys.ensureLocalUser(principal);
    return {
      authenticated: true,
      user: {
        id: userId,
        email: principal.email,
        name: principal.name,
      },
    };
  });

  app.post("/api/v1/auth/logout", async (request, reply) => {
    const sessionId = cookieValue(request, "tg_session");
    if (sessionId) await sessions.revoke(sessionId);
    reply.header("set-cookie", "tg_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
    return { signoutUrl: sessions.getSignoutUrl() };
  });

  registerGatewayResourceRoutes(app, {
    apiKeys,
    upstreams,
    toolCatalog,
    config,
    authenticatedUserId: authenticatedActor ? async request => authenticatedActor(request).userId
      : (request) => authenticatedUserId(request, sessions, apiKeys),
  });
}

async function authenticatedUserSession(
  request: FastifyRequest,
  sessions: OAuthSessionStore,
): Promise<GatewaySession | undefined> {
  const sessionId = cookieValue(request, "tg_session");
  if (!sessionId) return undefined;
  return sessions.resolve(sessionId);
}

async function authenticatedUserId(
  request: FastifyRequest,
  sessions: OAuthSessionStore,
  apiKeys: ApiKeyService,
): Promise<string | undefined> {
  const principal = await authenticatedUserSession(request, sessions);
  return principal ? apiKeys.ensureLocalUser(principal) : undefined;
}

function cookieValue(request: FastifyRequest, name: string): string | undefined {
  const cookie = request.headers.cookie;
  if (!cookie) return undefined;
  for (const part of cookie.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return decodeURIComponent(value.join("="));
  }
  return undefined;
}

function sessionCookie(sessionId: string): string {
  return `tg_session=${encodeURIComponent(sessionId)}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}
