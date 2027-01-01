import type { GatewaySession } from "./oauthSession.js";
import type { Pool } from "pg";
import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTVerifyGetKey,
} from "jose";
import type { AuthenticatedPrincipal } from "./scopeGuard.js";
import { EnsureLocalUserService } from "../users/ensureLocalUser.js";
import { oauthClientId } from "../domain/clientPolicy.js";

export interface McpOAuthConfig {
  resource: string;
  resourceMetadataUrl: string;
  authorizationServer: string;
  issuer: string;
  jwksUri: string;
  tenantId: string;
  clientId: string;
  serviceAccessClientId?: string;
  requiredScope: string;
  serviceAccessEnforcementEnabled: boolean;
}

export function loadMcpOAuthConfig(environment: NodeJS.ProcessEnv = process.env): McpOAuthConfig {
  const authServerUrl = (environment.AUTH_SERVER_URL ?? "https://auth.snappytory.com").replace(/\/$/, "");
  const tenantId = environment.TOOLS_GATEWAY_TENANT_ID ?? "ten_9664c024babc4110";
  const issuer = `${authServerUrl}/t/${tenantId}`;
  const configuredIssuer = environment.AUTH_TOKEN_ISSUER?.replace(/\/$/, "");
  if (configuredIssuer && configuredIssuer !== issuer) {
    throw new Error("AUTH_TOKEN_ISSUER must match the configured Tools Gateway tenant issuer");
  }
  const resource = new URL(environment.MCP_RESOURCE_URL ?? "https://tools-gateway.lynply.com/mcp");
  if (resource.search || resource.hash) {
    throw new Error("MCP_RESOURCE_URL must not contain a query string or fragment");
  }
  const metadataPath = `/.well-known/oauth-protected-resource${resource.pathname === "/" ? "" : resource.pathname}`;
  return {
    resource: resource.toString().replace(/\/$/, ""),
    resourceMetadataUrl: new URL(metadataPath, resource.origin).toString(),
    authorizationServer: issuer,
    issuer,
    jwksUri: `${issuer}/oauth2/jwks`,
    tenantId,
    clientId: environment.TOOLS_GATEWAY_CLIENT_ID ?? "tools-gateway-service",
    serviceAccessClientId: environment.TOOLS_GATEWAY_MCP_SERVICE_ACCESS_CLIENT_ID ?? "tools-gateway-service",
    requiredScope: environment.MCP_OAUTH_SCOPE?.trim() || "mcp",
    serviceAccessEnforcementEnabled: environment.TOOLS_GATEWAY_SERVICE_ACCESS_ENFORCEMENT_ENABLED === "true",
  };
}

export class McpOAuthVerifier {
  private readonly jwks: JWTVerifyGetKey;

  constructor(
    private readonly pool: Pool,
    private readonly config: McpOAuthConfig,
    jwks: JWTVerifyGetKey = createRemoteJWKSet(new URL(config.jwksUri)),
    private readonly reservedPrefixes: readonly string[] = [],
  ) {
    this.jwks = jwks;
  }

