import Fastify from "fastify";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { registerMcpRoutes } from "../src/api/mcpRoutes.js";
import { loadMcpOAuthConfig } from "../src/auth/mcpOAuthVerifier.js";
import { RequestToolRegistryBuilder } from "../src/application/requestToolRegistryBuilder.js";
import { CatalogSubscriptions } from "../src/application/catalogSubscriptions.js";
import type { UpstreamConfig } from "../src/config/upstreamConfig.js";
import { DiscoveryCache } from "../src/upstream/discoveryCache.js";
import { requestConnections } from "../src/upstream/requestConnections.js";
import { ToolRegistry } from "../src/upstream/toolRegistry.js";

async function fixture() {
  const upstream = Fastify({ forceCloseConnections: true });
  const gateway = Fastify({ forceCloseConnections: true });
  const calls: string[] = [];
  const state = {
    ttl: 10_000, title: "lookup", revoked: false, hidden: "hidden", permission: "kb.*",
    legacy: false, delay: false, cancelled: 0, badResource: false, invalidOutput: false,
    prompt: "Summarize", resource: "Guide", empty: false, paged: false,
  };
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "peer", version: "1" }, {
      capabilities: { tools: {}, prompts: {}, resources: {} },
      cacheHints: { "tools/list": { ttlMs: state.ttl, cacheScope: "public" } },
    });
    server.server.setRequestHandler("tools/list", ({ params }) => params?.cursor === "next" ? {
      tools: [{ name: "second", inputSchema: { type: "object" as const } }],
    } : ({
      ...(state.paged && { nextCursor: "next" }),
      tools: state.empty ? [] : [{
        name: "lookup", title: state.title, inputSchema: { type: "object" },
        outputSchema: { type: "object", required: ["value"], properties: { value: { type: "string" } } },
        icons: [{ src: "data:image/png;base64,YWJj" }, { src: "https://untrusted.example/track" }],
        _meta: { "openai/toolInvocation/invoking": "Looking", secret: "not-public" },
      }, { name: "private", title: state.hidden, inputSchema: { type: "object" } }],
    }));
    server.server.setRequestHandler("tools/call", async (_, { mcpReq }) => {
      const progressToken = mcpReq._meta?.progressToken;
      if (progressToken !== undefined) {
        await mcpReq.notify({ method: "notifications/progress", params: {
          progressToken, progress: 1, total: 3, message: "Working alice@example.com",
        } });
      }
      if (state.delay) {
        await new Promise<void>(resolve => {
          const timeout = setTimeout(resolve, 2000);
          mcpReq.signal.addEventListener("abort", () => {
            state.cancelled++;
            clearTimeout(timeout);
            resolve();
          }, { once: true });
        });
      }
      return { content: [{ type: "text", text: "done" }], structuredContent: { value: state.invalidOutput ? 1 : "done" } };
    });
    server.server.setRequestHandler("resources/list", () => ({
      resources: [{ name: state.resource, uri: "kb://internal/doc" }, { name: "hidden", uri: "kb://internal/private" }],
    }));
    server.server.setRequestHandler("resources/read", ({ params }) => ({
      contents: [{ uri: state.badResource ? "kb://internal/private" : params.uri, text: "contact alice@example.com" }],
    }));
    server.server.setRequestHandler("prompts/list", () => ({
      prompts: [{ name: "summary", description: state.prompt, arguments: [{ name: "query", required: true }] }, { name: "hidden" }],
    }));
    server.server.setRequestHandler("prompts/get", ({ params }) => ({
      messages: [{ role: "user", content: { type: "text", text: params.name + " " + params.arguments?.query } }],
    }));
    return server;
  });
  upstream.post("/mcp", async (req, reply) => {
    const method = (req.body as { method: string }).method;
    calls.push(method);
    if (state.legacy && method === "server/discover") return reply.code(400).send({});
    const controller = new AbortController();
    reply.raw.once("close", () => { if (!reply.raw.writableFinished) controller.abort(); });
    const response = await handler.fetch(new Request("http://localhost/mcp", {
      method: "POST", headers: req.headers as HeadersInit, signal: controller.signal,
    }), { parsedBody: req.body });
    return reply.send(response);
  });
  const endpoint = await upstream.listen({ port: 0, host: "127.0.0.1" }) + "/mcp";
  const source: UpstreamConfig = {
    id: "knowledge", toolPrefix: "kb", auth: { mode: "gateway-delegation", audience: "kb", targetTenantId: "test" },
    catalog: { prompts: ["summary"], resources: [{ name: "guide", uri: "kb://internal/doc" }] },
    enabled: true, transport: "streamable-http", networkScope: "cluster", endpoint, headers: {}, timeoutMs: 3000,
  };
  const cache = new DiscoveryCache();
  const subscriptions = new CatalogSubscriptions(40, 5000, 3, 1);
  const exchange = vi.fn(async () => "delegated-" + calls.length);
  const builder = new RequestToolRegistryBuilder(new ToolRegistry([]), undefined, requestConnections(cache),
    undefined, [source], { exchange });
  const verify = vi.fn(async (userId: string) => state.revoked ? undefined : ({
    userId, systemRole: "USER", scopes: ["tool:*"], toolPatterns: [state.permission],
  }));
  registerMcpRoutes(gateway, {
    config: { upstreams: [source], toolPolicy: { default: "deny", allow: ["kb.*"], deny: ["kb.private"] } },
    oauthConfig: loadMcpOAuthConfig({}), oauthVerifier: { verify }, subscriptions, requestToolRegistryBuilder: builder,
  });
  const url = new URL("/mcp", await gateway.listen({ port: 0, host: "127.0.0.1" }));
  const clients: Client[] = [];
  async function connect(user = "a", mode: "auto" | "legacy" = "auto", suffix = "") {
    const client = new Client({ name: "consumer", version: "1" }, { versionNegotiation: { mode } });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(url + suffix), {
      requestInit: { headers: { authorization: "Bearer " + user } },
    }));
    return client;
  }
  async function close() {
    await Promise.all(clients.map(client => client.close()));
    await gateway.close();
    await handler.close();
    await upstream.close();
  }
  return { state, calls, exchange, connect, close, subscriptions, verify, cache, gateway, source };
}

