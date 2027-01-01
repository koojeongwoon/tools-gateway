import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import type { CatalogService } from "../application/catalogService.js";
import type { Elicit } from "../application/elicitation.js";
import { clientInput, interactive } from "./elicitation.js";
import { requireInput } from "../domain/elicitation.js";
import { exchangeFor } from "./exchange.js";

async function guarded<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch {
    // A missing grant and an unknown address must be indistinguishable on the wire.
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Catalog entry unavailable");
  }
}

export function registerCatalogHandlers(server: McpServer, catalog: CatalogService, signal: AbortSignal, relay?: Elicit) {
  if (catalog.visible.resources.length) {
    server.server.setRequestHandler("resources/list", (_, ctx) => guarded(async () => ({
      resources: await catalog.resources(exchangeFor(ctx, signal)),
    })));
    server.server.setRequestHandler("resources/templates/list", () => ({ resourceTemplates: [] }));
    server.server.setRequestHandler("resources/read", ({ params }, ctx) =>
      guarded(() => {
        const match = catalog.visible.resources.find(item => item.exposed === params.uri);
        requireInput(match);
        return interactive(clientInput(ctx), relay, { id: match.id, prefix: match.prefix, method: "resources/read",
          name: match.grant, destination: match.target, args: { uri: params.uri } },
          exchangeFor(ctx, signal), next => catalog.read(params.uri, next));
      }));
  }
  if (catalog.visible.prompts.length) {
    server.server.setRequestHandler("prompts/list", (_, ctx) => guarded(async () => ({
      prompts: await catalog.prompts(exchangeFor(ctx, signal)),
    })));
    server.server.setRequestHandler("prompts/get", ({ params }, ctx) =>
      guarded(() => {
        const match = catalog.visible.prompts.find(item => item.exposed === params.name);
        requireInput(match);
        return interactive(clientInput(ctx), relay, { id: match.id, prefix: match.prefix, method: "prompts/get",
          name: match.grant, destination: match.target, args: params.arguments ?? {} },
          exchangeFor(ctx, signal), next => catalog.prompt(params.name, params.arguments ?? {}, next));
      }));
  }
}
