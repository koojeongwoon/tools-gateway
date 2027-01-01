import type { CallToolResult, GetPromptResult, Prompt, ReadResourceResult, Resource, Tool } from "@modelcontextprotocol/client";

export interface ProgressUpdate {
  readonly progress: number;
  readonly total?: number | undefined;
  readonly message?: string | undefined;
}

/** One invocation, never the lifetime of the shared upstream connection. */
export interface Exchange {
  readonly signal?: AbortSignal | undefined;
  readonly progress?: ((update: ProgressUpdate) => void) | undefined;
}

export interface CatalogSource {
  listResources(exchange: Exchange): Promise<Resource[]>;
  readResource(uri: string, exchange: Exchange): Promise<ReadResourceResult>;
  listPrompts(exchange: Exchange): Promise<Prompt[]>;
  getPrompt(name: string, args: Record<string, string>, exchange: Exchange): Promise<GetPromptResult>;
}

export interface ListOptions {
  signal?: AbortSignal | undefined;
  refresh?: boolean | undefined;
}

export interface UpstreamConnection {
  readonly id: string;
  readonly toolPrefix: string;
  readonly catalog?: CatalogSource | undefined;
  listTools(options?: ListOptions): Promise<Tool[]>;
  callTool(name: string, args: Record<string, unknown>, exchange?: Exchange): Promise<CallToolResult>;
  close(): Promise<void>;
}
