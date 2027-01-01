import { CatalogError } from "../domain/catalogPublication.js";
import { createHash } from "node:crypto";
import { isCallToolResult, ProtocolError, ProtocolErrorCode, type CallToolResult,
  type InputRequiredResult, type JsonSchemaType } from "@modelcontextprotocol/server";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";
import type { DetailedTask, InputResponses, TaskToolResult } from "@modelcontextprotocol/server/ext/tasks";
import type { AuthenticatedPrincipal } from "../auth/scopeGuard.js";
import type { AuditLogger } from "../audit/auditLogger.js";
import type { GatewayConfig } from "../config/upstreamConfig.js";
import { inputKey, isTerminal, localTaskId, progressOf, publicTask, TaskBusy,
  type TaskJournal, type TaskRecord, type TaskProgress } from "../domain/tasks.js";
import { InputRejected, prepareQuestions, requireInput, validateAnswers, type ClientModes, type Interactive } from "../domain/elicitation.js";
import type { ToolRoute } from "../domain/toolRouteMap.js";
import type { Exchange, TaskExchange, TaskSource } from "../domain/upstreamConnection.js";
import type { GatewayRequestContext } from "../domain/toolInvocationContext.js";
import { sanitizeToolResult } from "../policy/toolOutputSanitizer.js";
import { OutboundSecretLeakGuard } from "../policy/outboundSecretLeakGuard.js";
import type { ElicitationSettings, InputGrant } from "./elicitationSettings.js";
import type { RequestLogger, RequestToolRegistryBuilder } from "./requestToolRegistryBuilder.js";
import { GatewayDiscovery } from "./gatewayDiscovery.js";

export interface TaskActor {
  principal: AuthenticatedPrincipal;
  context: GatewayRequestContext;
  token: string | undefined;
  webDelegation?(signal: AbortSignal): Promise<string | undefined>;
  verify(): Promise<AuthenticatedPrincipal>;
  signal: AbortSignal;
  log: RequestLogger;
  modes: ClientModes;
  personalSignatures?: ReadonlyMap<string, string> | undefined;
}

type Send = (exchange: Exchange) => Promise<Interactive<CallToolResult>>;
type Control = "get" | "cancel" | "update" | "refresh";

const guard = new OutboundSecretLeakGuard();
const unavailable = () => new ProtocolError(ProtocolErrorCode.InternalError, "Task service unavailable. Retry with the same task ID.");

function output(task: Extract<DetailedTask, { status: "completed" }>, route: ToolRoute) {
  const raw = task.result;
  requireInput(!raw.resultType || raw.resultType === "complete");
  requireInput(isCallToolResult(raw));
  const { content, structuredContent, isError }: CallToolResult = raw;
  if (route.schema.outputSchema && !isError) {
    const validate = new AjvJsonSchemaValidator().getValidator(route.schema.outputSchema as JsonSchemaType);
    requireInput(structuredContent && validate(structuredContent).valid);
  }
  // Do not forward nested handles, arbitrary _meta or provider diagnostics.
  return sanitizeToolResult({ content, ...(structuredContent !== undefined ? { structuredContent } : {}), ...(isError ? { isError } : {}) });
}

function questions(task: Extract<DetailedTask, { status: "input_required" }>, row: TaskRecord, grant: InputGrant,
  modes: ClientModes) {
  const { requests, rules } = prepareQuestions({
    resultType: "input_required", inputRequests: task.inputRequests as NonNullable<InputRequiredResult["inputRequests"]>,
  }, modes, grant, row.prefix);
  const keys = Object.entries(requests).map(([key, req]) =>
    [inputKey(row, grant.version, key, req), key] as const);
  return {
    publicRequests: Object.fromEntries(keys.map(([id, key]) => [id, requests[key]!])),
    checked(input: InputResponses) {
      const answered = keys.filter(([id]) => Object.hasOwn(input, id));
      const incoming = Object.fromEntries(answered.map(([id, key]) => [key, input[id]]));
      const pending = Object.fromEntries(answered.map(([, key]) => [key, rules[key]!]));
      const values = validateAnswers(pending, incoming, modes);
      for (const value of Object.values(values)) if (value.content) guard.validate(value.content);
      return values;
    },
  };
}

/** One row per upstream handle. All network clients and all form data are request-local. */
export class TaskRelay {
  private requests = 0;

  constructor(
    private readonly config: GatewayConfig,
    private readonly builder: Pick<RequestToolRegistryBuilder, "build">,
    private readonly settings: Pick<ElicitationSettings, "grant">,
    readonly journal: TaskJournal,
    private readonly audit: Pick<AuditLogger, "log">,
  ) {}

