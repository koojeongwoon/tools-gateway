import type { Interactive } from "../domain/elicitation.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/client";
import { ToolRouteMap } from "./toolRouteMap.js";
import type { Exchange, ListOptions, UpstreamConnection } from "./upstreamConnection.js";

export type RoutedTool = Tool & {
  publicName: string;
  upstreamId: string;
  upstreamToolName: string;
};

export class ToolRegistry {
  private routeMap: ToolRouteMap = ToolRouteMap.empty();

  private refreshedAt = -Infinity;
  private refreshing: Promise<void> | undefined;
  private readonly connections: UpstreamConnection[];
  private borrowed = 0;

  constructor(connections: readonly UpstreamConnection[]) {
    this.connections = [...connections];
  }

  source(id: string, prefix: string) {
    return this.connections.find(source => source.id === id && source.toolPrefix === prefix)?.catalog;
  }

  async refresh(options?: ListOptions): Promise<void> {
    this.routeMap = await ToolRouteMap.fromConnections(this.connections, options);
    this.refreshedAt = performance.now();
  }

  // This refresh belongs to all readers. No individual caller owns its signal.
  async refreshIfDue(): Promise<void> {
    if (!this.connections.length || performance.now() - this.refreshedAt < 15_000) return;
    this.refreshing ??= this.refresh({ refresh: true }).finally(() => { this.refreshing = undefined; });
    await this.refreshing;
  }

  addCatalog(connection: UpstreamConnection) {
    this.connections.push(connection);
  }

  getRouteMap(): ToolRouteMap {
    return this.routeMap;
  }

  list(): RoutedTool[] {
    return this.routeMap.list().map((route) => ({
      ...route.schema,
      name: route.publicName,
      publicName: route.publicName,
      upstreamId: route.upstreamId,
      upstreamToolName: route.upstreamToolName,
    }));
  }

  async call(
    publicName: string,
    arguments_: Record<string, unknown>,
    exchange?: Exchange,
  ): Promise<Interactive<CallToolResult>> {
    return this.routeMap.call(publicName, arguments_, exchange);
  }

  clone(): ToolRegistry {
    const next = new ToolRegistry(this.connections);
    next.borrowed = this.connections.length;
    next.routeMap = this.routeMap;
    return next;
  }

  async addRoute(connection: UpstreamConnection, options?: ListOptions): Promise<void> {
    this.routeMap = await this.routeMap.withConnection(connection, options);
    this.connections.push(connection);
  }

  async close(): Promise<void> {
    this.routeMap = ToolRouteMap.empty();
    const owned = this.connections.splice(0).slice(this.borrowed);
    this.borrowed = 0;
    await Promise.all(owned.map(connection => connection.close()));
  }
}
