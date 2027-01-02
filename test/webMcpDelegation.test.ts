import { createHash, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { createClient } from "redis";
import { registerCatalogRoutes } from "../src/api/catalogRoutes.js";
import { registerManagementRoutes } from "../src/api/managementRoutes.js";
import { loadOAuthConfig, OAuthSessionStore } from "../src/auth/oauthSession.js";
import { loadMcpOAuthConfig, McpOAuthVerifier } from "../src/auth/mcpOAuthVerifier.js";
import { RedisWebGrants } from "../src/auth/redisWebGrants.js";
import { webSessionKey, webSessionKeys } from "../src/auth/webSessionKeys.js";
import { mcpCallback, WebMcpAuthorization, webMcpConfig } from "../src/auth/webMcpAuthorization.js";
import { EnvelopeCrypto } from "../src/crypto/envelopeCrypto.js";
import { WebMcpDelegation, type WebGrant, type WebGrantStore, type WebLogin } from "../src/application/webMcpDelegation.js";

const origin = "https://gw.example";
const env = { SSO_ENABLED: "true", TOOLS_GATEWAY_CLIENT_ID: "web", TOOLS_GATEWAY_CLIENT_SECRET: "web-secret",
  TOOLS_GATEWAY_TENANT_ID: "tenant", TOOLS_GATEWAY_SERVICE_ACCESS_ENFORCEMENT_ENABLED: "true",
  TOOLS_GATEWAY_REDIRECT_URI: origin + "/api/v1/auth/sso-callback", MCP_RESOURCE_URL: origin + "/mcp",
  TOOLS_GATEWAY_WEB_MCP_CLIENT_ID: "mcp-web" };
const web = loadOAuthConfig(env)!;
const mcp = loadMcpOAuthConfig(env);
const config = webMcpConfig(web, mcp, env)!;
const login: WebLogin = { id: "mine", session: { subject: "u", email: "u@example.test", tenantId: "tenant",
  userVersion: 7, serviceAccessVersion: 3 } };
const headers = { cookie: "tg_session=mine", origin, "x-requested-with": "tools-gateway" };
const signal = new AbortController().signal;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
beforeAll(async () => { keys = await generateKeyPair("RS256"); });
afterEach(() => { vi.unstubAllGlobals(); });

function sign(claims: Record<string, unknown> = {}) {
  return new SignJWT({ scope: "mcp", iss: mcp.issuer, sub: "u", aud: [mcp.resource],
    email: login.session.email, client_id: config.clientId, tenant_id: "tenant", user_version: "7",
    service_access_version: "1", exp: Math.floor(Date.now() / 1000) + 3600, ...claims })
    .setProtectedHeader({ alg: "RS256" }).sign(keys.privateKey);
}

function memory(): WebGrantStore {
  const entries = new Map<string, { value: WebGrant; revision: string }>();
  return {
    async read({ id }) { return entries.get(id); },
    async put({ id }, value, _seconds, expected) {
      if (expected && entries.get(id)?.revision !== expected) return;
      const revision = randomUUID();
      entries.set(id, { value, revision });
      return revision;
    },
    async remove({ id }, expected) {
      if (!expected || entries.get(id)?.revision === expected) entries.delete(id);
    },
  };
}

function fixture(store = memory()) {
  const query = vi.fn(async (_sql: string, args?: unknown[]) => ({ rowCount: !args || args[3] === 1 ? 1 : 0 }));
  const verifier = new McpOAuthVerifier({ query } as never, mcp, async () => keys.publicKey);
  const request = vi.fn(async (_input: unknown, _init?: RequestInit) => Response.json({
    token_type: "Bearer", access_token: await sign(), refresh_token: randomUUID(), scope: "mcp",
  }));
  const oauth = new WebMcpAuthorization(config, verifier, request);
  const flow = new WebMcpDelegation(store, oauth);
  const begin = async () => new URL((await flow.begin(login, "/catalog")).authorizationUrl).searchParams.get("state")!;
  return { store, verifier, oauth, query, request, flow, begin };
}

describe("management MCP authorization", () => {
  it("returns each SSO tab to its own allowed console path without changing the OAuth callback", async () => {
    const jwt = await sign({ aud: web.clientId, client_id: web.clientId, scope: "openid profile email", service_access_version: 3 });
    const jwk = await exportJWK(keys.publicKey);
    const challenges = new Map<string, string>();
    vi.stubGlobal("fetch", async (endpoint: string | URL, init: RequestInit) => {
      if (String(endpoint) === web.jwksUri) return Response.json({ keys: [jwk] });
      const body = init.body as URLSearchParams;
      expect(body.get("redirect_uri")).toBe(web.redirectUri);
      expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url"))
        .toBe(challenges.get(body.get("code")!));
      return Response.json({ access_token: jwt });
    });
    const entries = new Map<string, string>();
    const redis = {
      set: async (key: string, value: string) => entries.set(key, value),
      getDel: async (key: string) => {
        const value = entries.get(key);
        entries.delete(key);
        return value;
      },
      sAdd: vi.fn(), expire: vi.fn(),
    };
    const app = Fastify();
    registerManagementRoutes(app, new OAuthSessionStore(redis as never, web),
      { ensureLocalUser: vi.fn() } as never, {} as never, () => []);
    const begin = async (target: string) => {
      const start = await app.inject("/api/v1/auth/login?next=" + encodeURIComponent(target));
      const auth = new URL(start.headers.location as string);
      expect(auth.searchParams.get("redirect_uri")).toBe(web.redirectUri);
      expect(auth.searchParams.has("next")).toBe(false);
      const code = randomUUID();
      challenges.set(code, auth.searchParams.get("code_challenge")!);
      return "/api/v1/auth/sso-callback?code=" + code + "&state=" + auth.searchParams.get("state");
    };
    try {
      const first = await begin("/catalog?server=context7&extra=omit");
      const second = await begin("/roles?role=developer");
      expect((await app.inject(second)).headers.location).toBe("/roles?role=developer");
      expect((await app.inject(first)).headers.location).toBe("/catalog?server=context7");
      expect((await app.inject(first)).statusCode).toBe(401);
      expect((await app.inject(await begin("//foreign.example/servers"))).headers.location).toBe("/");
    } finally {
      await app.close();
    }
  });

  it("does not persist or return SSO access or refresh tokens, even after a real JWT verification", async () => {
    const access = await sign({ aud: web.clientId, client_id: web.clientId, scope: "openid profile email", service_access_version: 3 });
    const jwk = await exportJWK(keys.publicKey);
    vi.stubGlobal("fetch", vi.fn(async (endpoint: string | URL) => {
      if (String(endpoint) === web.jwksUri) return Response.json({ keys: [jwk] });
      expect(String(endpoint)).toBe(web.tokenEndpoint);
      return Response.json({ access_token: access, refresh_token: "private-refresh" });
    }));
    const redis = { set: vi.fn(), getDel: vi.fn(async () => "verifier"), sAdd: vi.fn(), expire: vi.fn() };
    const sessions = new OAuthSessionStore(redis as never, web);
    const result = await sessions.completeLogin("code", "state");
    expect(result.principal).toEqual(login.session);
    const stored = redis.set.mock.calls[0]![1];
    expect(JSON.parse(stored)).toMatchObject(login.session);
    expect(stored).not.toContain(access);
    expect(stored).not.toMatch(/private-refresh|iamAccessToken/);
  });

  it("requires an explicit, separate client and a callback on the protected origin", () => {
    expect(webMcpConfig(web, mcp, {})).toBeUndefined();
    expect(() => webMcpConfig(web, mcp, { ...env, TOOLS_GATEWAY_WEB_MCP_CLIENT_ID: web.clientId })).toThrow();
    expect(() => webMcpConfig({ ...web, redirectUri: "https://foreign.example/a" }, mcp, env)).toThrow();
    expect(() => webMcpConfig(web, { ...mcp, requiredScope: "openid" }, env)).toThrow();
    expect(config).not.toHaveProperty("clientSecret");
  });

  it("keeps the selected profile and server on MCP return, including consent cancellation", async () => {
    const f = fixture();
    const client = randomUUID();
    const start = await f.flow.begin(login, "/tools", { client, server: "knowledge" });
    const state = new URL(start.authorizationUrl).searchParams.get("state")!;
    expect(start.authorizationUrl).not.toContain(client);
    expect(await f.flow.complete(login, state, "code")).toBe("/tools?client=" + client + "&server=knowledge");
    const catalog = await f.flow.begin(login, "/catalog", { server: "context7" });
    expect(await f.flow.complete(login, new URL(catalog.authorizationUrl).searchParams.get("state")!))
      .toBe("/catalog?server=context7&mcp=cancelled");
  });

  it("exchanges PKCE once, checks the distinct MCP access version and rechecks it at use time", async () => {
    const f = fixture();
    const url = new URL((await f.flow.begin(login, "/tasks")).authorizationUrl);
    expect(url.origin + url.pathname).toBe(web.authorizationEndpoint);
    const state = url.searchParams.get("state")!;
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ scope: "mcp", client_id: "mcp-web",
      resource: mcp.resource, redirect_uri: origin + mcpCallback, code_challenge_method: "S256" });
    expect(await f.flow.access(login, signal)).toBeUndefined();
    expect(await f.flow.complete({ ...login, id: "other" }, state, "code")).toMatch(/expired/);
    expect(await f.flow.complete(login, "foreign", "code")).toMatch(/expired/);
    expect(f.request).not.toHaveBeenCalled();
    expect(await f.flow.complete(login, state, "code")).toBe("/tasks");
    expect(await f.flow.complete(login, state, "again")).toMatch(/expired/);
    expect(f.request).toHaveBeenCalledTimes(1);
    const [endpoint, request] = f.request.mock.calls[0]!;
    expect(endpoint).toBe(web.tokenEndpoint);
    expect(request?.redirect).toBe("error");
    const body = request!.body as URLSearchParams;
    expect(body.get("resource")).toBe(mcp.resource);
    expect(body.get("client_id")).toBe("mcp-web");
    expect(body.get("redirect_uri")).toBe(origin + mcpCallback);
    expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url"))
      .toBe(url.searchParams.get("code_challenge"));
    expect(body.has("client_secret")).toBe(false);
    expect(new Headers(request!.headers).has("authorization")).toBe(false);
    expect(f.query).toHaveBeenCalledWith(expect.stringContaining("iam_user_service_access_states"),
      ["tenant", "u", "tools-gateway-service", 1]);
    expect(await f.flow.access(login, signal)).toBeTruthy();
    f.query.mockResolvedValue({ rowCount: 0 });
    expect(await f.flow.access(login, signal)).toBeUndefined();
    expect(await f.flow.connected(login)).toBe(false);
  });

  it.each([
    { sub: "another" }, { tenant_id: "another" }, { client_id: "web" }, { client_id: undefined },
    { iss: "https://other" }, { aud: "web" }, { aud: [mcp.resource, "extra"] }, { scope: "openid" },
    { scope: "mcp profile" }, { exp: undefined }, { exp: 1 }, { cnf: { jkt: "x" } }, { user_version: 6 },
    { service_access_version: 3 }, { service_access_version: undefined },
  ])("rejects a mismatched grant %j without replacing the web identity", async claims => {
    const f = fixture();
    f.request.mockResolvedValueOnce(Response.json({ token_type: "bearer", access_token: await sign(claims) }));
    expect(await f.flow.complete(login, await f.begin(), "code")).toBe("/catalog?mcp=failed");
    expect(await f.flow.connected(login)).toBe(false);
    expect(await f.flow.access(login, signal)).toBeUndefined();
  });

  it("consumes a denial, fences older attempts and never stores a malformed or rejected response", async () => {
    const f = fixture();
    const first = await f.begin(), second = await f.begin();
    expect(await f.flow.complete(login, first, "stale")).toMatch(/expired/);
    expect(await f.flow.complete(login, second)).toBe("/catalog?mcp=cancelled");
    expect(await f.flow.complete(login, second, "replay")).toMatch(/expired/);
    expect(f.request).not.toHaveBeenCalled();
    for (const response of [Response.json({ token_type: "dpop", access_token: await sign() }),
      new Response("x".repeat(40_000)), Response.json({ error: "do not disclose" }, { status: 400 })]) {
      f.request.mockResolvedValueOnce(response);
      expect(await f.flow.complete(login, await f.begin(), "code")).toBe("/catalog?mcp=failed");
      expect(await f.flow.access(login, signal)).toBeUndefined();
    }
  });

  it("caps token endpoint work across sessions and releases every slot", async () => {
    const f = fixture();
    const users = Array.from({ length: 5 }, () => ({ ...login, id: randomUUID() }));
    let complete!: () => void;
    const wait = new Promise<void>(resolve => { complete = resolve; });
    f.request.mockImplementation(async () => { await wait; return Response.json({}, { status: 400 }); });
    const attempts = await Promise.all(users.map(async user => {
      await f.store.put(user, { kind: "connected", access: "old", refresh: "one", expires: 1 }, 90);
      return () => f.flow.access(user, signal);
    }));
    const busy = attempts.slice(0, 4).map(start => start());
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(4));
    await expect(attempts[4]!()).rejects.toMatchObject({ reason: "mcp_busy" });
    complete();
    await Promise.all(busy);
    expect(await attempts[4]!()).toBeUndefined();
    expect(f.request).toHaveBeenCalledTimes(5);
  });

  it("rotates only on demand, prevents duplicate refresh, and discards a late result on disconnect", async () => {
    const f = fixture();
    await f.store.put(login, { kind: "connected", access: "old", refresh: "once", expires: 1 }, 60);
    let resume!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { resume = resolve; });
    f.request.mockReturnValueOnce(pending);
    const first = f.flow.access(login, signal);
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledOnce());
    const body = f.request.mock.calls[0]![1]!.body as URLSearchParams;
    expect(Object.fromEntries(body)).toEqual({ grant_type: "refresh_token", refresh_token: "once",
      client_id: config.clientId, resource: mcp.resource });
    await expect(f.flow.access(login, signal)).rejects.toMatchObject({ reason: "mcp_busy" });
    await f.flow.disconnect(login);
    resume(Response.json({ token_type: "Bearer", access_token: await sign(), refresh_token: "next" }));
    expect(await first).toBeUndefined();
    expect(await f.flow.connected(login)).toBe(false);
    expect(f.request).toHaveBeenCalledOnce();
  });

  it("automatically renews a near-expiry grant and never reuses an invalid refresh token", async () => {
    const f = fixture();
    const entry = { kind: "connected" as const, access: "old", refresh: "once", expires: 1 };
    await f.store.put(login, entry, 60);
    const access = await f.flow.access(login, signal);
    expect(access).toBeTruthy();
    expect(await f.flow.access(login, signal)).toBe(access);
    expect(f.request).toHaveBeenCalledOnce();
    await f.store.put(login, entry, 60);
    f.request.mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }));
    expect(await f.flow.access(login, signal)).toBeUndefined();
    expect(await f.flow.access(login, signal)).toBeUndefined();
    expect(f.request).toHaveBeenCalledTimes(2);
  });
});

