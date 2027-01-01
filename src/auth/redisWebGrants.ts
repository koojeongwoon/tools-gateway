import type { RedisClientType } from "redis";
import type { WebGrant, WebGrantStore, WebLogin } from "../application/webMcpDelegation.js";
import type { EnvelopeCrypto } from "../crypto/envelopeCrypto.js";
import { webSessionKey, webSessionKeys } from "./webSessionKeys.js";

// The encrypted entry doubles as a unique compare-and-swap revision. A late
// callback or refresh cannot recreate a grant after disconnect or logout.
const replace = `
  local ttl = redis.call('PTTL', KEYS[1])
  if ttl <= 0 then return 0 end
  if ARGV[1] ~= '' and redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
  if ARGV[2] == '' then return redis.call('DEL', KEYS[2]) end
  redis.call('SET', KEYS[2], ARGV[2], 'PX', math.min(ttl, tonumber(ARGV[3])))
  return 1
`;

function binding({ id, session }: WebLogin) {
  return JSON.stringify([webSessionKey(id), session.tenantId, session.subject, session.userVersion]);
}

export class RedisWebGrants implements WebGrantStore {
  private readonly redis: Pick<RedisClientType, "get" | "eval" | "isReady">;
  private active = 0;

  constructor(redis: Pick<RedisClientType, "withCommandOptions">, private readonly cipher: EnvelopeCrypto) {
    this.redis = redis.withCommandOptions({ timeout: 2000 });
  }

  private async command<T>(run: () => Promise<T>): Promise<T> {
    if (!this.redis.isReady || this.active >= 32) throw new Error("MCP grant store busy");
    this.active++;
    try { return await run(); }
    finally { this.active--; }
  }

  async read(login: WebLogin) {
    const keys = webSessionKeys(webSessionKey(login.id));
    const revision = await this.command(() => this.redis.get(keys[1]));
    if (!revision) return;
    try {
      if (revision.length > 48 * 1024) throw new Error("Oversized grant");
      const record = JSON.parse(this.cipher.decrypt(JSON.parse(revision))) as { owner: string; value: WebGrant };
      if (record.owner === binding(login)) return { revision, value: record.value };
    } catch { /* Key rotation or corrupt ciphertext requires fresh consent. */ }
    await this.remove(login, revision);
    return;
  }

  async put(login: WebLogin, value: WebGrant, seconds: number, expected?: string) {
    const raw = JSON.stringify({ owner: binding(login), value });
    if (Buffer.byteLength(raw) > 23 * 1024) throw new Error("Oversized grant");
    const sealed = this.cipher.encrypt(raw);
    const revision = JSON.stringify(sealed);
    const saved = await this.command(() => this.redis.eval(replace, { keys: webSessionKeys(webSessionKey(login.id)),
      arguments: [expected ?? "", revision, String(seconds * 1000)] }));
    return saved === 1 ? revision : undefined;
  }

  async remove(login: WebLogin, expected?: string) {
    await this.command(() => this.redis.eval(replace, { keys: webSessionKeys(webSessionKey(login.id)),
      arguments: [expected ?? "", "", "0"] }));
  }
}
