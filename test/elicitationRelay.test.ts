import Fastify from "fastify";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer, type InputRequiredResult, type ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { registerMcpRoutes } from "../src/api/mcpRoutes.js";
import { loadMcpOAuthConfig } from "../src/auth/mcpOAuthVerifier.js";
import { ElicitationRelay, type InputSessions } from "../src/application/elicitation.js";
import { RequestToolRegistryBuilder } from "../src/application/requestToolRegistryBuilder.js";
import type { UpstreamConfig } from "../src/config/upstreamConfig.js";
import { ToolRegistry } from "../src/domain/toolRegistry.js";
import type { Continuation } from "../src/domain/elicitation.js";
import { DiscoveryCache } from "../src/upstream/discoveryCache.js";
import { requestConnections } from "../src/upstream/requestConnections.js";
import { ToolSchemas } from "../src/server/toolSchemas.js";
import type { AuditLogger } from "../src/audit/auditLogger.js";
import { modernRequest } from "./mcpHttpFixture.js";

function memorySessions(): InputSessions & { items: Map<string, Continuation> } {
  return {
    items: new Map(),
    async issue(user, key, round) { this.items.set(user + key, round); },
    async consume(user, key) {
      const value = this.items.get(user + key);
      if (!value || !this.items.delete(user + key)) throw new Error("Already used");
      return value;
    },
  };
}

async function setup() {
  const gateway = Fastify({ forceCloseConnections: true });
  const upstream = Fastify({ forceCloseConnections: true });
  const state = { clientId: "desktop", version: "1", form: true, domains: ["login.example.org"], seconds: 0, calls: 0,
    accepted: 0, ordinary: false, outage: false, repeat: false, extraGrant: false, method: "form", revoked: false, url: "https://login.example.org/authorize?ref=opaque" };
  const input = (ctx: ServerContext): InputRequiredResult | undefined => {
    state.calls++;
    if (state.ordinary) return;
    if (ctx.mcpReq.requestState() === "upstream-private") {
      const response = ctx.mcpReq.inputResponses?.verify as { action: string; content?: { confirm?: boolean } };
      if (response.action === "accept" && (state.method === "url" || response.content?.confirm)) state.accepted++;
      if (!state.repeat) return;
    }
    return { resultType: "input_required", requestState: "upstream-private", inputRequests: {
      verify: { method: "elicitation/create", params: state.method === "url"
        ? { mode: "url", url: state.url, message: "Sign in", elicitationId: "ticket" }
        : { mode: "form", message: "Save changes?", requestedSchema: {
          type: "object", properties: { confirm: { type: "boolean" } }, required: ["confirm"],
        } } },
    } };
  };
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "source", version: "1" }, {
      capabilities: { tools: {}, resources: {}, prompts: {} },
    });
    server.registerTool("save", new ToolSchemas().forTool({ inputSchema: { type: "object", properties: { x: { type: "number" } } } }), (_, ctx) => input(ctx) ?? { content: [{ type: "text", text: "done" }] });
    server.server.setRequestHandler("resources/read", ({ params }, ctx) => input(ctx) ??
      { contents: [{ uri: params.uri, text: "read" }] });
    server.server.setRequestHandler("prompts/get", (_, ctx) => input(ctx) ??
      { messages: [{ role: "user", content: { type: "text", text: "generated" } }] });
    return server;
  });
  upstream.post("/mcp", async (req, reply) => reply.send(await handler.fetch(
    new Request("http://localhost/mcp", { method: "POST", headers: req.headers as HeadersInit }),
    { parsedBody: req.body })));
  const endpoint = (await upstream.listen({ host: "127.0.0.1", port: 0 })) + "/mcp";
  const source: UpstreamConfig = {
    id: "kb", toolPrefix: "kb", endpoint, networkScope: "cluster", enabled: true, timeoutMs: 3000,
    transport: "streamable-http", auth: { mode: "gateway-delegation", targetTenantId: "tenant", audience: "kb" },
    catalog: { resources: [{ name: "abc", uri: "kb://doc/42" }], prompts: ["summary"] }, headers: {},
  };
  const sessions = memorySessions();
  const log = vi.fn();
  const relay = new ElicitationRelay("tenant", {
    grant: async () => {
      if (state.outage) throw new Error("Temporary store outage");
      return { version: state.version, signature: "sig", form: state.form, domains: state.domains };
    },
  }, sessions, { log }, () => state.seconds * 1000);
  registerMcpRoutes(gateway, {
    auditLogger: { log } as unknown as AuditLogger,
    config: { upstreams: [source], toolPolicy: { default: "deny", allow: ["kb.*"], deny: [] } },
    oauthConfig: loadMcpOAuthConfig({}), oauthVerifier: { verify: async userId => !state.revoked ? {
      userId, oauthClientId: state.clientId, scopes: ["tool:*"], systemRole: "USER", toolPatterns: state.extraGrant ? ["kb.*", "docs.*"] : ["kb.*"],
    } : undefined },
    requestToolRegistryBuilder: new RequestToolRegistryBuilder(new ToolRegistry([]), undefined,
      requestConnections(new DiscoveryCache()), undefined, [source], { exchange: async () => "delegated" }),
    elicitation: relay,
  });
  const url = new URL("/mcp", await gateway.listen({ host: "127.0.0.1", port: 0 }));
  const client = new Client({ name: "human", version: "1" }, {
    versionNegotiation: { mode: "auto" }, capabilities: { elicitation: { form: {}, url: {} } },
  });
  const received: string[] = [];
  client.setRequestHandler("elicitation/create", async req => {
    received.push(req.params.message);
    return req.params.mode === "url" ? { action: "accept" } : { action: "accept", content: { confirm: true } };
  });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: "Bearer a" } } }));
  async function post(params: Record<string, unknown> = {}, user = "a", modes: object | null = { form: {}, url: {} }) {
    const req = modernRequest("tools/call", { name: "kb.save", arguments: { x: 1 }, ...params });
    req.headers.authorization = "Bearer " + user;
    req.payload.params._meta["io.modelcontextprotocol/clientCapabilities"] = modes ? { elicitation: modes } : {};
    const res = await gateway.inject({ method: "POST", url: "/mcp", headers: req.headers, payload: req.payload });
    const data = res.body.split("\n").find(line => line.startsWith("data:"))?.slice(5) ?? res.body;
    return JSON.parse(data).result ?? {};
  }
  async function legacy() {
    const res = await gateway.inject({ method: "POST", url: "/mcp", headers: { authorization: "Bearer a",
      accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "kb.save", arguments: { x: 1 } } } });
    return res.body;
  }
  async function close() {
    await client.close();
    await gateway.close();
    await handler.close();
    await upstream.close();
  }
  return { state, client, sessions, log, post, legacy, received, close };
}