describe("browser authorization boundary", () => {
  it("keeps the web cookie, ignores the legacy bearer, and only the selected probe receives the MCP grant", async () => {
    const f = fixture();
    const app = Fastify();
    const used = vi.fn();
    const legacy = { ...login.session, iamAccessToken: "legacy-secret" };
    registerCatalogRoutes(app, {
      origin, tenant: "tenant", delegation: f.flow,
      resolveSession: async id => id === "mine" ? legacy : undefined, userId: async () => "local-user",
      catalog: { list: async () => [], inspect: vi.fn(), save: vi.fn() },
      tasks: {
        settings: { list: vi.fn(async () => []), manageable: vi.fn(), setTasks: vi.fn() },
        history: vi.fn(), control: vi.fn(),
        async inspect(actor, _, deadline) {
          const subject = await actor.mcpToken?.(deadline);
          if (!subject) return "login";
          used(subject);
          return "ok";
        },
      },
    });
    const post = (payload: object, changes = {}) => app.inject({ method: "POST", url: "/api/v1/catalog",
      headers: { ...headers, ...changes }, payload });
    try {
      const probe = { action: "probeTasks", id: "knowledge" };
      const begin = { action: "connectMcp", destination: "/tasks" };
      expect((await post(probe)).json()).toEqual({ support: "login" });
      expect(used).not.toHaveBeenCalled();
      expect((await post(begin, { origin: "https://other.example" })).statusCode).toBe(403);
      expect((await post(begin, { "x-requested-with": "" })).statusCode).toBe(403);
      expect((await post(begin, { cookie: "" })).statusCode).toBe(401);
      expect((await post({ ...begin, destination: "//external.example" })).statusCode).toBe(400);
      expect((await post({ ...begin, selection: { server: "//external.example" } })).statusCode).toBe(400);
      const response = await post(begin);
      const state = new URL(response.json().authorizationUrl).searchParams.get("state")!;
      expect(response.body).not.toMatch(/web-secret|legacy-secret|code_verifier/);
      const callback = mcpCallback + "?code=random-code&state=" + state;
      expect((await app.inject(callback)).headers.location).toBe("/api/v1/auth/login");
      expect((await app.inject({ url: callback + "&state=" + state, headers })).headers.location).toMatch(/expired/);
      expect(f.request).not.toHaveBeenCalled();
      const result = await app.inject({ url: callback, headers });
      expect(result.statusCode).toBe(302);
      expect(result.headers.location).toBe("/tasks");
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.headers["referrer-policy"]).toBe("no-referrer");
      expect(result.headers["set-cookie"]).toBeUndefined();
      expect((await post({ action: "taskSettings" })).json()).toEqual({ mcp: "connected", servers: [] });
      expect((await post(probe)).json()).toEqual({ support: "ok" });
      expect(used).toHaveBeenCalledWith(expect.stringMatching(/^eyJ/));
      expect((await post({ action: "disconnectMcp" }, { origin: "" })).statusCode).toBe(403);
      expect((await post({ action: "disconnectMcp" })).statusCode).toBe(200);
      expect((await post(probe)).json()).toEqual({ support: "login" });
      expect((await app.inject({ url: "/tasks", headers })).statusCode).toBe(200);
    } finally { await app.close(); }
  });
});

