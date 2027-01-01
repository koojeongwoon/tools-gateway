import type { GatewayConfig } from "../config/upstreamConfig.js";
import { enterpriseAccess, currentGrants } from "../domain/enterpriseAccess.js";
import { CatalogError, type CatalogServer } from "../domain/catalogPublication.js";
import type { CatalogActor, ScanStatus } from "./catalogManagement.js";
import type { RequestLogger } from "./requestToolRegistryBuilder.js";
import type { ElicitationSettings } from "./elicitationSettings.js";
import type { TaskActor, TaskRelay } from "./taskRelay.js";

interface TaskProbe {
  tasks(server: CatalogServer, actor: CatalogActor, signal: AbortSignal): Promise<ScanStatus>;
}

export class TaskManagement {
  private readonly scanning = new Set<string>();

  constructor(
    private readonly config: GatewayConfig,
    private readonly relay: TaskRelay,
    readonly settings: Pick<ElicitationSettings, "list" | "manageable" | "setTasks">,
    private readonly probe: TaskProbe,
    private readonly grants: (owner: string) => Promise<{ tools: string[]; customToolPatterns: string[] }>,
  ) {}

  async inspect(actor: CatalogActor, source: string, signal: AbortSignal) {
    const server = await this.settings.manageable(actor.userId, source);
    if (this.scanning.size >= 2 || this.scanning.has(actor.userId)) throw new CatalogError(429, "scan_busy");
    this.scanning.add(actor.userId);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 12_000).unref();
    try {
      return await this.probe.tasks(server, actor, AbortSignal.any([signal, deadline.signal]));
    } finally {
      clearTimeout(timer);
      this.scanning.delete(actor.userId);
    }
  }

  private async authorization(owner: string) {
    const access = enterpriseAccess(this.config, owner);
    const { tools, customToolPatterns } = await this.grants(owner);
    const reserved = new Set(["gateway", ...this.config.upstreams.map(s => s.toolPrefix)]);
    const custom = customToolPatterns.filter(pattern => {
      const prefix = pattern.split(".", 1)[0]!;
      return !reserved.has(prefix) && (!access || access.allowCustom(prefix));
    });
    const patterns = [...tools, ...custom];
    const principal = { userId: owner, toolPatterns: patterns, systemRole: "USER",
      scopes: patterns.map(pattern => "tool:" + pattern) };
    let grants = currentGrants(this.config, principal);
    for (const pattern of custom) grants = grants.withAllowedPattern(pattern);
    return { principal, grants, access };
  }

  async history(owner: string) {
    const { grants, access } = await this.authorization(owner);
    return (await this.relay.journal.history(owner)).filter(row =>
      grants.allows(row.tool) && (!access || access.allows(row.tool)));
  }

  async control(actor: CatalogActor, id: string, action: "cancel" | "refresh", signal: AbortSignal, log: RequestLogger) {
    const { principal, access } = await this.authorization(actor.userId);
    const scope: TaskActor = {
      principal, signal, token: undefined, webDelegation: actor.mcpToken ?? (async () => undefined), log, modes: { form: true, url: true },
      verify: async () => (await this.authorization(actor.userId)).principal,
      context: { userId: actor.userId, ...(access?.organization && {
        enterprise: { organization: access.organization, revision: access.revision },
      }) },
    };
    if (!await this.relay.control(scope, id, action)) throw new CatalogError(404, "task_unavailable");
    return { acknowledged: true };
  }
}
