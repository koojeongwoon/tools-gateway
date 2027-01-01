import type { Interactive } from "../domain/elicitation.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/client";
import type { Exchange, ListOptions, UpstreamConnection } from "./upstreamConnection.js";
import { deepFreeze } from "../utils/deepFreeze.js";

export interface ToolRoute {
  readonly publicName: string;
  readonly upstreamId: string;
  readonly upstreamToolName: string;
  readonly schema: Tool;
  readonly connection: UpstreamConnection;
}

export class ToolRouteMap {
  private readonly routes: ReadonlyMap<string, ToolRoute>;

  private constructor(routes: Map<string, ToolRoute> | ReadonlyMap<string, ToolRoute>) {
    this.routes = new Map(routes);
  }

  static empty(): ToolRouteMap {
    return new ToolRouteMap(new Map());
  }

  static async fromConnections(
    connections: readonly UpstreamConnection[],
    options?: ListOptions,
  ): Promise<ToolRouteMap> {
    const routeMap = new Map<string, ToolRoute>();

    for (const connection of connections) {
      await addRoutes(routeMap, connection, options);
    }
    return new ToolRouteMap(routeMap);
  }

  list(): readonly ToolRoute[] {
    // A route refers to a live connection (and, possibly, a mutable circuit
    // breaker). Freeze only the response snapshot; recursively freezing the
    // connection would prevent its runtime state from recording failures.
    return Object.freeze(
      [...this.routes.values()]
        .sort((a, b) => a.publicName.localeCompare(b.publicName)),
    );
  }

  get(publicName: string): ToolRoute | undefined {
    return this.routes.get(publicName);
  }

  has(publicName: string): boolean {
    return this.routes.has(publicName);
  }

  async call(
    publicName: string,
    arguments_: Record<string, unknown>,
    exchange?: Exchange,
  ): Promise<Interactive<CallToolResult>> {
    const route = this.get(publicName);
    if (!route) {
      throw new Error(`unknown tool: ${publicName}`);
    }
    exchange?.signal?.throwIfAborted();
    return exchange ? route.connection.callTool(route.upstreamToolName, arguments_, exchange)
      : route.connection.callTool(route.upstreamToolName, arguments_);
  }

  async withConnection(connection: UpstreamConnection, options?: ListOptions): Promise<ToolRouteMap> {
    const newRoutes = new Map(this.routes);
    await addRoutes(newRoutes, connection, options);
    return new ToolRouteMap(newRoutes);
  }

  async close(): Promise<void> {
    const closed = new Set<string>();
    for (const route of this.routes.values()) {
      if (!closed.has(route.upstreamId)) {
        closed.add(route.upstreamId);
        await route.connection.close();
      }
    }
  }
}

async function addRoutes(routes: Map<string, ToolRoute>, connection: UpstreamConnection, options?: ListOptions) {
  if (!connection.toolPrefix || !/^[a-z0-9_-]+$/i.test(connection.toolPrefix)) {
    throw new Error(`Invalid upstream toolPrefix invariant: ${connection.toolPrefix}`);
  }
  options?.signal?.throwIfAborted();
  const tools = await connection.listTools(options);
  for (const tool of tools) {
    const publicName = `${connection.toolPrefix}.${tool.name}`;
    if (routes.has(publicName)) throw new Error(`duplicate public tool name: ${publicName}`);
    routes.set(publicName, Object.freeze({
      publicName,
      upstreamId: connection.id,
      upstreamToolName: tool.name,
      schema: deepFreeze(tool),
      connection,
    }));
  }
}