describe("MCP elicitation over HTTP", () => {
  it("relays a real client's form on all three methods, plus allowlisted URL mode", async () => {
    const f = await setup();
    try {
      expect(await f.client.callTool({ name: "kb.save", arguments: {} })).toMatchObject({ content: [{ text: "done" }] });
      expect(await f.client.readResource({ uri: "gateway://kb/abc" })).toMatchObject({ contents: [{ text: "read" }] });
      expect(await f.client.getPrompt({ name: "kb.summary" })).toMatchObject({ messages: [{ role: "user" }] });
      f.state.method = "url";
      expect(await f.client.callTool({ name: "kb.save" })).toMatchObject({ content: [{ text: "done" }] });
      expect(f.received).toEqual(["[kb] Save changes?", "[kb] Save changes?", "[kb] Save changes?",
        "[kb · login.example.org] Sign in"]);
      expect(f.state.accepted).toBe(4);
      expect(f.sessions.items.size).toBe(0);
      expect(JSON.stringify(f.log.mock.calls)).not.toMatch(/upstream-private|opaque|confirm|Save changes/);
    } finally { await f.close(); }
  });

  it("treats a resume as one authenticated use of one unchanged request", async () => {
    const f = await setup();
    try {
      const first = await f.post();
      expect(first).toMatchObject({ resultType: "input_required" });
      expect(JSON.stringify(first)).not.toContain("upstream-private");
      const params = { requestState: first.requestState, inputResponses: { verify: { action: "accept", content: { confirm: true } } } };
      f.state.clientId = "another-client";
      await f.post(params);
      expect(f.state.accepted).toBe(0);
      f.state.clientId = "desktop";
      await f.post(params, "other");
      await f.post({ ...params, arguments: { x: 2 } });
      await f.post(params, "a", { url: {} });
      expect(f.state.accepted).toBe(0);
      expect(f.state.calls).toBe(1);
      await Promise.all([f.post(params), f.post(params)]);
      expect(f.state.accepted).toBe(1);
      expect(f.state.calls).toBe(2);
    } finally { await f.close(); }
  });

  it("leaves ordinary calls alone with no support, an old client, disabled policy or an unavailable store", async () => {
    const f = await setup();
    try {
      f.state.ordinary = true;
      expect(await f.legacy()).toContain("done");
      expect((await f.post({}, "a", null)).content).toEqual([{ type: "text", text: "done" }]);
      expect((await f.post()).content).toEqual([{ type: "text", text: "done" }]);
      f.state.form = false;
      f.state.domains = [];
      expect((await f.post()).content).toEqual([{ type: "text", text: "done" }]);
      f.state.outage = true;
      expect((await f.post()).content).toEqual([{ type: "text", text: "done" }]);
      f.state.ordinary = false;
      expect(await f.legacy()).not.toMatch(/upstream-private|Save changes|input_required/);
      expect(await f.post()).toMatchObject({ resultType: "complete", isError: true });
      expect(f.received).toEqual([]);
      expect(f.sessions.items.size).toBe(0);
    } finally { await f.close(); }
  });

  it("rejects revoked or expired input, changed permissions, wrong URL and invalid answers before completion", async () => {
    const f = await setup();
    try {
      const { requestState } = await f.post();
      const reply = { requestState, inputResponses: { verify: { action: "accept", content: { confirm: true } } } };
      f.state.revoked = true;
      await f.post(reply);
      f.state.revoked = false;
      f.state.outage = true;
      await f.post(reply);
      f.state.outage = false;
      f.state.extraGrant = true;
      await f.post(reply);
      f.state.extraGrant = false;
      f.state.version = "2";
      await f.post(reply);
      f.state.version = "1";
      f.state.seconds = 300;
      await f.post(reply);
      expect(f.state.calls).toBe(1);
      const fresh = await f.post();
      await f.post({ requestState: fresh.requestState, inputResponses: { verify: { action: "accept", content: { confirm: "true" } } } });
      await f.post({ requestState: fresh.requestState, inputResponses: { verify: { action: "accept", content: { confirm: "x".repeat(16400) } } } });
      expect(f.state.calls).toBe(2);
      f.state.method = "url";
      f.state.url = "https://other.example.org/disallowed";
      expect(JSON.stringify(await f.post())).not.toMatch(/other.example|input_required|upstream-private/);
      expect(f.state.accepted).toBe(0);
      expect(f.log.mock.calls.some(([row]) => row.elicitation?.decision === "blocked")).toBe(true);
    } finally { await f.close(); }
  });

  it("propagates decline and cancel once and never prompts again after either response", async () => {
    const f = await setup();
    try {
      f.state.repeat = true;
      for (const action of ["decline", "cancel"]) {
        const { requestState } = await f.post();
        const result = await f.post({ requestState, inputResponses: { verify: { action } } });
        expect(result).toMatchObject({ resultType: "complete", isError: true });
        expect(f.log.mock.calls.some(([row]) => row.elicitation?.decision === action)).toBe(true);
      }
      expect(f.state.calls).toBe(4);
      expect(f.state.accepted).toBe(0);
      expect(f.sessions.items.size).toBe(0);
    } finally { await f.close(); }
  });

  it("bounds repeated upstream prompts by a shared deadline and a hard round count", async () => {
    const f = await setup();
    try {
      f.state.repeat = true;
      const inputResponses = { verify: { action: "accept", content: { confirm: true } } };
      let result = await f.post();
      for (let i = 1; i <= 4; i++) {
        expect(result.resultType).toBe("input_required");
        f.state.seconds += 50;
        expect([...f.sessions.items.values()][0]).toMatchObject({ round: i, expires: 300_000 });
        result = await f.post({ requestState: result.requestState, inputResponses });
      }
      expect(result).toMatchObject({ resultType: "complete", isError: true });
      expect(f.state.calls).toBe(5);
      expect(f.sessions.items.size).toBe(0);
    } finally { await f.close(); }
  });
});