  private event(actor: TaskActor, tool: string, action: string, id: string, status: string,
    outcome: "SUCCESS" | "FORBIDDEN" | "ERROR" = "SUCCESS") {
    this.audit.log({
      userId: actor.principal.userId, apiKeyId: actor.principal.apiKeyId, requestId: actor.context.requestId,
      oauthClientId: actor.principal.oauthClientId,
      toolName: tool, enterprise: actor.context.enterprise, status: outcome,
      statusCode: { SUCCESS: 200, FORBIDDEN: 403, ERROR: 503 }[outcome], durationMs: 0,
      arguments: { action, task: createHash("sha256").update(id).digest("hex").slice(0, 16), status },
    });
  }

  async start(actor: TaskActor, route: ToolRoute, exchange: Exchange, send: Send) {
    if (!route.connection.tasks) return send(exchange);
    const grant = await this.settings.grant(actor.principal.userId, route.upstreamId, route.connection.toolPrefix);
    if (!grant.tasks) return send(exchange);
    if (this.requests >= 4) throw new Error("Task service busy. Try again shortly.");
    this.requests++;
    try {
      return await this.dispatch(actor, route, exchange, grant, send);
    } finally { this.requests--; }
  }

  private async dispatch(actor: TaskActor, route: ToolRoute, exchange: Exchange, grant: InputGrant, send: Send) {
    const source = route.connection.tasks!;
    const owner = actor.principal.userId;
    const prefix = route.connection.toolPrefix;
    const signature = actor.personalSignatures?.get(route.upstreamId);
    requireInput(grant.personal ? signature === grant.signature : !signature);
    const modes = exchange.input?.modes ?? { form: false, url: false };
    requireInput((!modes.form || grant.form) && (!modes.url || grant.domains.length));
    const id = await this.journal.reserve({ owner, oauthClientId: actor.principal.oauthClientId,
      source: route.upstreamId, prefix, tool: route.publicName,
      signature: grant.signature, modes });
    if (!id) throw new Error("Too many outstanding tasks. Check or cancel previous tasks.");
    let committed = false;
    try {
      actor.signal.throwIfAborted();
      return await send({ ...exchange, onTask: async task => {
        try {
          const progress = progressOf(task);
          await this.journal.commit(owner, id, task.taskId, progress);
          committed = true;
          this.event(actor, route.publicName, "tasks/create", id, task.status);
          return { resultType: "task", ...publicTask(id, task, progress) } as TaskToolResult;
        } catch {
          // If persistence failed, try to stop orphaned work. Never reissue a call.
          if (!committed && task.taskId.length <= 512) {
            await source.cancel(task.taskId, { modes, signal: AbortSignal.timeout(2000) }).catch(() => {});
          }
          throw new Error("Could not register upstream task");
        }
      } });
    } finally {
      // Ordinary tool or MRTR response. Crashed reservations expire independently.
      if (!committed) await this.journal.discard(owner, id).catch(() => {});
    }
  }

  private async authorized(actor: TaskActor, row: TaskRecord) {
    const principal = await actor.verify();
    if (principal.userId !== row.owner) return;
    // Web owners retain their existing metadata-only refresh/cancel controls.
    if (!actor.webDelegation && (row.oauthClientId || principal.clientPolicy)
      && row.oauthClientId !== principal.oauthClientId) return;
    const discovery = await GatewayDiscovery.forRequest({
      config: this.config, requestToolRegistryBuilder: this.builder, smartDispatch: false,
    }, principal, ".", false);
    const grant = await this.settings.grant(row.owner, row.source, row.prefix);
    const allowed = discovery.policy(grant.personal ? [row.prefix] : []).allows(row.tool);
    if (grant.tasks && grant.signature === row.signature && allowed) return { principal, discovery, grant };
  }

