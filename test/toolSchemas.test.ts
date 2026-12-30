import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, type Tool } from "@modelcontextprotocol/server";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadJevConfig } from "../src/config/jev.js";
import { JevClient } from "../src/jev/jevClient.js";
import { JevVirtualRouter } from "../src/jev/jevVirtualRouter.js";
import { ToolPolicy } from "../src/policy/toolPolicy.js";
import { createGatewayServer } from "../src/server/createGatewayServer.js";
import { ToolRegistry } from "../src/upstream/toolRegistry.js";

function lookup(): Tool {
  return {
    name: "lookup",
    inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    outputSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
  };
}

async function connect(tools: Tool[]) {
  const callTool = vi.fn(async () => ({ content: [], structuredContent: { count: 1 } }));
  const registry = new ToolRegistry([{
    id: "kb", toolPrefix: "kb", listTools: async () => tools, callTool, close: async () => {},
  }]);
  await registry.refresh();
  const policy = new ToolPolicy({ default: "deny", allow: ["kb.*", "gateway.*"], deny: [] });
  const router = new JevVirtualRouter(new JevClient(loadJevConfig({ JEV_API_KEY: "dummy" })));
  const server = createGatewayServer(registry, policy, undefined, undefined, undefined, undefined, router);
  const client = new Client({ name: "test-client", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  return {
    client, callTool,
    async close() {
      await client.close();
      await server.close();
      await registry.close();
    },
  };
}

describe("request-scoped MCP tool schemas", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("lists the original schemas without compiling any tools, including the virtual dispatcher", async () => {
    const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, "getValidator");
    const { client, close } = await connect([lookup()]);
    try {
      const { tools } = await client.listTools();
      expect(tools).toContainEqual(expect.objectContaining({ ...lookup(), name: "kb.lookup" }));
      expect(tools.map(tool => tool.name)).toContain("gateway.smart_dispatch");
      expect(compile).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("compiles just the selected pair once per server and never reuses the previous server's Ajv", async () => {
    const compile = vi.spyOn(AjvJsonSchemaValidator.prototype, "getValidator");
    for (let i = 0; i < 2; i++) {
      const { client, close } = await connect([lookup(), { ...lookup(), name: "unused" }]);
      try {
        for (const q of ["first", "second"]) {
          const result = await client.callTool({ name: "kb.lookup", arguments: { q } });
          expect(result.structuredContent).toEqual({ count: 1 });
        }
      } finally {
        await close();
      }
    }
    const engines = compile.mock.contexts;
    expect(engines).toHaveLength(4);
    expect(engines[0]).toBe(engines[1]);
    expect(engines[2]).toBe(engines[3]);
    expect(engines[0]).not.toBe(engines[2]);
  });

  it("still rejects invalid input before invocation and invalid structured results after it", async () => {
    const { client, callTool, close } = await connect([lookup()]);
    try {
      const badInput = await client.callTool({ name: "kb.lookup", arguments: { q: 1 } });
      expect(badInput.isError).toBe(true);
      expect(callTool).not.toHaveBeenCalled();
      callTool.mockResolvedValueOnce({ content: [], structuredContent: { count: 1.5 } });
      const badOutput = await client.callTool({ name: "kb.lookup", arguments: { q: "valid" } });
      expect(badOutput.isError).toBe(true);
      expect(JSON.stringify(badOutput)).toContain("Output validation error");
      expect(callTool).toHaveBeenCalledTimes(1);
    } finally {
      await close();
    }
  });

  it("fails closed before dispatch if the output schema cannot compile, including on retry", async () => {
    const broken = { ...lookup(), outputSchema: { type: "object" as const, $ref: "#/$defs/missing" } };
    const { client, callTool, close } = await connect([broken]);
    try {
      for (let i = 0; i < 2; i++) {
        const result = await client.callTool({ name: "kb.lookup", arguments: { q: "valid" } });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain("Invalid upstream tool schema");
      }
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("resolves named schemas in the same request and honors changed definitions in the next one", async () => {
    const id = "https://fixture.invalid/input";
    for (const type of ["string", "integer"]) {
      const named: Tool = {
        name: "named",
        inputSchema: { type: "object", $id: id, properties: { q: { type } }, required: ["q"] },
      };
      const { client, callTool, close } = await connect([
        named, { ...lookup(), inputSchema: { type: "object", $ref: id } },
      ]);
      try {
        const result = await client.callTool({ name: "kb.lookup", arguments: { q: "text" } });
        expect(Boolean(result.isError)).toBe(type === "integer");
        expect(callTool).toHaveBeenCalledTimes(type === "string" ? 1 : 0);
      } finally {
        await close();
      }
    }
  });
});
