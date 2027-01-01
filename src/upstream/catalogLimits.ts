export class CatalogLimit extends Error {
  constructor() { super("Catalog discovery limit exceeded"); }
}

const metadataBytes = 256 * 1024;
const metadataMethods = new Set(["resources/list", "prompts/list", "server/discover", "initialize"]);
const contentMethods = new Set(["resources/read", "prompts/get"]);

// The SDK serializes method before params. Avoid parsing tool arguments or allocating a second upload.
export function catalogResponseLimit(body: BodyInit | null | undefined) {
  if (typeof body !== "string") return;
  const start = body.slice(0, 128);
  const index = start.indexOf('"method":"');
  if (index < 0) return;
  const method = start.slice(index + 10, start.indexOf('"', index + 10));
  if (metadataMethods.has(method)) return metadataBytes;
  if (method === "tasks/get") return 512 * 1024;
  if (method === "tasks/update" || method === "tasks/cancel") return 32 * 1024;
  if (contentMethods.has(method)) return 3 * 1024 * 1024;
}

/** Count decoded bytes before the SDK can buffer JSON or an SSE event, even for chunked/gzip responses. */
export function boundResponse(response: Response, limit = metadataBytes): Response {
  if (!response.body) return response;
  if (Number(response.headers.get("content-length")) > limit) {
    void response.body.cancel().catch(() => {});
    throw new CatalogLimit();
  }
  let bytes = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > limit) throw new CatalogLimit();
      controller.enqueue(chunk);
    },
  }));
  return new Response(body, { headers: response.headers, status: response.status, statusText: response.statusText });
}

type Page<T> = { items: T[]; nextCursor?: string | undefined };

/** The SDK auto-aggregates lists without a cursor. Ask for individual pages, including the first. */
export async function catalogPages<T>(fetchPage: (params: { cursor?: string }) => Promise<Page<T>>): Promise<T[]> {
  const entries: T[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  let params = {};
  for (let page = 0; page < 8; page++) {
    const { items, nextCursor } = await fetchPage(params);
    bytes += Buffer.byteLength(JSON.stringify(items));
    if (bytes > metadataBytes || entries.length + items.length > 256) throw new CatalogLimit();
    entries.push(...items);
    if (nextCursor === undefined) return entries;
    if (!nextCursor || nextCursor.length > 1024 || seen.has(nextCursor)) throw new CatalogLimit();
    seen.add(nextCursor);
    params = { cursor: nextCursor };
  }
  throw new CatalogLimit();
}
