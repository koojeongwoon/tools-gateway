import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Pool } from "pg";
import { generateKeyPair, SignJWT } from "jose";
import { migrations } from "../src/database/migrations.js";
import { registerManagementAccess } from "../src/api/managementAccess.js";
import { registerAccessRoutes } from "../src/api/accessRoutes.js";
import { registerManagementRoutes } from "../src/api/managementRoutes.js";
import { registerMcpRoutes } from "../src/api/mcpRoutes.js";
import { registerSecurityPlugins } from "../src/server/registerSecurityPlugins.js";
import { ApiKeyService } from "../src/api/apiKeyService.js";
import { CustomUpstreamService } from "../src/api/customUpstreamService.js";
import { EnvelopeCrypto } from "../src/crypto/envelopeCrypto.js";
import { ToolRegistry } from "../src/domain/toolRegistry.js";
import { AccessInventory } from "../src/application/accessInventory.js";
import { ClientToolAccess } from "../src/application/clientToolAccess.js";
import { RequestToolRegistryBuilder } from "../src/application/requestToolRegistryBuilder.js";
import { GatewayAccessStore } from "../src/database/gatewayAccessStore.js";
import type { GatewayConfig, UpstreamConfig } from "../src/config/upstreamConfig.js";
import type { GatewaySession, OAuthSessionStore } from "../src/auth/oauthSession.js";
import { loadMcpOAuthConfig, McpOAuthVerifier } from "../src/auth/mcpOAuthVerifier.js";
import { modernRequest } from "./mcpHttpFixture.js";
import { AuditLogger } from "../src/audit/auditLogger.js";

export const origin = "http://127.0.0.1:37622";
export function source(id: string): UpstreamConfig {
  return {
    id,
    toolPrefix: id,
    endpoint: "https://" + id + ".example.invalid/mcp",
    enabled: true,
    timeoutMs: 3000,
    auth: { mode: "provider-credential" },
    transport: "streamable-http",
    networkScope: "external",
    headers: {},
  };
}

