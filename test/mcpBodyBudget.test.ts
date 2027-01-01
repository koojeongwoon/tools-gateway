import Fastify from "fastify";
import { request } from "node:http";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { mcpBodyBudget, MCP_BODY_LIMIT } from "../src/api/mcpBodyBudget.js";

const payload = JSON.stringify({ data: "x".repeat(1024 * 1024) });
const headers = { "content-type": "application/json" };

describe("MCP inbound body budget", () => {
  it("preserves Unicode, escapes and wire lengths through Fastify's JSON parser", async () => {
    const app = Fastify();
    app.post("/", { bodyLimit: MCP_BODY_LIMIT, preParsing: mcpBodyBudget() }, async req => {
      const { text, data } = req.body as { text: string; data: string };
      return { text, bytes: data.length };
    });
    const text = 'A\\한글🧭\\"줄바꿈\né\\u1234';
    const data = "x".repeat(1024 * 1024);
    const post = (body: string) => app.inject({ method: "POST", url: "/", headers, payload: body });
    try {
      const response = await post(JSON.stringify({ text, data }));
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ text, bytes: data.length });
      expect((await post('{"text":"\\한","data":"' + data + '"}')).statusCode).toBe(400);
      expect((await post('{"__proto__":{},"text":"한","data":"' + data + '"}')).statusCode).toBe(400);
    } finally { await app.close(); }
  });

  it("keeps small control requests available and frees capacity after success or invalid JSON", async () => {
    const app = Fastify();
    let release!: () => void, enter!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { enter = resolve; });
    app.post("/", { bodyLimit: MCP_BODY_LIMIT, preParsing: mcpBodyBudget(payload.length) }, async req => {
      if (req.headers["x-block"]) { enter(); await blocked; }
      return { ok: true };
    });
    const post = (body: string) => app.inject({ method: "POST", url: "/", headers, payload: body });
    try {
      const pending = app.inject({ method: "POST", url: "/", headers: { ...headers, "x-block": "yes" }, payload });
      await started;
      const busy = await post(payload);
      expect(busy.statusCode).toBe(429);
      expect(busy.headers["retry-after"]).toBe("1");
      expect((await post("{}")).statusCode).toBe(200);
      release();
      expect((await pending).statusCode).toBe(200);
      expect((await post(payload.slice(1))).statusCode).toBe(400);
      expect((await post(payload)).statusCode).toBe(200);
      const oversized = await app.inject({ method: "POST", url: "/",
        headers: { ...headers, "mcp-method": "subscriptions/listen" }, payload });
      expect(oversized.statusCode).toBe(413);
    } finally { release(); await app.close(); }
  });

  it("meters chunked bodies and releases an aborted upload", async () => {
    const app = Fastify({ forceCloseConnections: true });
    app.post("/", { bodyLimit: MCP_BODY_LIMIT, preParsing: mcpBodyBudget(payload.length) }, async () => ({ ok: true }));
    const url = await app.listen({ port: 0, host: "127.0.0.1" });
    const send = async (body: string) => {
      const req = request(url, { method: "POST", headers });
      const response = once(req, "response");
      req.write(body);
      req.end();
      const [res] = await response;
      res.resume();
      return res.statusCode;
    };
    const pending = request(url, { method: "POST", headers });
    pending.on("error", () => {});
    try {
      expect(await send(payload)).toBe(200);
      expect(await send(payload + " ")).toBe(429);
      pending.write(payload);
      await once(pending, "drain");
      // The first request has not ended and still owns its byte reservation.
      expect(await send(payload)).toBe(429);
      pending.destroy();
      await expect.poll(() => send(payload)).toBe(200);
    } finally { pending.destroy(); await app.close(); }
  });
});
