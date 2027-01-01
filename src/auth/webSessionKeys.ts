import { createHash } from "node:crypto";

export function webSessionKey(id: string): string {
  return "tg:web:session:" + createHash("sha256").update(id).digest("hex");
}

export function webSessionKeys(key: string): [string, string] {
  return [key, key + ":mcp"];
}
