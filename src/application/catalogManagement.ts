import type { AuthenticatedPrincipal } from "../auth/scopeGuard.js";
import type { GatewayConfig } from "../config/upstreamConfig.js";
import { visibleCatalog, type Catalog } from "../domain/catalog.js";
import {
  assertSelection, canManageCatalog, catalogServer, CatalogError, effectiveSelection, policyVersion,
  proposedSelection, publicBinding, unambiguous, type CatalogServer, type Kind, type Publication, type Selection,
} from "../domain/catalogPublication.js";
import { currentGrants, enterpriseAccess } from "../domain/enterpriseAccess.js";
import { sanitizeToolResult } from "../policy/toolOutputSanitizer.js";
import { customConfig, type CustomMcpUpstream } from "./requestToolRegistryBuilder.js";

export interface CatalogState {
  admin: boolean;
  custom: CustomMcpUpstream[];
  sharedPolicies: Map<string, Publication>;
  personalPolicies: Map<string, Publication>;
}

export interface PublicationStore {
  load(userId: string, management: boolean, sourceId?: string): Promise<CatalogState>;
  replace(userId: string, server: CatalogServer, revision: string | undefined, selections: Selection[]): Promise<Publication>;
}

export interface CatalogActor {
  userId: string;
  mcpToken?(signal: AbortSignal): Promise<string | undefined>;
}

export type ScanStatus = "ok" | "unsupported" | "unavailable" | "limit" | "login" | "denied" | "busy";
export interface Scan {
  resource: ScanStatus;
  prompt: ScanStatus;
  entries: Array<{ kind: Kind; target: string; name: string; description?: string | undefined }>;
}
export interface CatalogProbe {
  scan(server: CatalogServer, actor: CatalogActor, signal: AbortSignal): Promise<Scan>;
}

export interface CatalogReader {
  visible(principal: AuthenticatedPrincipal, delimiter: string): Promise<Catalog>;
}

type Source = { server: CatalogServer; stored: Publication | undefined };

function descriptor({ server, stored }: Source) {
  return {
    id: server.upstream.id, prefix: server.upstream.toolPrefix, personal: server.personal,
    version: policyVersion(server, stored),
    origin: !stored ? (server.defaults.length ? "yaml" : "default")
      : stored.signature === server.signature ? "managed" : "changed",
    count: effectiveSelection(server, stored).length,
  };
}

function clean(value: string): string {
  return sanitizeToolResult(value.slice(0, 240).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " "));
}

function candidates({ server, stored }: Source, scan: Scan) {
  const saved = new Map(effectiveSelection(server, stored).map(item => [item.key, item]));
  const entries = new Map<string, { selection: Selection; name: string; description: string; found: boolean }>();
  for (const { kind, target, name, description } of scan.entries) {
    if (!target || target.length > 2048 || /[\u0000-\u001f]/.test(target) ||
        (kind === "resource" && !URL.canParse(target))) continue;
    const proposed = proposedSelection(server, kind, target, clean(name));
    const selection = saved.get(proposed.key) ?? proposed;
    entries.set(selection.key, { selection, name: clean(name), description: clean(description ?? ""), found: true });
  }
  // Keep saved entries removable even when an upstream is down or a list has shrunk.
  for (const selection of saved.values()) {
    if (!entries.has(selection.key)) entries.set(selection.key, {
      selection, name: selection.alias, description: "", found: false,
    });
  }
  return entries;
}

export class CatalogManagement implements CatalogReader {
  private readonly shared: CatalogServer[];
  private readonly active = new Set<string>();

  constructor(
    private readonly config: GatewayConfig,
    tenant: string,
    private readonly store: PublicationStore,
    private readonly probe: CatalogProbe,
  ) {
    this.shared = config.upstreams.filter(s => canManageCatalog(s, tenant)).map(s => catalogServer(s));
  }

