import { describe, expect, it, vi } from "vitest";
import { upstreamFetch, withInputResponseLimit } from "../src/upstream/streamingFetch.js";
import { boundResponse, CatalogLimit, catalogPages, catalogResponseLimit } from "../src/upstream/catalogLimits.js";

describe("catalog response budgets", () => {
  it("limits wire buffering for metadata and content independently from tool calls", () => {
    for (const method of ["server/discover", "initialize", "resources/list", "prompts/list"]) {
      expect(catalogResponseLimit(JSON.stringify({ jsonrpc: "2.0", id: 2, method }))).toBe(256 * 1024);
    }
    for (const method of ["resources/read", "prompts/get"]) {
      expect(catalogResponseLimit(JSON.stringify({ method, params: { arguments: { title: "z".repeat(40000) } } })))
        .toBe(3 * 1024 * 1024);
    }
    expect(catalogResponseLimit(JSON.stringify({ method: "tools/call", params: { method: "resources/list" } }))).toBeUndefined();
  });

  it("keeps the interactive response budget local to each concurrent SDK call", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response("ordinary", { headers: { "content-length": String(3 * 1024 * 1024 + 1) } }));
    const body = JSON.stringify({ method: "tools/call", params: {
      _meta: { "io.modelcontextprotocol/clientCapabilities": {} }, arguments: { message: "elicitation" },
    } });
    const send = async () => {
      await Promise.resolve();
      return (await upstreamFetch("https://example.invalid", { method: "POST", body })).text();
    };
    try {
      const [limited, ordinary] = await Promise.allSettled([withInputResponseLimit(send), send()]);
      expect(limited).toMatchObject({ status: "rejected", reason: expect.any(CatalogLimit) });
      expect(ordinary).toEqual({ status: "fulfilled", value: "ordinary" });
    } finally { fetcher.mockRestore(); }
  });

  it("cancels a chunked SSE stream at the byte limit, including dishonest content lengths", async () => {
    const cancel = vi.fn();
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { sent++; controller.enqueue(new Uint8Array(32_768)); },
      cancel,
    });
    const response = new Response(body, { headers: { "content-type": "text/event-stream", "content-length": "42" } });
    await expect(boundResponse(response).text()).rejects.toThrow(CatalogLimit);
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(sent).toBeLessThan(13);
    const tooBig = new Response("{}", { headers: { "content-length": "300000" } });
    expect(() => boundResponse(tooBig)).toThrow(CatalogLimit);
    expect(tooBig.bodyUsed).toBe(true);
  });

  it("preserves a complete small response and rejects over-budget aggregate lists before returning any rows", async () => {
    const good = boundResponse(new Response('{"ok":true}', { status: 201, headers: { "x-test": "ok" } }));
    expect(good.status).toBe(201);
    expect(good.headers.get("x-test")).toBe("ok");
    expect(await good.json()).toEqual({ ok: true });
    const pages = vi.fn(async () => ({ items: [1], nextCursor: crypto.randomUUID() }));
    await expect(catalogPages(pages)).rejects.toThrow(CatalogLimit);
    expect(pages).toHaveBeenCalledTimes(8);
    await expect(catalogPages(async () => ({ items: Array(257).fill(1) }))).rejects.toThrow(CatalogLimit);
    await expect(catalogPages(async () => ({ items: ["한".repeat(50_000)], nextCursor: "next" }))).rejects.toThrow(CatalogLimit);
    await expect(catalogPages(async () => ({ items: [], nextCursor: "x".repeat(1025) }))).rejects.toThrow(CatalogLimit);
    expect(await catalogPages(async ({ cursor }) => cursor ? { items: [2] } : { items: [1], nextCursor: "next" }))
      .toEqual([1, 2]);
  });
});
