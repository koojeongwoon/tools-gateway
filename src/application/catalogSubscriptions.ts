import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { RequestToolRegistry } from "./requestToolRegistryBuilder.js";
import type { CatalogListing } from "./catalogService.js";
import type { ToolAccessPolicy } from "../domain/toolAccessPolicy.js";
import { toolPresentation } from "../domain/toolPresentation.js";

export interface ChangeFilter {
  toolsListChanged?: boolean;
  resourcesListChanged?: boolean;
  promptsListChanged?: boolean;
}

export interface ChangeSink {
  toolsChanged(): void;
  resourcesChanged(): void;
  promptsChanged(): void;
}

export interface Snapshot {
  tools?: string;
  resources?: string;
  prompts?: string;
}

function digest(items: Iterable<unknown>) {
  const hash = createHash("sha256");
  for (const item of items) hash.update(JSON.stringify(item)).update("\n");
  return hash.digest("hex");
}

// Fingerprint only visible definitions. No call result, prompt content, or
// resource body is read, and only the digests survive the interval.
export async function snapshot(
  view: RequestToolRegistry, policy: ToolAccessPolicy, catalog: CatalogListing,
  filter: ChangeFilter, signal: AbortSignal,
): Promise<Snapshot> {
  const result: Snapshot = {};
  if (filter.toolsListChanged) {
    result.tools = digest(view.registry.list().filter(t => policy.allows(t.publicName)).map(t => [
      t.publicName, t.inputSchema, t.outputSchema, toolPresentation(t),
    ]));
  }
  if (filter.promptsListChanged) result.prompts = digest(await catalog.prompts({ signal }));
  if (filter.resourcesListChanged) result.resources = digest(await catalog.resources({ signal }));
  return result;
}

export function publishChanges(before: Snapshot, after: Snapshot, sink: ChangeSink) {
  if (before.tools !== after.tools) sink.toolsChanged();
  if (before.prompts !== after.prompts) sink.promptsChanged();
  if (before.resources !== after.resources) sink.resourcesChanged();
}

export type Sample = (signal: AbortSignal) => Promise<Snapshot>;

/** Admission and lifecycle span request-local SDK handlers. No shared event bus across principals. */
export class CatalogSubscriptions {
  private readonly active = new Map<AbortController, string>();
  private stopping = false;

  constructor(
    private readonly intervalMs = 15_000,
    private readonly lifetimeMs = 300_000,
    private readonly capacity = 8,
    private readonly perUser = 2,
  ) {}

  get size() { return this.active.size; }

  acquire(user: string) {
    if (this.stopping || this.size >= this.capacity ||
        [...this.active.values()].filter(id => id === user).length >= this.perUser) return;
    const controller = new AbortController();
    this.active.set(controller, user);
    const timer = setTimeout(() => controller.abort(), this.lifetimeMs).unref();
    let running: Promise<void> | undefined;
    const release = async () => {
      clearTimeout(timer);
      controller.abort();
      // Keep the slot until any in-flight sample has released its connections.
      await running?.catch(() => {});
      this.active.delete(controller);
    };
    const { signal } = controller;
    const poll = async (sample: Sample, sink: ChangeSink) => {
      let previous: Snapshot | undefined;
      while (!signal.aborted) {
        const current = await sample(signal);
        if (signal.aborted) return;
        if (previous) publishChanges(previous, current, sink);
        previous = current;
        await delay(this.intervalMs, undefined, { signal, ref: false });
      }
    };
    const watch = (sample: Sample, sink: ChangeSink) => running ??= poll(sample, sink);
    return { signal, release, watch };
  }

  shutdown() {
    this.stopping = true;
    for (const controller of this.active.keys()) controller.abort();
  }
}

export type SubscriptionLease = NonNullable<ReturnType<CatalogSubscriptions["acquire"]>>;
