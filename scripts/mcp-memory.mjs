// Run after pnpm build with node --expose-gc scripts/mcp-memory.mjs [sessions] [--elicitation | --tasks].
// Loopback only. Both SDK peers run in the same heap as the Gateway.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TasksExtension, InMemoryTaskStore } from "@modelcontextprotocol/server/ext/tasks";
import { TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { TaskRelay } from "../dist/src/application/taskRelay.js";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { registerMcpRoutes } from "../dist/src/api/mcpRoutes.js";
import { ElicitationRelay } from "../dist/src/application/elicitation.js";
import { CatalogSubscriptions } from "../dist/src/application/catalogSubscriptions.js";
import { RequestToolRegistryBuilder } from "../dist/src/application/requestToolRegistryBuilder.js";
import { loadMcpOAuthConfig } from "../dist/src/auth/mcpOAuthVerifier.js";
import { ToolRegistry } from "../dist/src/domain/toolRegistry.js";
import { DiscoveryCache } from "../dist/src/upstream/discoveryCache.js";
import { requestConnections } from "../dist/src/upstream/requestConnections.js";

const total = Number(process.argv[2] ?? 1000);
assert(Number.isSafeInteger(total) && total >= 100);
const interactive = process.argv.includes("--elicitation");
const tasks = process.argv.includes("--tasks");
assert(!(tasks && interactive), "Choose one request mode at a time");
const tickets = new Map();
let asked = 0, answered = 0, inputProgress = 0;
const relay = new ElicitationRelay("test", {
  grant: async () => ({ version: "1", signature: "fixture", form: true, domains: [] }),
}, {
  async issue(user, key, state) {
    assert(tickets.size < 2);
    tickets.set(user + key, state);
    asked++;
  },
  async consume(user, key) {
    const state = tickets.get(user + key);
    assert(state && tickets.delete(user + key));
    answered++;
    return state;
  },
}, { log() {} });
const cache = new DiscoveryCache();
const subscriptions = new CatalogSubscriptions();
const upstream = Fastify({ forceCloseConnections: true });
const gateway = Fastify({ forceCloseConnections: true });
const listen = async app => new URL("/mcp", await app.listen({ host: "127.0.0.1", port: 0 }));
let created = 0, collected = 0, probes = 0, lists = 0, progress = 0, calls = 0, listens = 0;
const freed = new FinalizationRegistry(() => { collected++; });
const connect = requestConnections(cache);
// Keep fixture state bounded even in a very long run. No production client
// or task handle is reused between sessions. PostgreSQL is tested separately.
let remote = tasks ? new InMemoryTaskStore() : undefined;
const records = new Map();
const journal = {
  async reserve(target) {
    assert(records.size < 2);
    const id = randomUUID();
    records.set(id, { ...target, id });
    return id;
  },
  async commit(owner, id, upstreamId, state) {
    const row = records.get(id);
    assert.equal(row.owner, owner);
    Object.assign(row, state, { remote: upstreamId });
  },
  async discard(_, id) { records.delete(id); },
  async acquire(owner, id) {
    const row = records.get(id);
    assert.equal(row.owner, owner);
    return row;
  },
  async release(row, state) {
    if (state && ["completed", "cancelled"].includes(state.status)) records.delete(row.id);
  },
};
const handler = createMcpHandler(({ requestInfo }) => {
  const owner = requestInfo.headers.get("authorization").slice(7);
  const extension = tasks ? new TasksExtension(remote) : undefined;
  const server = new McpServer({ name: "fixture", version: "1" }, {
    ...(tasks && { extensions: [extension] }),
    capabilities: { tools: {} }, cacheHints: { "tools/list": { ttlMs: 10_000 } },
  });
  server.server.setRequestHandler("tools/list", () => {
    lists++;
    return { tools: Array.from({ length: 12 }, (_, i) => ({
      name: "item_" + i, title: owner + "/" + lists,
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      description: "Synthetic data for cache churn. ".repeat(20),
    })) };
  });
  server.server.setRequestHandler("tools/call", async (_, ctx) => {
    const { mcpReq } = ctx;
    if (tasks) {
      calls++;
      return extension.create(ctx);
    }
    if (interactive && !mcpReq.requestState()) {
      return { resultType: "input_required", requestState: "opaque-" + owner, inputRequests: {
        check: { method: "elicitation/create", params: { mode: "form", message: "Continue " + owner + "?",
          requestedSchema: { type: "object", properties: { confirm: { type: "boolean" } }, required: ["confirm"] } } },
      } };
    }
    if (interactive) {
      assert.equal(mcpReq.requestState(), "opaque-" + owner);
      assert(["accept", "decline", "cancel"].includes(mcpReq.inputResponses.check.action));
    }
    calls++;
    const progressToken = mcpReq._meta?.progressToken;
    if (progressToken !== undefined) {
      await mcpReq.notify({ method: "notifications/progress", params: { progressToken, progress: 1, total: 2 } });
    }
    return { content: [{ type: "text", text: "ok" }] };
  });
  return server;
});
upstream.post("/mcp", async (req, reply) => {
  if (req.body.method === "server/discover") probes++;
  const request = new Request("http://127.0.0.1/mcp", { method: "POST", headers: req.headers });
  return reply.send(await handler.fetch(request, { parsedBody: req.body }));
});

const source = {
  id: "fixture", toolPrefix: "fixture", networkScope: "cluster", transport: "streamable-http",
  endpoint: (await listen(upstream)).href, enabled: true, headers: {}, timeoutMs: 10_000,
  auth: { mode: "gateway-delegation", audience: "peer", targetTenantId: "test" },
};
const builder = new RequestToolRegistryBuilder(new ToolRegistry([]), undefined, async (...args) => {
  const connection = await connect(...args);
  created++;
  freed.register(connection, 0);
  return connection;
}, undefined, [source], { exchange: async owner => owner });
const config = { upstreams: [source], toolPolicy: { default: "deny", allow: ["fixture.*"], deny: [] } };
registerMcpRoutes(gateway, {
  ...(tasks && { tasks: new TaskRelay(config, builder, {
    grant: async () => ({ version: "1", signature: "fixture", tasks: true, form: false, domains: [] }),
  }, journal, { log() {} }) }),
  ...(interactive && { elicitation: relay }),
  subscriptions, requestToolRegistryBuilder: builder, oauthConfig: loadMcpOAuthConfig({}),
  oauthVerifier: { verify: async userId => ({ userId, systemRole: "USER", scopes: ["tool:*"], toolPatterns: ["fixture.*"] }) },
  config,
});
const url = await listen(gateway);

async function cycle(i) {
  const owner = "owner-" + (i % 257);
  const extension = tasks ? new TasksClientExtension() : undefined;
  const client = new Client({ name: "fixture", version: "1" }, {
    versionNegotiation: { mode: !interactive && !tasks && i % 2 ? "legacy" : "auto" },
    ...(tasks && { extensions: [extension] }),
    ...(interactive && { capabilities: { elicitation: { form: {} } } }),
  });
  if (interactive) client.setRequestHandler("elicitation/create", async ({ params }) => {
    assert.equal(params.message, "[fixture] Continue " + owner + "?");
    await setImmediate();
    return i % 3 === 0 ? { action: "accept", content: { confirm: true } } : { action: i % 3 === 1 ? "decline" : "cancel" };
  });
  try {
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: "Bearer " + owner } },
    }));
    if (i % 10 === 0) {
      const lease = await client.listen({ toolsListChanged: true });
      await lease.close();
      listens++;
    }
    const { tools } = await client.listTools();
    assert.equal(tools.length, 12);
    assert(tools.every(t => t.title.startsWith(owner + "/")));
    if (tasks) {
      const outcome = await extension.callTool({ name: "fixture.item_0", arguments: { query: "hello" } });
      assert.equal(outcome.kind, "task");
      const id = outcome.task.taskId;
      assert.equal((await extension.get(id)).status, "working");
      if (i % 2) {
        await extension.cancel(id);
        assert.equal((await extension.get(id)).status, "cancelled");
      } else {
        await remote.handle(records.get(id).remote).complete({ content: [{ type: "text", text: "ok" }] });
        const done = await extension.get(id);
        assert.equal(done.status, "completed");
        assert.equal(done.result.content[0].text, "ok");
      }
      return;
    }
    const result = await client.callTool({ name: "fixture.item_0", arguments: { query: "hello" } }, {
      onprogress: event => {
        // The SDK announces each input round before dispatching the form.
        if (event.total === 2) progress++;
        else if (interactive && event.progress === 1 && event.total === undefined) inputProgress++;
        else assert.fail("Unexpected progress event");
      },
    });
    assert.equal(result.content[0]?.text, "ok");
  } finally {
    await client.close();
  }
}

