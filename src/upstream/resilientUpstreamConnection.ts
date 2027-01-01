import type { Interactive } from "../domain/elicitation.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/client";
import { CircuitBreaker, type CircuitBreakerOptions } from "../resilience/circuitBreaker.js";
import type { CatalogSource, Exchange, ListOptions, TaskSource, UpstreamConnection } from "../domain/upstreamConnection.js";

export class ResilientUpstreamConnection implements UpstreamConnection {
  readonly id: string;
  readonly toolPrefix: string;
  readonly breaker: CircuitBreaker;
  readonly catalog?: CatalogSource;
  readonly tasks?: TaskSource;

  constructor(
    private readonly inner: UpstreamConnection,
    breakerOptions?: CircuitBreakerOptions,
  ) {
    this.id = inner.id;
    this.toolPrefix = inner.toolPrefix;
    this.breaker = new CircuitBreaker(inner.id, breakerOptions);
    const tasks = inner.tasks;
    if (tasks) this.tasks = {
      get: (id, ctx) => this.breaker.execute(() => tasks.get(id, ctx), ctx.signal),
      update: (id, answers, ctx) => this.breaker.execute(() => tasks.update(id, answers, ctx), ctx.signal),
      cancel: (id, ctx) => this.breaker.execute(() => tasks.cancel(id, ctx), ctx.signal),
    };
    const source = inner.catalog;
    if (source) this.catalog = {
      listResources: ctx => this.breaker.execute(() => source.listResources(ctx), ctx.signal),
      listPrompts: ctx => this.breaker.execute(() => source.listPrompts(ctx), ctx.signal),
      readResource: (uri, ctx) => this.breaker.execute(() => source.readResource(uri, ctx), ctx.signal),
      getPrompt: (name, args, ctx) => this.breaker.execute(() => source.getPrompt(name, args, ctx), ctx.signal),
    };
  }

  async listTools(options?: ListOptions): Promise<Tool[]> {
    return this.breaker.execute(() => this.inner.listTools(options), options?.signal);
  }

  async callTool(
    name: string,
    arguments_: Record<string, unknown>,
    exchange?: Exchange,
  ): Promise<Interactive<CallToolResult>> {
    return this.breaker.execute(() => this.inner.callTool(name, arguments_, exchange), exchange?.signal);
  }

  async close(): Promise<void> {
    return this.inner.close();
  }
}
