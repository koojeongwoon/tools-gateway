import { createHmac, createHash } from "node:crypto";
import type { AuthenticatedPrincipal } from "../auth/scopeGuard.js";
import type { GatewayConfig } from "../config/upstreamConfig.js";
import type { GatewayAccessStore } from "../database/gatewayAccessStore.js";
import { catalogServer } from "../domain/catalogPublication.js";
import { clientScope, executionMode, type Rule } from "../domain/clientPolicy.js";
import { enterpriseAccess } from "../domain/enterpriseAccess.js";
import { argumentDigest } from "./elicitation.js";
import { customConfig, type CustomUpstreamSource } from "./requestToolRegistryBuilder.js";

export const smartSignature = createHash("sha256").update("gateway.smart_dispatch/v1").digest("hex");

export function forbidden(message = "Tool is not allowed by client policy") {
  return Object.assign(new Error(message), { statusCode: 403 });
}

// Do not accept a self-asserted name from initialize, an HTTP header or a query string.
export class ClientToolAccess {
  private readonly signatures = new Map<string, string>();

  constructor(
    private readonly config: GatewayConfig,
    private readonly store: Pick<GatewayAccessStore, "forClient" | "observe" | "attempt">,
    private readonly custom: Pick<CustomUpstreamSource, "list">,
    private readonly secret: string,
  ) {
    for (const source of config.upstreams) {
      if (source.enabled) this.signatures.set(source.toolPrefix, catalogServer(source).signature);
    }
    this.signatures.set("gateway", smartSignature);
  }

  async bind(principal: AuthenticatedPrincipal, observe = false): Promise<AuthenticatedPrincipal> {
    const { userId, oauthClientId } = principal;
    const organization = enterpriseAccess(this.config, userId)?.organization;
    const scope = clientScope(userId, organization);
    if (oauthClientId && observe) {
      // Discovery of a new client is informational and never confers any grants.
      await this.store.observe(scope, oauthClientId).catch(() => {});
    }
    const { revision, candidate } = await this.store.forClient(scope, oauthClientId);
    if (revision === null) return { ...principal, clientPolicy: undefined };
    const rules = new Map<string, Rule>();
    const sources = new Map(this.signatures);
    if (!organization && candidate?.rules.some((r) => !sources.has(r.tool.split(".", 1)[0]!))) {
      for (const server of await this.custom.list(userId)) {
        if (server.isEnabled && !sources.has(server.toolPrefix)) {
          sources.set(server.toolPrefix, catalogServer(customConfig(server), true, server.updatedAt).signature);
        }
      }
    }
    for (const rule of candidate?.rules ?? []) {
      if (sources.get(rule.tool.split(".", 1)[0]!) === rule.signature) rules.set(rule.tool, rule);
    }
    return { ...principal, clientPolicy: { scope, revision, rules } };
  }

  async approve(principal: AuthenticatedPrincipal, tool: string, args: Record<string, unknown>) {
    const { clientPolicy, userId, oauthClientId } = principal;
    const mode = executionMode(principal, tool);
    if (mode === "allow") return;
    if (mode === "deny" || !clientPolicy || !oauthClientId) throw forbidden();
    const { scope, revision } = clientPolicy;
    // Store only a keyed digest. An approval applies to one exact retry of the same arguments.
    const fingerprint = createHmac("sha256", this.secret)
      .update(
        JSON.stringify(["gateway-approval-v1", scope, revision, userId, oauthClientId, tool, argumentDigest(args)]),
      )
      .digest("hex");
    const result = await this.store
      .attempt({ scope, revision, userId, clientId: oauthClientId, tool, fingerprint })
      .catch(() => {
        throw forbidden("Execution approval unavailable. Check the policy and try again.");
      });
    if (result.state === "pending") {
      throw forbidden(
        "Approval required. Review " +
          result.id +
          " in Tools Gateway → 실행 승인, then retry the same request within 5 minutes.",
      );
    }
    if (result.state !== "approved") throw forbidden("Execution declined by the user");
  }
}