// Real Fastify handlers, JWT verifier, SQL and MCP protocol. Only the browser login,
// issued credentials and external MCP providers are isolated test fixtures.
export async function accessFixture(connectionString: string, webOrigin = origin) {
  const schema = "access_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString });
  const pool = new Pool({ connectionString, options: "-c search_path=" + schema });
  const app = Fastify();
  const logger = new AuditLogger(pool, { flushIntervalMs: 60_000 });
  const close = async () => {
    await app.close();
    logger.stop();
    await pool.end();
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
  };
  try {
    await admin.query("CREATE SCHEMA " + schema);
    for (const m of migrations) if (m.version !== 4) await pool.query(m.sql);
    const config: GatewayConfig = {
      upstreams: [source("knowledge"), source("context7"), source("github")],
      toolPolicy: { default: "deny", allow: ["*"], deny: ["github.secret"] },
    };
    const oauthConfig = loadMcpOAuthConfig({});
    const tenant = oauthConfig.tenantId;
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const verifier = new McpOAuthVerifier(pool, oauthConfig, async () => publicKey, [
      "gateway",
      ...config.upstreams.map((u) => u.toolPrefix),
    ]);
    const session = (user: string): GatewaySession => ({
      subject: user,
      tenantId: tenant,
      userVersion: 1,
      email: user + "@example.invalid",
      name: user === "admin" ? "관리자" : "테스트 사용자",
    });
    const resolveSession = async (id: string) =>
      ["one", "two", "admin"].includes(id) ? session(id) : undefined;
    const sessions = {
      resolve: resolveSession,
      beginLogin: async () => ({ authorizationUrl: "/login" }),
      revoke: async () => {},
      getSignoutUrl: () => "/signed-out",
    } as unknown as OAuthSessionStore;
    const apiKeys = new ApiKeyService(pool, { invalidateUser: async () => {} } as never);
    const users: Record<string, string> = {};
    for (const user of ["one", "two", "admin"]) {
      const id = await apiKeys.ensureLocalUser(session(user));
      users[user] = id;
      if (user === "admin") await pool.query("UPDATE users SET system_role='ADMIN' WHERE id=$1", [id]);
      for (const u of config.upstreams)
        await pool.query("INSERT INTO user_tool_permissions (id,user_id,tool_pattern) VALUES($1,$2,$3)", [
          randomUUID(),
          id,
          u.toolPrefix + ".*",
        ]);
    }
    const invocations: string[] = [];
    const registry = new ToolRegistry([]);
    const inventory: Record<string, string[][]> = {
      knowledge: [
        ["search_wiki_knowledge", "내 위키 검색"],
        ["record_learning_review", "복습 결과 기록"],
      ],
      context7: [
        ["resolve-library-id", "라이브러리 ID 찾기"],
        ["query-docs", "공식 문서 조회"],
      ],
      github: [
        ["update_issue", "이슈 수정"],
        ["delete_branch", "브랜치 삭제"],
        ["run_workflow", "워크플로 실행"],
        ["secret", "비공개"],
      ],
    };
    for (const [id, items] of Object.entries(inventory))
      await registry.addRoute({
        id,
        toolPrefix: id,
        listTools: async () =>
          items.map(([name, title]) => ({
            name: name!,
            title: title!,
            inputSchema: { type: "object", properties: { q: { type: "string" } } },
          })),
        callTool: async (name) => {
          invocations.push(id + "." + name);
          return { content: [{ type: "text", text: "called" }] };
        },
        close: async () => {},
      });
    const store = new GatewayAccessStore(pool, tenant);
    const custom = new CustomUpstreamService(pool, new EnvelopeCrypto(randomUUID()));
    const builder = new RequestToolRegistryBuilder(
      registry,
      custom,
      async () => {
        throw new Error("offline");
      },
      async () => {},
      [],
      undefined,
      config.upstreams,
    );
    const clientAccess = new ClientToolAccess(config, store, custom, randomUUID());
    await registerSecurityPlugins(app);
    const actor = registerManagementAccess(app, {
      store,
      config,
      tenant,
      origin: webOrigin,
      service: oauthConfig.clientId,
      resolveSession,
      userId: (s) => apiKeys.ensureLocalUser(s),
      devices: false,
      jobs: false,
    });
    const accessInventory = new AccessInventory({
      config,
      registry,
      builder,
      custom,
      smartDispatch: false,
      grants: async (id) => (await apiKeys.permissions(id)) as { tools: string[] },
    });
    registerAccessRoutes(app, { store, actor, inventory: accessInventory });
    registerManagementRoutes(
      app,
      sessions,
      apiKeys,
      custom,
      () => registry.list().map((t) => t.publicName),
      config,
      actor,
    );
    registerMcpRoutes(app, {
      config,
      clientAccess,
      oauthConfig,
      oauthVerifier: verifier,
      requestToolRegistryBuilder: builder,
      auditLogger: logger,
    });
    const token = async (user: string, clientId?: unknown) =>
      new SignJWT({
        tenant_id: tenant,
        scope: "mcp",
        user_version: 1,
        email: session(user).email,
        client_id: clientId,
      })
        .setProtectedHeader({ alg: "RS256" })
        .setIssuer(oauthConfig.issuer)
        .setSubject(user)
        .setAudience(oauthConfig.resource)
        .setIssuedAt()
        .setExpirationTime("10m")
        .sign(privateKey);
    return {
      app,
      pool,
      store,
      users,
      invocations,
      close,
      token,
      logger,
      config,
      tenant,
      builder,
      accessInventory,
      apiKeys,
      resolveSession,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export function accessRequests(f: Awaited<ReturnType<typeof accessFixture>>) {
  const web = (
    person: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    payload?: object,
    from = origin,
  ) =>
    f.app.inject({
      method,
      url: "/api/v1/" + path,
      headers: { cookie: "tg_session=" + person, origin: from, "x-requested-with": "tools-gateway" },
      ...(payload && { payload }),
    });
  const mcp = async (client: unknown, name?: string, q = "first", user = "one", flat = false) => {
    const request = modernRequest(name ? "tools/call" : "tools/list", name ? { name, arguments: { q } } : {});
    return f.app.inject({
      method: "POST",
      url: flat ? "/mcp?delimiter=_" : "/mcp",
      ...request,
      headers: {
        ...request.headers,
        authorization: "Bearer " + (await f.token(user, client)),
        "x-client-id": "alpha",
        "user-agent": "alpha",
      },
    });
  };
  return { web, mcp };
}
