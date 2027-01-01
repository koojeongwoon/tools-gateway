import type { AuthenticatedPrincipal } from "../auth/scopeGuard.js";
import type { GatewayConfig } from "../config/upstreamConfig.js";
import { catalogServer } from "../domain/catalogPublication.js";
import { AccessError, toolName } from "../domain/clientPolicy.js";
import { enterpriseAccess } from "../domain/enterpriseAccess.js";
import type { ToolGroup, ToolView } from "../domain/gatewayPermissions.js";
import type { RoutedTool, ToolRegistry } from "../domain/toolRegistry.js";
import { ToolAccessPolicy } from "../domain/toolAccessPolicy.js";
import { smartSignature } from "./clientToolAccess.js";
import {
  customConfig,
  type CustomUpstreamSource,
  type RequestLogger,
  type RequestToolRegistryBuilder,
} from "./requestToolRegistryBuilder.js";
import type { WebLogin, WebMcpDelegation } from "./webMcpDelegation.js";

interface InventoryOptions {
  config: GatewayConfig;
  registry: Pick<ToolRegistry, "refreshIfDue" | "list">;
  builder: Pick<RequestToolRegistryBuilder, "build">;
  custom: Pick<CustomUpstreamSource, "list">;
  grants(userId: string): Promise<{ tools: string[] }>;
  delegation?: Pick<WebMcpDelegation, "connected" | "access"> | undefined;
  smartDispatch: boolean;
}

type Source = ToolGroup & { signature: string };
export interface Inventory {
  sources: Source[];
  connection: ToolView["connection"];
}

// The management page never borrows an MCP client's token. It uses the logged-in
// user's existing web delegation, only when a permitted delegated source needs it.
export class AccessInventory {
  private readonly scanning = new Set<string>();
  constructor(private readonly options: InventoryOptions) {}

  async read(userId: string, login: WebLogin, log: RequestLogger, disconnect: AbortSignal): Promise<Inventory> {
    if (this.scanning.size >= 8 || this.scanning.has(userId)) throw new AccessError(429, "inventory_busy");
    this.scanning.add(userId);
    try {
      return await this.discover(userId, login, log, AbortSignal.any([disconnect, AbortSignal.timeout(18_000)]));
    } finally {
      this.scanning.delete(userId);
    }
  }

  private async discover(
    userId: string,
    login: WebLogin,
    log: RequestLogger,
    signal: AbortSignal,
  ): Promise<Inventory> {
    const { config, delegation, custom, registry, builder, smartDispatch } = this.options;
    const access = enterpriseAccess(config, userId);
    const patterns = (await this.options.grants(userId)).tools;
    const reserved = new Set(["gateway", ...config.upstreams.map((s) => s.toolPrefix)]);
    const personal = access?.organization
      ? []
      : (await custom.list(userId)).filter(
          (s) => s.isEnabled && !reserved.has(s.toolPrefix) && !config.upstreams.some((u) => u.id === s.id),
        );
    const customPatterns = personal.map((s) => s.toolPrefix + ".*");
    const toolPatterns = [...patterns, ...customPatterns];
    const principal: AuthenticatedPrincipal = {
      userId,
      systemRole: "USER",
      toolPatterns,
      scopes: toolPatterns.map((p) => "tool:" + p),
    };
    const grants = new ToolAccessPolicy({
      principal,
      globalConfig: {
        ...config.toolPolicy,
        allow: [
          ...config.toolPolicy.allow,
          ...customPatterns,
          ...(smartDispatch ? ["gateway.smart_dispatch"] : []),
        ],
      },
    });
    const sources: Source[] = [];
    const add = (kind: Source["kind"], id: string, prefix: string, signature: string) => {
      const source: Source = { id, prefix, kind, signature, state: "ready", tools: [] };
      sources.push(source);
      return source;
    };
    if (access?.organization) {
      const assigned = access.catalog(grants);
      for (const upstream of config.upstreams.filter((s) => s.enabled)) {
        const items = assigned.filter((t) => t.name.startsWith(upstream.toolPrefix + "."));
        if (items.length) {
          const source = add("enterprise", upstream.id, upstream.toolPrefix, catalogServer(upstream).signature);
          source.tools = items.map((t) => ({
            name: t.name,
            title: t.name.slice(source.prefix.length + 1),
            available: t.state === "check_on_call",
          }));
        }
      }
      return { sources, connection: "disabled" };
    }

    const fill = (source: Source, list: RoutedTool[]) => {
      source.tools = list
        .filter(
          (tool) =>
            tool.upstreamId === source.id &&
            tool.publicName.startsWith(source.prefix + ".") &&
            toolName.safeParse(tool.publicName).success &&
            grants.allows(tool.publicName) &&
            (!access || access.allows(tool.publicName)),
        )
        .map((tool) => ({
          name: tool.publicName,
          title: tool.title?.trim().slice(0, 100) || tool.upstreamToolName,
          available: true,
        }));
    };
    const possible = (prefix: string) =>
      patterns.some((p) => {
        const stem = p.split("*", 1)[0]!;
        return stem.startsWith(prefix + ".") || (p.includes("*") && (prefix + ".").startsWith(stem));
      });
    const delegated: Source[] = [];
    const personalSources: Source[] = [];
    const ready = await registry.refreshIfDue().then(
      () => true,
      () => false,
    );
    for (const u of config.upstreams) {
      if (!u.enabled || !possible(u.toolPrefix) || (access && !access.allowCustom(u.toolPrefix))) continue;
      if (u.auth.mode === "gateway-delegation") {
        delegated.push(add("delegated", u.id, u.toolPrefix, catalogServer(u).signature));
      } else {
        const source = add("shared", u.id, u.toolPrefix, catalogServer(u).signature);
        if (ready) fill(source, registry.list());
        else source.state = "unavailable";
      }
    }
    for (const item of personal) {
      personalSources.push(
        add(
          "personal",
          item.id,
          item.toolPrefix,
          catalogServer(customConfig(item), true, item.updatedAt).signature,
        ),
      );
    }

    let token: string | undefined;
    let connection: ToolView["connection"] = "disabled";
    if (delegation && delegated.length) {
      token = await delegation.access(login, signal).catch(() => undefined);
      connection = token ? "connected" : "disconnected";
    }
    // Isolate failures so an offline server can't prevent revoking other grants.
    for (const source of [...delegated, ...personalSources]) {
      if (source.kind === "delegated" && !token) {
        source.state = "disconnected";
        continue;
      }
      try {
        const view = await builder.build(
          principal,
          log,
          source.kind === "delegated" ? token : undefined,
          access ? { access, grants } : undefined,
          { onlySource: source.id, signal },
        );
        try {
          if (source.kind === "personal" && source.signature !== view.personalSignatures?.get(source.id)) {
            source.state = "unavailable";
          } else fill(source, view.registry.list());
        } finally {
          await view.close();
        }
      } catch {
        source.state = "unavailable";
      }
    }
    if (smartDispatch && grants.allows("gateway.smart_dispatch")) {
      add("gateway", "gateway", "gateway", smartSignature).tools.push({
        name: "gateway.smart_dispatch",
        title: "스마트 라우팅",
        available: true,
      });
    }
    return { sources, connection };
  }
}
