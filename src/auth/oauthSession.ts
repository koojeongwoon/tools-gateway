import {
  createHash,
  randomBytes,
} from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import type { RedisClientType } from "redis";
import { webSessionKey, webSessionKeys } from "./webSessionKeys.js";
import { boundResponse } from "../upstream/catalogLimits.js";
import { consoleReturn } from "../domain/consoleRoutes.js";

export interface OAuthConfig {
  authServerUrl: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  signoutUrl: string;
  clientId: string;
  clientSecret: string;
  tenantId: string;
  redirectUri: string;
  scope: string;
  sessionTtlSeconds: number;
  loginTtlSeconds: number;
  serviceAccessEnforcementEnabled: boolean;
}

interface SessionRecord extends GatewaySession {
  expiresAt: number;
}

export interface GatewaySession {
  subject: string;
  tenantId: string;
  email: string;
  name?: string;
  userVersion: number;
  serviceAccessVersion?: number;
}

export function loadOAuthConfig(environment: NodeJS.ProcessEnv = process.env): OAuthConfig | undefined {
  if (environment.SSO_ENABLED !== "true") return undefined;
  const required = (name: string): string => {
    const value = environment[name]?.trim();
    if (!value) throw new Error(`${name} is required when SSO_ENABLED=true`);
    return value;
  };
  const authServerUrl = (environment.AUTH_SERVER_URL ?? "https://auth.snappytory.com").replace(/\/$/, "");
  const tenantId = environment.TOOLS_GATEWAY_TENANT_ID ?? "ten_9664c024babc4110";
  const tenantIssuer = `${authServerUrl}/t/${tenantId}`;
  const configuredIssuer = environment.AUTH_TOKEN_ISSUER?.replace(/\/$/, "");
  if (configuredIssuer && configuredIssuer !== tenantIssuer) {
    throw new Error("AUTH_TOKEN_ISSUER must match the configured Tools Gateway tenant issuer");
  }
  const clientId = required("TOOLS_GATEWAY_CLIENT_ID");
  const scope = environment.TOOLS_GATEWAY_OAUTH_SCOPE ?? "openid profile email";
  if (scope.split(/\s+/).includes("mcp")) throw new Error("Use a separate MCP authorization, not the web login scope");
  const signout = new URL(`/portal/tenants/${encodeURIComponent(tenantId)}/signout`, authServerUrl);
  signout.searchParams.set("clientId", clientId);
  return {
    authServerUrl,
    issuer: tenantIssuer,
    authorizationEndpoint: `${tenantIssuer}/oauth2/authorize`,
    tokenEndpoint: `${tenantIssuer}/oauth2/token`,
    jwksUri: `${tenantIssuer}/oauth2/jwks`,
    signoutUrl: signout.toString(),
    clientId,
    clientSecret: required("TOOLS_GATEWAY_CLIENT_SECRET"),
    tenantId,
    redirectUri: environment.TOOLS_GATEWAY_REDIRECT_URI ?? "https://tools-gateway.lynply.com/api/v1/auth/sso-callback",
    scope,
    sessionTtlSeconds: Number(environment.GATEWAY_SESSION_TTL_SECONDS ?? 2_592_000),
    loginTtlSeconds: Number(environment.OAUTH_LOGIN_TTL_SECONDS ?? 300),
    serviceAccessEnforcementEnabled: environment.TOOLS_GATEWAY_SERVICE_ACCESS_ENFORCEMENT_ENABLED === "true",
  };
}

export class OAuthSessionStore {
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;

  constructor(
    private readonly redis: RedisClientType,
    private readonly config: OAuthConfig,
  ) {
    this.jwks = createRemoteJWKSet(new URL(config.jwksUri));
  }

