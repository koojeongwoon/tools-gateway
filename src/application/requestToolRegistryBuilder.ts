import type { AuthenticatedPrincipal } from "../auth/scopeGuard.js";
import type { UpstreamConfig } from "../config/upstreamConfig.js";
import type { ToolRegistry } from "../domain/toolRegistry.js";
import type { UpstreamConnection } from "../domain/upstreamConnection.js";
import { validateSafeEndpointUrl } from "../policy/urlValidator.js";

import { catalogServer } from "../domain/catalogPublication.js";
import type { EnterpriseAccess } from "../domain/enterpriseAccess.js";
import type { ToolAccessPolicy } from "../domain/toolAccessPolicy.js";

export interface RequestLogger {
  warn(context: Record<string, unknown>, message: string): void;
  error(context: Record<string, unknown>, message: string): void;
}

export interface RequestToolRegistry {
  registry: ToolRegistry;
  activeCustomPrefixes: readonly string[];
  personalSignatures?: ReadonlyMap<string, string>;
  close(): Promise<void>;
}

export interface CustomMcpUpstream {
  id: string;
  toolPrefix: string;
  endpointUrl: string;
  updatedAt: string;
  isEnabled: boolean;
}

export interface CustomUpstreamSource {
  list(userId: string, ids?: readonly string[]): Promise<readonly CustomMcpUpstream[]>;
  getDecryptedAuthValue(userId: string, prefix: string, id: string): Promise<{
    authType: string;
    authHeaderName: string;
    authValue?: string;
  } | undefined>;
}

export interface DelegationClient {
  exchange(token: string, target: Extract<UpstreamConfig["auth"], { mode: "gateway-delegation" }>,
    signal?: AbortSignal): Promise<string>;
}

export interface RegistryOptions {
  signal?: AbortSignal | undefined;
  refresh?: boolean | undefined;
  list?: boolean;
  catalogSources?: ReadonlySet<string> | undefined;
  // A mixed subscription can also request independently published resources or prompts.
  additionalCatalogSources?: ReadonlySet<string> | undefined;
  requestedPrefix?: string | undefined;
  onlySource?: string;
}

interface ConnectionScope extends RegistryOptions {
  principal: AuthenticatedPrincipal;
  subjectToken?: string | undefined;
  revision?: number | undefined;
  updatedAt?: string | undefined;
}

export type ConnectionFactory = (
  config: UpstreamConfig,
  headers: Record<string, string>,
  scope: ConnectionScope,
) => Promise<UpstreamConnection>;
type EndpointValidator = (endpointUrl: string) => Promise<void>;

/**
 * Builds the per-request view of the tool registry. Static routes remain shared;
 * owner-scoped custom upstreams are connected only for their owner's request.
 */
export class RequestToolRegistryBuilder {
  constructor(
    private readonly baseRegistry: ToolRegistry,
    private readonly customUpstreams: CustomUpstreamSource | undefined,
    private readonly connectionFactory: ConnectionFactory,
    private readonly endpointValidator: EndpointValidator = validateSafeEndpointUrl,
    private readonly delegatedUpstreams: readonly UpstreamConfig[] = [],
    private readonly delegationClient?: DelegationClient,
    private readonly configured: readonly UpstreamConfig[] = delegatedUpstreams,
  ) {}