describe("SDK → Gateway → SDK HTTP relay", () => {
  it("reuses a complete paginated list and partitions it by owner credentials and upstream revision", async () => {
    const f = await fixture();
    try {
      f.state.paged = true;
      const open = requestConnections(f.cache);
      const principal = { userId: "user", systemRole: "USER", scopes: ["tool:*"], toolPatterns: ["kb.*"] };
      const load = async (credential: string, updatedAt: string) => {
        const connection = await open({ ...f.source, auth: { mode: "provider-credential" } },
          { Authorization: "Bearer " + credential }, { principal, updatedAt });
        try { return (await connection.listTools()).map(tool => tool.name); }
        finally { await connection.close(); }
      };
      const all = ["lookup", "private", "second"];
      expect(await load("key-1", "1")).toEqual(all);
      expect(await load("key-1", "1")).toEqual(all);
      expect(f.calls.filter(op => op === "tools/list")).toHaveLength(2);
      expect(await load("key-2", "1")).toEqual(all);
      expect(await load("key-2", "2")).toEqual(all);
      expect(f.calls.filter(op => op === "tools/list")).toHaveLength(6);
      expect(f.calls.filter(op => op === "server/discover")).toHaveLength(3);
    } finally { await f.close(); }
  });

  it.each(["auto", "legacy"] as const)("keeps %s caller progress, metadata, caching and schemas intact", async mode => {
    const f = await fixture();
    try {
      const client = await f.connect("a", mode);
      const list = await client.listTools();
      expect(list.tools).toHaveLength(1);
      expect(list.tools[0]?.icons).toHaveLength(1);
      expect(list.tools[0]?._meta).toMatchObject({ "openai/toolInvocation/invoking": "Looking" });
      expect(JSON.stringify(list)).not.toMatch(/untrusted.example|not-public|hidden/);
      const progress = vi.fn();
      const result = await client.callTool({ name: "kb.lookup" }, { onprogress: progress });
      expect(result.structuredContent).toEqual({ value: "done" });
      expect(progress).toHaveBeenCalledWith(expect.objectContaining({ progress: 1, total: 3 }));
      expect(JSON.stringify(progress.mock.calls)).not.toContain("alice@example.com");
      expect(f.calls).toEqual(["server/discover", "tools/list", "tools/call"]);
      expect(f.exchange).toHaveBeenCalledTimes(2);
      f.state.invalidOutput = true;
      expect((await client.callTool({ name: "kb.lookup" })).isError).toBe(true);
      expect(f.calls.filter(m => m === "tools/call")).toHaveLength(2);
    } finally { await f.close(); }
  });

  it("does not share public cache hits across users or grants, honors zero TTL", async () => {
    const f = await fixture();
    try {
      const a = await f.connect();
      const b = await f.connect("b");
      await a.listTools();
      f.state.title = "second";
      expect((await b.listTools()).tools[0]?.title).toBe("second");
      f.state.permission = "kb.lookup";
      f.state.ttl = 0;
      f.state.title = "third";
      expect((await a.listTools()).tools[0]?.title).toBe("third");
      f.state.title = "fourth";
      expect((await a.listTools()).tools[0]?.title).toBe("fourth");
      expect(f.calls.filter(op => op === "server/discover")).toHaveLength(3);
      expect(f.calls.filter(op => op === "tools/list")).toHaveLength(4);
    } finally { await f.close(); }
  });

  it("remembers a legacy verdict but still initializes every legacy transport", async () => {
    const f = await fixture();
    try {
      f.state.legacy = true;
      const client = await f.connect();
      await client.listTools();
      await client.callTool({ name: "kb.lookup" });
      expect(f.calls.filter(op => op === "server/discover")).toHaveLength(1);
      expect(f.calls.filter(op => op === "initialize")).toHaveLength(2);
      expect(f.calls.filter(op => op === "tools/list")).toHaveLength(1);
    } finally { await f.close(); }
  });

  it.each(["auto", "legacy"] as const)("cancels a %s call across both HTTP hops", async mode => {
    const f = await fixture();
    try {
      f.state.delay = true;
      const client = await f.connect("a", mode);
      const controller = new AbortController();
      const result = client.callTool({ name: "kb.lookup" }, { signal: controller.signal, onprogress: () => controller.abort() });
      await expect(result).rejects.toThrow();
      await vi.waitFor(() => expect(f.state.cancelled).toBe(1));
      expect(f.calls.filter(op => op === "tools/call")).toHaveLength(1);
    } finally { await f.close(); }
  });

  it.each(["auto", "legacy"] as const)("relays %s allowlisted resources and prompts, hides raw addresses", async mode => {
    const f = await fixture();
    try {
      const client = await f.connect("a", mode, "?delimiter=_");
      expect(f.calls).toHaveLength(0);
      const resources = await client.listResources();
      expect(resources.resources).toEqual([expect.objectContaining({ name: "Guide", uri: "gateway://kb/guide" })]);
      expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
      const read = await client.readResource({ uri: "gateway://kb/guide" });
      expect(read.contents[0]?.uri).toBe("gateway://kb/guide");
      expect(JSON.stringify(read)).not.toMatch(/alice@example.com|internal/);
      expect((await client.listPrompts()).prompts.map(p => p.name)).toEqual(["kb_summary"]);
      expect((await client.getPrompt({ name: "kb_summary", arguments: { query: "test" } })).messages[0]?.content)
        .toMatchObject({ text: "summary test" });
      await expect(client.readResource({ uri: "kb://internal/doc" })).rejects.toThrow();
      await expect(client.getPrompt({ name: "kb_hidden" })).rejects.toThrow();
      expect(f.calls.filter(op => op === "resources/read")).toHaveLength(1);
      expect(f.calls.filter(op => op === "prompts/get")).toHaveLength(1);
      f.state.badResource = true;
      await expect(client.readResource({ uri: "gateway://kb/guide" })).rejects.toThrow();
    } finally { await f.close(); }
  });

  it("rechecks catalog grants and does not open unrelated sources on a denied address", async () => {
    const f = await fixture();
    try {
      const client = await f.connect();
      await expect(client.readResource({ uri: "kb://internal/private" })).rejects.toThrow();
      expect(f.exchange).not.toHaveBeenCalled();
      f.verify.mockResolvedValueOnce({ userId: "a", systemRole: "USER", scopes: ["tool:*"], toolPatterns: ["kb.*"] })
        .mockResolvedValueOnce({ userId: "a", systemRole: "USER", scopes: ["tool:*"], toolPatterns: ["kb.lookup"] });
      await expect(client.getPrompt({ name: "kb.summary" })).rejects.toThrow();
      expect(f.calls).not.toContain("prompts/get");
      expect(f.calls).not.toContain("tools/list");
      f.state.permission = "kb.resource.guide";
      const restricted = await f.connect();
      expect(restricted.getServerCapabilities()?.prompts).toBeUndefined();
      expect((await restricted.listResources()).resources).toHaveLength(1);
      expect(f.calls).not.toContain("tools/list");
    } finally { await f.close(); }
  });

  it("refreshes the actual list and releases the slot when the consumer leaves", async () => {
    const f = await fixture();
    try {
      const client = await f.connect();
      const changed = vi.fn();
      client.setNotificationHandler("notifications/tools/list_changed", changed);
      const sub = await client.listen({ toolsListChanged: true });
      await vi.waitFor(() => expect(f.calls).toContain("tools/list"));
      f.state.empty = true;
      await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
      expect((await client.listTools()).tools).toEqual([]);
      expect(f.calls.filter(method => method === "server/discover")).toHaveLength(1);
      expect(f.calls).not.toContain("resources/list");
      await sub.close();
      await vi.waitFor(() => expect(f.subscriptions.size).toBe(0));
      const count = f.exchange.mock.calls.length;
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(f.exchange).toHaveBeenCalledTimes(count);
    } finally { await f.close(); }
  });

  it("stops pending streams during Fastify shutdown", async () => {
    const f = await fixture();
    try {
      const client = await f.connect();
      const sub = await client.listen({ toolsListChanged: true });
      await f.gateway.close();
      await sub.closed;
      await vi.waitFor(() => expect(f.subscriptions.size).toBe(0));
    } finally { await f.close(); }
  });

  it("delivers scoped changes over SSE, bounds leases and stops on revocation", async () => {
    const f = await fixture();
    try {
      const client = await f.connect();
      const tools = vi.fn(), prompts = vi.fn(), resources = vi.fn();
      client.setNotificationHandler("notifications/tools/list_changed", tools);
      client.setNotificationHandler("notifications/prompts/list_changed", prompts);
      client.setNotificationHandler("notifications/resources/list_changed", resources);
      const sub = await client.listen({ toolsListChanged: true, promptsListChanged: true, resourcesListChanged: true });
      expect(sub.honoredFilter.toolsListChanged).toBe(true);
      await vi.waitFor(() => expect(f.calls).toContain("resources/list"));
      const other = await f.connect();
      await expect(other.listen({ toolsListChanged: true })).rejects.toThrow();
      f.state.hidden = "still hidden";
      await vi.waitFor(() => expect(f.calls.filter(m => m === "resources/list").length).toBeGreaterThan(1));
      expect(tools).not.toHaveBeenCalled();
      f.state.title = "Updated";
      f.state.prompt = "More";
      f.state.resource = "Updated guide";
      await vi.waitFor(() => {
        expect(tools).toHaveBeenCalledOnce();
        expect(prompts).toHaveBeenCalledOnce();
        expect(resources).toHaveBeenCalledOnce();
      });
      f.state.revoked = true;
      expect(await sub.closed).toBe("graceful");
      await vi.waitFor(() => expect(f.subscriptions.size).toBe(0));
    } finally { await f.close(); }
  });
});
