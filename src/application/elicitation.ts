import { createHash, randomBytes } from "node:crypto";
import { isInputRequiredResult } from "@modelcontextprotocol/server";
import type { AuditLogger, ElicitationDecision } from "../audit/auditLogger.js";
import type { AuthenticatedPrincipal } from "../auth/scopeGuard.js";
import { InputRejected, prepareQuestions, requireInput, ticketPattern, validateAnswers,
  type ClientInput, type Continuation, type InputRound, type InputTarget, type Interactive } from "../domain/elicitation.js";
import type { GatewayRequestContext } from "../domain/toolInvocationContext.js";
import { OutboundSecretLeakGuard } from "../policy/outboundSecretLeakGuard.js";
import { CatalogError } from "../domain/catalogPublication.js";
import type { ElicitationSettings } from "./elicitationSettings.js";

export interface InputSessions {
  issue(user: string, digest: string, round: Continuation): Promise<void>;
  consume(user: string, digest: string): Promise<Continuation>;
}

export interface InputActor {
  principal: AuthenticatedPrincipal;
  context: GatewayRequestContext;
  verify(): Promise<AuthenticatedPrincipal>;
  personalSignatures?: ReadonlyMap<string, string> | undefined;
}

export type Elicit = <T>(target: InputTarget, input: ClientInput,
  send: (round?: InputRound) => Promise<Interactive<T>>) => Promise<Interactive<T>>;

const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const secrets = new OutboundSecretLeakGuard();

function grants(p: AuthenticatedPrincipal) {
  return hash([p.userId, p.apiKeyId, p.oauthClientId, p.clientPolicy?.revision,
    p.systemRole, p.scopes.toSorted(), p.toolPatterns.toSorted()]);
}

// Canonicalize the original argument object only for interactive calls. Do not
// copy, sort or retain arbitrary uploads in a pending transaction.
export function argumentDigest(args: Record<string, unknown>) {
  const digest = createHash("sha256");
  let budget = 256 * 1024;
  let nodes = 0;
  const visit = (item: unknown, depth: number) => {
    requireInput(++nodes <= 8192 && depth <= 32);
    if (typeof item === "object" && item !== null) {
      if (Array.isArray(item)) {
        digest.update("[");
        for (const child of item) visit(child, depth + 1);
        digest.update("]");
      } else {
        const keys = Object.keys(item);
        requireInput(keys.length <= 4096);
        digest.update("{");
        for (const key of keys.sort()) {
          visit(key, depth + 1);
          visit((item as Record<string, unknown>)[key], depth + 1);
        }
        digest.update("}");
      }
    } else {
      if (typeof item === "string") requireInput(item.length <= budget);
      const part = JSON.stringify(item);
      requireInput(typeof part === "string" && (budget -= Buffer.byteLength(part)) >= 0);
      digest.update(part).update(",");
    }
  };
  visit(args, 0);
  return digest.digest("hex");
}

export class ElicitationRelay {
  constructor(
    private readonly tenant: string,
    private readonly settings: Pick<ElicitationSettings, "grant">,
    private readonly sessions: InputSessions,
    private readonly audit: Pick<AuditLogger, "log">,
    private readonly now = Date.now,
  ) {}

  bind(actor: InputActor): Elicit {
    return async <T>(target: InputTarget, input: ClientInput, send: (round?: InputRound) => Promise<Interactive<T>>) => {
      const { userId } = actor.principal;
      const log = (event: ElicitationDecision["decision"], round: number, mode?: ElicitationDecision["mode"]) => {
        void this.audit.log({
          userId, requestId: actor.context.requestId, apiKeyId: actor.principal.apiKeyId, toolName: target.name,
          oauthClientId: actor.principal.oauthClientId,
          enterprise: actor.context.enterprise, status: event === "blocked" ? "FORBIDDEN" : "SUCCESS",
          statusCode: event === "blocked" ? 403 : event === "requested" ? 202 : 200, durationMs: 0,
          elicitation: { decision: event, round, mode, method: target.method },
        });
      };
      let round = 0;
      let expires = 0;
      let options: InputRound | undefined;
      let continuing = false;
      const retry = input.state !== undefined || input.answers !== undefined;
      if (!retry && !input.modes.form && !input.modes.url) return this.plain(send);
      const user = hash([this.tenant, userId]);
      const permissions = grants(actor.principal);
      const policy = await this.settings.grant(userId, target.id, target.prefix).catch(error => {
        // A policy-store outage must not enable new prompts or make an
        // unrelated read depend on elicitation. Never downgrade a resume.
        if (retry || error instanceof CatalogError || error instanceof InputRejected) {
          log("blocked", round);
          throw new InputRejected();
        }
        return undefined;
      });
      if (!policy) return this.plain(send);
      const modes = { form: input.modes.form && policy.form, url: input.modes.url && policy.domains.length > 0 };
      const digest = (nonce: string) => hash([user, permissions, actor.context.enterprise, target.method,
        target.id, target.prefix, target.name, target.destination, policy.version, modes, argumentDigest(target.args), nonce]);
      try {
        const destination = actor.personalSignatures?.get(target.id);
        requireInput(!destination || policy.signature === destination);
        if (!modes.form && !modes.url) {
          requireInput(!retry);
          return this.plain(send);
        }
        options = { modes };
        if (retry) {
          requireInput(input.state && ticketPattern.test(input.state) && input.answers);
          requireInput(grants(await actor.verify()) === permissions);
          const pending = await this.sessions.consume(user, digest(input.state));
          round = pending.round;
          expires = pending.expires;
          requireInput(this.now() < expires && round >= 1 && round <= 4);
          const answers = validateAnswers(pending.rules, input.answers, modes);
          for (const response of Object.values(answers)) {
            if (response.content) secrets.validate(response.content);
          }
          for (const [id, answer] of Object.entries(answers)) log(answer.action, round, pending.rules[id]!.mode);
          continuing = Object.values(answers).every(a => a.action === "accept");
          options = { modes, state: pending.upstream, answers };
        }
      } catch {
        log("blocked", round);
        throw new InputRejected();
      }
      // A decline or cancellation is itself a protocol response. Deliver it once
      // to let the server terminate the operation, never open a follow-up prompt.
      const result = await send(options);
      if (!isInputRequiredResult(result)) return result;
      try {
        requireInput((!retry || continuing) && round < 4);
        const { requests, rules } = prepareQuestions(result, modes, policy, target.prefix);
        const nonce = randomBytes(32).toString("base64url");
        const next = { rules, round: round + 1, upstream: result.requestState, expires: expires || this.now() + 300_000 };
        requireInput(this.now() < next.expires);
        await this.sessions.issue(user, digest(nonce), next);
        for (const rule of Object.values(rules)) log("requested", next.round, rule.mode);
        return { resultType: "input_required" as const, inputRequests: requests, requestState: nonce };
      } catch {
        log("blocked", round);
        throw new InputRejected();
      }
    };
  }

  private async plain<T>(send: (round?: InputRound) => Promise<Interactive<T>>): Promise<T> {
    const result = await send();
    requireInput(!isInputRequiredResult(result));
    return result;
  }
}