  private async withRoute(actor: TaskActor, row: TaskRecord, operation: (
    route: ToolRoute, source: TaskSource, grant: InputGrant, exchange: TaskExchange,
  ) => Promise<DetailedTask | true>) {
    const current = await this.authorized(actor, row);
    if (!current) return;
    const { principal, discovery, grant } = current;
    const { access, grants } = discovery;
    const signal = AbortSignal.any([actor.signal, AbortSignal.timeout(30_000)]);
    let token = actor.token;
    if (actor.webDelegation && this.config.upstreams.some(s => s.id === row.source && s.auth.mode === "gateway-delegation")) {
      token = await actor.webDelegation(signal);
      if (!token) throw new CatalogError(403, "mcp_required");
    }
    const view = await this.builder.build(principal, actor.log, token,
      access ? { access, grants, requestedTool: row.tool } : undefined,
      { onlySource: row.source, signal });
    try {
      const route = view.registry.getRouteMap().get(row.tool);
      const source = route?.connection.tasks;
      const signature = view.personalSignatures?.get(row.source);
      if (!route || !source || route.upstreamId !== row.source || route.connection.toolPrefix !== row.prefix
          || (grant.personal ? signature !== grant.signature : !!signature)
          || !discovery.policy(view.activeCustomPrefixes).allows(row.tool)) return;
      const modes = {
        form: row.modes.form && actor.modes.form && grant.form,
        url: row.modes.url && actor.modes.url && !!grant.domains.length,
      };
      return await operation(route, source, grant, { modes, signal });
    } finally { await view.close(); }
  }

  private async forwardInput(actor: TaskActor, row: TaskRecord, grant: InputGrant, source: TaskSource,
    ctx: TaskExchange, task: Extract<DetailedTask, { status: "input_required" }>, input: InputResponses) {
    const answers = questions(task, row, grant, ctx.modes).checked(input);
    if (!Object.keys(answers).length) return;
    // The upstream read can be slow. Recheck permissions and the policy
    // revision after it completes and before sending any user data.
    const current = await this.authorized(actor, row);
    requireInput(current && current.grant.version === grant.version);
    await source.update(row.remote, answers, ctx);
  }

  async control(actor: TaskActor, id: string, action: Control, input?: InputResponses): Promise<DetailedTask | true | undefined> {
    if (!localTaskId.test(id)) return;
    // Never queue arbitrarily many pending fetches. Keep slots for cancellation.
    if (this.requests >= (action === "cancel" ? 6 : 4)) throw unavailable();
    this.requests++;
    try {
      const row = await this.journal.acquire(actor.principal.userId, id);
      if (!row) return;
      let observation: TaskProgress | undefined;
      try {
        const reply = await this.withRoute(actor, row, async (route, source, grant, ctx) => {
          if (action === "cancel") {
            if (!isTerminal(row.status)) await source.cancel(row.remote, ctx);
            return true; // Acknowledgement is not an observation of cancellation.
          }
          const task = await source.get(row.remote, ctx);
          requireInput(task.taskId === row.remote && (!isTerminal(row.status) || row.status === task.status));
          const progress = progressOf(task);
          progress.expires = new Date(Math.min(row.expires.getTime(), progress.expires.getTime()));
          observation = progress;
          if (action === "refresh") return true; // The web page receives metadata only.
          if (action === "update") {
            if (task.status === "input_required" && input) {
              await this.forwardInput(actor, row, grant, source, ctx, task, input);
            }
            return true;
          }
          const base = publicTask(id, task, progress);
          switch (task.status) {
            case "completed": return { ...base, status: task.status, result: output(task, route) };
            case "failed": return { ...base, status: task.status,
              error: { code: task.error.code, message: "Upstream task failed" } };
            case "input_required": return { ...base, status: task.status,
              inputRequests: questions(task, row, grant, ctx.modes).publicRequests };
            default: return { ...base, status: task.status };
          }
        });
        const method = action === "refresh" ? "tasks/get" : "tasks/" + action;
        this.event(actor, row.tool, method, id, reply ? observation?.status ?? "acknowledged" : "denied",
          reply ? "SUCCESS" : "FORBIDDEN");
        return reply;
      } finally { await this.journal.release(row, observation); }
    } catch (error) {
      if (actor.webDelegation && error instanceof CatalogError) throw error;
      if (error instanceof TaskBusy) throw unavailable();
      if (error instanceof InputRejected) {
        this.event(actor, "gateway.tasks", "tasks/" + action, id, "invalid_input_or_result", "FORBIDDEN");
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid task input or result");
      }
      if (error instanceof ProtocolError && error.code === ProtocolErrorCode.InvalidParams) return;
      // Classify without logging provider messages, URLs, user data or credentials.
      const reason = actor.signal.aborted ? "disconnected" : error instanceof ProtocolError ? "protocol"
        : error instanceof TypeError ? "transport" : "unavailable";
      this.event(actor, "gateway.tasks", "tasks/" + action, id, reason, "ERROR");
      throw unavailable();
    } finally { this.requests--; }
  }
}
