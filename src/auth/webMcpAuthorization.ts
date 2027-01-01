import type { McpAuthorization } from "../application/webMcpDelegation.js";
import { boundResponse } from "../upstream/catalogLimits.js";
import type { GatewaySession, OAuthConfig } from "./oauthSession.js";
import type { McpOAuthConfig, McpOAuthVerifier } from "./mcpOAuthVerifier.js";

export const mcpCallback = "/api/v1/auth/mcp-callback";

export function webMcpConfig(web: OAuthConfig, mcp: McpOAuthConfig, environment = process.env) {
  const clientId = environment.TOOLS_GATEWAY_WEB_MCP_CLIENT_ID?.trim();
  if (!clientId) return;
  const callback = new URL(mcpCallback, web.redirectUri);
  if (!/^mcp-[a-z0-9-]{1,60}$/.test(clientId) || clientId === web.clientId ||
      callback.protocol !== "https:" || callback.origin !== new URL(mcp.resource).origin ||
      mcp.issuer !== web.issuer || mcp.tenantId !== web.tenantId || mcp.requiredScope !== "mcp") {
    throw new Error("Invalid Gateway web MCP client, scope, issuer or callback");
  }
  return { clientId, redirectUri: callback.href, resource: mcp.resource,
    authorizationEndpoint: web.authorizationEndpoint, tokenEndpoint: web.tokenEndpoint };
}

/** Public PKCE client. The confidential SSO client secret never enters this adapter. */
export class WebMcpAuthorization implements McpAuthorization {
  constructor(
    private readonly config: NonNullable<ReturnType<typeof webMcpConfig>>,
    private readonly verifier: Pick<McpOAuthVerifier, "delegationExpiry">,
    private readonly request: typeof fetch = fetch,
  ) {}

  authorize(state: string, challenge: string) {
    const { clientId, redirectUri, resource, authorizationEndpoint } = this.config;
    const query = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, resource,
      scope: "mcp", state, code_challenge: challenge, code_challenge_method: "S256",
    });
    return authorizationEndpoint + "?" + query;
  }

  async exchange(params: { code: string; verifier: string } | { refresh: string }, signal: AbortSignal) {
    const { clientId, redirectUri, resource, tokenEndpoint } = this.config;
    const body = new URLSearchParams({ client_id: clientId, resource });
    if ("code" in params) {
      body.set("grant_type", "authorization_code");
      body.set("redirect_uri", redirectUri);
      body.set("code", params.code);
      body.set("code_verifier", params.verifier);
    } else {
      body.set("grant_type", "refresh_token");
      body.set("refresh_token", params.refresh);
    }
    const response = await this.request(tokenEndpoint, {
      method: "POST", redirect: "error", body, signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 400 || response.status === 401) return;
      throw new Error("MCP authorization unavailable");
    }
    const data = await boundResponse(response, 32 * 1024).json() as Record<string, unknown>;
    if (typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer"
        || typeof data.access_token !== "string" || !data.access_token || data.access_token.length > 16_384
        || (data.scope !== undefined && data.scope !== "mcp")) return;
    const refresh = data.refresh_token;
    if (refresh !== undefined && (typeof refresh !== "string" || !refresh || refresh.length > 4096)) return;
    return { access: data.access_token, ...(refresh ? { refresh } : {}) };
  }

  expiry(access: string, session: GatewaySession) {
    return this.verifier.delegationExpiry(access, session, this.config.clientId);
  }
}
