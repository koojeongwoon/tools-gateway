import { createHash, randomBytes } from "node:crypto";
import type { GatewaySession } from "../auth/oauthSession.js";
import { CatalogError } from "../domain/catalogPublication.js";
import { consolePath, type ConsoleSelection } from "../domain/consoleRoutes.js";

export interface WebLogin {
  id: string;
  session: GatewaySession;
}

export type Destination = "/tasks" | "/catalog" | "/tools" | "/";
type Selection = Pick<ConsoleSelection, "client" | "server">;
type Challenge = { kind: "pending"; state: string; verifier: string; destination: Destination; selection?: Selection };
type Grant = { kind: "connected"; access: string; refresh?: string; expires: number };
export type WebGrant = Challenge | Grant | { kind: "exchanging" };
type Entry = { revision: string; value: WebGrant };

export interface WebGrantStore {
  read(login: WebLogin): Promise<Entry | undefined>;
  put(login: WebLogin, value: WebGrant, seconds: number, expected?: string): Promise<string | undefined>;
  remove(login: WebLogin, expected?: string): Promise<void>;
}

export interface McpAuthorization {
  authorize(state: string, challenge: string): string;
  exchange(params: { code: string; verifier: string } | { refresh: string }, signal: AbortSignal):
    Promise<{ access: string; refresh?: string } | undefined>;
  expiry(access: string, session: GatewaySession): Promise<number | undefined>;
}

const now = () => Math.floor(Date.now() / 1000);
const nonce = () => randomBytes(32).toString("base64url");
const retry = () => new CatalogError(429, "mcp_busy");

/** Grant lifetime is additionally capped by the parent web session in the store. */
export class WebMcpDelegation {
  private exchanges = 0;

  constructor(private readonly store: WebGrantStore, private readonly oauth: McpAuthorization) {}

  async begin(login: WebLogin, destination: Destination, selection: Selection = {}) {
    const state = nonce();
    const verifier = nonce();
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorizationUrl = this.oauth.authorize(state, challenge);
    if (!await this.store.put(login, { kind: "pending", state, verifier, destination, selection }, 300)) {
      throw new CatalogError(401, "unauthorized");
    }
    return { authorizationUrl };
  }

  async complete(login: WebLogin, state: string, code?: string): Promise<string> {
    const entry = await this.store.read(login);
    if (!entry || entry.value.kind !== "pending" || entry.value.state !== state) return "/tasks?mcp=expired";
    const { destination, verifier, selection } = entry.value;
    const path = destination === "/tools" || destination === "/catalog"
      ? consolePath({ ...selection, menu: destination === "/tools" ? "tools" : "catalog" })
      : destination;
    const result = path + (path.includes("?") ? "&" : "?") + "mcp=";
    if (!code) {
      await this.store.remove(login, entry.revision);
      return result + "cancelled";
    }
    try {
      const access = await this.redeem(login, entry, { code, verifier }, AbortSignal.timeout(10_000));
      if (access) return path;
    } catch { /* Never reflect IAM diagnostics or authorization parameters. */ }
    return result + "failed";
  }

  async connected(login: WebLogin) {
    const entry = await this.store.read(login);
    return entry?.value.kind === "connected" && (entry.value.expires > now() || !!entry.value.refresh);
  }

  async disconnect(login: WebLogin) { await this.store.remove(login); }

  // Called only after the selected upstream and the caller's permissions have been checked.
  async access(login: WebLogin, signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted();
    const entry = await this.store.read(login);
    if (entry?.value.kind === "exchanging") throw retry();
    if (entry?.value.kind !== "connected") return;
    const { access, refresh, expires } = entry.value;
    if (refresh && expires <= now() + 30) return this.redeem(login, entry, { refresh }, signal);
    if (expires > now() && await this.oauth.expiry(access, login.session)) {
      signal.throwIfAborted();
      return access;
    }
    await this.store.remove(login, entry.revision);
    return;
  }

  private async redeem(login: WebLogin, entry: Entry,
    params: { code: string; verifier: string } | { refresh: string }, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.exchanges >= 4) throw retry();
    this.exchanges++;
    try {
      // Consume before making an HTTP request. Never replay a rotating refresh token after a timeout.
      const reservation = await this.store.put(login, { kind: "exchanging" }, 15, entry.revision);
      if (!reservation) throw retry();
      let saved = false;
      try {
        const tokens = await this.oauth.exchange(params, signal);
        if (!tokens || ("refresh" in params && tokens.refresh === params.refresh)) return;
        const expires = await this.oauth.expiry(tokens.access, login.session);
        if (!expires || expires <= now() + 5) return;
        signal.throwIfAborted();
        const ttl = tokens.refresh ? 30 * 86_400 : expires - now();
        saved = !!await this.store.put(login, { kind: "connected", ...tokens, expires }, ttl, reservation);
        return saved ? tokens.access : undefined;
      } finally {
        if (!saved) await this.store.remove(login, reservation);
      }
    } finally { this.exchanges--; }
  }
}
