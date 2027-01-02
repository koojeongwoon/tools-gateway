import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerManagementAccess, resolveActor } from "../src/api/managementAccess.js";
import { ClientToolAccess } from "../src/application/clientToolAccess.js";
import { RequestToolRegistryBuilder, customConfig } from "../src/application/requestToolRegistryBuilder.js";
import { parseGatewayConfig } from "../src/config/upstreamConfig.js";
import { catalogServer } from "../src/domain/catalogPublication.js";
import { executionMode, type Profile } from "../src/domain/clientPolicy.js";
import { can, maximum, menus, normalize, type Grants, type Role } from "../src/domain/gatewayPermissions.js";
import { ToolRegistry } from "../src/domain/toolRegistry.js";

const origin = "https://gateway.example.invalid";
const headers = { origin, cookie: "tg_session=login", "x-requested-with": "tools-gateway" };
const config = parseGatewayConfig({
  upstreams: [
    {
      id: "wiki",
      toolPrefix: "wiki",
      networkScope: "cluster",
      endpoint: "http://wiki.test.svc/mcp",
      transport: "streamable-http",
      auth: {
        mode: "gateway-delegation",
        audience: "knowledge",
        targetTenantId: "tenant",
        targetOrganizationId: "org",
      },
    },
  ],
  toolPolicy: { default: "deny", allow: ["wiki.*"] },
  enterprisePolicy: {
    schemaVersion: 1,
    revision: 3,
    externalInspection: "disabled",
    organizations: [
      {
        id: "org",
        userIds: ["employee"],
        upstreams: [
          {
            prefix: "wiki",
            tools: [
              { name: "search", requires: "user" },
              { name: "read", requires: "registered-device" },
            ],
          },
        ],
      },
    ],
  },
});
const proof = {
  tenant_id: "tenant",
  organization_id: "org",
  subject: "sub",
  client_id: "gateway",
  role: "ORG_ADMIN" as const,
  authorized: true as const,
  user_version: "4",
  service_access_version: "6",
  checked_at: 1,
};
function options() {
  return {
    config,
    origin,
    tenant: "tenant",
    service: "gateway",
    devices: false,
    jobs: false,
    resolveSession: async (id: string) =>
      id !== "login"
        ? undefined
        : {
            subject: "sub",
            tenantId: "tenant",
            email: "owner@example.invalid",
            userVersion: 4,
            serviceAccessVersion: 6,
          },
    userId: async () => "employee",
    store: {
      identity: async () => "ADMIN",
      role: async (role: Role) => ({ role, grants: maximum[role], revision: null }),
    },
    authority: { authority: async () => proof },
  };
}
describe("management permissions", () => {
  it("requires read, applies role ceilings and keeps administrator recovery available", () => {
    expect(normalize("personal", "keys", "CD")).toBe("");
    expect(normalize("personal", "keys", "CRUD")).toBe("CRD");
    expect(normalize("manager", "roles", "RU")).toBe("");
    expect(normalize("admin", "roles", "")).toBe("RU");
    expect(can({ tools: "U" }, "tools", "U")).toBe(false);
  });

  it("binds organization administration to current IAM proof, ignoring unrelated system roles", async () => {
    const actor = await resolveActor(options(), headers.cookie);
    expect(actor.scope).toBe("organization:org");
    expect(actor.context.role).toBe("manager");
    expect(actor.context.grants).not.toHaveProperty("roles");
    expect(actor.context.grants).not.toHaveProperty("jobs");
    const changing = options();
    const active = await resolveActor(changing, headers.cookie);
    changing.authority.authority = async () => ({ ...proof, service_access_version: "7" });
    await expect(active.recheck("tools", "U")).rejects.toMatchObject({ status: 403 });
    for (const patch of [
      { user_version: "5" },
      { service_access_version: "7" },
      { tenant_id: "other" },
      { organization_id: "other" },
      { subject: "other" },
      { client_id: "other" },
    ]) {
      const fallback = await resolveActor(
        { ...options(), authority: { authority: async () => ({ ...proof, ...patch }) } },
        headers.cookie,
      );
      expect(fallback.context.role).toBe("member");
      expect(can(fallback.context.grants, "tools", "U")).toBe(false);
    }
    const offline = await resolveActor(
      {
        ...options(),
        authority: {
          authority: async () => {
            throw new Error();
          },
        },
      },
      headers.cookie,
    );
    expect(offline.context.role).toBe("member");
    await expect(resolveActor(options(), "tg_session=login; tg_session=login")).rejects.toMatchObject({
      status: 401,
    });
  });

  it("enforces the matching read grant on every console GET and HEAD, including optional device pages", async () => {
    const app = Fastify();
    const opts = options();
    let grants: Grants = {};
    registerManagementAccess(app, {
      ...opts, devices: true, jobs: true,
      userId: async () => "individual",
      store: { ...opts.store, role: async (role) => ({ role, grants, revision: null }) },
    });
    for (const menu of menus) app.get("/" + menu, async () => "authorized");
    try {
      for (const menu of menus) {
        const url = "/" + menu;
        grants = { ...maximum.admin };
        delete grants[menu];
        for (const method of ["GET", "HEAD"] as const)
          expect((await app.inject({ method, url, headers })).statusCode, url).toBe(403);
        const browser = await app.inject({ url, headers: { ...headers, accept: "text/html" } });
        expect(browser.statusCode).toBe(403);
        expect(browser.body).toContain('id="gateway"');
        expect(browser.headers["cache-control"]).toBe("no-store");
        grants = { [menu]: "R" };
        expect((await app.inject({ url, headers })).body, url).toBe("authorized");
        expect((await app.inject({ method: "HEAD", url, headers })).statusCode).toBe(200);
      }
    } finally {
      await app.close();
    }
  });

  it("checks each catalog action and direct page against live permissions, including HEAD and unknown actions", async () => {
    const app = Fastify();
    const opts = options();
    let grants: Grants = { tasks: "R", tools: "R" };
    registerManagementAccess(app, {
      ...opts,
      userId: async () => "individual",
      store: { ...opts.store, role: async (role) => ({ role, grants, revision: null }) },
    });
    app.post("/api/v1/catalog", async () => ({}));
    app.get("/catalog", async () => ({}));
    app.get("/tasks", async () => ({}));
    app.get("/api/v1/access/unknown", async () => ({}));
    const call = async (action: string, destination?: string) =>
      (await app.inject({ url: "/api/v1/catalog", method: "POST", headers, payload: { action, destination } }))
        .statusCode;
    try {
      expect(await call("connectMcp", "/")).toBe(200);
      expect(await call("connectMcp", "/tools")).toBe(200);
      expect(await call("taskSettings")).toBe(200);
      expect(await call("saveTasks")).toBe(403);
      expect(await call("taskControl")).toBe(403);
      expect(await call("servers")).toBe(403);
      expect(await call("constructor")).toBe(403);
      expect((await app.inject({ url: "/catalog", headers, method: "HEAD" })).statusCode).toBe(403);
      expect((await app.inject({ url: "/tasks", headers })).statusCode).toBe(200);
      expect((await app.inject({ url: "/api/v1/access/unknown", headers })).statusCode).toBe(403);
      grants = { catalog: "R", elicitation: "RU" };
      expect(await call("connectMcp", "/")).toBe(403);
      expect(await call("connectMcp", "/tools")).toBe(403);
      expect(await call("taskSettings")).toBe(403);
      expect(await call("publish")).toBe(403);
      expect(await call("servers")).toBe(200);
      expect(await call("saveInput")).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe("verified client grants", () => {
  const principal = {
    userId: "owner",
    oauthClientId: "client",
    systemRole: "USER",
    scopes: ["tool:*"],
    toolPatterns: ["*"],
  };
  const personal = {
    id: "personal",
    isEnabled: true,
    endpointUrl: "https://example.invalid/mcp",
    toolPrefix: "docs",
    updatedAt: "1",
  };
  it("drops a grant when a personal server changes identity, even if the prefix is reused", async () => {
    const custom = { list: vi.fn(async () => [personal]) };
    const candidate: Profile = {
      id: randomUUID(),
      name: "Client",
      clientId: "client",
      rules: [
        {
          tool: "docs.list",
          mode: "allow",
          signature: catalogServer(customConfig(personal), true, personal.updatedAt).signature,
        },
      ],
    };
    const store = {
      forClient: vi.fn(async () => ({ revision: randomUUID(), candidate })),
      observe: vi.fn(),
      attempt: vi.fn(),
    };
    const access = new ClientToolAccess(config, store, custom, "test");
    expect(executionMode(await access.bind(principal), "docs.list")).toBe("allow");
    custom.list.mockResolvedValueOnce([{ ...personal, updatedAt: "2" }]);
    expect(executionMode(await access.bind(principal), "docs.list")).toBe("deny");
    expect(store.forClient).toHaveBeenCalledWith("user:owner", "client");
    store.forClient.mockRejectedValueOnce(new Error("unavailable"));
    await expect(access.bind(principal)).rejects.toThrow("unavailable");
  });

  it("does not connect, decrypt or exchange a token for a blocked source", async () => {
    const exchange = vi.fn();
    const custom = { list: vi.fn(async () => [personal]), getDecryptedAuthValue: vi.fn() };
    const connect = vi.fn();
    const builder = new RequestToolRegistryBuilder(
      new ToolRegistry([]),
      custom,
      connect,
      async () => {},
      config.upstreams,
      { exchange },
    );
    const clientPolicy = { scope: "user:owner", revision: randomUUID(), rules: new Map() };
    const user = { ...principal, clientPolicy };
    await builder.build(user, { warn: vi.fn(), error: vi.fn() }, "token", undefined, { list: true });
    expect(custom.list).not.toHaveBeenCalled();
    clientPolicy.rules.set("unrelated.search", { mode: "allow" });
    await builder.build(user, { warn: vi.fn(), error: vi.fn() }, "token", undefined, { list: true });
    expect(custom.getDecryptedAuthValue).not.toHaveBeenCalled();
    expect(exchange).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });
});
