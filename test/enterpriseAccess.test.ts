import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { parseGatewayConfig } from "../src/config/upstreamConfig.js";
import { registerGatewayResourceRoutes } from "../src/api/gatewayResourceRoutes.js";
import { registerMcpRoutes } from "../src/api/mcpRoutes.js";
import { loadMcpOAuthConfig } from "../src/auth/mcpOAuthVerifier.js";
import { RequestToolRegistryBuilder } from "../src/application/requestToolRegistryBuilder.js";
import { ToolRegistry } from "../src/upstream/toolRegistry.js";
import type { UpstreamConnection } from "../src/upstream/upstreamConnection.js";
import { enterpriseAccess, currentGrants } from "../src/domain/enterpriseAccess.js";
import { modernRequest } from "./mcpHttpFixture.js";

const oauthConfig = loadMcpOAuthConfig({ TOOLS_GATEWAY_TENANT_ID: "tenant", TOOLS_GATEWAY_SERVICE_ACCESS_ENFORCEMENT_ENABLED: "true" });
function configuration() {
  const organizations = ["alpha", "beta"].map(id => ({
    id, userIds: ["user-" + id], upstreams: [{ prefix: id, tools: [
      { name: "search", requires: "user" }, { name: "read", requires: "registered-device" },
      { name: "delete", requires: "user" },
    ] }],
  }));
  const upstreams = organizations.map(({ id }) => ({
    id, toolPrefix: id, networkScope: "cluster", endpoint: "http://" + id + ".tools.svc/mcp",
    transport: "streamable-http", auth: { mode: "gateway-delegation", audience: "wiki", targetTenantId: "tenant", targetOrganizationId: id },
  }));
  return { upstreams, toolPolicy: { default: "deny", allow: ["*"], deny: ["*.delete"] },
    enterprisePolicy: { schemaVersion: 1, revision: 7, externalInspection: "disabled", organizations } };
}
const principal = { userId: "user-alpha", systemRole: "USER", toolPatterns: ["*"], scopes: ["tool:*"] };
function setup(user = principal) {
  const config = parseGatewayConfig(configuration());
  const app = Fastify();
  const verify = vi.fn(async () => user);
  const log = vi.fn(), validate = vi.fn(), list = vi.fn(async () => []), exchange = vi.fn(async () => "delegated");
  const callTool = vi.fn(async () => ({ content: [{ type: "text" as const, text: "done" }] }));
  const factory = vi.fn(async ({ id, toolPrefix }: { id: string; toolPrefix: string }): Promise<UpstreamConnection> => ({
    id, toolPrefix, callTool, close: async () => {},
    listTools: async () => ["search", "read", "delete", "new"].map(name => ({ name, inputSchema: { type: "object", properties: { q: { type: "string" } } } })),
  }));
  const builder = new RequestToolRegistryBuilder(new ToolRegistry([]), { list, getDecryptedAuthValue: vi.fn() },
    factory, undefined, config.upstreams, { exchange });
  registerMcpRoutes(app, { config, oauthConfig, oauthVerifier: { verify }, requestToolRegistryBuilder: builder,
    auditLogger: { log } as never, jevGuardrail: { validate } as never });
  const request = (name?: string, suffix = "") => app.inject({ method: "POST", url: "/mcp" + suffix,
    headers: { authorization: "Bearer test-token", accept: "application/json, text/event-stream",
      "x-device-id": "not-evidence", "user-agent": "PRIVATE-UA" },
    payload: { jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list",
      params: name ? { name, arguments: { q: "PRIVATE-QUERY" } } : {} } });
  return { app, request, log, verify, list, exchange, callTool, validate };
}

