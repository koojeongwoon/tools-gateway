import { createHash } from "node:crypto";
import { InMemoryResponseCacheStore, type CacheEntry, type CacheKey, type PriorDiscovery } from "@modelcontextprotocol/client";

type Snapshot = { data: Buffer; expiresAt: number };

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * One budget for all authorization partitions. Only owned UTF-8 bytes and
 * fixed-size keys survive a request. Never hold a Client, transport, schema
 * validator, raw credential, or a closure over the request in this map.
 */
export class DiscoveryCache {
  private readonly entries = new Map<string, Snapshot>();
  private used = 0;

  constructor(
    private readonly maxBytes = 2 * 1024 * 1024,
    private readonly maxEntries = 128,
    private readonly maxEntryBytes = 256 * 1024,
    private readonly now = Date.now,
  ) {}

  get stats() { return { entries: this.entries.size, bytes: this.used }; }

  read(key: string): string | undefined {
    const item = this.entries.get(key);
    if (!item) return;
    if (item.expiresAt <= this.now()) {
      this.drop(key);
      return;
    }
    this.entries.delete(key);
    this.entries.set(key, item);
    return item.data.toString();
  }

  write(key: string, value: string, expiresAt: number): void {
    this.drop(key);
    const size = Buffer.byteLength(value);
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now() || this.maxEntries < 1 ||
        size > Math.min(this.maxEntryBytes, this.maxBytes)) return;
    while (this.entries.size >= this.maxEntries || this.used + size > this.maxBytes) {
      this.drop(this.entries.keys().next().value!);
    }
    // Do not pin a larger pooled slab behind a small surviving entry.
    const data = Buffer.alloc(size);
    data.write(value);
    this.entries.set(key, { data, expiresAt });
    this.used += size;
  }

  drop(key: string): void {
    const prior = this.entries.get(key);
    if (prior) this.used -= prior.data.length;
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.used = 0;
  }
}

const TOOL_TTL_MS = 15_000;
const cacheIdentity = (key: CacheKey) => fingerprint([key.partition ?? "", key.params ?? ""]);

/**
 * Keep the SDK's local derived indexes even for ttlMs=0 or oversize lists.
 * The outer partition applies to BOTH public and private SDK cache scopes.
 */
export class DiscoverySession extends InMemoryResponseCacheStore {
  constructor(private readonly pool: DiscoveryCache, private readonly partition: string) {
    super({ maxEntries: 1 });
  }

  prior(): PriorDiscovery | undefined {
    const saved = this.pool.read(this.partition);
    return saved ? JSON.parse(saved) as PriorDiscovery : undefined;
  }

  remember(prior: PriorDiscovery): void {
    this.pool.write(this.partition, JSON.stringify(prior), Date.now() + 60_000);
  }

  invalidate(): void {
    this.pool.drop(this.partition);
    this.pool.drop(this.partition + "/tools");
  }

  override get(key: CacheKey): CacheEntry | undefined {
    const local = super.get(key);
    if (local || key.method !== "tools/list") return local;
    const saved = this.pool.read(this.partition + "/tools");
    if (!saved) return;
    const { identity, entry } = JSON.parse(saved);
    if (identity !== cacheIdentity(key)) return;
    super.set(key, entry);
    return super.get(key);
  }

  override set(key: CacheKey, entry: Parameters<InMemoryResponseCacheStore["set"]>[1]): number {
    if (key.method === "tools/list") {
      const address = this.partition + "/tools";
      const expiresAt = Math.min(entry.expiresAt ?? 0, Date.now() + TOOL_TTL_MS);
      if (entry.value.length <= 256 * 1024 && expiresAt > Date.now()) {
        this.pool.write(address, JSON.stringify({
          identity: cacheIdentity(key), entry: { ...entry, expiresAt },
        }), expiresAt);
      } else this.pool.drop(address);
    }
    return super.set(key, entry);
  }

  override delete(key: CacheKey): void {
    super.delete(key);
    if (key.method === "tools/list") this.pool.drop(this.partition + "/tools");
  }
}
