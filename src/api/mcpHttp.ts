import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { LegacyCancellation } from "./legacyCancellation.js";
import type { RequestToolRegistry } from "../application/requestToolRegistryBuilder.js";
import type { Sample, SubscriptionLease } from "../application/catalogSubscriptions.js";

export interface ListenRequest {
  lease: SubscriptionLease;
  sample: Sample;
}

export function requestLifetime(
  reply: FastifyReply, cancellations: LegacyCancellation, token: string, legacyId?: string | number,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const untrack = legacyId === undefined ? undefined : cancellations.track(token, legacyId, controller);
  const disconnect = () => { if (!reply.raw.writableFinished) controller.abort(); };
  const detach = () => reply.raw.off("close", disconnect);
  reply.raw.once("close", disconnect);
  reply.raw.once("finish", detach);
  if (untrack) signal.addEventListener("abort", () => {
    if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.destroy();
  }, { once: true });
  return {
    signal,
    dispose() {
      detach();
      reply.raw.off("finish", detach);
      untrack?.();
    },
  };
}

export async function withRegistry(
  view: RequestToolRegistry, signal: AbortSignal, request: FastifyRequest, serve: () => Promise<void>,
) {
  let closing: Promise<void> | undefined;
  const close = () => closing ??= view.close().catch(() => request.log.warn("Failed to close MCP request registry"));
  signal.addEventListener("abort", close, { once: true });
  try {
    if (!signal.aborted) await serve();
  } finally {
    signal.removeEventListener("abort", close);
    await close();
  }
}

/** Bridge the parsed JSON and the original disconnect signal to both SDK eras. */
export async function serveMcpRequest(
  request: FastifyRequest, reply: FastifyReply, signal: AbortSignal,
  createServer: (modern: boolean) => McpServer, listen?: ListenRequest,
) {
  if (reply.raw.destroyed || signal.aborted) return;
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined || key.startsWith(":")) continue;
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(key, entry);
    } else headers.set(key, value);
  }
  const incoming = new Request(`${request.protocol}://${request.host || "localhost"}${request.url}`, {
    method: request.method, headers, signal,
  });
  const handler = createMcpHandler(({ era }) => createServer(era === "modern"), {
    maxSubscriptions: listen ? 1 : 0,
  });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= handler.close();
  const stop = () => { void close().catch(() => reply.raw.destroy()); };
  try {
    const response = await handler.fetch(incoming, { parsedBody: request.body });
    if (listen && response.headers.get("content-type")?.startsWith("text/event-stream")) {
      // Start only after the SDK validated the envelope and committed its ack.
      if (listen.lease.signal.aborted || signal.aborted) stop();
      else {
        listen.lease.signal.addEventListener("abort", stop, { once: true });
        void listen.lease.watch(listen.sample, handler.notify).catch(() => {
          if (!listen.lease.signal.aborted) stop();
        });
      }
    }
    if (!reply.raw.destroyed) await reply.send(response);
  } finally {
    listen?.lease.signal.removeEventListener("abort", stop);
    await close();
  }
}
