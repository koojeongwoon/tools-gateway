import { createHash } from "node:crypto";

// Stateless legacy clients can reuse IDs across simultaneous connections.
// Never guess which request to abort when the ID is ambiguous.
export class LegacyCancellation {
  private readonly active = new Map<string, Set<AbortController>>();
  private size = 0;

  constructor(private readonly capacity = 256) {}

  private key(token: string, id: string | number) {
    return createHash("sha256").update(JSON.stringify([token, id])).digest("hex");
  }

  track(token: string, id: string | number, controller: AbortController) {
    if (this.size >= this.capacity) {
      throw Object.assign(new Error("MCP legacy call capacity reached"), { statusCode: 429 });
    }
    const key = this.key(token, id);
    const pending = this.active.get(key) ?? new Set<AbortController>();
    this.active.set(key, pending);
    if (!pending.has(controller)) {
      pending.add(controller);
      this.size++;
    }
    return () => {
      if (!pending.delete(controller)) return;
      this.size--;
      if (!pending.size) this.active.delete(key);
    };
  }

  cancel(token: string, id: string | number) {
    const pending = this.active.get(this.key(token, id));
    if (pending?.size === 1) pending.values().next().value?.abort();
  }
}
