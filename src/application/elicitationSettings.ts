import { createHash } from "node:crypto";
import type { GatewayConfig } from "../config/upstreamConfig.js";
import { catalogServer, CatalogError, type CatalogServer } from "../domain/catalogPublication.js";
import { enterpriseAccess } from "../domain/enterpriseAccess.js";
import { InputRejected, normalizePolicy, type InputPolicy } from "../domain/elicitation.js";
import { customConfig, type CustomMcpUpstream } from "./requestToolRegistryBuilder.js";

export type ServerPolicy = InputPolicy & { tasks?: boolean | undefined };
export type InputSetting = ServerPolicy & { signature: string; revision: string };
export interface SettingsSnapshot {
  admin: boolean;
  custom: CustomMcpUpstream[];
  stored: Map<string, InputSetting>;
}
export interface InputSettingsStore {
  read(userId: string, id?: string): Promise<SettingsSnapshot>;
  write(userId: string, server: CatalogServer, revision: string | undefined, policy: ServerPolicy): Promise<InputSetting>;
}
export interface InputGrant extends ServerPolicy {
  personal?: boolean;
  version: string;
  signature: string;
}

function describe(server: CatalogServer, saved?: InputSetting) {
  const { upstream: u, signature } = server;
  // Only the first-party, same-tenant, delegated Knowledge service starts with forms.
  const knowledge = !server.personal && u.networkScope === "cluster" && u.id === "knowledge"
    && u.toolPrefix === "knowledge" && u.auth.mode === "gateway-delegation" && u.auth.audience === "knowledge-service";
  const current = saved?.signature === signature ? normalizePolicy(saved) : undefined;
  const version = createHash("sha256").update(JSON.stringify([signature, saved?.revision ?? null])).digest("hex");
  return {
    id: u.id, prefix: u.toolPrefix, personal: server.personal,
    organization: u.auth.mode === "gateway-delegation" && !!u.auth.targetOrganizationId,
    changed: !!saved && !current, version, form: current?.form ?? (!saved && knowledge),
    tasks: saved && !current ? false : saved?.tasks ?? knowledge,
    domains: current?.domains ?? [],
  };
}

export class ElicitationSettings {
  private readonly configured: CatalogServer[];
  constructor(private readonly config: GatewayConfig, tenant: string, private readonly store: InputSettingsStore) {
    // Catalog publication remains separate. An organization may use a prompt
    // during an already-authorized tool call without publishing its resources.
    this.configured = config.upstreams.filter(s => s.enabled && !s.payloadContract &&
      (s.auth.mode !== "gateway-delegation" || s.auth.targetTenantId === tenant)).map(s => catalogServer(s));
  }

  private async sources(userId: string, manage: boolean, id?: string) {
    if (manage && enterpriseAccess(this.config, userId)?.organization) throw new CatalogError(403, "managed_account");
    const snapshot = await this.store.read(userId, id);
    const servers = this.configured.filter(s => (!id || s.upstream.id === id) && (!manage || snapshot.admin));
    for (const custom of snapshot.custom) {
      if (!custom.isEnabled || custom.toolPrefix === "gateway" || (id && custom.id !== id)
        || this.config.upstreams.some(s => s.id === custom.id || s.toolPrefix === custom.toolPrefix)) continue;
      servers.push(catalogServer(customConfig(custom), true, custom.updatedAt));
    }
    return servers.map(server => ({ server, stored: snapshot.stored.get(
      (server.personal ? "personal:" : "shared:") + server.upstream.id) }));
  }

  async list(userId: string) {
    return (await this.sources(userId, true)).map(({ server, stored }) => describe(server, stored));
  }

  async grant(userId: string, id: string, prefix: string): Promise<InputGrant> {
    const [entry] = await this.sources(userId, false, id);
    if (!entry || entry.server.upstream.toolPrefix !== prefix) throw new InputRejected();
    const { form, domains, version, tasks } = describe(entry.server, entry.stored);
    return { form, domains, version, tasks, personal: entry.server.personal, signature: entry.server.signature };
  }

  async manageable(userId: string, id: string) {
    const [entry] = await this.sources(userId, true, id);
    if (!entry) throw new CatalogError(404, "unknown_server");
    return entry.server;
  }

  async setTasks(userId: string, id: string, version: string, tasks: boolean) {
    const [entry] = await this.sources(userId, true, id);
    if (!entry) throw new CatalogError(404, "unknown_server");
    const current = describe(entry.server, entry.stored);
    if (current.version !== version) throw new CatalogError(409, "version_conflict");
    const stored = await this.store.write(userId, entry.server, entry.stored?.revision,
      { form: current.form, domains: current.domains, tasks });
    return describe(entry.server, stored);
  }

  async save(userId: string, id: string, version: string, settings: InputPolicy) {
    const [entry] = await this.sources(userId, true, id);
    if (!entry) throw new CatalogError(404, "unknown_server");
    if (describe(entry.server, entry.stored).version !== version) throw new CatalogError(409, "version_conflict");
    let policy;
    try { policy = normalizePolicy(settings); }
    catch { throw new CatalogError(422, "invalid_domain"); }
    const stored = await this.store.write(userId, entry.server, entry.stored?.revision, {
      ...policy, tasks: describe(entry.server, entry.stored).tasks,
    });
    return describe(entry.server, stored);
  }
}
