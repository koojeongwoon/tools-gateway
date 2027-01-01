import type { CallToolResult, GetPromptResult, Prompt, ReadResourceResult, Resource, Tool } from "@modelcontextprotocol/client";

import type { CreateTaskResult, DetailedTask, InputResponses } from "@modelcontextprotocol/client/ext/tasks";
import type { ClientModes, InputRound, Interactive } from "./elicitation.js";

export interface ProgressUpdate {
  readonly progress: number;
  readonly total?: number | undefined;
  readonly message?: string | undefined;
}

/** One invocation, never the lifetime of the shared upstream connection. */
export interface Exchange {
  readonly input?: InputRound | undefined;
  /** Only installed after this particular caller and route have opted in. */
  readonly onTask?: (task: CreateTaskResult) => Promise<CallToolResult>;
  readonly signal?: AbortSignal | undefined;
  readonly progress?: ((update: ProgressUpdate) => void) | undefined;
}

export interface TaskExchange {
  readonly signal: AbortSignal;
  readonly modes: ClientModes;
}

export interface TaskSource {
  get(id: string, exchange: TaskExchange): Promise<DetailedTask>;
  update(id: string, answers: InputResponses, exchange: TaskExchange): Promise<void>;
  cancel(id: string, exchange: TaskExchange): Promise<void>;
}

export interface CatalogSource {
  listResources(exchange: Exchange): Promise<Resource[]>;
  readResource(uri: string, exchange: Exchange): Promise<Interactive<ReadResourceResult>>;
  listPrompts(exchange: Exchange): Promise<Prompt[]>;
  getPrompt(name: string, args: Record<string, string>, exchange: Exchange): Promise<Interactive<GetPromptResult>>;
}

export interface ListOptions {
  signal?: AbortSignal | undefined;
  refresh?: boolean | undefined;
}

export interface UpstreamConnection {
  readonly id: string;
  readonly toolPrefix: string;
  readonly catalog?: CatalogSource | undefined;
  readonly tasks?: TaskSource | undefined;
  listTools(options?: ListOptions): Promise<Tool[]>;
  callTool(name: string, args: Record<string, unknown>, exchange?: Exchange): Promise<Interactive<CallToolResult>>;
  close(): Promise<void>;
}
