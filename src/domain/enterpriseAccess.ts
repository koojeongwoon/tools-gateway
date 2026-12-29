import type { GatewayConfig, UpstreamConfig } from "../config/upstreamConfig.js";
import type { AuthenticatedPrincipal } from "../auth/scopeGuard.js";
import { ToolAccessPolicy } from "./toolAccessPolicy.js";

// The pilot is a restriction on existing grants. Only administrator-configured,
// organization-bound delegated upstreams may serve these users.
export function enterpriseAccess(config: GatewayConfig, userId: string) {
  const policy = config.enterprisePolicy;
  if (!policy) return undefined;
  const group = policy.organizations.find(org => org.userIds.includes(userId));
  const protectedPrefixes = new Set(policy.organizations.flatMap(org => org.upstreams.map(entry => entry.prefix)));
  const tools = new Map<string, "user" | "registered-device">();
  for (const source of group?.upstreams ?? []) {
    for (const tool of source.tools) tools.set(source.prefix + "." + tool.name, tool.requires);
  }
  return {
    organization: group?.id,
    revision: policy.revision,
    allows(name: string) {
      if (group) return tools.get(name) === "user";
      return !protectedPrefixes.has(name.split(".", 1)[0]!);
    },
    resolveCall(exposed: string, delimiter: string) {
      return [...tools.keys()].find(name => name.replaceAll(".", delimiter) === exposed);
    },
    allowCustom(prefix: string) {
      return !group && !protectedPrefixes.has(prefix);
    },
    allowDelegation(upstream: UpstreamConfig, grants: ToolAccessPolicy) {
      if (!group) return !protectedPrefixes.has(upstream.toolPrefix);
      return upstream.auth.mode === "gateway-delegation" && upstream.auth.targetOrganizationId === group.id
        && [...tools].some(([name, requirement]) => requirement === "user"
          && name.startsWith(upstream.toolPrefix + ".") && grants.allows(name));
    },
    catalog(grants: ToolAccessPolicy) {
      return [...tools].map(([name, requires]) => ({
        name, requires, state: !grants.allows(name) ? "permission_denied"
          : requires === "registered-device" ? "device_proof_unavailable" : "check_on_call",
      }));
    },
  };
}

export type EnterpriseAccess = NonNullable<ReturnType<typeof enterpriseAccess>>;

export function currentGrants(config: GatewayConfig, principal: AuthenticatedPrincipal) {
  return new ToolAccessPolicy({ globalConfig: config.toolPolicy, principal });
}
