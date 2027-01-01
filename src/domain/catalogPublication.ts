import { createHash } from "node:crypto";
import type { UpstreamConfig } from "../config/upstreamConfig.js";
import type { Binding, Catalog } from "./catalog.js";

export type Kind = "resource" | "prompt";
export interface Selection {
  kind: Kind;
  key: string;
  alias: string;
}

export interface Publication {
  signature: string;
  revision: string;
  selections: Selection[];
}

export interface CatalogServer {
  upstream: UpstreamConfig;
  personal: boolean;
  signature: string;
  defaults: Selection[];
}

export class CatalogError extends Error {
  constructor(readonly status: number, readonly reason: string) { super(reason); }
}

function digest(data: unknown): string {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

export const entryKey = (kind: Kind, target: string) => digest([kind, target]);

export function canManageCatalog(source: UpstreamConfig, tenant: string) {
  return source.enabled && !source.payloadContract && source.toolPrefix.length <= 70 &&
    (source.auth.mode !== "gateway-delegation" ||
     (!source.auth.targetOrganizationId && source.auth.targetTenantId === tenant));
}

export function catalogServer(upstream: UpstreamConfig, personal = false, updatedAt?: string): CatalogServer {
  const { id, toolPrefix, endpoint, transport, auth, headers, catalog } = upstream;
  const defaults: Selection[] = [
    ...(catalog?.resources ?? []).map(({ name, uri }) =>
      ({ kind: "resource" as const, alias: name, key: entryKey("resource", uri) })),
    ...(catalog?.prompts ?? []).map(name =>
      ({ kind: "prompt" as const, alias: name, key: entryKey("prompt", name) })),
  ];
  // Changing the destination must never transfer approval to a different server.
  return { upstream, personal, defaults,
    signature: digest([id, toolPrefix, personal, endpoint, transport, auth, headers, updatedAt]) };
}

export function effectiveSelection(server: CatalogServer, stored?: Publication) {
  if (!stored) return server.defaults;
  return server.signature === stored.signature ? stored.selections : [];
}

export function policyVersion(server: CatalogServer, stored?: Publication) {
  return digest([server.signature, stored?.revision ?? server.defaults]);
}

export function proposedSelection(server: CatalogServer, kind: Kind, target: string, label: string): Selection {
  const key = entryKey(kind, target);
  const configured = server.defaults.find(item => item.key === key);
  if (configured) return configured;
  const max = Math.min(80, 90 - server.upstream.toolPrefix.length);
  const simple = /^[a-zA-Z0-9_-]+$/.test(label) && label.length <= max;
  // URI identity, not a mutable resource display name, disambiguates identical labels.
  const suffix = "-" + key.slice(0, 12);
  const stem = label.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || kind;
  const alias = kind === "prompt" && simple ? label : stem.slice(0, max - suffix.length) + suffix;
  return { key, kind, alias };
}

export function publicBinding(server: CatalogServer, item: Selection, delimiter: string): Binding {
  const { id, toolPrefix: prefix } = server.upstream;
  return {
    id, prefix, grant: prefix + "." + item.kind + "." + item.alias,
    exposed: item.kind === "resource" ? "gateway://" + prefix + "/" + item.alias : prefix + delimiter + item.alias,
    target: item.key, discovered: true,
  };
}

export function assertSelection(selections: readonly Selection[], prefix: string) {
  const names = new Set<string>(), keys = new Set<string>();
  let resources = 0;
  for (const { kind, key, alias } of selections) {
    const name = kind + "." + alias;
    if ((kind !== "resource" && kind !== "prompt") || !/^[a-zA-Z0-9_-]{1,80}$/.test(alias) ||
        prefix.length + alias.length + 10 > 100 || !/^[a-f0-9]{64}$/.test(key) ||
        names.has(name) || keys.has(key)) throw new CatalogError(409, "invalid_selection");
    if (kind === "resource") resources++;
    names.add(name);
    keys.add(key);
  }
  if (resources > 128 || selections.length - resources > 128) throw new CatalogError(422, "selection_limit");
}

// A flat client cannot distinguish a_b.c from a.b_c. Never route one to the other.
export function unambiguous(catalog: Catalog): Catalog {
  const names = new Set<string>(), conflicts = new Set<string>();
  for (const item of catalog.prompts) {
    if (names.has(item.exposed)) conflicts.add(item.exposed);
    names.add(item.exposed);
  }
  return { resources: catalog.resources, prompts: catalog.prompts.filter(item => !conflicts.has(item.exposed)) };
}
