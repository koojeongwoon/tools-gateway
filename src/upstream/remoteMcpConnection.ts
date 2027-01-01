import { CLIENT_CAPABILITIES_META_KEY, Client, StreamableHTTPClientTransport, type CallToolResult, type Tool,
  type InputRequiredResult } from "@modelcontextprotocol/client";
import { TASKS_EXTENSION_ID, TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { resolveUpstreamHeaders, type UpstreamConfig } from "../config/upstreamConfig.js";
import type { CatalogSource, Exchange, ListOptions, TaskSource, UpstreamConnection } from "../domain/upstreamConnection.js";
import { AttachmentTransport, upstreamFetch, withInputResponseLimit } from "./streamingFetch.js";
import { boundResponse, catalogPages } from "./catalogLimits.js";
import type { DiscoverySession } from "./discoveryCache.js";

import { InputRejected, type ClientModes, type Interactive } from "../domain/elicitation.js";

// Intercept only the SDK's typed non-complete result seam. The public high-level
// calls still validate final output and mirror MCP headers. No automatic replay,
// sampling handler, or connection-global reference to a user is installed.
class AwaitingInput {
  constructor(readonly result: InputRequiredResult) {}
}

class RelayClient extends Client {
  protected override _resolveNonCompleteResult(payload: {
    kind: "input_required"; inputRequests: Record<string, unknown>; requestState?: string;
  }): Promise<never> {
    return Promise.reject(new AwaitingInput({
      resultType: "input_required",
      inputRequests: payload.inputRequests as NonNullable<InputRequiredResult["inputRequests"]>,
      ...(payload.requestState !== undefined && { requestState: payload.requestState }),
    }));
  }
}

export class RemoteMcpConnection implements UpstreamConnection, CatalogSource {
  readonly id: string;
  readonly toolPrefix: string;
  readonly catalog = this;

  private readonly client: Client;
  private readonly transport: StreamableHTTPClientTransport;
  private readonly timeoutMs: number;
  private readonly taskTransport: () => StreamableHTTPClientTransport;
  private readonly controls: TaskSource = {
    get: async (id, ctx) => {
      const read = () => this.withTasks(ctx.signal, ctx.modes, ext => ext.get(id, this.options(ctx)));
      try {
        return await read();
      } catch (error) {
        // A pooled HTTP socket may close as the request is written. Retry only
        // a read, on a new SDK client, within the original request deadline.
        const code = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined)?.code : undefined;
        if (ctx.signal.aborted || (code !== "UND_ERR_SOCKET" && code !== "ECONNRESET")) throw error;
        return read();
      }
    },
    update: (id, answers, ctx) => this.withTasks(ctx.signal, ctx.modes, ext => ext.update(id, answers, this.options(ctx))),
    cancel: (id, ctx) => this.withTasks(ctx.signal, ctx.modes, ext => ext.cancel(id, this.options(ctx))),
  };
  private closing?: Promise<void>;

  private constructor(
    config: UpstreamConfig,
    customHeaders?: Record<string, string>,
    private readonly session?: DiscoverySession,
    discoveryOnly = false,
  ) {
    this.id = config.id;
    this.toolPrefix = config.toolPrefix;
    this.timeoutMs = config.timeoutMs;
    this.client = new RelayClient({ name: "tools-gateway", version: "0.1.0" }, {
      versionNegotiation: { mode: "auto" },
      inputRequired: { autoFulfill: false },
      // The SDK memoizes output validators by list revision. A process-lived
      // AJV engine would retain every older revision on static connections.
      jsonSchemaValidator: { getValidator: schema => new AjvJsonSchemaValidator().getValidator(schema) },
      ...(session && { responseCacheStore: session, defaultCacheTtlMs: 15_000 }),
    });
    const headers = { ...resolveUpstreamHeaders(config), ...customHeaders };
    const endpoint = new URL(config.endpoint);
    const requestInit: RequestInit = { headers, redirect: "error" };
    this.taskTransport = () => new StreamableHTTPClientTransport(endpoint, { requestInit, fetch: upstreamFetch });
    this.transport = config.payloadContract === "agent-tools-cli-v1"
      ? new AttachmentTransport(endpoint, requestInit)
      : new StreamableHTTPClientTransport(endpoint, {
          requestInit,
          // The short-lived scanner needs only metadata, including on a legacy GET event stream.
          fetch: discoveryOnly ? (input, init) => fetch(input, init).then(response => boundResponse(response)) : upstreamFetch,
        });
  }

  static async connect(
    config: UpstreamConfig,
    headers?: Record<string, string>,
    session?: DiscoverySession,
    signal?: AbortSignal,
    discoveryOnly = false,
  ): Promise<RemoteMcpConnection> {
    signal?.throwIfAborted();
    const connection = new RemoteMcpConnection(config, headers, session, discoveryOnly);
    const prior = session?.prior();
    const abortProbe = () => { void connection.transport.close().catch(() => {}); };
    signal?.addEventListener("abort", abortProbe, { once: true });
    try {
      await connection.client.connect(connection.transport, {
        timeout: config.timeoutMs, ...(signal && { signal }), ...(prior && { prior }),
      });
      signal?.throwIfAborted();
      if (session && !prior) {
        const discover = connection.client.getDiscoverResult();
        session.remember(discover ? { kind: "modern", discover } : { kind: "legacy" });
      }
      return connection;
    } catch (error) {
      session?.invalidate();
      await connection.close().catch(() => {});
      throw error;
    } finally {
      signal?.removeEventListener("abort", abortProbe);
    }
  }

  private options({ signal, progress }: Exchange) {
    signal?.throwIfAborted();
    return { timeout: this.timeoutMs, ...(signal && { signal }), ...(progress && { onprogress: progress }) };
  }

  private async request<T>(send: () => Promise<T>): Promise<T> {
    try {
      return await send();
    } catch (error) {
      // Discard possibly stale capabilities. Never replay a tool call.
      this.session?.invalidate();
      throw error;
    }
  }

  async listTools(options: ListOptions = {}): Promise<Tool[]> {
    const result = await this.request(() => this.client.listTools(undefined, {
      ...this.options(options), ...(options.refresh && { cacheMode: "refresh" as const }),
    }));
    return result.tools;
  }

  private async interact<T>(ctx: Exchange, call: (extra: Record<string, unknown>) => Promise<T>): Promise<Interactive<T>> {
    const input = ctx.input;
    const modern = this.client.getProtocolEra() === "modern";
    if (!modern && input?.answers) throw new InputRejected();
    const extra = !modern || !input ? {} : {
      _meta: { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: {
        ...(input.modes.form && { form: {} }), ...(input.modes.url && { url: {} }),
      } } },
      ...(input.state !== undefined && { requestState: input.state }),
      ...(input.answers && { inputResponses: input.answers }),
    };
    return this.request(async () => {
      try {
        return await (modern && input ? withInputResponseLimit(() => call(extra)) : call(extra));
      } catch (error) {
        if (!(error instanceof AwaitingInput)) throw error;
        if (!modern || !input) throw new InputRejected();
        return error.result;
      }
    });
  }

  get tasks(): TaskSource | undefined {
    const extensions = this.client.getServerCapabilities()?.extensions;
    return this.client.getProtocolEra() === "modern" && extensions && Object.hasOwn(extensions, TASKS_EXTENSION_ID)
      ? this.controls : undefined;
  }

  // The SDK holds a validator per outstanding task. Share only the negotiated
  // discovery result, never a validator map, caller capabilities or a live wait.
  private async withTasks<T>(signal: AbortSignal | undefined, modes: ClientModes | undefined,
    operation: (extension: TasksClientExtension) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    const discover = this.client.getDiscoverResult();
    if (!this.tasks || !discover) throw new Error("Tasks unavailable");
    const extension = new TasksClientExtension();
    const client = new RelayClient({ name: "tools-gateway", version: "0.1.0" }, {
      versionNegotiation: { mode: "auto" }, inputRequired: { autoFulfill: false }, extensions: [extension],
      ...(modes && (modes.form || modes.url) && { capabilities: { elicitation: {
        ...(modes.form && { form: {} }), ...(modes.url && { url: {} }),
      } } }),
    });
    try {
      await client.connect(this.taskTransport(), {
        prior: { kind: "modern", discover }, timeout: this.timeoutMs, ...(signal && { signal }),
      });
      signal?.throwIfAborted();
      return await withInputResponseLimit(() => operation(extension));
    } finally {
      await client.close().catch(() => {});
    }
  }

  callTool(name: string, args: Record<string, unknown>, exchange: Exchange = {}): Promise<Interactive<CallToolResult>> {
    const accept = exchange.onTask;
    if (accept && this.tasks) {
      return this.interact(exchange, async extra => {
        // An explicit _meta capability object would replace the SDK's extensions.
        const { _meta: _capabilities, ...continuation } = extra;
        const outcome = await this.withTasks(exchange.signal, exchange.input?.modes, ext => ext.callTool({
          name, arguments: args, ...continuation,
        }, this.options(exchange)));
        return outcome.kind === "task" ? accept(outcome.task) : outcome.result;
      });
    }
    return this.interact(exchange, extra => this.client.callTool({ name, arguments: args, ...extra }, this.options(exchange)));
  }

  get capabilities() {
    const caps = this.client.getServerCapabilities();
    return { resource: !!caps?.resources, prompt: !!caps?.prompts };
  }

  async listResources(ctx: Exchange) {
    return this.request(() => catalogPages(async params => {
      const result = await this.client.request({ method: "resources/list", params }, this.options(ctx));
      return { items: result.resources, nextCursor: result.nextCursor };
    }));
  }

  async listPrompts(ctx: Exchange) {
    return this.request(() => catalogPages(async params => {
      const result = await this.client.request({ method: "prompts/list", params }, this.options(ctx));
      return { items: result.prompts, nextCursor: result.nextCursor };
    }));
  }

  readResource(uri: string, ctx: Exchange) {
    return this.interact(ctx, extra => this.client.readResource({ uri, ...extra }, { ...this.options(ctx), cacheMode: "bypass" }));
  }

  getPrompt(name: string, args: Record<string, string>, ctx: Exchange) {
    return this.interact(ctx, extra => this.client.getPrompt({ name, arguments: args, ...extra }, this.options(ctx)));
  }

  close(): Promise<void> {
    return this.closing ??= this.shutdown();
  }

  private async shutdown(): Promise<void> {
    if (!this.transport.sessionId) return this.client.close();
    // A legacy server that ignores DELETE must not retain the client indefinitely.
    const deadline = setTimeout(() => void this.transport.close().catch(() => {}), 1500).unref();
    try {
      await this.transport.terminateSession();
    } finally {
      clearTimeout(deadline);
      await this.client.close();
    }
  }
}
