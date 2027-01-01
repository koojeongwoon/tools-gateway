import type { AuthenticatedPrincipal } from "../auth/scopeGuard.js";
import type { GatewayConfig } from "../config/upstreamConfig.js";
import { visibleCatalog, type Catalog } from "../domain/catalog.js";
import { currentGrants, enterpriseAccess } from "../domain/enterpriseAccess.js";
import { ToolAccessPolicy } from "../domain/toolAccessPolicy.js";
import { CatalogListing } from "./catalogService.js";
import { snapshot, type ChangeFilter } from "./catalogSubscriptions.js";
import type { RequestLogger, RequestToolRegistryBuilder } from "./requestToolRegistryBuilder.js";

interface DiscoveryPorts {
  config: GatewayConfig;
  requestToolRegistryBuilder: Pick<RequestToolRegistryBuilder, "build">;
  smartDispatch: boolean;
}

/** The same policy projection drives discovery, dispatch and change detection. */
export class GatewayDiscovery {
  readonly access;
  readonly grants;
  readonly catalog: Catalog;

  constructor(
    private readonly ports: DiscoveryPorts,
    private readonly principal: AuthenticatedPrincipal,
    private readonly delimiter: string,
  ) {
    this.access = enterpriseAccess(ports.config, principal.userId);
    this.grants = currentGrants(ports.config, principal);
    this.catalog = this.access?.organization ? { prompts: [], resources: [] }
      : visibleCatalog(ports.config.upstreams, this.grants, delimiter);
  }

  policy(prefixes: readonly string[]) {
    const config = this.ports.config.toolPolicy;
    return new ToolAccessPolicy({
      globalConfig: {
        ...config,
        allow: [
          ...config.allow,
          ...(this.ports.smartDispatch ? ["gateway.smart_dispatch"] : []),
          ...prefixes.map(prefix => prefix + ".*"),
        ],
      },
      principal: this.principal,
      restriction: this.access?.allows,
    });
  }

  get canListen() {
    return this.principal.scopes.some(scope => scope.startsWith("tool:")) && this.principal.toolPatterns.length > 0;
  }

  // Narrow catalog-only requests before IAM exchange or opening a custom endpoint.
  catalogSources(method: string, address?: unknown) {
    const entries = method.startsWith("prompts/") ? this.catalog.prompts : this.catalog.resources;
    const list = method.endsWith("/list") && method !== "resources/templates/list";
    return new Set(entries.filter(binding => list || binding.exposed === address).map(binding => binding.id));
  }

  async sample(
    reverify: () => Promise<AuthenticatedPrincipal>, token: string, logger: RequestLogger,
    filter: ChangeFilter, signal: AbortSignal,
  ) {
    const user = await reverify();
    const current = new GatewayDiscovery(this.ports, user, this.delimiter);
    if (!current.canListen) throw new Error("Subscription grants revoked");
    const sources = new Set([
      ...(filter.promptsListChanged ? current.catalog.prompts : []),
      ...(filter.resourcesListChanged ? current.catalog.resources : []),
    ].map(entry => entry.id));
    if (!filter.toolsListChanged && !sources.size) return {};
    const view = await this.ports.requestToolRegistryBuilder.build(user, logger, token,
      current.access ? { access: current.access, grants: current.grants } : undefined,
      { signal, refresh: true, ...(!filter.toolsListChanged && { catalogSources: sources }) });
    try {
      return await snapshot(view, current.policy(view.activeCustomPrefixes),
        new CatalogListing(view.registry, current.catalog), filter, signal);
    } finally {
      await view.close();
    }
  }
}