const redisUrl = process.env.WEB_MCP_TEST_REDIS;
describe.skipIf(!redisUrl)("encrypted Redis web grants", () => {
  it("bounds TTL, consumes once across instances, rejects copied credentials and deletes on logout", async () => {
    const redis = createClient({ url: redisUrl! });
    await redis.connect();
    const master = randomUUID();
    const store = new RedisWebGrants(redis, new EnvelopeCrypto(master));
    const f = fixture(store), other = fixture(new RedisWebGrants(redis, new EnvelopeCrypto(master)));
    const sessions = new OAuthSessionStore(redis, web);
    const [key, grant] = webSessionKeys(webSessionKey(login.id));
    const foreign = { ...login, id: randomUUID() };
    const [keyB, grantB] = webSessionKeys(webSessionKey(foreign.id));
    try {
      expect(await store.put(login, { kind: "exchanging" }, 30)).toBeUndefined();
      for (const session of [key, keyB]) await redis.set(session, JSON.stringify({ ...login.session,
        expiresAt: Math.floor(Date.now() / 1000) + 120 }), { EX: 120 });
      const state = await f.begin();
      const pending = (await redis.get(grant))!;
      expect(pending).not.toContain(state);
      const outcomes = await Promise.all([f.flow, other.flow].map(service => service.complete(login, state, "code")));
      expect(outcomes.filter(o => o === "/catalog")).toHaveLength(1);
      expect(f.request.mock.calls.length + other.request.mock.calls.length).toBe(1);
      const access = await f.flow.access(login, signal);
      expect(access).toBeTruthy();
      const sealed = (await redis.get(grant))!;
      expect(sealed).not.toContain(access!);
      expect(sealed).not.toMatch(/access|refresh|tenant|subject/);
      expect(await redis.ttl(grant)).toBeGreaterThan(0);
      expect(await redis.ttl(grant)).toBeLessThanOrEqual(120);
      await redis.set(grantB, sealed, { EX: 120 });
      expect(await other.flow.access(foreign, signal)).toBeUndefined();
      expect(await redis.exists(grantB)).toBe(0);
      await sessions.revoke(login.id);
      expect(await redis.exists([key, grant])).toBe(0);
      expect(await store.put(login, { kind: "exchanging" }, 30, sealed)).toBeUndefined();
    } finally { await redis.del([key, grant, keyB, grantB]); await redis.close(); }
  });
});
