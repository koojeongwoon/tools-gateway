import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import type { CatalogService } from "../application/catalogService.js";
import { exchangeFor } from "./exchange.js";

async function guarded<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch {
    // A missing grant and an unknown address must be indistinguishable on the wire.
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Catalog entry unavailable");
  }
}

export function registerCatalogHandlers(server: McpServer, catalog: CatalogService, signal: AbortSignal) {
  if (catalog.visible.resources.length) {
    server.server.setRequestHandler("resources/list", (_, ctx) => guarded(async () => ({
      resources: await catalog.resources(exchangeFor(ctx, signal)),
    })));
    server.server.setRequestHandler("resources/templates/list", () => ({ resourceTemplates: [] }));
    server.server.setRequestHandler("resources/read", ({ params }, ctx) =>
      guarded(() => catalog.read(params.uri, exchangeFor(ctx, signal))));
  }
  if (catalog.visible.prompts.length) {
    server.server.setRequestHandler("prompts/list", (_, ctx) => guarded(async () => ({
      prompts: await catalog.prompts(exchangeFor(ctx, signal)),
    })));
    server.server.setRequestHandler("prompts/get", ({ params }, ctx) =>
      guarded(() => catalog.prompt(params.name, params.arguments ?? {}, exchangeFor(ctx, signal))));
  }
}
