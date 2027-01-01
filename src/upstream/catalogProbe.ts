import { IamDelegationError } from "../auth/iamDelegationClient.js";
import type { CatalogActor, CatalogProbe, Scan, ScanStatus } from "../application/catalogManagement.js";
import { authorizationHeaders, type CustomUpstreamSource, type DelegationClient } from "../application/requestToolRegistryBuilder.js";
import { CatalogError, type CatalogServer } from "../domain/catalogPublication.js";
import { validateSafeEndpointUrl } from "../policy/urlValidator.js";
import { CatalogLimit } from "./catalogLimits.js";
import { RemoteMcpConnection } from "./remoteMcpConnection.js";

function failure(error: unknown): ScanStatus {
  if (error instanceof CatalogError && error.reason === "mcp_busy") return "busy";
  if (error instanceof IamDelegationError && [400, 401, 403].includes(error.status)) return "denied";
  return error instanceof CatalogLimit ? "limit" : "unavailable";
}

/** A fresh handshake observes capability changes without mutating the shared tool registry. */
export class RemoteCatalogProbe implements CatalogProbe {
  constructor(
    private readonly custom: Pick<CustomUpstreamSource, "getDecryptedAuthValue">,
    private readonly delegation: DelegationClient | undefined,
    private readonly validate = validateSafeEndpointUrl,
  ) {}

  private async open({ upstream, personal }: CatalogServer, actor: CatalogActor, signal: AbortSignal) {
    signal.throwIfAborted();
    let headers: Record<string, string> = {};
    if (personal) {
      await this.validate(upstream.endpoint);
      signal.throwIfAborted();
      const credentials = await this.custom.getDecryptedAuthValue(actor.userId, upstream.toolPrefix, upstream.id);
      if (!credentials) throw new Error("Unknown personal source");
      headers = authorizationHeaders(credentials);
    } else if (upstream.auth.mode === "gateway-delegation") {
      if (!this.delegation) throw new Error("Delegation is not configured");
      const subject = await actor.mcpToken?.(signal);
      if (!subject) return;
      const token = await this.delegation.exchange(subject, upstream.auth, signal);
      headers.Authorization = "Bearer " + token;
    }
    return RemoteMcpConnection.connect(upstream, headers, undefined, signal, true);
  }

  async tasks(server: CatalogServer, actor: CatalogActor, signal: AbortSignal): Promise<ScanStatus> {
    let connection: RemoteMcpConnection | undefined;
    try {
      connection = await this.open(server, actor, signal);
      if (!connection) return "login";
      return connection.tasks ? "ok" : "unsupported";
    } catch (error) { return failure(error); }
    finally { await connection?.close().catch(() => {}); }
  }

  async scan(server: CatalogServer, actor: CatalogActor, signal: AbortSignal): Promise<Scan> {
    const scan: Scan = { resource: "unsupported", prompt: "unsupported", entries: [] };
    let connection: RemoteMcpConnection | undefined;
    try {
      connection = await this.open(server, actor, signal);
      if (!connection) return { ...scan, resource: "login", prompt: "login" };
      if (connection.capabilities.resource) {
        try {
          const resources = await connection.listResources({ signal });
          for (const item of resources) scan.entries.push({
            kind: "resource", name: item.name, target: item.uri, description: item.description,
          });
          scan.resource = "ok";
        } catch (error) { scan.resource = failure(error); }
      }
      if (connection.capabilities.prompt) {
        try {
          const prompts = await connection.listPrompts({ signal });
          for (const item of prompts) scan.entries.push({
            kind: "prompt", name: item.name, target: item.name, description: item.description,
          });
          scan.prompt = "ok";
        } catch (error) { scan.prompt = failure(error); }
      }
      return scan;
    } catch (error) {
      return { entries: [], resource: failure(error), prompt: failure(error) };
    } finally {
      await connection?.close().catch(() => {});
    }
  }
}
