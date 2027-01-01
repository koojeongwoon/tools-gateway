import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { TasksExtension, declaresTasksExtension, InMemoryTaskStore, TASKS_EXTENSION_ID } from "@modelcontextprotocol/server/ext/tasks";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { describe, expect, it, vi } from "vitest";
import { registerMcpRoutes } from "../src/api/mcpRoutes.js";
import { loadMcpOAuthConfig } from "../src/auth/mcpOAuthVerifier.js";
import { ElicitationRelay } from "../src/application/elicitation.js";
import { TaskManagement } from "../src/application/taskManagement.js";
import { RemoteCatalogProbe } from "../src/upstream/catalogProbe.js";
import { IamDelegationError } from "../src/auth/iamDelegationClient.js";
import { catalogServer } from "../src/domain/catalogPublication.js";
import { TaskRelay } from "../src/application/taskRelay.js";
import { RequestToolRegistryBuilder } from "../src/application/requestToolRegistryBuilder.js";
import type { GatewayConfig, UpstreamConfig } from "../src/config/upstreamConfig.js";
import type { TaskRecord, TaskTarget, TaskJournal } from "../src/domain/tasks.js";
import { ToolRegistry } from "../src/domain/toolRegistry.js";
import { DiscoveryCache } from "../src/upstream/discoveryCache.js";
import { requestConnections } from "../src/upstream/requestConnections.js";
import { ToolSchemas } from "../src/server/toolSchemas.js";
import type { AuditLogger } from "../src/audit/auditLogger.js";
import { modernRequest } from "./mcpHttpFixture.js";

function memoryJournal(): TaskJournal & { entries: Map<string, TaskRecord>; pending: Map<string, TaskTarget> } {
  return {
    entries: new Map(), pending: new Map(),
    async reserve(target) { const id = randomUUID(); this.pending.set(id, target); return id; },
    async commit(_owner, id, remote, progress) {
      this.entries.set(id, { ...this.pending.get(id)!, ...progress, id, remote, lease: "", created: new Date() });
      this.pending.delete(id);
    },
    async discard(_owner, id) { this.pending.delete(id); },
    async acquire(owner, id) {
      const entry = this.entries.get(id);
      return entry?.owner === owner && entry.expires > new Date() ? entry : undefined;
    },
    async release(row, state) { if (state) this.entries.set(row.id, { ...row, ...state }); },
    async history() { return []; },
    async prune() {},
  };
}