  private async sources(userId: string, management: boolean, sourceId?: string): Promise<Source[]> {
    if (enterpriseAccess(this.config, userId)?.organization) throw new CatalogError(403, "managed_account");
    const state = await this.store.load(userId, management, sourceId);
    const shared = management && !state.admin ? [] : this.shared.filter(s => !sourceId || s.upstream.id === sourceId);
    const sources = shared.map(server => ({ server, stored: state.sharedPolicies.get(server.upstream.id) }));
    for (const custom of state.custom) {
      if (!custom.isEnabled || custom.toolPrefix === "gateway" ||
          this.config.upstreams.some(s => s.toolPrefix === custom.toolPrefix || s.id === custom.id)) continue;
      const server = catalogServer(customConfig(custom), true, custom.updatedAt);
      sources.push({ server, stored: state.personalPolicies.get(custom.id) });
    }
    return sources;
  }

  async visible(principal: AuthenticatedPrincipal, delimiter: string): Promise<Catalog> {
    if (enterpriseAccess(this.config, principal.userId)?.organization) return { resources: [], prompts: [] };
    const grants = currentGrants(this.config, principal);
    const catalog: Catalog = { resources: [], prompts: [] };
    for (const { server, stored } of await this.sources(principal.userId, false)) {
      if (!stored) {
        const yaml = visibleCatalog([server.upstream], grants, delimiter);
        catalog.resources.push(...yaml.resources);
        catalog.prompts.push(...yaml.prompts);
        continue;
      }
      const policy = server.personal ? grants.withAllowedPattern(server.upstream.toolPrefix + ".*") : grants;
      const selections = effectiveSelection(server, stored);
      assertSelection(selections, server.upstream.toolPrefix);
      for (const item of selections) {
        const binding = publicBinding(server, item, delimiter);
        if (!policy.allows(binding.grant)) continue;
        (item.kind === "resource" ? catalog.resources : catalog.prompts).push(binding);
      }
    }
    return unambiguous(catalog);
  }

  async list(actor: CatalogActor) {
    return (await this.sources(actor.userId, true)).map(descriptor);
  }

  private async find(actor: CatalogActor, id: string): Promise<Source> {
    const source = (await this.sources(actor.userId, true, id)).find(s => s.server.upstream.id === id);
    if (!source) throw new CatalogError(404, "unknown_server");
    return source;
  }

  private async scan(source: Source, actor: CatalogActor, signal: AbortSignal) {
    const { server } = source;
    const key = JSON.stringify([actor.userId, server.upstream.id]);
    if (this.active.size >= 2 || this.active.has(key)) throw new CatalogError(429, "scan_busy");
    this.active.add(key);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 12_000).unref();
    try {
      signal.throwIfAborted();
      return await this.probe.scan(server, actor, AbortSignal.any([signal, deadline.signal]));
    } finally {
      clearTimeout(timer);
      this.active.delete(key);
    }
  }

  async inspect(actor: CatalogActor, id: string, signal: AbortSignal) {
    const source = await this.find(actor, id);
    const scan = await this.scan(source, actor, signal);
    const selected = new Set(effectiveSelection(source.server, source.stored).map(item => item.key));
    return {
      ...descriptor(source), resource: scan.resource, prompt: scan.prompt,
      items: [...candidates(source, scan).values()].map(({ selection, ...item }) => {
        const { exposed, grant } = publicBinding(source.server, selection, ".");
        return { ...item, kind: selection.kind, key: selection.key, exposed, grant, selected: selected.has(selection.key) };
      }),
    };
  }

  async save(actor: CatalogActor, id: string, version: string, keys: string[], signal: AbortSignal) {
    const source = await this.find(actor, id);
    const { server, stored } = source;
    if (policyVersion(server, stored) !== version) throw new CatalogError(409, "version_conflict");
    const allowed = new Map(effectiveSelection(server, stored).map(item => [item.key, item]));
    if (keys.some(key => !allowed.has(key))) {
      const scan = await this.scan(source, actor, signal);
      for (const { selection } of candidates(source, scan).values()) allowed.set(selection.key, selection);
    }
    const selections = keys.map(key => {
      const item = allowed.get(key);
      if (!item) throw new CatalogError(409, "catalog_changed");
      return item;
    });
    assertSelection(selections, server.upstream.toolPrefix);
    signal.throwIfAborted();
    const next = await this.store.replace(actor.userId, server, stored?.revision, selections);
    return descriptor({ server, stored: next });
  }
}
