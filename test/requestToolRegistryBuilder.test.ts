import { describe, expect, it, vi } from "vitest";
import type { CustomMcpUpstream } from "../src/api/customUpstreamService.js";
import { RequestToolRegistryBuilder, type RequestLogger } from "../src/application/requestToolRegistryBuilder.js";
import { ToolRegistry } from "../src/upstream/toolRegistry.js";
import type { UpstreamConnection } from "../src/upstream/upstreamConnection.js";

const principal = {
  userId: "user-1",
  apiKeyId: "key-1",
  systemRole: "USER",
  scopes: ["tool:github.*"],
  toolPatterns: ["github.*"],
};

const logger: RequestLogger = { warn: vi.fn(), error: vi.fn() };

function customUpstream(overrides: Partial<CustomMcpUpstream> = {}): CustomMcpUpstream {
  return {
    id: "custom-1",
    userId: "user-1",
    toolPrefix: "github",
    endpointUrl: "https://mcp.example.com/mcp",
    transport: "streamable-http",
    authMode: "provider-credential",
    authType: "bearer",
    authHeaderName: "Authorization",
    isEnabled: true,
    createdAt: "2026-09-10T00:00:00Z",
    updatedAt: "2026-09-10T00:00:00Z",
    ...overrides,
  };
}

function emptyRegistry(): ToolRegistry {
  return new ToolRegistry([]);
}

