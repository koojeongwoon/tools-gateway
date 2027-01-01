import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { boundResponse, catalogResponseLimit } from "./catalogLimits.js";
import { randomUUID } from "node:crypto";
import { base64Size } from "../policy/attachmentEncoding.js";

const CHUNK_CHARS = 64 * 1024;
const LARGE = 1024 * 1024;
type FetchInput = string | URL | Request;
type Send = Parameters<StreamableHTTPClientTransport["send"]>;

/**
 * The SDK already serialized the JSON-RPC message. Give undici a pull-based
 * UTF-8 body instead of allocating a second full-sized byte array on POST.
 */
export function upstreamFetch(input: FetchInput, init?: RequestInit): Promise<Response> {
  const json = init?.body;
  const limit = init?.method === "POST" && catalogResponseLimit(json);
  if (limit) return fetch(input, init).then(response => boundResponse(response, limit));
  if (typeof json !== "string" || json.length < LARGE || init?.method !== "POST") {
    return fetch(input, init);
  }
  return sendParts(input, init, [json]);
}

function sendParts(input: FetchInput, init: RequestInit, parts: string[]) {
  const headers = new Headers(init.headers);
  headers.set("content-length", String(parts.reduce((sum, part) => sum + Buffer.byteLength(part), 0)));
  let index = 0, offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const json = parts[index]!;
      let end = Math.min(json.length, offset + CHUNK_CHARS);
      // Never encode halves of a surrogate pair in separate chunks.
      const last = json.charCodeAt(end - 1);
      if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
      controller.enqueue(Buffer.from(json.slice(offset, end)));
      offset = end;
      if (offset === json.length) {
        parts[index++] = "";
        offset = 0;
        if (index === parts.length) controller.close();
      }
    },
    cancel() { parts.length = 0; },
  });
  const streaming: RequestInit & { duplex: "half" } = { ...init, headers, body, duplex: "half" };
  return fetch(input, streaming);
}

/** The SDK has already validated the call and derived all protocol headers.
 * Keep large canonical Base64 values outside its JSON.stringify, especially
 * when one Unicode argv would widen the entire file envelope to UTF-16.
 * The attachment contract uses a dedicated delegated transport per request.
 */
export class AttachmentTransport extends StreamableHTTPClientTransport {
  private readonly uploads: Map<string, string[]>;

  constructor(endpoint: URL, requestInit: RequestInit) {
    const uploads = new Map<string, string[]>();
    super(endpoint, {
      requestInit,
      fetch(input, init) {
        const json = init?.body;
        if (init?.method === "POST" && typeof json === "string") {
          for (const [marker, parts] of uploads) {
            const at = json.indexOf(marker);
            if (at < 0) continue;
            if (json.lastIndexOf(marker) !== at) throw new Error("Ambiguous attachment envelope");
            return sendParts(input, init, [json.slice(0, at), ...parts, json.slice(at + marker.length)]);
          }
        }
        return upstreamFetch(input, init);
      },
    });
    this.uploads = uploads;
  }

  override async send(message: Send[0], options?: Send[1]): Promise<void> {
    if (Array.isArray(message) || !("method" in message) || message.method !== "tools/call") {
      return super.send(message, options);
    }
    const args = message.params?.arguments;
    if (!args || typeof args !== "object" || !("files" in args) || !args.files || typeof args.files !== "object") {
      return super.send(message, options);
    }
    const files = Object.entries(args.files);
    if (!files.some(([, value]) => typeof value === "string" && value.length >= LARGE)) return super.send(message, options);
    const parts = ["{"];
    for (const [key, value] of files) {
      if (typeof value !== "string" || base64Size(value) === undefined) throw new Error("Invalid attachment encoding");
      if (parts.length > 1) parts.push(",");
      parts.push(JSON.stringify(key), ':"', value, '"');
    }
    parts.push("}");
    const marker = randomUUID();
    const key = JSON.stringify(marker);
    this.uploads.set(key, parts);
    try {
      await super.send({ ...message, params: { ...message.params, arguments: { ...args, files: marker } } }, options);
    } finally {
      this.uploads.delete(key);
    }
  }
}
