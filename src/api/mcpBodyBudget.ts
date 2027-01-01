import { Transform } from "node:stream";
import type { preParsingHookHandler } from "fastify";

const MiB = 1024 * 1024;
export const MCP_BODY_LIMIT = 24 * MiB;
const LISTEN_LIMIT = 32 * 1024;

/**
 * A single non-Latin-1 character otherwise makes V8 flatten a 22 MiB
 * attachment envelope as a 44 MiB string before JSON.parse. Escape UTF-16
 * code units incrementally. Fastify still performs the actual JSON and
 * prototype-pollution checks and enforces its limit on the expanded bytes.
 */
class JsonUpload {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private trailingEscape = false;

  encode(chunk?: Buffer): Buffer {
    const text = this.decoder.decode(chunk, { stream: !!chunk });
    const escapedAt = (offset: number) => {
      let escaped = false;
      while (offset > 0 && text[offset - 1] === "\\") {
        escaped = !escaped;
        offset--;
      }
      return offset === 0 ? this.trailingEscape !== escaped : escaped;
    };
    const result = text.replace(/[^\x00-\x7f]/g, (unit: string, offset: number) => {
      if (escapedAt(offset)) throw new Error("Invalid JSON escape");
      return "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0");
    });
    this.trailingEscape = escapedAt(text.length);
    // Passing a string here can keep two-byte substrings alive even after
    // escaping. Reuse ordinary ASCII chunks, narrow only the changed ones.
    return chunk && text === result && result.length === chunk.length ? chunk : Buffer.from(result, "ascii");
  }
}

/**
 * Reserve large uploads before Fastify materializes JSON. An attachment can
 * coexist as UTF-8, a parsed string, and the encoded upstream POST. Small
 * control requests must still be able to cancel a full-size call.
 */
export function mcpBodyBudget(limit = MCP_BODY_LIMIT): preParsingHookHandler {
  let used = 0;
  return (request, reply, payload, done) => {
    const declared = Number(request.headers["content-length"]);
    const method = request.headers["mcp-method"];
    const ceiling = method === "subscriptions/listen" || (typeof method === "string" && method.startsWith("tasks/"))
      ? LISTEN_LIMIT : MCP_BODY_LIMIT;
    let reserved = 0;
    const release = () => {
      used -= reserved;
      reserved = 0;
      reply.raw.off("finish", release);
      reply.raw.off("close", release);
    };
    const reserve = (size: number) => {
      if (size > ceiling) return Object.assign(new Error("MCP body too large"), { statusCode: 413 });
      if (size <= MiB) return;
      if (used - reserved + size > limit) {
        reply.header("Retry-After", "1");
        return Object.assign(new Error("MCP upload capacity reached"), { statusCode: 429 });
      }
      if (!reserved) {
        reply.raw.once("finish", release);
        reply.raw.once("close", release);
      }
      used += size - reserved;
      reserved = size;
    };
    const known = Number.isFinite(declared);
    if (known) {
      const error = reserve(declared);
      if (error || declared <= MiB) return done(error ?? null, payload);
    }

    // Preserve the original wire length for Fastify's Content-Length check.
    const json = /^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "") ? new JsonUpload() : undefined;
    const invalid = () => Object.assign(new Error("Invalid MCP JSON"), { statusCode: 400 });
    const counter = Object.assign(new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        counter.receivedEncodedLength += chunk.byteLength;
        const error = known ? undefined : reserve(counter.receivedEncodedLength);
        if (error) return callback(error);
        let data;
        try { data = json ? json.encode(chunk) : chunk; }
        catch { return callback(invalid()); }
        callback(null, data);
      },
      flush(callback) {
        try { json?.encode(); } catch { return callback(invalid()); }
        callback();
      },
    }), { receivedEncodedLength: 0 });
    payload.once("error", error => counter.destroy(error));
    request.raw.once("aborted", () => counter.destroy());
    done(null, payload.pipe(counter));
  };
}
