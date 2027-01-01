import { describe, expect, it, vi } from "vitest";
import { CatalogSubscriptions } from "../src/application/catalogSubscriptions.js";
import { LegacyCancellation } from "../src/api/legacyCancellation.js";
import { parseGatewayConfig } from "../src/config/upstreamConfig.js";
import { DiscoveryCache, DiscoverySession } from "../src/upstream/discoveryCache.js";
import { ResilientUpstreamConnection } from "../src/upstream/resilientUpstreamConnection.js";
import { ToolRegistry } from "../src/domain/toolRegistry.js";
import { exchangeFor } from "../src/server/exchange.js";
import type { ServerContext } from "@modelcontextprotocol/server";

describe("bounded MCP state", () => {
  it("enforces LRU and byte limits, including UTF-8, oversize replacement and expiry", () => {
    let now = 100;
    const cache = new DiscoveryCache(10, 2, 8, () => now);
    cache.write("one", "가나", 200);
    cache.write("two", "1234", 201);
    expect(cache.stats).toEqual({ entries: 2, bytes: 10 });
    expect(cache.read("one")).toBe("가나");
    cache.write("three", "abc", 201);
    expect(cache.read("two")).toBeUndefined();
    cache.write("four", "12345678", 201);
    expect(cache.stats).toEqual({ entries: 1, bytes: 8 });
    cache.write("four", "123456789", 201);
    expect(cache.stats.bytes).toBe(0);
    cache.write("one", "hello", 101);
    now++;
    expect(cache.read("one")).toBeUndefined();
    expect(cache.stats.entries).toBe(0);
    for (let i = 0; i < 10_000; i++) cache.write(String(i), "xy", 202);
    expect(cache.stats).toEqual({ entries: 2, bytes: 4 });
    cache.clear();
    expect(cache.stats.bytes).toBe(0);
  });

  it("keeps zero-TTL and oversize schemas available for local validation only", () => {
    const pool = new DiscoveryCache(64, 1, 64);
    const key = { method: "tools/list" };
    for (const entry of [{ value: "x".repeat(100), expiresAt: Date.now() + 9000 }, { value: "x", expiresAt: 0 }]) {
      const session = new DiscoverySession(pool, "partition");
      session.set(key, entry);
      expect(session.get(key)?.value).toBe(entry.value);
      expect(new DiscoverySession(pool, "partition").get(key)).toBeUndefined();
    }
    expect(pool.stats.entries).toBe(0);
  });

  it("caps long upstream TTLs, honors shorter TTLs, evicts and never shares reads", () => {
    vi.useFakeTimers();
    try {
      const cache = new DiscoveryCache();
      const open = () => new DiscoverySession(cache, "owner");
      const key = { method: "tools/list", partition: "peer" };
      const session = open();
      session.remember({ kind: "legacy" });
      session.set(key, { value: "catalog", expiresAt: Date.now() + 1e6 });
      session.set({ method: "resources/read" }, { value: "private content", expiresAt: Date.now() + 1e6 });
      expect(cache.stats.entries).toBe(2);
      expect(open().get({ method: "resources/read" })).toBeUndefined();
      expect(open().get(key)?.value).toBe("catalog");
      expect(open().get({ ...key, partition: "other" })).toBeUndefined();
      expect(open().get({ ...key, params: "different" })).toBeUndefined();
      vi.advanceTimersByTime(15_001);
      expect(open().get(key)).toBeUndefined();
      expect(open().prior()).toEqual({ kind: "legacy" });
      session.set(key, { value: "short", expiresAt: Date.now() + 30 });
      vi.advanceTimersByTime(30);
      expect(open().get(key)).toBeUndefined();
      vi.advanceTimersByTime(45_000);
      expect(open().prior()).toBeUndefined();
      session.set(key, { value: "again", expiresAt: Date.now() + 100 });
      session.delete(key);
      expect(open().get(key)).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it("aborts legacy calls only for a unique ID under the same credential", () => {
    const active = new LegacyCancellation();
    const first = new AbortController(), second = new AbortController();
    const finish = active.track("one", 42, first);
    const complete = active.track("one", 42, second);
    active.cancel("one", 42);
    expect(first.signal.aborted || second.signal.aborted).toBe(false);
    finish!();
    active.cancel("two", 42);
    active.cancel("one", "42");
    expect(second.signal.aborted).toBe(false);
    active.cancel("one", 42);
    expect(second.signal.aborted).toBe(true);
    complete!();
  });

  it("counts duplicate legacy request IDs against the same limit and releases each slot once", () => {
    const active = new LegacyCancellation(2);
    const done = active.track("one", 42, new AbortController());
    const other = active.track("one", 42, new AbortController());
    expect(() => active.track("one", 42, new AbortController())).toThrow(/capacity/);
    done();
    done();
    const third = active.track("two", 42, new AbortController());
    expect(() => active.track("two", 43, new AbortController())).toThrow(/capacity/);
    other();
    third();
  });

  it("keeps cancelled calls out of the shared circuit breaker", async () => {
    const controller = new AbortController();
    const upstream = new ResilientUpstreamConnection({
      id: "a", toolPrefix: "a", listTools: async () => [], close: vi.fn(),
      async callTool() { controller.abort(); throw new Error("cancelled"); },
    }, { failureThreshold: 1 });
    await expect(upstream.callTool("go", {}, { signal: controller.signal })).rejects.toThrow();
    expect(upstream.breaker.getStats()).toMatchObject({ state: "CLOSED", totalFailures: 0 });
  });

  it("does not leak connections when a refreshed tool list becomes empty", async () => {
    const close = vi.fn();
    const listTools = vi.fn().mockResolvedValueOnce([{ name: "a", inputSchema: { type: "object" } }]).mockResolvedValue([]);
    const registry = new ToolRegistry([{ id: "static", toolPrefix: "static", listTools, close, callTool: vi.fn() }]);
    await Promise.all([registry.refreshIfDue(), registry.refreshIfDue()]);
    expect(listTools).toHaveBeenCalledOnce();
    expect(registry.list()).toHaveLength(1);
    await registry.refresh();
    expect(registry.list()).toEqual([]);
    await registry.close();
    await registry.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it("holds the subscription slot until in-flight cleanup completes and releases timers", async () => {
    vi.useFakeTimers();
    try {
      const manager = new CatalogSubscriptions(10, 50, 2, 1);
      const a = manager.acquire("a")!;
      const b = manager.acquire("b")!;
      expect(manager.acquire("c")).toBeUndefined();
      let complete!: () => void;
      const sample = new Promise<void>(resolve => { complete = resolve; });
      const sink = { toolsChanged: vi.fn(), resourcesChanged: vi.fn(), promptsChanged: vi.fn() };
      const watch = a.watch(async () => { await sample; return {}; }, sink);
      const release = a.release();
      expect(manager.acquire("a")).toBeUndefined();
      expect(a.signal.aborted).toBe(true);
      complete();
      await Promise.all([watch, release]);
      expect(manager.size).toBe(1);
      vi.advanceTimersByTime(51);
      expect(b.signal.aborted).toBe(true);
      await b.release();
      manager.shutdown();
      expect(manager.size).toBe(0);
      expect(manager.acquire("z")).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("bounds progress, accepts token zero, drops unrequested and post-abort traffic", async () => {
    const notify = vi.fn(async () => {});
    const controller = new AbortController();
    const ctx = { mcpReq: { signal: controller.signal, notify } } as unknown as ServerContext;
    expect(exchangeFor(ctx).progress).toBeUndefined();
    ctx.mcpReq._meta = { progressToken: 0 };
    const exchange = exchangeFor(ctx);
    for (let i = 0; i < 10_000; i++) exchange.progress!({ progress: i, message: "x".repeat(800) });
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith({ method: "notifications/progress", params: {
      progressToken: 0, progress: 0, message: "x".repeat(512),
    } });
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    exchange.progress!({ progress: 10_000, total: 10_000 });
    expect(notify).toHaveBeenCalledOnce();
  });

  it("rejects ambiguous catalog bindings and duplicate flat aliases", () => {
    const upstream = { networkScope: "cluster", endpoint: "http://peer.test.svc/mcp",
      transport: "streamable-http", auth: { mode: "provider-credential" } };
    const config = { toolPolicy: { default: "deny", allow: ["*"] }, upstreams: [
      { ...upstream, id: "a", toolPrefix: "a", catalog: { prompts: ["b_c"] } },
      { ...upstream, id: "a_b", toolPrefix: "a_b", catalog: { prompts: ["c"] } },
    ] };
    expect(() => parseGatewayConfig(config)).toThrow(/ambiguous prompt/);
    expect(() => parseGatewayConfig({ ...config, upstreams: [{ ...config.upstreams[0], catalog: {
      resources: [{ name: "one", uri: "kb://x" }, { name: "one", uri: "kb://y" }],
    } }] })).toThrow(/invalid catalog/);
  });
});