  // Share the resource and live service-access checks with the MCP endpoint.
  // A browser grant must also match the exact login and dedicated public client.
  private async identity(rawToken: string, binding?: { session: GatewaySession; clientId: string }) {
    const { payload } = await jwtVerify(rawToken, this.jwks, {
      issuer: this.config.issuer,
      audience: this.config.resource,
      algorithms: ["RS256"],
    });
    if (
      payload.cnf !== undefined || payload.tenant_id !== this.config.tenantId
      || typeof payload.sub !== "string"
      || payload.sub.length === 0
      || typeof payload.email !== "string"
      || payload.email.length === 0
      || !hasScope(payload.scope, this.config.requiredScope)
    ) {
      return undefined;
    }
    const client = oauthClientId.optional().safeParse(payload.client_id);
    if (!client.success) return;
    const userVersion = Number(payload.user_version ?? 1);
    if (!Number.isSafeInteger(userVersion) || userVersion < 1) return undefined;

    if (binding) {
      const { session, clientId } = binding;
      if (session.tenantId !== payload.tenant_id || session.subject !== payload.sub
          || !payload.user_version || userVersion !== session.userVersion
          || payload.client_id !== clientId || payload.scope !== this.config.requiredScope
          || !payload.exp || !Number.isSafeInteger(payload.exp)
          || (Array.isArray(payload.aud) && payload.aud.length !== 1)) return;
    }

    const serviceAccessClientId = this.config.serviceAccessClientId ?? "tools-gateway-service";
    const serviceAccessVersion = Number(payload.service_access_version);
    if (this.config.serviceAccessEnforcementEnabled) {
      if (!Number.isSafeInteger(serviceAccessVersion) || serviceAccessVersion < 1) {
        return undefined;
      }
      const healthCheck = await this.pool.query(
        `SELECT 1 FROM iam_user_service_access_health
          WHERE singleton AND last_seen_at > NOW() - INTERVAL '60 seconds'`,
      );
      if (!healthCheck.rowCount) return undefined;

      const accessState = await this.pool.query(
        `SELECT 1 FROM iam_user_service_access_states
          WHERE tenant_id = $1 AND subject_id = $2 AND client_id = $3
            AND service_access_status = 'ACTIVE' AND access_version = $4`,
        [this.config.tenantId, payload.sub, serviceAccessClientId, serviceAccessVersion],
      );
      if (!accessState.rowCount) return undefined;
    }

    return { subject: payload.sub, tenantId: payload.tenant_id, email: payload.email, clientId: client.data,
      name: payload.name, expires: payload.exp, userVersion, serviceAccessClientId, serviceAccessVersion };
  }

  async delegationExpiry(rawToken: string, session: GatewaySession, clientId: string) {
    return (await this.identity(rawToken, { session, clientId }))?.expires;
  }

  async verify(rawToken: string, managedUsers?: ReadonlySet<string>): Promise<AuthenticatedPrincipal | undefined> {
    try {
      const identity = await this.identity(rawToken);
      if (!identity) return;
      const { userVersion, serviceAccessClientId, serviceAccessVersion, name } = identity;
      const userId = await new EnsureLocalUserService(this.pool, this.config.tenantId, {
        serviceAccessEnforcementEnabled: this.config.serviceAccessEnforcementEnabled,
        clientId: serviceAccessClientId,
      }).ensureLocalUser({
        tenantId: identity.tenantId,
        subject: identity.subject,
        email: identity.email,
        ...(typeof name === "string" && name ? { name } : {}),
        userVersion,
        ...(this.config.serviceAccessEnforcementEnabled ? { serviceAccessVersion } : {}),
      });

      const result = await this.pool.query<{
        user_id: string;
        system_role: string;
        tool_patterns: string[];
      }>(
        `SELECT u.id AS user_id, u.system_role,
                COALESCE(array_agg(DISTINCT p.tool_pattern)
                  FILTER (WHERE p.tool_pattern IS NOT NULL), ARRAY[]::text[])
                || COALESCE(array_agg(DISTINCT cu.tool_prefix || '.*')
                  FILTER (WHERE cu.tool_prefix IS NOT NULL), ARRAY[]::text[]) AS tool_patterns
           FROM users u
           LEFT JOIN user_tool_permissions p ON p.user_id = u.id
           LEFT JOIN user_mcp_upstreams cu ON cu.user_id = u.id AND cu.is_enabled AND $2::boolean
             AND NOT (cu.tool_prefix = ANY($3::text[]))
          WHERE u.id = $1
            AND u.is_active
            AND u.lifecycle_status = 'ACTIVE'
          GROUP BY u.id, u.system_role`,
        [userId, !managedUsers?.has(userId), this.reservedPrefixes],
      );
      const row = result.rows[0];
      if (!row) return undefined;
      return {
        userId: row.user_id,
        ...(identity.clientId && { oauthClientId: identity.clientId }),
        systemRole: row.system_role,
        toolPatterns: row.tool_patterns,
        scopes: row.tool_patterns.map((pattern) => `tool:${pattern}`),
      };
    } catch {
      return undefined;
    }
  }
}

function hasScope(claim: unknown, required: string): boolean {
  return typeof claim === "string" && claim.split(/\s+/).includes(required);
}
