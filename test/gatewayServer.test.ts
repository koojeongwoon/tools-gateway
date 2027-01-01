import { Client } from "@modelcontextprotocol/client";
import {
  InMemoryTransport,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { ToolPolicy } from "../src/policy/toolPolicy.js";
import { createGatewayServer } from "../src/server/createGatewayServer.js";
import { ToolRegistry } from "../src/upstream/toolRegistry.js";
import type { UpstreamConnection } from "../src/upstream/upstreamConnection.js";
import { ScopeGuard } from "../src/auth/scopeGuard.js";

describe("MCP gateway server", () => {
  it("never logs the private journal or review note of an unsupported client", async () => {
    const log = vi.fn();
    const tools = ["commit_new_knowledge", "review_learning_knowledge_candidate"];
    const registry = new ToolRegistry([{
      id: "knowledge", toolPrefix: "knowledge", close: async () => {},
      listTools: async () => tools.map(name => ({ name, inputSchema: {
        type: "object", properties: { content: { type: "string" }, note: { type: "string" } },
      } })),
      callTool: async () => ({ isError: true, content: [{ type: "text", text: "Form required" }] }),
    }]);
    await registry.refresh();
    const server = createGatewayServer(registry, new ToolPolicy({ default: "deny", allow: ["knowledge.*"], deny: [] }),
      undefined, { log } as unknown as import("../src/audit/auditLogger.js").AuditLogger, { userId: "test" });
    const client = new Client({ name: "unsupported", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(a), client.connect(b)]);
      for (const tool of tools) {
        const result = await client.callTool({ name: "knowledge." + tool, arguments: { content: "private body", note: "private note" } });
        expect(result.isError).toBe(true);
      }
      expect(log).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/private body|private note/);
      for (const [entry] of log.mock.calls) expect(entry.arguments).toEqual({ argumentCount: 2 });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("exposes prefixed tools and forwards calls end to end", async () => {
    const callTool = vi.fn(async (): Promise<CallToolResult> => ({
      content: [{ type: "text", text: "forwarded" }],
    }));
    const tools: Tool[] = [
      {
        name: "get_file",
        description: "Read a repository file",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
      {
        name: "create_pull_request",
        inputSchema: { type: "object" },
      },
    ];
    const upstream: UpstreamConnection = {
      id: "git",
      toolPrefix: "github",
      listTools: async () => tools,
      callTool,
      close: async () => undefined,
    };
    const registry = new ToolRegistry([upstream]);
    await registry.refresh();

    const server = createGatewayServer(
      registry,
      new ToolPolicy({ default: "deny", allow: ["github.*"], deny: [] }),
      new ScopeGuard({
        userId: "user-1",
        apiKeyId: "key-1",
        systemRole: "USER",
        scopes: ["tool:github.get_file"],
        toolPatterns: ["github.get_file"],
      }),
    );
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const listed = await client.listTools();
    expect(listed.tools.map(({ name }) => name)).toEqual(["github.get_file"]);

    const result = await client.callTool({
      name: "github.get_file",
      arguments: { path: "README.md" },
    });
    expect(result.content).toEqual([{ type: "text", text: "forwarded" }]);
    expect(callTool).toHaveBeenCalledWith("get_file", { path: "README.md" }, expect.objectContaining({ signal: expect.any(AbortSignal) }));

    await client.close();
    await server.close();
  });

  it("exposes tools using underscore delimiter when requested (Antigravity compatibility)", async () => {
    const callTool = vi.fn(async (): Promise<CallToolResult> => ({
      content: [{ type: "text", text: "forwarded-via-underscore" }],
    }));
    const tools: Tool[] = [
      {
        name: "get_file",
        description: "Read a repository file",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
      {
        name: "create_pull_request",
        inputSchema: { type: "object" },
      },
    ];
    const upstream: UpstreamConnection = {
      id: "git",
      toolPrefix: "github",
      listTools: async () => tools,
      callTool,
      close: async () => undefined,
    };
    const registry = new ToolRegistry([upstream]);
    await registry.refresh();

    const server = createGatewayServer(
      registry,
      new ToolPolicy({ default: "deny", allow: ["github.*"], deny: [] }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      { delimiter: "_" },
    );
    const client = new Client({ name: "antigravity-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const listed = await client.listTools();
    expect(listed.tools.map(({ name }) => name)).toEqual([
      "github_create_pull_request",
      "github_get_file",
    ]);

    const result = await client.callTool({
      name: "github_get_file",
      arguments: { path: "README.md" },
    });
    expect(result.content).toEqual([{ type: "text", text: "forwarded-via-underscore" }]);
    expect(callTool).toHaveBeenCalledWith("get_file", { path: "README.md" }, expect.objectContaining({ signal: expect.any(AbortSignal) }));

    await client.close();
    await server.close();
  });

  it("blocks a secret-like argument before it reaches an upstream", async () => {
    const callTool = vi.fn();
    const upstream: UpstreamConnection = {
      id: "git",
      toolPrefix: "github",
      listTools: async () => [{ name: "get_file", inputSchema: { type: "object" } }],
      callTool,
      close: async () => undefined,
    };
    const registry = new ToolRegistry([upstream]);
    await registry.refresh();
    const server = createGatewayServer(
      registry,
      new ToolPolicy({ default: "deny", allow: ["github.*"], deny: [] }),
    );
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const result = await client.callTool({
      name: "github.get_file",
      arguments: { query: "p2Y9aK7qL3vX8nR4mT6cW1fH5sD0jB9uE2gI7oN" },
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("SECRET_EGRESS_BLOCKED");
    expect(callTool).not.toHaveBeenCalled();
    await client.close();
    await server.close();
  });

  it("records SUCCESS audit log when tool call succeeds", async () => {
    const callTool = vi.fn(async (): Promise<CallToolResult> => ({
      content: [{ type: "text", text: "ok" }],
    }));
    const upstream: UpstreamConnection = {
      id: "git",
      toolPrefix: "github",
      listTools: async () => [{ name: "get_file", inputSchema: { type: "object" } }],
      callTool,
      close: async () => undefined,
    };
    const registry = new ToolRegistry([upstream]);
    await registry.refresh();

    const mockPool = { query: vi.fn().mockResolvedValue({ rowCount: 1 }) };
    const { AuditLogger } = await import("../src/audit/auditLogger.js");
    const auditLogger = new AuditLogger(mockPool as any);
    const logSpy = vi.spyOn(auditLogger, "log");

    const server = createGatewayServer(
      registry,
      new ToolPolicy({ default: "deny", allow: ["github.*"], deny: [] }),
      undefined,
      auditLogger,
      {
        userId: "user-123",
        apiKeyId: "key-456",
        ipAddress: "127.0.0.1",
        userAgent: "test-agent",
      },
    );

    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({
      name: "github.get_file",
      arguments: { path: "src/main.ts" },
    });
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);

    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-123",
        apiKeyId: "key-456",
        toolName: "github.get_file",
        status: "SUCCESS",
        statusCode: 200,
        arguments: { path: "src/main.ts" },
        ipAddress: "127.0.0.1",
        userAgent: "test-agent",
      }),
    );

    const loggedEntry = logSpy.mock.calls[0]?.[0];
    expect(loggedEntry).toBeDefined();
    expect(loggedEntry?.requestBytes).toBeGreaterThan(0);
    expect(loggedEntry?.responseBytes).toBeGreaterThan(0);
    expect(loggedEntry?.inputTokens).toBeGreaterThan(0);
    expect(loggedEntry?.outputTokens).toBeGreaterThan(0);
    expect(loggedEntry?.creditsUsed).toBeGreaterThan(0);

    // Flush in-memory queue to PostgreSQL mock
    await auditLogger.flush();
    auditLogger.stop();

    expect(mockPool.query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO tool_usage_logs"),
      expect.arrayContaining(["user-123", "key-456", "github.get_file", "SUCCESS", 200]),
    );

    await client.close();
    await server.close();
  });

  it("records ERROR audit log when tool call fails in upstream", async () => {
    const upstream: UpstreamConnection = {
      id: "git",
      toolPrefix: "github",
      listTools: async () => [{ name: "error_tool", inputSchema: { type: "object" } }],
      callTool: vi.fn().mockRejectedValue(new Error("upstream failure")),
      close: async () => undefined,
    };
    const registry = new ToolRegistry([upstream]);
    await registry.refresh();

    const mockPool = { query: vi.fn().mockResolvedValue({ rowCount: 1 }) };
    const { AuditLogger } = await import("../src/audit/auditLogger.js");
    const auditLogger = new AuditLogger(mockPool as any);
    const logSpy = vi.spyOn(auditLogger, "log");

    const server = createGatewayServer(
      registry,
      new ToolPolicy({ default: "deny", allow: ["github.*"], deny: [] }),
      undefined,
      auditLogger,
      {
        userId: "user-123",
        apiKeyId: "key-456",
      },
    );

    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const callResult = await client.callTool({
      name: "github.error_tool",
      arguments: {},
    });
    expect(callResult.isError).toBe(true);

    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-123",
        apiKeyId: "key-456",
        toolName: "github.error_tool",
        status: "ERROR",
        statusCode: 500,
      }),
    );

    auditLogger.stop();
    await client.close();
    await server.close();
  });
});