describe("RequestToolRegistryBuilder", () => {
  it("connects a gateway-delegated upstream with a request-scoped IAM token", async () => {
    const connection: UpstreamConnection = {
      id: "knowledge",
      toolPrefix: "knowledge",
      listTools: vi.fn().mockResolvedValue([{ name: "search", inputSchema: { type: "object" } }]),
      callTool: vi.fn(),
      close: vi.fn(),
    };
    const factory = vi.fn().mockResolvedValue(connection);
    const exchange = vi.fn().mockResolvedValue("knowledge-jwt");
    const delegated = {
      id: "knowledge",
      toolPrefix: "knowledge",
      networkScope: "cluster" as const,
      endpoint: "http://knowledge.llm-wiki.svc.cluster.local/mcp",
      transport: "streamable-http" as const,
      enabled: true,
      timeoutMs: 30000,
      auth: {
        mode: "gateway-delegation" as const,
        audience: "knowledge-service",
        targetTenantId: "tenant-1",
        targetOrganizationId: "org-1",
      },
      headers: {},
    };
    const builder = new RequestToolRegistryBuilder(
      emptyRegistry(), undefined, factory, async () => undefined, [delegated], { exchange },
    );

    const result = await builder.build(principal, logger, "gateway-user-jwt");

    expect(exchange).toHaveBeenCalledWith("gateway-user-jwt", delegated.auth, undefined);
    expect(factory).toHaveBeenCalledWith(delegated, { Authorization: "Bearer knowledge-jwt" }, expect.objectContaining({ principal }));
    expect(result.registry.list().map((tool) => tool.publicName)).toEqual(["knowledge.search"]);
    await result.close();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("closes earlier delegated connections when a later connection fails", async () => {
    const firstConnection: UpstreamConnection = {
      id: "knowledge",
      toolPrefix: "knowledge",
      listTools: vi.fn().mockResolvedValue([{ name: "search", inputSchema: { type: "object" } }]),
      callTool: vi.fn(),
      close: vi.fn(),
    };
    const delegated = ["knowledge", "calendar"].map((id) => ({
      id,
      toolPrefix: id,
      networkScope: "cluster" as const,
      endpoint: `http://${id}.default.svc.cluster.local/mcp`,
      transport: "streamable-http" as const,
      enabled: true,
      timeoutMs: 30000,
      auth: {
        mode: "gateway-delegation" as const,
        audience: `${id}-service`,
        targetTenantId: "tenant-1",
      },
      headers: {},
    }));
    const factory = vi.fn()
      .mockResolvedValueOnce(firstConnection)
      .mockRejectedValueOnce(new Error("calendar unavailable"));
    const builder = new RequestToolRegistryBuilder(
      emptyRegistry(), undefined, factory, async () => undefined, delegated,
      { exchange: vi.fn().mockResolvedValue("delegated-jwt") },
    );

    await expect(builder.build(principal, logger, "gateway-user-jwt"))
      .rejects.toThrow("calendar unavailable");
    expect(firstConnection.close).toHaveBeenCalledOnce();
  });

  it("adds only the owner's streamable custom tools and normalizes bearer auth", async () => {
    const source = {
      list: vi.fn().mockResolvedValue([customUpstream(), customUpstream({ isEnabled: false, toolPrefix: "disabled" })]),
      getDecryptedAuthValue: vi.fn().mockResolvedValue({
        authType: "bearer",
        authHeaderName: "Authorization",
        authValue: "secret-token",
      }),
    };
    const connection: UpstreamConnection = {
      id: "custom-1",
      toolPrefix: "github",
      listTools: vi.fn().mockResolvedValue([{ name: "get_issue", inputSchema: { type: "object" } }]),
      callTool: vi.fn(),
      close: vi.fn(),
    };
    const factory = vi.fn().mockResolvedValue(connection);
    const builder = new RequestToolRegistryBuilder(emptyRegistry(), source, factory, async () => undefined);

    const result = await builder.build(principal, logger);

    expect(result.registry.list().map((tool) => tool.publicName)).toEqual(["github.get_issue"]);
    expect(result.activeCustomPrefixes).toEqual(["github"]);
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "https://mcp.example.com/mcp" }), {
      Authorization: "Bearer secret-token",
    }, expect.objectContaining({ principal }));
    await result.close();
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("does not publish a prefix when connection or route registration fails", async () => {
    const source = {
      list: vi.fn().mockResolvedValue([customUpstream()]),
      getDecryptedAuthValue: vi.fn().mockResolvedValue(undefined),
    };
    const connection: UpstreamConnection = {
      id: "custom-1",
      toolPrefix: "github",
      listTools: vi.fn().mockRejectedValue(new Error("upstream unavailable")),
      callTool: vi.fn(),
      close: vi.fn(),
    };
    const builder = new RequestToolRegistryBuilder(
      emptyRegistry(),
      source,
      vi.fn().mockResolvedValue(connection),
      async () => undefined,
    );

    const result = await builder.build(principal, logger);

    expect(result.activeCustomPrefixes).toEqual([]);
    expect(connection.close).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledOnce();
  });

  it("revalidates the endpoint before reading credentials or connecting", async () => {
    const source = {
      list: vi.fn().mockResolvedValue([customUpstream()]),
      getDecryptedAuthValue: vi.fn(),
    };
    const factory = vi.fn();
    const endpointValidator = vi.fn().mockRejectedValue(new Error("DNS now resolves privately"));
    const builder = new RequestToolRegistryBuilder(emptyRegistry(), source, factory, endpointValidator);

    const result = await builder.build(principal, logger);

    expect(result.activeCustomPrefixes).toEqual([]);
    expect(endpointValidator).toHaveBeenCalledWith("https://mcp.example.com/mcp");
    expect(source.getDecryptedAuthValue).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });

  it("waits for sibling connections after close fails and never closes twice", async () => {
    let resolve!: () => void;
    const waiting = new Promise<void>(done => { resolve = done; });
    const first = vi.fn().mockRejectedValue(new Error("Already disconnected"));
    const second = vi.fn().mockReturnValue(waiting);
    const source = {
      list: async () => [customUpstream(), customUpstream({ id: "custom-2", toolPrefix: "docs" })],
      getDecryptedAuthValue: async () => undefined,
    };
    const builder = new RequestToolRegistryBuilder(emptyRegistry(), source, async config => ({
      id: config.id, toolPrefix: config.toolPrefix, listTools: async () => [], callTool: vi.fn(),
      close: config.id === "custom-1" ? first : second,
    }), async () => undefined);
    const view = await builder.build(principal, logger);
    const closing = view.close();
    const settled = vi.fn();
    const finished = closing.catch(settled);
    await new Promise(done => setImmediate(done));
    expect(settled).not.toHaveBeenCalled();
    expect(view.close()).toBe(closing);
    resolve();
    await finished;
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ message: "Already disconnected" }));
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });
});
