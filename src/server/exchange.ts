import type { ServerContext } from "@modelcontextprotocol/server";
import type { Exchange } from "../domain/upstreamConnection.js";
import { sanitizeToolResult } from "../policy/toolOutputSanitizer.js";

/** Progress tokens belong to one hop. Never forward the upstream's token or _meta. */
export function exchangeFor({ mcpReq }: ServerContext, disconnect?: AbortSignal): Exchange {
  const signal = disconnect ? AbortSignal.any([disconnect, mcpReq.signal]) : mcpReq.signal;
  const progressToken = mcpReq._meta?.progressToken;
  if (progressToken === undefined || (typeof progressToken === "string" && progressToken.length > 256)) return { signal };
  let last = -Infinity;
  let nextAt = 0;
  let pending = false;
  let sent = 0;
  return {
    signal,
    progress({ progress, total, message }) {
      // Bound notification traffic even if an upstream emits faster than the reader.
      if (signal.aborted || pending || sent >= 256 || !Number.isFinite(progress) || progress <= last) return;
      if (performance.now() < nextAt && progress !== total) return;
      last = progress;
      nextAt = performance.now() + 100;
      sent++;
      pending = true;
      void mcpReq.notify({ method: "notifications/progress", params: {
        progressToken, progress,
        ...(Number.isFinite(total) && { total }),
        ...(message && { message: sanitizeToolResult(message.slice(0, 512)) }),
      } }).catch(() => {}).finally(() => { pending = false; });
    },
  };
}
