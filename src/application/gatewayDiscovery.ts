import type { AuthenticatedPrincipal } from "../auth/scopeGuard.js";
import type { GatewayConfig } from "../config/upstreamConfig.js";
import type { CatalogReader } from "./catalogManagement.js";
import { visibleCatalog, type Binding, type Catalog } from "../domain/catalog.js";
import { currentGrants, enterpriseAccess } from "../domain/enterpriseAccess.js";
import { ToolAccessPolicy } from "../domain/toolAccessPolicy.js";
import { executionMode } from "../domain/clientPolicy.js";
import { CatalogListing } from "./catalogService.js";
import { snapshot, type ChangeFilter } from "./catalogSubscriptions.js";
import type { RequestLogger, RequestToolRegistryBuilder } from "./requestToolRegistryBuilder.js";

interface DiscoveryPorts {
  config: GatewayConfig;
  requestToolRegistryBuilder: Pick<RequestToolRegistryBuilder, "build">;
  smartDispatch: boolean;
  catalogReader?: CatalogReader | undefined;
}

/** The same policy projection drives discovery, dispatch and change detection. */
export class GatewayDiscovery {
  readonly access;
  readonly grants;
  readonly catalog: Catalog;

  static async forRequest(
    ports: DiscoveryPorts, principal: AuthenticatedPrincipal, delimiter: string, needsCatalog: boolean,
  ) {
    const catalog = needsCatalog && ports.catalogReader && !enterpriseAccess(ports.config, principal.userId)?.organization
      ? await ports.catalogReader.visible(principal, delimiter) : undefined;
    return new GatewayDiscovery(ports, principal, delimiter, catalog);
  }

  private constructor(
    private readonly ports: DiscoveryPorts,
    private readonly principal: AuthenticatedPrincipal,
    private readonly delimiter: string,
    catalog?: Catalog,
  ) {
    this.access = enterpriseAccess(ports.config, principal.userId);
    this.grants = currentGrants(ports.config, principal);
    this.catalog = this.access?.organization ? { prompts: [], resources: [] }
      : catalog ?? visibleCatalog(ports.config.upstreams, this.grants, delimiter);
  }

  async recheck(principal: AuthenticatedPrincipal, binding: Binding) {
    const current = await GatewayDiscovery.forRequest(this.ports, principal, this.delimiter, true);
    const matches = (item: Binding) => item.id === binding.id && item.grant === binding.grant &&
      item.target === binding.target && item.exposed === binding.exposed && item.discovered === binding.discovered;
    if (!current.catalog.resources.some(matches) && !current.catalog.prompts.some(matches)) {
      throw new Error("Catalog permission changed");
    }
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
      restriction: name => (!this.access || this.access.allows(name)) &&
        executionMode(this.principal, name) !== "deny",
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
    const current = await GatewayDiscovery.forRequest(this.ports, user, this.delimiter,
      !!(filter.resourcesListChanged || filter.promptsListChanged));
    if (!current.canListen) throw new Error("Subscription grants revoked");
    const sources = new Set([
      ...(filter.promptsListChanged ? current.catalog.prompts : []),
      ...(filter.resourcesListChanged ? current.catalog.resources : []),
    ].map(entry => entry.id));
    if (!filter.toolsListChanged && !sources.size) return {};
    const view = await this.ports.requestToolRegistryBuilder.build(user, logger, token,
      current.access ? { access: current.access, grants: current.grants } : undefined,
      { signal, refresh: true, ...(filter.toolsListChanged ? { additionalCatalogSources: sources } : { catalogSources: sources }) });
    try {
      return await snapshot(view, current.policy(view.activeCustomPrefixes),
        new CatalogListing(view.registry, current.catalog), filter, signal);
    } finally {
      await view.close();
    }
  }
}
