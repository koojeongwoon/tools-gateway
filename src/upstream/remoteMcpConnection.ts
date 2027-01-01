import { Client, StreamableHTTPClientTransport, type CallToolResult, type Tool } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";
import { resolveUpstreamHeaders, type UpstreamConfig } from "../config/upstreamConfig.js";
import type { CatalogSource, Exchange, ListOptions, UpstreamConnection } from "../domain/upstreamConnection.js";
import { AttachmentTransport, upstreamFetch } from "./streamingFetch.js";
import { boundResponse, catalogPages } from "./catalogLimits.js";
import type { DiscoverySession } from "./discoveryCache.js";

export class RemoteMcpConnection implements UpstreamConnection, CatalogSource {
  readonly id: string;
  readonly toolPrefix: string;
  readonly catalog = this;

  private readonly client: Client;
  private readonly transport: StreamableHTTPClientTransport;
  private readonly timeoutMs: number;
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
    this.client = new Client({ name: "tools-gateway", version: "0.1.0" }, {
      versionNegotiation: { mode: "auto" },
      // The SDK memoizes output validators by list revision. A process-lived
      // AJV engine would retain every older revision on static connections.
      jsonSchemaValidator: { getValidator: schema => new AjvJsonSchemaValidator().getValidator(schema) },
      ...(session && { responseCacheStore: session, defaultCacheTtlMs: 15_000 }),
    });
    const headers = { ...resolveUpstreamHeaders(config), ...customHeaders };
    const endpoint = new URL(config.endpoint);
    const requestInit: RequestInit = { headers, redirect: "error" };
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

  callTool(name: string, args: Record<string, unknown>, exchange: Exchange = {}): Promise<CallToolResult> {
    return this.request(() => this.client.callTool({ name, arguments: args }, this.options(exchange)));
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
    return this.request(() => this.client.readResource({ uri }, { ...this.options(ctx), cacheMode: "bypass" }));
  }

  getPrompt(name: string, args: Record<string, string>, ctx: Exchange) {
    return this.request(() => this.client.getPrompt({ name, arguments: args }, this.options(ctx)));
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