async function fixture(support = true) {
  const app = Fastify({ forceCloseConnections: true });
  const upstream = Fastify({ forceCloseConnections: true });
  const remote = new InMemoryTaskStore();
  const journal = memoryJournal();
  const state = { clientId: "desktop", allowed: true, enabled: true, form: true, ordinary: false, signature: "s", version: "v1",
    upstreamId: "", calls: 0, advertised: false, revokeOnRead: false, interrupt: "", seen: [] as string[] };
  const handler = createMcpHandler(() => {
    const ext = new TasksExtension(remote);
    const server = new McpServer({ name: "source", version: "1" }, {
      extensions: support ? [ext] : [], capabilities: { tools: {} },
    });
    server.registerTool("save", new ToolSchemas().forTool({ inputSchema: {
      type: "object", properties: { note: { type: "string" } },
    } }), async (_, ctx) => {
      state.calls++;
      state.advertised = declaresTasksExtension(ctx);
      if (state.ordinary || !state.advertised) return { content: [{ type: "text" as const, text: "regular" }] };
      const task = await ext.create(ctx);
      state.upstreamId = task.taskId;
      return task;
    });
    return server;
  });
  upstream.post("/mcp", async (req, reply) => {
    const method = String(req.headers["mcp-method"]);
    if (method.startsWith("tasks/")) {
      expect(req.headers["mcp-name"]).toBe((req.body as { params: { taskId: string } }).params.taskId);
      state.seen.push(method);
      if (state.interrupt === method) {
        state.interrupt = "";
        return req.raw.socket.destroy();
      }
      if (method === "tasks/get" && state.revokeOnRead) state.allowed = false;
    }
    return reply.send(await handler.fetch(new Request("http://localhost/mcp", {
      method: "POST", headers: req.headers as HeadersInit,
    }), { parsedBody: req.body }));
  });
  const source: UpstreamConfig = {
    id: "kb", toolPrefix: "kb", endpoint: (await upstream.listen({ host: "127.0.0.1", port: 0 })) + "/mcp",
    networkScope: "cluster", enabled: true, timeoutMs: 3000, transport: "streamable-http", headers: {},
    auth: { mode: "gateway-delegation", targetTenantId: "tenant", audience: "kb" },
  };
  const config: GatewayConfig = { upstreams: [source], toolPolicy: { default: "deny", allow: ["kb.*"], deny: [] } };
  const log = vi.fn();
  const settings = { async grant() {
    return { form: state.form, domains: [], tasks: state.enabled, signature: state.signature, version: state.version };
  } };
  const cache = new DiscoveryCache();
  const exchange = vi.fn(async (_subject: string) => "new-delegation");
  const builder = new RequestToolRegistryBuilder(new ToolRegistry([]), undefined, requestConnections(cache), undefined,
    [source], { exchange });
  const tasks = new TaskRelay(config, builder, settings, journal, { log });
  registerMcpRoutes(app, { config, tasks,
    auditLogger: { log } as unknown as AuditLogger, requestToolRegistryBuilder: builder,
    oauthConfig: loadMcpOAuthConfig({}), oauthVerifier: { verify: async userId => ({
      userId, oauthClientId: state.clientId, scopes: ["tool:*"], systemRole: "USER", toolPatterns: state.allowed ? ["kb.*"] : [],
    }) },
    elicitation: new ElicitationRelay("tenant", settings, { issue: vi.fn(), consume: vi.fn() }, { log }),
  });
  const url = new URL("/mcp", await app.listen({ host: "127.0.0.1", port: 0 }));
  const extension = new TasksClientExtension();
  const client = new Client({ name: "example", version: "1" }, { versionNegotiation: { mode: "auto" },
    extensions: [extension], capabilities: { elicitation: { form: {} } }, inputRequired: { autoFulfill: false } });
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: "Bearer a" } } }));
  async function request(method: string, params: Record<string, unknown>, owner = "a", enabled = true) {
    const req = modernRequest(method, params);
    req.headers.authorization = "Bearer " + owner;
    if (params.taskId) req.headers["mcp-name"] = String(params.taskId);
    req.payload.params._meta["io.modelcontextprotocol/clientCapabilities"] =
      enabled ? { extensions: { [TASKS_EXTENSION_ID]: {} }, elicitation: { form: {} } } : {};
    const res = await app.inject({ method: "POST", url: "/mcp", headers: req.headers, payload: req.payload });
    const data = res.body.split("\n").find(line => line.startsWith("data:"))?.slice(5) ?? res.body;
    return JSON.parse(data);
  }
  async function start() {
    const outcome = await extension.callTool({ name: "kb.save", arguments: { note: "PRIVATE NOTE" } });
    if (outcome.kind !== "task") throw new Error(JSON.stringify(outcome));
    return outcome.task.taskId;
  }
  const management = new TaskManagement(config, tasks, { list: vi.fn(), setTasks: vi.fn(),
    manageable: async () => catalogServer(source) }, new RemoteCatalogProbe({ getDecryptedAuthValue: vi.fn() },
    { exchange }), async () => ({ tools: state.allowed ? ["kb.*"] : [], customToolPatterns: [] }));
  return { client, extension, journal, state, remote, request, log, start, management, exchange,
    async close() {
      await client.close(); await app.close(); await handler.close(); await upstream.close();
      remote.close(); cache.clear();
    },
  };
}

