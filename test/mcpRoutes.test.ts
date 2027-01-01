import Fastify from "fastify";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { WebStandardStreamableHTTPServerTransport, type Tool } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { registerMcpRoutes } from "../src/api/mcpRoutes.js";
import { registerSecurityPlugins } from "../src/server/registerSecurityPlugins.js";
import { ToolRegistry } from "../src/upstream/toolRegistry.js";
import { modernRequest } from "./mcpHttpFixture.js";

const oauthConfig = {
  resource: "https://tools-gateway.lynply.com/mcp",
  resourceMetadataUrl: "https://tools-gateway.lynply.com/.well-known/oauth-protected-resource/mcp",
  authorizationServer: "https://auth.snappytory.com/t/tenant-a",
  issuer: "https://auth.snappytory.com/t/tenant-a",
  jwksUri: "https://auth.snappytory.com/t/tenant-a/oauth2/jwks",
  tenantId: "tenant-a",
  clientId: "tools-gateway-service",
  requiredScope: "mcp",
  serviceAccessEnforcementEnabled: false,
};

describe("MCP routes", () => {
  it("negotiates modern and legacy clients on one endpoint without opening upstreams for handshakes", async () => {
    const app = Fastify();
    const verify = vi.fn(async (token: string) => ({
      userId: token, systemRole: "USER", toolPatterns: [token + ".*"], scopes: ["tool:*"],
    }));
    const close = vi.fn(async () => {});
    const build = vi.fn(async () => {
      const registry = new ToolRegistry([]);
      for (const prefix of ["alpha", "beta"]) {
        await registry.addRoute({
          id: prefix, toolPrefix: prefix,
          listTools: async () => [{ name: "lookup", inputSchema: { type: "object" } }],
          callTool: async () => ({ content: [{ type: "text", text: prefix }] }), close: vi.fn(),
        });
      }
      return { registry, activeCustomPrefixes: [], close };
    });
    registerMcpRoutes(app, {
      config: { upstreams: [], toolPolicy: { default: "deny", allow: ["*"], deny: [] } },
      oauthConfig, oauthVerifier: { verify }, requestToolRegistryBuilder: { build },
    });
    const url = new URL("/mcp", await app.listen({ port: 0, host: "127.0.0.1" }));
    async function connect(token: string, mode: "auto" | "legacy") {
      const posts: Array<[string, number]> = [];
      const client = new Client({ name: "fixture", version: "1" }, { versionNegotiation: { mode } });
      const transport = new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: "Bearer " + token } },
        fetch: async (input, init) => {
          const req = new Request(input, init);
          const method = req.method === "POST" ? (await req.clone().json()).method : undefined;
          const res = await fetch(req);
          if (method) posts.push([method, res.status]);
          return res;
        },
      });
      try {
        await client.connect(transport);
        expect(client.getProtocolEra()).toBe(mode === "auto" ? "modern" : "legacy");
        expect(client.getServerCapabilities()?.tools?.listChanged).toBe(mode === "auto");
        const list = await client.listTools();
        expect(list.tools.map(t => t.name)).toEqual([token + ".lookup"]);
        const result = await client.callTool({ name: token + ".lookup", arguments: {} });
        expect(result.content).toMatchObject([{ type: "text", text: token }]);
        return posts;
      } finally {
        await client.close();
      }
    }
    try {
      const [modern, legacy] = await Promise.all([connect("alpha", "auto"), connect("beta", "legacy")]);
      expect(modern).toEqual([["server/discover", 200], ["tools/list", 200], ["tools/call", 200]]);
      expect(legacy).toEqual([["initialize", 200], ["notifications/initialized", 202], ["tools/list", 200], ["tools/call", 200]]);
      expect(verify).toHaveBeenCalledTimes(7);
      expect(build).toHaveBeenCalledTimes(4);
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(4));
    } finally {
      await app.close();
    }
  });

  it("authenticates discovery, rejects mismatched versions and rejects subscriptions for callers without grants", async () => {
    const app = Fastify();
    const origin = "https://client.example";
    await registerSecurityPlugins(app, { corsOrigins: [origin] });
    const build = vi.fn();
    registerMcpRoutes(app, {
      config: { upstreams: [], toolPolicy: { default: "deny", allow: [], deny: [] } },
      oauthConfig,
      oauthVerifier: { verify: async token => token === "test-token" ? {
        userId: "test", systemRole: "USER", scopes: [], toolPatterns: [],
      } : undefined },
      requestToolRegistryBuilder: { build },
    });
    try {
      const request = modernRequest("server/discover");
      const discover = (headers: Record<string, string>) => app.inject({
        method: "POST", url: "/mcp", payload: request.payload, headers: { ...request.headers, ...headers },
      });
      const denied = await discover({ authorization: "Bearer invalid" });
      expect(denied.statusCode).toBe(401);
      expect(denied.headers["www-authenticate"]).toContain(oauthConfig.resourceMetadataUrl);
      const accepted = await discover({ origin });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.headers["access-control-allow-origin"]).toBe(origin);
      expect(accepted.headers["x-content-type-options"]).toBe("nosniff");
      for (const headers of [{ "mcp-protocol-version": "2025-11-25" }, { "mcp-method": "tools/list" }]) {
        const mismatch = await discover(headers);
        expect(mismatch.statusCode).toBe(400);
        expect(mismatch.json().error.code).toBe(-32020);
      }
      const listen = await app.inject({ method: "POST", url: "/mcp",
        ...modernRequest("subscriptions/listen", { notifications: { toolsListChanged: true } }) });
      expect(listen.headers["content-type"]).toContain("application/json");
      expect(listen.json().error).toBeDefined();
      expect(build).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("closes a modern call's registry once when the caller disconnects mid-request", async () => {
    const app = Fastify();
    let start!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const close = vi.fn(async () => release());
    const registry = new ToolRegistry([]);
    await registry.addRoute({
      id: "kb", toolPrefix: "kb",
      listTools: async () => [{ name: "lookup", inputSchema: { type: "object" } }],
      callTool: async () => {
        start();
        await released;
        return { content: [{ type: "text", text: "done" }] };
      },
      close: vi.fn(),
    });
    registerMcpRoutes(app, {
      config: { upstreams: [], toolPolicy: { default: "deny", allow: ["kb.*"], deny: [] } },
      oauthConfig,
      oauthVerifier: { verify: async () => ({
        userId: "test", systemRole: "USER", toolPatterns: ["kb.*"], scopes: ["tool:kb.*"],
      }) },
      requestToolRegistryBuilder: { build: async () => ({ registry, activeCustomPrefixes: [], close }) },
    });
    const endpoint = await app.listen({ port: 0, host: "127.0.0.1" });
    const controller = new AbortController();
    try {
      const req = modernRequest("tools/call", { name: "kb.lookup", arguments: {} });
      const response = fetch(endpoint + "/mcp", {
        method: "POST", headers: { ...req.headers, "content-type": "application/json" },
        body: JSON.stringify(req.payload), signal: controller.signal,
      });
      await Promise.race([started, response.then(res => { throw new Error("Early HTTP " + res.status); })]);
      controller.abort();
      await expect(response).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    } finally {
      release();
      controller.abort();
      await app.close();
    }
    expect(close).toHaveBeenCalledTimes(1);
  });

  async function listWithSchema(inputSchema: Tool["inputSchema"], modern = false) {
    const app = Fastify();
    const registry = new ToolRegistry([]);
    await registry.addRoute({
      id: "kb", toolPrefix: "kb",
      listTools: async () => [{ name: "lookup", inputSchema }],
      callTool: vi.fn(), close: vi.fn(),
    });
    const close = vi.fn(async () => {});
    registerMcpRoutes(app, {
      config: { upstreams: [], toolPolicy: { default: "deny", allow: ["kb.*"], deny: [] } },
      oauthConfig,
      oauthVerifier: { verify: async () => ({
        userId: "test", systemRole: "USER", toolPatterns: ["kb.*"], scopes: ["tool:kb.*"],
      }) },
      requestToolRegistryBuilder: { build: async () => ({ registry, activeCustomPrefixes: [], close }) },
    });
    try {
      const response = await app.inject({
        method: "POST", url: "/mcp",
        ...(modern ? modernRequest("tools/list") : {
          headers: { authorization: "Bearer fixture", accept: "application/json, text/event-stream" },
          payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        }),
      });
      await new Promise<void>(resolve => setImmediate(resolve));
      return { response, close };
    } finally {
      await app.close();
    }
  }

  it.each([false, true])("closes the registry on server setup failure (modern = %s)", async modern => {
    const { response, close } = await listWithSchema({
      type: "object", $id: "https://fixture.invalid/in", $ref: "#/$defs/missing",
    }, modern);
    expect(response.statusCode).toBe(500);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes the request registry and transport exactly once on a successful response", async () => {
    const transportClose = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "close");
    try {
      const { response, close } = await listWithSchema({ type: "object" });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain("kb.lookup");
      expect(close).toHaveBeenCalledTimes(1);
      expect(transportClose).toHaveBeenCalledTimes(1);
    } finally {
      transportClose.mockRestore();
    }
  });

  it("rejects an unauthenticated MCP request before building a tool registry", async () => {
    const app = Fastify();
    const build = vi.fn();
    registerMcpRoutes(app, {
      config: { upstreams: [], toolPolicy: { default: "deny", allow: [], deny: [] } },
      oauthConfig,
      oauthVerifier: { verify: vi.fn().mockResolvedValue(undefined) },
      requestToolRegistryBuilder: { build } as never,
    });

    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { authorization: "Bearer tg_live_invalid" },
    });

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe(
      'Bearer resource_metadata="https://tools-gateway.lynply.com/.well-known/oauth-protected-resource/mcp", scope="mcp"',
    );
    expect(build).not.toHaveBeenCalled();
    await app.close();
  });

  it("rejects unsupported MCP methods", async () => {
    const app = Fastify();
    registerMcpRoutes(app, {
      config: { upstreams: [], toolPolicy: { default: "deny", allow: [], deny: [] } },
      oauthConfig,
      oauthVerifier: { verify: vi.fn() },
      requestToolRegistryBuilder: { build: vi.fn() } as never,
    });

    const response = await app.inject({ method: "GET", url: "/mcp" });

    expect(response.statusCode).toBe(405);
    await app.close();
  });

  it("publishes OAuth protected resource metadata", async () => {
    const app = Fastify();
    registerMcpRoutes(app, {
      config: { upstreams: [], toolPolicy: { default: "deny", allow: [], deny: [] } },
      oauthConfig,
      oauthVerifier: { verify: vi.fn() },
      requestToolRegistryBuilder: { build: vi.fn() } as never,
    });

    const response = await app.inject({
      method: "GET",
      url: "/.well-known/oauth-protected-resource/mcp",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      resource: oauthConfig.resource,
      authorization_servers: [oauthConfig.authorizationServer],
      scopes_supported: ["mcp"],
      bearer_methods_supported: ["header"],
    });
    await app.close();
  });
});