  async build(
    principal: AuthenticatedPrincipal | undefined,
    logger: RequestLogger,
    subjectToken?: string,
    restrictions?: { access: EnterpriseAccess; grants: ToolAccessPolicy; requestedTool?: string | undefined },
    options: RegistryOptions = {},
  ): Promise<RequestToolRegistry> {
    options.signal?.throwIfAborted();
    const prefixes = principal?.clientPolicy && !options.catalogSources
      ? new Set([...principal.clientPolicy.rules.keys()].map(name => name.split(".", 1)[0]!))
      : undefined;
    if (prefixes?.size === 0 && !options.additionalCatalogSources?.size) return sharedRegistry(this.baseRegistry);
    const permitted = (source: { id: string; toolPrefix: string }) =>
      (!prefixes || prefixes.has(source.toolPrefix) || options.additionalCatalogSources?.has(source.id))
      && (!options.requestedPrefix || source.toolPrefix === options.requestedPrefix);
    if (!options.catalogSources && (options.refresh || options.list)) {
      await this.baseRegistry.refreshIfDue();
      options.signal?.throwIfAborted();
    }
    if (!principal) {
      return sharedRegistry(this.baseRegistry);
    }

    const sources = options.onlySource ? new Set([options.onlySource]) : options.catalogSources;
    const candidates = this.delegatedUpstreams.filter(source => permitted(source) && (!sources || sources.has(source.id)));
    const delegated = restrictions ? candidates.filter(upstream =>
      (!restrictions.requestedTool || restrictions.requestedTool.startsWith(upstream.toolPrefix + "."))
      && restrictions.access.allowDelegation(upstream, restrictions.grants)) : candidates;
    if (delegated.length > 0 && (!subjectToken || !this.delegationClient)) {
      throw new Error("Gateway delegation is not configured for this authenticated request");
    }

    const personalIds = sources && [...sources].filter(id => !this.configured.some(s => s.id === id));
    let customUpstreams: readonly CustomMcpUpstream[] = [];
    if (this.customUpstreams && !restrictions?.access.organization) {
      if (!personalIds) customUpstreams = await this.customUpstreams.list(principal.userId);
      else if (personalIds.length) customUpstreams = await this.customUpstreams.list(principal.userId, personalIds);
    }
    const enabled = customUpstreams.filter(upstream => permitted(upstream) && upstream.isEnabled && upstream.toolPrefix !== "gateway"
      && !this.configured.some(s => s.id === upstream.id || s.toolPrefix === upstream.toolPrefix)
      && (!sources || sources.has(upstream.id))
      && (!restrictions || restrictions.access.allowCustom(upstream.toolPrefix)));
    if (delegated.length === 0 && enabled.length === 0) {
      return sharedRegistry(this.baseRegistry);
    }

    const registry = this.baseRegistry.clone();
    const connections: UpstreamConnection[] = [];
    const activeCustomPrefixes: string[] = [];
    const personalSignatures = new Map<string, string>();

    const scope = { ...options, principal, subjectToken, revision: restrictions?.access.revision };
    let closing: Promise<void> | undefined;
    const close = () => closing ??= closeConnections(connections);
    try {
      for (const upstream of delegated) {
        options.signal?.throwIfAborted();
        if (upstream.auth.mode !== "gateway-delegation") continue;
        const accessToken = await this.delegationClient!.exchange(subjectToken!, upstream.auth, options.signal);
        options.signal?.throwIfAborted();
        const connection = await this.connectionFactory(upstream, {
          Authorization: `Bearer ${accessToken}`,
        }, scope);
        connections.push(connection);
        if (options.catalogSources) registry.addCatalog(connection);
        else await registry.addRoute(connection, options);
      }
      for (const upstream of enabled) {
        options.signal?.throwIfAborted();
        const connection = await this.addCustomUpstream(upstream, scope, registry, logger);
        if (connection) {
          connections.push(connection);
          activeCustomPrefixes.push(upstream.toolPrefix);
          personalSignatures.set(upstream.id, catalogServer(customConfig(upstream), true, upstream.updatedAt).signature);
        }
      }
      options.signal?.throwIfAborted();
      return { registry, activeCustomPrefixes: Object.freeze(activeCustomPrefixes), personalSignatures, close };
    } catch (error) {
      await close().catch(() => logger.warn({}, "Could not close upstream connections"));
      throw error;
    }
  }

  private async addCustomUpstream(
    upstream: CustomMcpUpstream,
    scope: ConnectionScope,
    registry: ToolRegistry,
    logger: RequestLogger,
  ): Promise<UpstreamConnection | undefined> {
    let connection: UpstreamConnection | undefined;
    try {
      // Validate again at connection time. Registration-time DNS results can
      // become stale before a user invokes their custom upstream.
      await this.endpointValidator(upstream.endpointUrl);
      const auth = await this.customUpstreams!.getDecryptedAuthValue(scope.principal.userId, upstream.toolPrefix, upstream.id);
      scope.signal?.throwIfAborted();
      connection = await this.connectionFactory(
        customConfig(upstream),
        authorizationHeaders(auth),
        { ...scope, updatedAt: upstream.updatedAt },
      );
      if (scope.catalogSources) registry.addCatalog(connection);
      else await registry.addRoute(connection, { signal: scope.signal, refresh: scope.refresh });
      return connection;
    } catch {
      try { await connection?.close(); }
      catch { logger.warn({}, "Could not close custom upstream"); }
      scope.signal?.throwIfAborted();
      logger.error({ prefix: upstream.toolPrefix }, "Failed to connect custom upstream");
      return undefined;
    }
  }
}

async function closeConnections(connections: UpstreamConnection[]) {
  const results = await Promise.allSettled(connections.splice(0).map(async connection => connection.close()));
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
}

export function customConfig(upstream: CustomMcpUpstream): UpstreamConfig {
  return {
    id: upstream.id, toolPrefix: upstream.toolPrefix, networkScope: "external", endpoint: upstream.endpointUrl,
    transport: "streamable-http", enabled: true, timeoutMs: 30000, auth: { mode: "provider-credential" }, headers: {},
  };
}

export function authorizationHeaders(auth: Awaited<ReturnType<CustomUpstreamSource["getDecryptedAuthValue"]>>): Record<string, string> {
  if (!auth?.authValue) return {};
  return {
    [auth.authHeaderName]: auth.authType === "bearer" && !auth.authValue.startsWith("Bearer ")
      ? `Bearer ${auth.authValue}`
      : auth.authValue,
  };
}

function sharedRegistry(registry: ToolRegistry): RequestToolRegistry {
  return {
    registry: registry.clone(),
    activeCustomPrefixes: [],
    close: async () => undefined,
  };
}