async function measure(done) {
  await delay(50);
  if (global.gc) {
    for (let i = 0; i < 4; i++) { await setImmediate(); global.gc(); }
    await setImmediate();
  }
  const { heapUsed, rss, external } = process.memoryUsage();
  console.log(JSON.stringify({
    done, created, collected, calls, progress, probes, lists, listens, asked, answered, inputProgress, pending: tickets.size, active: subscriptions.size,
    ...(tasks && { pendingTasks: records.size }), cache: cache.stats, heapUsed, rss, external, forcedGC: !!global.gc,
  }));
  assert(cache.stats.bytes <= 2 * 1024 * 1024 && cache.stats.entries <= 128);
}
try {
  const interval = Math.max(100, Math.ceil(total / 10));
  for (let i = 0; i < total; i += 2) {
    await Promise.all(i + 1 < total ? [cycle(i), cycle(i + 1)] : [cycle(i)]);
    if (tasks) {
      assert.equal(records.size, 0);
      remote.close();
      remote = new InMemoryTaskStore();
    }
    if ((i + 2) % interval === 0) await measure(i + 2);
  }
  await delay(500);
  await measure(total);
  assert.equal(calls, total);
  assert.equal(asked, interactive ? total : 0);
  assert.equal(answered, asked);
  assert.equal(inputProgress, asked);
  assert.equal(tickets.size, 0);
  assert.equal(progress, tasks ? 0 : total);
  assert.equal(subscriptions.size, 0);
  assert(lists < created && probes < created);
  if (global.gc) assert(created - collected <= 4, "Unexpected retention of request connections");
} finally {
  remote?.close();
  await gateway.close();
  await handler.close();
  await upstream.close();
}
