import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";

export function modernRequest(method: string, params: Record<string, unknown> = {}) {
  const version = "2026-07-28";
  return {
    headers: {
      authorization: "Bearer test-token",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": version,
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    payload: {
      jsonrpc: "2.0", id: 1, method,
      params: {
        ...params,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: version,
          [CLIENT_INFO_META_KEY]: { name: "fixture", version: "1" },
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    },
  };
}