describe("modern task delegation", () => {
  it("discovers Tasks and controls only authorized jobs with the separate web MCP grant", async () => {
    const f = await fixture();
    try {
      const signal = AbortSignal.timeout(5000);
      const actor = { userId: "a", mcpToken: vi.fn(async () => "mcp-grant") };
      const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
      const legacy = { userId: "a", token: "old-web-token" };
      expect(await f.management.inspect(legacy, "kb", signal)).toBe("login");
      expect(f.exchange).not.toHaveBeenCalled();
      f.exchange.mockRejectedValueOnce(new IamDelegationError(403));
      expect(await f.management.inspect(actor, "kb", signal)).toBe("denied");
      expect(await f.management.inspect(actor, "kb", signal)).toBe("ok");
      expect(f.state.calls).toBe(0);
      const id = await f.start();
      f.exchange.mockClear();
      actor.mcpToken.mockClear();
      await expect(f.management.control(legacy, id, "cancel", signal, log)).rejects.toMatchObject({ reason: "mcp_required" });
      await expect(f.management.control({ ...actor, userId: "b" }, id, "refresh", signal, log)).rejects.toMatchObject({ status: 404 });
      f.state.allowed = false;
      await expect(f.management.control(actor, id, "refresh", signal, log)).rejects.toMatchObject({ status: 404 });
      expect(actor.mcpToken).not.toHaveBeenCalled();
      expect(f.exchange).not.toHaveBeenCalled();
      f.state.allowed = true;
      for (const command of ["refresh", "cancel"] as const) {
        expect(await f.management.control(actor, id, command, signal, log)).toEqual({ acknowledged: true });
      }
      expect(f.exchange.mock.calls.map(call => call[0])).toEqual(["mcp-grant", "mcp-grant"]);
      expect(f.state.seen).toEqual(["tasks/get", "tasks/cancel"]);
      expect(JSON.stringify(f.log.mock.calls)).not.toContain("mcp-grant");
    } finally { await f.close(); }
  });

  it("discovers both hops, issues distinct handles and sanitizes results without retaining content", async () => {
    const f = await fixture();
    try {
      expect(f.client.getServerCapabilities()?.extensions).toHaveProperty([TASKS_EXTENSION_ID]);
      const id = await f.start();
      expect(id).not.toBe(f.state.upstreamId);
      const handle = f.remote.handle(f.state.upstreamId);
      await handle.status("42% private details");
      expect(await f.extension.get(id)).toMatchObject({ taskId: id, status: "working", statusMessage: "42%" });
      await handle.complete({ content: [{ type: "text", text: "hello private@example.org" }] });
      const result = await f.extension.get(id);
      expect(result).toMatchObject({ taskId: id, status: "completed", result: { content: [{ type: "text" }] } });
      expect(JSON.stringify(result)).not.toContain("private@example.org");
      expect(JSON.stringify([f.log.mock.calls, ...f.journal.entries.values()])).not.toMatch(/PRIVATE NOTE|example.org|private details/);
      expect(f.state.calls).toBe(1);
      expect(f.journal.pending.size).toBe(0);
    } finally { await f.close(); }
  });

  it("rechecks ownership and permissions, treats cancellation as an acknowledgement", async () => {
    const f = await fixture();
    try {
      const taskId = await f.start();
      expect(f.journal.entries.get(taskId)?.oauthClientId).toBe("desktop");
      for (const method of ["tasks/get", "tasks/cancel"]) {
        f.state.clientId = "another-client";
        expect((await f.request(method, { taskId }, "a")).error.code).toBe(-32602);
        f.state.clientId = "desktop";
        expect((await f.request(method, { taskId }, "b")).error.code).toBe(-32602);
        expect((await f.request(method, { taskId }, "a", false)).error.code).toBe(-32021);
      }
      f.state.allowed = false;
      expect((await f.request("tasks/get", { taskId })).error.code).toBe(-32602);
      f.state.allowed = true;
      f.state.signature = "changed";
      expect((await f.request("tasks/get", { taskId })).error.code).toBe(-32602);
      f.state.signature = "s";
      f.state.enabled = false;
      expect((await f.request("tasks/cancel", { taskId })).error.code).toBe(-32602);
      expect(f.state.seen).toEqual([]);
      f.state.enabled = true;
      await f.extension.cancel(taskId);
      expect(f.journal.entries.get(taskId)?.status).toBe("working");
      expect(await f.extension.get(taskId)).toMatchObject({ status: "cancelled" });
      expect(f.state.seen).toEqual(["tasks/cancel", "tasks/get"]);
    } finally { await f.close(); }
  });

  it("re-fetches and validates fresh elicitation, ignoring superseded responses and blocking forged inputs", async () => {
    const f = await fixture();
    try {
      const id = await f.start();
      const handle = f.remote.handle(f.state.upstreamId);
      const waiting = handle.requireInput({ approval: { method: "elicitation/create", params: {
        mode: "form", message: "Approve private note?", requestedSchema: { type: "object",
          properties: { confirm: { type: "boolean" } }, required: ["confirm"] },
      } } });
      void waiting.catch(() => {});
      const ask = await f.extension.get(id);
      if (ask.status !== "input_required") throw new Error("missing prompt");
      const key = Object.keys(ask.inputRequests)[0]!;
      expect(key).not.toBe("approval");
      expect(ask.inputRequests[key]?.params?.message).toBe("[kb] Approve private note?");
      const yes = { action: "accept" as const, content: { confirm: true } };
      await f.extension.update(id, { approval: yes });
      await expect(f.extension.update(id, { [key]: { action: "accept", content: { confirm: "yes" } } })).rejects.toThrow();
      expect(f.state.seen).not.toContain("tasks/update");
      f.state.version = "v2";
      await f.extension.update(id, { [key]: yes });
      expect(f.state.seen).not.toContain("tasks/update");
      const refreshed = await f.extension.get(id);
      if (refreshed.status !== "input_required") throw new Error("missing updated prompt");
      const current = Object.keys(refreshed.inputRequests)[0]!;
      expect(current).not.toBe(key);
      f.state.revokeOnRead = true;
      await expect(f.extension.update(id, { [current]: yes })).rejects.toThrow();
      expect(f.state.seen).not.toContain("tasks/update");
      f.state.revokeOnRead = false;
      f.state.allowed = true;
      await f.extension.update(id, { [current]: yes });
      expect(await waiting).toMatchObject({ approval: yes });
      await f.extension.update(id, { [current]: yes });
      expect(f.state.seen.filter(m => m === "tasks/update")).toHaveLength(1);
      expect(JSON.stringify(f.log.mock.calls)).not.toContain("private note");
    } finally { await f.close(); }
  });

  it("keeps completed tool errors distinct from protocol failures and strips upstream diagnostics", async () => {
    const f = await fixture();
    try {
      const failedCall = await f.start();
      await f.remote.handle(f.state.upstreamId).complete({ isError: true, content: [{ type: "text", text: "denied" }] });
      expect(await f.extension.get(failedCall)).toMatchObject({ status: "completed", result: { isError: true } });
      const failedTask = await f.start();
      await f.remote.handle(f.state.upstreamId).fail({ code: -32603, message: "private diagnostic" });
      expect(await f.extension.get(failedTask)).toMatchObject({ status: "failed",
        error: { code: -32603, message: "Upstream task failed" } });
      expect(JSON.stringify(f.log.mock.calls)).not.toContain("private diagnostic");
    } finally { await f.close(); }
  });

  it("bounds the actual task result stream before SDK parsing and releases the request slot", async () => {
    const f = await fixture();
    try {
      const taskId = await f.start();
      await f.remote.handle(f.state.upstreamId).complete({ content: [{ type: "text", text: "가".repeat(190_000) }] });
      const result = await f.request("tasks/get", { taskId });
      expect(result.error?.code).toBe(-32603);
      expect(JSON.stringify(result).length).toBeLessThan(1024);
      const next = await f.start();
      expect(await f.extension.get(next)).toMatchObject({ status: "working" });
    } finally { await f.close(); }
  });

  it("cancels an unregistered remote task on journal failure without replaying the original call", async () => {
    const f = await fixture();
    try {
      vi.spyOn(f.journal, "commit").mockRejectedValueOnce(new Error("database unavailable"));
      const result = await f.request("tools/call", { name: "kb.save", arguments: {} });
      expect(result.result?.isError || result.error).toBeTruthy();
      expect(f.state.seen).toEqual(["tasks/cancel"]);
      expect(f.state.calls).toBe(1);
      expect(f.journal.pending.size + f.journal.entries.size).toBe(0);
    } finally { await f.close(); }
  });

  it("recovers an interrupted status read once without replaying tools or mutations", async () => {
    const f = await fixture();
    try {
      const id = await f.start();
      f.state.interrupt = "tasks/get";
      expect(await f.extension.get(id)).toMatchObject({ status: "working" });
      f.state.interrupt = "tasks/cancel";
      await expect(f.extension.cancel(id)).rejects.toThrow();
      expect(f.state.seen).toEqual(["tasks/get", "tasks/get", "tasks/cancel"]);
      expect(f.log).toHaveBeenCalledWith(expect.objectContaining({ toolName: "gateway.tasks", status: "ERROR",
        statusCode: 503, arguments: expect.objectContaining({ action: "tasks/cancel" }) }));
      expect(f.state.calls).toBe(1);
      expect(await f.extension.get(id)).toMatchObject({ status: "working" });
    } finally { await f.close(); }
  });

  it("does not queue excess polls and reserves capacity for cancellation", async () => {
    const f = await fixture();
    let ready!: () => void;
    let release!: () => void;
    const acquired = new Promise<void>(resolve => { ready = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    try {
      const other = [];
      for (let n = 0; n < 4; n++) other.push(await f.start());
      const taskId = await f.start();
      const acquire = f.journal.acquire.bind(f.journal);
      let active = 0;
      vi.spyOn(f.journal, "acquire").mockImplementation(async (owner, id) => {
        if (++active <= 4) {
          if (active === 4) ready();
          await resume;
        }
        return acquire(owner, id);
      });
      const polls = Promise.all(other.map(id => f.request("tasks/get", { taskId: id })));
      await acquired;
      try {
        expect((await f.request("tasks/get", { taskId })).error?.code).toBe(-32603);
        expect((await f.request("tasks/cancel", { taskId })).result?.resultType).toBe("complete");
        expect(active).toBe(5);
      } finally { release(); }
      expect((await polls).every(p => p.result?.status === "working")).toBe(true);
      expect(await f.extension.get(taskId)).toMatchObject({ status: "cancelled" });
    } finally { release(); await f.close(); }
  });

  it.each([true, false])("retains immediate results and never opts in on disabled hops (upstream = %s)", async support => {
    const f = await fixture(support);
    try {
      const params = { name: "kb.save", arguments: {} };
      f.state.ordinary = true;
      expect((await f.request("tools/call", params)).result.content[0].text).toBe("regular");
      expect(f.state.advertised).toBe(support);
      f.state.ordinary = false;
      for (const enabled of [false, true]) {
        f.state.enabled = !enabled;
        expect((await f.request("tools/call", params, "a", enabled)).result.content[0].text).toBe("regular");
        expect(f.state.advertised).toBe(false);
      }
      expect(f.journal.pending.size + f.journal.entries.size).toBe(0);
      expect(f.state.calls).toBe(3);
    } finally { await f.close(); }
  });
});