describe("organization MCP restrictions", () => {
  it("preserves delegation, scope checks and audit correlation on modern requests", async () => {
    const f = setup();
    const post = (method: string, params?: Record<string, unknown>) =>
      f.app.inject({ method: "POST", url: "/mcp?delimiter=_", ...modernRequest(method, params) });
    try {
      const discovery = await post("server/discover");
      expect(discovery.statusCode).toBe(200);
      expect(discovery.json().result.supportedVersions).toContain("2026-07-28");
      expect(discovery.body).not.toMatch(/alpha|beta|test-token/);
      const denied = await post("tools/call", { name: "beta_search", arguments: {} });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().event_id).toBe(denied.headers["x-gateway-event-id"]);
      expect(f.exchange).not.toHaveBeenCalled();
      const list = await post("tools/list");
      expect(list.json().result.tools.map((t: { name: string }) => t.name)).toEqual(["alpha_search"]);
      const call = await post("tools/call", { name: "alpha_search", arguments: { q: "PRIVATE-QUERY" } });
      expect(call.json().result.content[0].text).toBe("done");
      expect(f.callTool).toHaveBeenCalledTimes(1);
      expect(f.exchange).toHaveBeenCalledTimes(2);
      expect(f.exchange).toHaveBeenCalledWith("test-token", expect.objectContaining({ targetOrganizationId: "alpha" }), expect.any(AbortSignal));
      expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ status: "SUCCESS", requestId: call.headers["x-gateway-event-id"] }));
      expect(JSON.stringify(f.log.mock.calls)).not.toMatch(/PRIVATE|test-token|beta/);
    } finally {
      await f.app.close();
    }
  });

  it("rechecks modern calls after discovery even if a prior request was authorized", async () => {
    const f = setup();
    try {
      await f.app.inject({ method: "POST", url: "/mcp", ...modernRequest("server/discover") });
      f.verify.mockResolvedValueOnce(principal).mockResolvedValueOnce({ ...principal, scopes: [] });
      const call = await f.app.inject({ method: "POST", url: "/mcp",
        ...modernRequest("tools/call", { name: "alpha.search", arguments: {} }) });
      expect(call.body).toContain("not allowed");
      expect(f.callTool).not.toHaveBeenCalled();
      expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ status: "FORBIDDEN" }));
    } finally {
      await f.app.close();
    }
  });

  it("does not dispatch a tool when the modern name header disagrees with the request", async () => {
    const f = setup();
    const call = modernRequest("tools/call", { name: "alpha.search", arguments: {} });
    try {
      const response = await f.app.inject({ method: "POST", url: "/mcp", payload: call.payload,
        headers: { ...call.headers, "mcp-name": "beta.search" } });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe(-32020);
      expect(f.callTool).not.toHaveBeenCalled();
    } finally {
      await f.app.close();
    }
  });

  it("keeps the public handshake free of customer data", async () => {
    const { app } = setup();
    const response = await app.inject({ method: "GET", url: new URL(oauthConfig.resourceMetadataUrl).pathname });
    expect(response.json().tools_gateway).toEqual({ schema_version: 1, connection_id: "tools-gateway",
      device_proof: "unsupported", authorization: "per_request" });
    expect(response.body).not.toMatch(/alpha|beta/);
    await app.close();
  });
  it("lists only the intersection and opens only the authorized delegation", async () => {
    const f = setup();
    const res = await f.request();
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("alpha.search");
    expect(res.body).not.toMatch(/beta|alpha\.(read|new|delete)/);
    expect(f.list).not.toHaveBeenCalled();
    expect(f.exchange).toHaveBeenCalledExactlyOnceWith("test-token", expect.objectContaining({ targetOrganizationId: "alpha" }), expect.any(AbortSignal));
    await f.app.close();
  });
  it.each(["alpha.read", "beta.search", "alpha.delete", "alpha.new", "gateway.smart_dispatch", "private.any"])(
    "blocks %s before any external processing even with fake device and mode flags", async name => {
      const f = setup();
      const result = await f.request(name, "?managed=false");
      expect(result.statusCode).toBe(403);
      expect(result.json()).toMatchObject({ error: name === "alpha.read" ? "device_proof_unavailable" : "permission_denied",
        event_id: result.headers["x-gateway-event-id"] });
      expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ status: "FORBIDDEN", requestId: result.json().event_id }));
      expect(JSON.stringify(f.log.mock.calls)).not.toMatch(/PRIVATE|test-token|beta|private.any/);
      for (const fn of [f.exchange, f.validate, f.callTool, f.list]) expect(fn).not.toHaveBeenCalled();
      await f.app.close();
    });
  it("rechecks the caller and grants immediately before dispatch, even with flat names", async () => {
    const f = setup();
    f.verify.mockResolvedValueOnce(principal).mockResolvedValueOnce({ ...principal, scopes: [] });
    const res = await f.request("alpha_search", "?delimiter=_");
    expect(res.body).toContain("not allowed");
    expect(f.callTool).not.toHaveBeenCalled();
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ status: "FORBIDDEN" }));
    await f.app.close();
  });
  it("sends only the approved request to the chosen upstream and records a summary", async () => {
    const f = setup();
    const res = await f.request("alpha.search");
    expect(res.body).toContain("done");
    expect(f.callTool).toHaveBeenCalledTimes(1);
    expect(f.validate).not.toHaveBeenCalled();
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ status: "SUCCESS", requestId: res.headers["x-gateway-event-id"],
      arguments: expect.objectContaining({ policyRevision: 7, organization: "alpha" }) }));
    expect(JSON.stringify(f.log.mock.calls)).not.toMatch(/PRIVATE|test-token/);
    await f.app.close();
  });
  it("keeps personal discovery but never delegates to reserved organizations", async () => {
    const f = setup({ ...principal, userId: "personal" });
    await f.request();
    expect(f.list).toHaveBeenCalledWith("personal");
    expect(f.exchange).not.toHaveBeenCalled();
    await f.app.close();
  });
  it("never derives managed access from an organization assignment alone", async () => {
    const f = setup({ ...principal, scopes: [] });
    expect((await f.request()).body).not.toContain("alpha.search");
    expect(f.exchange).not.toHaveBeenCalled();
    await f.app.close();
    const config = parseGatewayConfig(configuration());
    const access = enterpriseAccess(config, principal.userId)!;
    expect(access.catalog(currentGrants(config, principal)).map(entry => entry.state))
      .toEqual(["check_on_call", "device_proof_unavailable", "permission_denied"]);
  });
  it("never exposes issuer errors and leaves a traceable failure if delegation stops", async () => {
    const f = setup();
    f.exchange.mockRejectedValueOnce(new Error("PRIVATE"));
    const response = await f.request("alpha.search");
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("PRIVATE");
    expect(f.callTool).not.toHaveBeenCalled();
    expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ requestId: response.json().event_id,
      enterprise: expect.objectContaining({ reason: "upstream_unavailable" }) }));
    await f.app.close();
  });
  it("prevents managed accounts from minting personal keys or registering private routes", async () => {
    const app = Fastify();
    const create = vi.fn();
    registerGatewayResourceRoutes(app, {
      config: parseGatewayConfig(configuration()), authenticatedUserId: async () => principal.userId,
      apiKeys: { create, permissions: async () => ({ tools: ["*"], services: [] }) } as never,
      upstreams: { create } as never, toolCatalog: () => ["alpha.read", "beta.search"],
    });
    for (const url of ["/api/v1/keys", "/api/v1/upstreams"]) {
      expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(403);
    }
    expect(create).not.toHaveBeenCalled();
    expect((await app.inject({ method: "GET", url: "/api/v1/permissions" })).json()).toMatchObject({
      managed: true, tools: [], toolPatterns: [],
    });
    await app.close();
  });
  it("requires enforcement and a matching tenant before enabling the policy", () => {
    const config = parseGatewayConfig(configuration());
    for (const change of [{ serviceAccessEnforcementEnabled: false }, { tenantId: "elsewhere" }]) {
      expect(() => registerMcpRoutes(Fastify(), { config, oauthConfig: { ...oauthConfig, ...change },
        oauthVerifier: { verify: vi.fn() }, requestToolRegistryBuilder: { build: vi.fn() },
        auditLogger: { log: vi.fn() } as never })).toThrow();
    }
  });
  it("rejects conflicting or unsafe policy configuration", () => {
    const c = configuration();
    const [a, b] = c.enterprisePolicy.organizations;
    b!.userIds = a!.userIds;
    expect(() => parseGatewayConfig(c)).toThrow();
    b!.userIds = [];
    c.upstreams[0]!.auth.targetOrganizationId = "beta";
    expect(() => parseGatewayConfig(c)).toThrow();
    c.upstreams[0]!.auth.targetOrganizationId = "alpha";
    a!.upstreams[0]!.tools[0]!.name = "*";
    expect(() => parseGatewayConfig(c)).toThrow();
    expect(() => parseGatewayConfig({ ...configuration(), enterprisePolciy: {} })).toThrow();
  });
});
