// Run after pnpm build with node --expose-gc scripts/mcp-memory.mjs [sessions].
// Loopback only. Both SDK peers run in the same heap as the Gateway.
import assert from "node:assert/strict";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { registerMcpRoutes } from "../dist/src/api/mcpRoutes.js";
import { CatalogSubscriptions } from "../dist/src/application/catalogSubscriptions.js";
import { RequestToolRegistryBuilder } from "../dist/src/application/requestToolRegistryBuilder.js";
import { loadMcpOAuthConfig } from "../dist/src/auth/mcpOAuthVerifier.js";
import { ToolRegistry } from "../dist/src/domain/toolRegistry.js";
import { DiscoveryCache } from "../dist/src/upstream/discoveryCache.js";
import { requestConnections } from "../dist/src/upstream/requestConnections.js";

const total = Number(process.argv[2] ?? 1000);
assert(Number.isSafeInteger(total) && total >= 100);
const cache = new DiscoveryCache();
const subscriptions = new CatalogSubscriptions();
const upstream = Fastify({ forceCloseConnections: true });
const gateway = Fastify({ forceCloseConnections: true });
const listen = async app => new URL("/mcp", await app.listen({ host: "127.0.0.1", port: 0 }));
let created = 0, collected = 0, probes = 0, lists = 0, progress = 0, calls = 0, listens = 0;
const freed = new FinalizationRegistry(() => { collected++; });
const connect = requestConnections(cache);
const handler = createMcpHandler(({ requestInfo }) => {
  const owner = requestInfo.headers.get("authorization").slice(7);
  const server = new McpServer({ name: "fixture", version: "1" }, {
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
  server.server.setRequestHandler("tools/call", async (_, { mcpReq }) => {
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
registerMcpRoutes(gateway, {
  subscriptions, requestToolRegistryBuilder: builder, oauthConfig: loadMcpOAuthConfig({}),
  oauthVerifier: { verify: async userId => ({ userId, systemRole: "USER", scopes: ["tool:*"], toolPatterns: ["fixture.*"] }) },
  config: { upstreams: [source], toolPolicy: { default: "deny", allow: ["fixture.*"], deny: [] } },
});
const url = await listen(gateway);

async function cycle(i) {
  const client = new Client({ name: "fixture", version: "1" }, { versionNegotiation: { mode: i % 2 ? "legacy" : "auto" } });
  try {
    const owner = "owner-" + (i % 257);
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
    const result = await client.callTool({ name: "fixture.item_0", arguments: { query: "hello" } }, {
      onprogress: () => { progress++; },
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
    done, created, collected, calls, progress, probes, lists, listens, active: subscriptions.size,
    cache: cache.stats, heapUsed, rss, external, forcedGC: !!global.gc,
  }));
  assert(cache.stats.bytes <= 2 * 1024 * 1024 && cache.stats.entries <= 128);
}
try {
  const interval = Math.max(100, Math.ceil(total / 10));
  for (let i = 0; i < total; i += 2) {
    await Promise.all(i + 1 < total ? [cycle(i), cycle(i + 1)] : [cycle(i)]);
    if ((i + 2) % interval === 0) await measure(i + 2);
  }
  await delay(500);
  await measure(total);
  assert.equal(calls, total);
  assert.equal(progress, total);
  assert.equal(subscriptions.size, 0);
  assert(lists < created && probes < created);
  if (global.gc) assert(created - collected <= 4, "Unexpected retention of request connections");
} finally {
  await gateway.close();
  await handler.close();
  await upstream.close();
}
