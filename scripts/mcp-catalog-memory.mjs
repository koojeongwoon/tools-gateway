// Loopback only. Run after pnpm build, optionally with --expose-gc to check reachability.
import assert from "node:assert/strict";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { CatalogManagement } from "../dist/src/application/catalogManagement.js";
import { RemoteCatalogProbe } from "../dist/src/upstream/catalogProbe.js";

const cycles = Number(process.argv[2] ?? 1000);
assert(Number.isSafeInteger(cycles) && cycles >= 100);
const peer = Fastify({ forceCloseConnections: true });
let requests = 0, listed = 0, released = 0, probes = 0;
const freed = new FinalizationRegistry(() => released++);
const handler = createMcpHandler(({ requestInfo }) => {
  const owner = requestInfo.headers.get("authorization").slice(7);
  const server = new McpServer({ name: "catalog-fixture", version: "1" }, { capabilities: { resources: {}, prompts: {} } });
  server.server.setRequestHandler("resources/list", ({ params }) => {
    listed++;
    const first = !params?.cursor;
    return {
      resources: Array.from({ length: 16 }, (_, i) => ({
        name: owner + "-" + i, uri: "fixture://documents/" + (first ? i : i + 16),
        description: "문서 설명 ".repeat(45), _meta: { private: "x".repeat(512) },
      })),
      ...(first && { nextCursor: "page2" }),
    };
  });
  server.server.setRequestHandler("prompts/list", () => {
    listed++;
    return { prompts: Array.from({ length: 32 }, (_, i) => ({
      name: owner + "-prompt-" + i, description: "Synthetic instructions ".repeat(20),
    })) };
  });
  return server;
});
peer.post("/mcp", async (req, reply) => {
  requests++;
  if (req.body.method === "server/discover") probes++;
  const request = new Request("http://127.0.0.1/mcp", { method: "POST", headers: req.headers });
  return reply.send(await handler.fetch(request, { parsedBody: req.body }));
});
const source = {
  id: "fixture", toolPrefix: "kb", networkScope: "cluster", transport: "streamable-http", enabled: true,
  endpoint: await peer.listen({ host: "127.0.0.1", port: 0 }) + "/mcp", timeoutMs: 5000, headers: {},
  auth: { mode: "gateway-delegation", audience: "fixture", targetTenantId: "test" },
};
const probe = new RemoteCatalogProbe({}, { exchange: async owner => owner });
const service = new CatalogManagement({
  upstreams: [source], toolPolicy: { default: "deny", allow: ["kb.*"], deny: [] },
}, "test", {
  load: async () => ({ admin: true, sharedPolicies: new Map(), personalPolicies: new Map(), custom: [] }),
}, {
  async scan(...args) {
    const result = await probe.scan(...args);
    freed.register(result.entries, 0);
    return result;
  },
});

async function scan(n) {
  const owner = "owner-" + n;
  const result = await service.inspect({ userId: owner, token: owner }, source.id, new AbortController().signal);
  assert.equal(result.items.length, 64);
  assert(result.items.every(item => !item.selected && item.name.startsWith(owner + "-")));
  assert(!JSON.stringify(result).includes("fixture://"));
}
async function measure(done) {
  if (global.gc) {
    for (let i = 0; i < 4; i++) { await setImmediate(); global.gc(); }
    await setImmediate();
  }
  const { heapUsed, rss, external } = process.memoryUsage();
  console.log(JSON.stringify({ done, released, requests, probes, listed, heapUsed, rss, external, forcedGC: !!global.gc }));
}
try {
  const interval = Math.max(100, Math.ceil(cycles / 20) * 2);
  for (let n = 0; n < cycles; n += 2) {
    await Promise.all(n + 1 === cycles ? [scan(n)] : [scan(n), scan(n + 1)]);
    if ((n + 2) % interval === 0 && n + 2 < cycles) await measure(n + 2);
  }
  await delay(250);
  await measure(cycles);
  assert.equal(probes, cycles);
  assert.equal(listed, 3 * cycles);
  assert.equal(requests, probes + listed);
  if (global.gc) assert(cycles - released <= 2, "Discovery records retained after scans ended");
} finally {
  await handler.close();
  await peer.close();
}
