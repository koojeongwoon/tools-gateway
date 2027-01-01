import type { Tool } from "@modelcontextprotocol/client";
import { sanitizeToolResult } from "../policy/toolOutputSanitizer.js";

const statusKeys = ["openai/toolInvocation/invoking", "openai/toolInvocation/invoked"];

/** Presentation only. A provider cannot declare Gateway UI bindings or execution capabilities. */
export function toolPresentation(tool: Tool) {
  const icons = tool.icons?.filter(({ src }) =>
    src.length <= 16_384 && /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i.test(src),
  ).slice(0, 2).map(({ src, theme, sizes }) => ({
    src, mimeType: src.slice(5, src.indexOf(";")),
    ...(theme && { theme }),
    ...(sizes && { sizes: sizes.filter(size => /^\d{1,4}x\d{1,4}$/.test(size)).slice(0, 4) }),
  }));
  const meta: Record<string, string> = {};
  for (const key of statusKeys) {
    const value = tool._meta?.[key];
    if (typeof value === "string") meta[key] = sanitizeToolResult(value.slice(0, 64));
  }
  return {
    ...(tool.title && { title: tool.title }),
    ...(tool.description && { description: tool.description }),
    ...(tool.annotations && { annotations: tool.annotations }),
    ...(icons?.length && { icons }),
    ...(Object.keys(meta).length && { _meta: meta }),
  };
}
