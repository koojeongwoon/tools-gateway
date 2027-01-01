import { AGENT_TOOL_COMMANDS, validateAgentToolsArguments, validateAgentToolsResult } from "../policy/agentToolsContract.js";
import type { Catalog } from "../domain/catalog.js";
import { declaresTasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { taskExtension, type GatewayTasks } from "./tasks.js";
import { exchangeFor } from "./exchange.js";
import { toolPresentation } from "../domain/toolPresentation.js";
import type { Elicit } from "../application/elicitation.js";
import { clientInput, interactive } from "./elicitation.js";
import { requireInput } from "../domain/elicitation.js";
import { McpServer, isInputRequiredResult } from "@modelcontextprotocol/server";
import { ToolSchemas } from "./toolSchemas.js";
import type { ToolPolicy } from "../policy/toolPolicy.js";
import type { ToolRegistry } from "../domain/toolRegistry.js";
import type { ScopeGuard } from "../auth/scopeGuard.js";
import type { AuditLogger } from "../audit/auditLogger.js";
import { ToolRouteMap } from "../domain/toolRouteMap.js";
import { ToolAccessPolicy } from "../domain/toolAccessPolicy.js";
import {
  ToolInvocationContext,
  type GatewayRequestContext,
} from "../domain/toolInvocationContext.js";
import { ToolArgumentSanitizer } from "../policy/toolArgumentSanitizer.js";
import { OutboundSecretLeakGuard } from "../policy/outboundSecretLeakGuard.js";
import { sanitizeToolResult } from "../policy/toolOutputSanitizer.js";
import type { JevGuardrail } from "../policy/jevGuardrail.js";
import type { JevVirtualRouter } from "../jev/jevVirtualRouter.js";

export type { GatewayRequestContext };

export interface GatewayServerOptions {
  clientGate?: {
    needsApproval(name: string): boolean;
    approve(name: string, args: Record<string, unknown>): Promise<void>;
    check(name: string): Promise<void>;
  } | undefined;
  elicit?: Elicit | undefined;
  tasks?: GatewayTasks | undefined;
  delimiter?: string;
  signal?: AbortSignal;
  managed?: { revision: number; organization: string; recheck(name: string): Promise<void> };
}

const argumentSanitizer = new ToolArgumentSanitizer({ strict: true });
const outboundSecretLeakGuard = new OutboundSecretLeakGuard();

// A legacy client may send a full journal entry even though it cannot complete
// the confirmation. Protect the initial, blocked and resumed calls alike.
const privateKnowledgeTool = /\.(?:commit_new_knowledge|review_learning_knowledge_candidate)$/;

// Discovery and initialization describe the Gateway, never a user's upstreams.
export function createGatewayProtocolServer(listChanged = false, catalog?: Catalog, tasks?: GatewayTasks): McpServer {
  return new McpServer(
    {
      name: "tools-gateway",
      version: "0.1.0",
      websiteUrl: "https://tools-gateway.lynply.com/",
    },
    { ...(tasks && { extensions: [taskExtension(tasks)] }), capabilities: {
      tools: { listChanged },
      ...(catalog?.resources.length && { resources: { listChanged, subscribe: false } }),
      ...(catalog?.prompts.length && { prompts: { listChanged } }),
    } },
  );
}

export function createGatewayServer(
  registry: ToolRegistry | ToolRouteMap,
  policy: ToolPolicy | ToolAccessPolicy,
  scopeGuard?: ScopeGuard,
  auditLogger?: AuditLogger,
  requestContext?: GatewayRequestContext,
  jevGuardrail?: JevGuardrail,
  jevVirtualRouter?: JevVirtualRouter,
  agentToolsContracts: readonly { upstreamId: string; toolPrefix: string }[] = [],
  serverOptions?: GatewayServerOptions,
): McpServer {
  const delimiter = serverOptions?.delimiter ?? ".";
  const clientGate = serverOptions?.clientGate;
  const schemas = new ToolSchemas();

  const server = createGatewayProtocolServer(false, undefined, serverOptions?.tasks);

  const invocationContext = new ToolInvocationContext({
    requestContext,
    auditLogger,
  });

  // Normalize route map and list
  const tools = registry instanceof ToolRouteMap
    ? registry.list().map(r => ({ ...r.schema, publicName: r.publicName }))
    : registry.list();

  const allowedTools: Array<(typeof tools)[number]> = [];
  let registered = 0;

  for (const tool of tools) {
    const isAllowed = policy instanceof ToolAccessPolicy
      ? policy.allows(tool.publicName)
      : policy.allows(tool.publicName) && (!scopeGuard || scopeGuard.allows(tool.publicName));

    if (!isAllowed) {
      continue;
    }

    const route = registry instanceof ToolRouteMap ? registry.get(tool.publicName) : registry.getRouteMap().get(tool.publicName);
    const contract = agentToolsContracts.find(c => route?.upstreamId === c.upstreamId && tool.publicName.startsWith(c.toolPrefix + "."));
    const command = contract ? tool.publicName.slice(contract.toolPrefix.length + 1) : undefined;
    if (command && !AGENT_TOOL_COMMANDS.has(command)) throw new Error("Unsupported agent-tools data contract tool");
    // The generic smart dispatcher does not handle opaque attachments/consent data.
    // Calls that require approval must name the target explicitly.
    if (!command && !clientGate?.needsApproval(tool.publicName)) allowedTools.push(tool);

    const exposedName = delimiter === "." ? tool.publicName : tool.publicName.replaceAll(".", delimiter);

    registered++;
    server.registerTool(
      exposedName,
      {
        ...toolPresentation(tool),
        ...schemas.forTool(tool),
      },
      async (arguments_, ctx) => {
        const exchange = exchangeFor(ctx, serverOptions?.signal);
        const argsObj = isArgumentsObject(arguments_) ? arguments_ : {};

        const apiOperation = command === "api" && typeof argsObj.operation === "string"
          && /^(?:broker\.(?:json|forward)|documents\.(?:read|fetch|extract|validate)|cover\.generate|blob\.(?:begin|append|seal|read|release))$/.test(argsObj.operation) ? argsObj.operation : undefined;
        const auditArguments = command === "api" ? { operation: apiOperation ?? "invalid" } : command ? { argvCount: Array.isArray(argsObj.argv) ? argsObj.argv.length : 0,
          attachmentCount: argsObj.files && typeof argsObj.files === "object" ? Object.keys(argsObj.files).length : 0,
          stdinPresent: Boolean(argsObj.stdin) } : argsObj;
        const managed = serverOptions?.managed;
        const summary = managed ? { policyRevision: managed.revision, organization: managed.organization,
          deviceProof: "unverified", externalInspection: "disabled" } : auditArguments;
        const privateInput = clientInput(ctx);
        const tasks = !command && route?.connection.tasks && serverOptions?.tasks && declaresTasksExtension(ctx)
          ? serverOptions.tasks : undefined;
        const confidential = !!tasks || clientGate?.needsApproval(tool.publicName) || privateKnowledgeTool.test(tool.publicName) || privateInput.answers !== undefined
          || privateInput.state !== undefined || privateInput.modes.form || privateInput.modes.url;
        const logArgs = confidential && !managed && !command ? { argumentCount: Object.keys(argsObj).length } : summary;
        return invocationContext.invoke(tool.publicName, logArgs, async () => {
          // Security Guardrail: Validate & sanitize tool invocation arguments
          if (command) validateAgentToolsArguments(command, argsObj);
          else argumentSanitizer.validate(argsObj);

          if (policy instanceof ToolAccessPolicy) {
            policy.assertAllowed(tool.publicName);
          } else {
            if (!policy.allows(tool.publicName)) {
              throw new Error(`tool is not allowed by gateway policy: ${tool.publicName}`);
            }
            if (scopeGuard && !scopeGuard.allows(tool.publicName)) {
              const err = new Error(`tool is outside API key scope: ${tool.publicName}`);
              (err as any).statusCode = 403;
              throw err;
            }
          }

          if (!command) outboundSecretLeakGuard.validate(argsObj);

          // Resumptions consume a single-use, client- and policy-bound input ticket.
          if (privateInput.state === undefined && clientGate?.needsApproval(tool.publicName)) {
            await clientGate.approve(tool.publicName, argsObj);
          }

          if (managed) {
            await managed.recheck(tool.publicName);
          } else if (jevGuardrail) {
            await jevGuardrail.validate(tool.publicName, command ? auditArguments : argsObj, undefined, exchange.signal);
          }

          try {
            requireInput(route);
            const rawResult = await interactive(privateInput, command ? undefined : serverOptions?.elicit, {
              id: route.upstreamId, prefix: route.connection.toolPrefix, name: tool.publicName, method: "tools/call", args: argsObj,
            }, exchange, next => {
              const dispatch = async (options: typeof next) => {
                await clientGate?.check(tool.publicName);
                return registry.call(tool.publicName, argsObj, options);
              };
              return tasks ? tasks.relay.start(tasks.actor, route, next, dispatch) : dispatch(next);
            });
            if (isInputRequiredResult(rawResult) || (tasks && rawResult.resultType === "task")) return rawResult;
            // AI Guardrail: Sanitize and redact high-entropy keys/PII from tool output
            return command ? validateAgentToolsResult(command, rawResult) : sanitizeToolResult(rawResult);
          } catch (upstreamError: any) {
            // Data Protection: Mask sensitive downstream host/IP/internal stack details
            const sanitizedMsg = maskInternalErrorDetails(upstreamError?.message || String(upstreamError));
            const safeError = new Error(sanitizedMsg);
            (safeError as any).statusCode = upstreamError?.statusCode ?? 502;
            throw safeError;
          }
        });
      },
    );
  }

  // Register Jev smart meta-dispatcher if enabled and there are callable tools
  if (!serverOptions?.managed && jevVirtualRouter && allowedTools.length > 0) {
    const metaTool = jevVirtualRouter.getVirtualToolDefinition();
    const isMetaAllowed = policy instanceof ToolAccessPolicy
      ? policy.allows(metaTool.name)
      : policy.allows(metaTool.name) && (!scopeGuard || scopeGuard.allows(metaTool.name));

    if (isMetaAllowed) {
      const exposedMetaName = delimiter === "." ? metaTool.name : metaTool.name.replaceAll(".", delimiter);
      const exposedToCanonical = new Map<string, string>();
      for (const t of allowedTools) {
        const exp = delimiter === "." ? t.publicName : t.publicName.replaceAll(".", delimiter);
        exposedToCanonical.set(exp, t.publicName);
        exposedToCanonical.set(t.publicName, t.publicName);
      }

      const candidateTools = allowedTools.map((t) => ({
        publicName: delimiter === "." ? t.publicName : t.publicName.replaceAll(".", delimiter),
        ...(t.description !== undefined ? { description: t.description } : {}),
      }));

      server.registerTool(
        exposedMetaName,
        {
          ...(metaTool.description !== undefined ? { description: metaTool.description } : {}),
          ...schemas.forTool(metaTool),
        },
        async (arguments_, ctx) => {
          const exchange = exchangeFor(ctx, serverOptions?.signal);
          const argsObj = isArgumentsObject(arguments_) ? arguments_ : {};
          const request = clientInput(ctx);
          // A second route decision could select a different destination on retry.
          requireInput(request.state === undefined && request.answers === undefined);
          const intent = String(argsObj.intent || "");
          const rawParams = isArgumentsObject(argsObj.parameters) ? argsObj.parameters : {};

          return invocationContext.invoke(metaTool.name, { argumentCount: Object.keys(rawParams).length }, async () => {
            argumentSanitizer.validate(rawParams);
            if (clientGate?.needsApproval(metaTool.name)) await clientGate.approve(metaTool.name, argsObj);
            await clientGate?.check(metaTool.name);

            if (jevGuardrail) {
              await jevGuardrail.validate(metaTool.name, { intent, ...rawParams }, undefined, exchange.signal);
            }

            // Use Jev to decide target tool
            const decision = await jevVirtualRouter.route(intent, candidateTools, undefined, exchange.signal);
            const targetToolName = exposedToCanonical.get(decision.selectedTool);
            if (!targetToolName) throw new Error("Target tool is not allowed by gateway policy");

            // Validate target tool access policy
            if (policy instanceof ToolAccessPolicy) {
              policy.assertAllowed(targetToolName);
            } else {
              if (!policy.allows(targetToolName)) {
                throw new Error(`Target tool is not allowed by gateway policy: ${targetToolName}`);
              }
            }

            outboundSecretLeakGuard.validate(rawParams);

            try {
              await clientGate?.check(targetToolName);
              const rawResult = await registry.call(targetToolName, rawParams, exchange);
              requireInput(!isInputRequiredResult(rawResult));
              const sanitizedResult = sanitizeToolResult(rawResult);

              return {
                content: [
                  {
                    type: "text" as const,
                    text: `[Jev Dispatcher: routed to ${targetToolName} (confidence: ${(decision.confidence * 100).toFixed(1)}%)]`,
                  },
                  ...sanitizedResult.content,
                ],
                isError: sanitizedResult.isError,
              };
            } catch (upstreamError: any) {
              const sanitizedMsg = maskInternalErrorDetails(upstreamError?.message || String(upstreamError));
              const safeError = new Error(sanitizedMsg);
              (safeError as any).statusCode = upstreamError?.statusCode ?? 502;
              throw safeError;
            }
          });
        },
      );
    }
  }

  // McpServer installs tools/list lazily on the first registration.
  if (!registered) server.server.setRequestHandler("tools/list", () => ({ tools: [] }));
  return server;
}

function maskInternalErrorDetails(message: string): string {
  // Strip internal IP addresses (e.g., 10.x.x.x, 172.16-31.x.x, 192.168.x.x, 127.0.0.1)
  let cleaned = message.replace(/\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|127\.0\.0\.1)\b/g, "[internal-ip]");
  // Strip node internal stack paths / filesystem details
  cleaned = cleaned.replace(/\/(?:Users|home|root|app|var)\/[a-zA-Z0-9_/.-]+/g, "[internal-path]");
  return cleaned;
}

function isArgumentsObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
