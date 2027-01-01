import { CLIENT_CAPABILITIES_META_KEY, isInputRequiredResult, type ServerContext, type ClientCapabilities } from "@modelcontextprotocol/server";
import { getSupportedElicitationModes } from "@modelcontextprotocol/client";
import { requireInput, type ClientInput, type Interactive, type InputTarget } from "../domain/elicitation.js";
import type { Exchange } from "../domain/upstreamConnection.js";
import type { Elicit } from "../application/elicitation.js";

export function clientModes({ mcpReq }: ServerContext) {
  // Read only the current request's advertised capabilities, including after a reconnect.
  const envelope = mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
  const capability = envelope?.[CLIENT_CAPABILITIES_META_KEY]?.elicitation;
  const { supportsFormMode: form, supportsUrlMode: url } = getSupportedElicitationModes(capability);
  return { form, url };
}

export function clientInput(ctx: ServerContext): ClientInput {
  const { mcpReq } = ctx;
  requireInput(!mcpReq.droppedInputResponseKeys?.length);
  return { modes: clientModes(ctx), state: mcpReq.requestState<string>(), answers: mcpReq.inputResponses };
}

export async function interactive<T>(
  input: ClientInput, relay: Elicit | undefined, target: InputTarget,
  exchange: Exchange, send: (exchange: Exchange) => Promise<Interactive<T>>,
): Promise<Interactive<T>> {
  if (relay) return relay(target, input, round => {
    exchange.signal?.throwIfAborted();
    return send(round ? { ...exchange, input: round } : exchange);
  });
  requireInput(input.state === undefined && input.answers === undefined);
  const result = await send(exchange);
  requireInput(!isInputRequiredResult(result));
  return result;
}
