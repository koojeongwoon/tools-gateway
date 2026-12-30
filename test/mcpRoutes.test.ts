import Fastify from "fastify";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { Tool } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { registerMcpRoutes } from "../src/api/mcpRoutes.js";
import { ToolRegistry } from "../src/upstream/toolRegistry.js";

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
  async function listWithSchema(inputSchema: Tool["inputSchema"]) {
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
        headers: { authorization: "Bearer fixture", accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });
      await new Promise<void>(resolve => setImmediate(resolve));
      return { response, close };
    } finally {
      await app.close();
    }
  }

  it("closes the request registry when a named schema fails during server setup", async () => {
    const { response, close } = await listWithSchema({
      type: "object", $id: "https://fixture.invalid/in", $ref: "#/$defs/missing",
    });
    expect(response.statusCode).toBe(500);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes the request registry and transport exactly once on a successful response", async () => {
    const transportClose = vi.spyOn(NodeStreamableHTTPServerTransport.prototype, "close");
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
