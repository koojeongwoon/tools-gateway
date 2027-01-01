import { describe, expect, it, vi } from "vitest";
import { attachmentText, base64Size } from "../src/policy/attachmentEncoding.js";
import { validateAgentToolsArguments } from "../src/policy/agentToolsContract.js";
import { AttachmentTransport, upstreamFetch } from "../src/upstream/streamingFetch.js";

describe("attachment memory boundaries", () => {
  it("matches canonical Base64 including padding and pad bits", () => {
    for (let size = 0; size < 300; size++) {
      const input = Buffer.from(Array.from({ length: size }, (_, i) => (i * 23 + size) % 256));
      expect(base64Size(input.toString("base64"))).toBe(size);
    }
    for (const value of ["A", "A===", "Zh==", "Zm9=", "=AAA", "A=AA", "AA=\n", "AAAA\n", "AA-_", "AA ~", "AAAA!!!!AAAA", "ＡAAA"]) {
      expect(base64Size(value)).toBeUndefined();
    }
  });

  it("preserves the file limits and secret checks for UTF-8 after a binary attachment", () => {
    const binary = Buffer.alloc(8 * 1024 * 1024, 255).toString("base64");
    const files = { "input-0.bin": binary, "input-1.bin": binary };
    expect(() => validateAgentToolsArguments("document_reader", { argv: [], files })).not.toThrow();
    expect(() => validateAgentToolsArguments("document_reader", { argv: [], files: {
      ...files, "input-2.txt": "YQ==",
    } })).toThrow(/exceed limit/);
    expect(() => validateAgentToolsArguments("document_reader", { argv: [], files: {
      "input-0.bin": binary,
      "input-1.txt": Buffer.from("한글 p2Y9aK7qL3vX8nR4mT6cW1fH5sD0jB9uE2gI7oN").toString("base64"),
    } })).toThrow(/blocked/);
  });

  it("detects text across split UTF-8 sequences and fails closed for secrets past the prefix", () => {
    const text = "a".repeat(48 * 1024 - 1) + "한글 🧭 p2Y9aK7qL3vX8nR4mT6cW1fH5sD0jB9uE2gI7oN";
    const encoded = Buffer.from(text).toString("base64");
    expect([...attachmentText(encoded)].join("")).toBe(text);
    const binary = Buffer.concat([Buffer.from(text), Buffer.from([255])]).toString("base64");
    expect(() => validateAgentToolsArguments("document_reader", { argv: [], files: {
      "input-0.bin": binary,
    } })).not.toThrow();
    expect(() => validateAgentToolsArguments("document_reader", { argv: [], files: {
      "input-0.txt": encoded,
    } })).toThrow(/blocked/);
  });

  it("streams large UTF-8 JSON across surrogate boundaries without changing headers or bytes", async () => {
    const json = JSON.stringify("a".repeat(65534) + "🧭한글" + "x".repeat(1024 * 1024));
    const reqs: Request[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      reqs.push(new Request(url, init));
      return new Response("ok");
    });
    try {
      await upstreamFetch("https://fixture.test/mcp", {
        method: "POST", body: json, headers: { "mcp-method": "tools/call", "content-type": "application/json" },
      });
      const request = reqs[0]!;
      expect(request.headers.get("content-length")).toBe(String(Buffer.byteLength(json)));
      expect(request.headers.get("mcp-method")).toBe("tools/call");
      expect(await request.text()).toBe(json);
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps simultaneous SDK attachment streams byte-identical to JSON.stringify", async () => {
    const calls = [1, 2].map(id => ({
      jsonrpc: "2.0" as const, id, method: "tools/call", params: {
        name: "document_reader", _meta: { progressToken: id },
        arguments: { argv: ["한글 🧭", 'a"b'], files: {
          "input-0.bin": Buffer.alloc(1024 * 1024, id).toString("base64"), "input-1.txt": "", "input-2.txt": "YQ==",
        } },
      },
    }));
    const received: string[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      const request = new Request(url, init);
      const body = await request.text();
      expect(request.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
      expect(request.headers.get("authorization")).toBe("Bearer fixture");
      received.push(body);
      return Response.json({ jsonrpc: "2.0", id: JSON.parse(body).id, result: { content: [] } });
    });
    const transport = new AttachmentTransport(new URL("http://fixture.test/mcp"), {
      headers: { Authorization: "Bearer fixture" },
    });
    try {
      await transport.start();
      const original = calls.map(call => JSON.stringify(call));
      await Promise.all(calls.map(call => transport.send(call)));
      expect(received.sort()).toEqual(original.sort());
      expect(calls.map(call => JSON.stringify(call))).toEqual(original);
      const bad = structuredClone(calls[0]!);
      bad.params.arguments.files["input-1.txt"] = '","other":"';
      await expect(transport.send(bad)).rejects.toThrow(/attachment encoding/);
      expect(received).toHaveLength(2);
    } finally {
      await transport.close();
      vi.unstubAllGlobals();
    }
  });
});