  async beginLogin(destination = "/"): Promise<{ authorizationUrl: string }> {
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(64).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const returnTo = consoleReturn(destination);
    // Bind the return path to this one-time login. Separate tabs cannot overwrite
    // each other's destination and the identity provider sees no console filters.
    const pending = returnTo === "/" ? verifier : JSON.stringify({ verifier, returnTo });
    await this.redis.set(this.loginKey(state), pending, { EX: this.config.loginTtlSeconds });
    const query = new URLSearchParams({
      response_type: "code",
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      scope: this.config.scope,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    return { authorizationUrl: `${this.config.authorizationEndpoint}?${query}` };
  }

  async completeLogin(code: string, state: string): Promise<{ sessionId: string; principal: GatewaySession; returnTo: string }> {
    const pending = await this.redis.getDel(this.loginKey(state));
    if (!pending) throw new Error("OAuth login state is missing or expired");
    // Root and pre-deployment logins store the raw base64url verifier.
    const { verifier, returnTo } = pending.startsWith("{")
      ? JSON.parse(pending) as { verifier: string; returnTo?: unknown }
      : { verifier: pending, returnTo: "/" };
    const tokenRequest = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.config.redirectUri,
      code_verifier: verifier,
      client_id: this.config.clientId,
    });
    const response = await fetch(this.config.tokenEndpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: {
        authorization: `Basic ${Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: tokenRequest,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("OAuth code exchange failed");
    }
    const payload = await boundResponse(response, 32 * 1024).json() as Record<string, unknown>;
    const tokenSet = await this.validateTokens(payload);
    const sessionId = randomBytes(32).toString("base64url");
    const sessionKey = webSessionKey(sessionId);
    await this.redis.set(sessionKey, JSON.stringify(tokenSet), {
      EX: this.config.sessionTtlSeconds,
    });
    await this.redis.sAdd(`tg:web:user:${tokenSet.subject}`, sessionKey);
    await this.redis.expire(`tg:web:user:${tokenSet.subject}`, this.config.sessionTtlSeconds + 60);
    return { sessionId, principal: this.principal(tokenSet), returnTo: consoleReturn(returnTo) };
  }

  async resolve(sessionId: string): Promise<GatewaySession | undefined> {
    const raw = await this.redis.get(webSessionKey(sessionId));
    if (!raw) return undefined;
    try {
      const session = JSON.parse(raw) as SessionRecord;
      if (
        session.expiresAt <= Math.floor(Date.now() / 1000)
        || !session.subject
        || session.tenantId !== this.config.tenantId
        || !session.email
        || !Number.isSafeInteger(session.userVersion)
        || session.userVersion < 1
      ) {
        await this.redis.del(webSessionKeys(webSessionKey(sessionId)));
        return undefined;
      }
      if (this.config.serviceAccessEnforcementEnabled) {
        if (!session.serviceAccessVersion || session.serviceAccessVersion < 1) {
          await this.redis.del(webSessionKeys(webSessionKey(sessionId)));
          return undefined;
        }
      }
      return this.principal(session);
    } catch {
      await this.redis.del(webSessionKeys(webSessionKey(sessionId)));
      return undefined;
    }
  }

  async revoke(sessionId: string): Promise<void> {
    const sessionKey = webSessionKey(sessionId);
    const raw = await this.redis.get(sessionKey);
    await this.redis.del(webSessionKeys(sessionKey));
    if (raw) {
      try {
        const session = JSON.parse(raw) as SessionRecord;
        if (session.subject) await this.redis.sRem(`tg:web:user:${session.subject}`, sessionKey);
      } catch {
        // Invalid sessions are already removed.
      }
    }
  }

  getSignoutUrl(): string {
    return this.config.signoutUrl;
  }

  private async validateTokens(payload: Record<string, unknown>): Promise<SessionRecord> {
    if (typeof payload.access_token !== "string") {
      throw new Error("OAuth token response is incomplete");
    }
    const verified = await jwtVerify(payload.access_token, this.jwks, {
      issuer: this.config.issuer,
      audience: this.config.clientId,
      algorithms: ["RS256"],
    });
    const accessClaims: JWTPayload & {
      client_id?: string;
      scope?: string;
      tenant_id?: string;
      email?: string;
      name?: string;
      user_version?: string | number;
      service_access_version?: string | number;
    } = verified.payload;
    const idClaims = typeof payload.id_token === "string"
      ? (await jwtVerify(payload.id_token, this.jwks, {
          issuer: this.config.issuer,
          audience: this.config.clientId,
          algorithms: ["RS256"],
        })).payload as JWTPayload & { email?: string; name?: string }
      : undefined;
    const claims = { ...accessClaims, email: idClaims?.email ?? accessClaims.email, name: idClaims?.name ?? accessClaims.name };
    if (
      claims.client_id !== this.config.clientId
      || claims.tenant_id !== this.config.tenantId
      || (typeof claims.scope === "string" && claims.scope.split(/\s+/).includes("mcp"))
      || (idClaims && idClaims.sub !== accessClaims.sub)
      || !claims.sub
      || !claims.email
      || !claims.exp
    ) {
      throw new Error("OAuth token claims do not belong to Tools Gateway");
    }
    const userVersion = Number(claims.user_version ?? 1);
    if (!Number.isSafeInteger(userVersion) || userVersion < 1) {
      throw new Error("OAuth token user_version is invalid");
    }
    let serviceAccessVersion: number | undefined;
    if (this.config.serviceAccessEnforcementEnabled) {
      serviceAccessVersion = Number(claims.service_access_version);
      if (!Number.isSafeInteger(serviceAccessVersion) || (serviceAccessVersion ?? 0) < 1) {
        throw new Error("OAuth token service_access_version is invalid or missing");
      }
    }
    return {
      subject: claims.sub,
      tenantId: claims.tenant_id,
      email: claims.email,
      ...(claims.name ? { name: claims.name } : {}),
      userVersion,
      ...(serviceAccessVersion !== undefined ? { serviceAccessVersion } : {}),
      expiresAt: Math.floor(Date.now() / 1000) + this.config.sessionTtlSeconds,
    };
  }

  private principal(session: SessionRecord): GatewaySession {
    return {
      subject: session.subject,
      tenantId: session.tenantId,
      email: session.email,
      ...(session.name ? { name: session.name } : {}),
      userVersion: session.userVersion,
      ...(session.serviceAccessVersion !== undefined ? { serviceAccessVersion: session.serviceAccessVersion } : {}),
    };
  }

  private loginKey(value: string): string { return `tg:oauth:login:${this.hash(value)}`; }
  private hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }

}
