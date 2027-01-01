import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerCatalogRoutes } from "../src/api/catalogRoutes.js";
import { CONSOLE_HTML } from "../src/ui/consoleHtml.js";
import { CatalogManagement, type Scan } from "../src/application/catalogManagement.js";
import type { GatewayConfig, UpstreamConfig } from "../src/config/upstreamConfig.js";
import { assertSelection, catalogServer, entryKey, proposedSelection } from "../src/domain/catalogPublication.js";
import { memoryPublications } from "./catalogFixture.js";

const actor = { userId: "admin", token: "private-session" };
const granted = { userId: "reader", systemRole: "USER", scopes: ["tool:*"], toolPatterns: ["kb.*"] };
const signal = new AbortController().signal;
const upstream: UpstreamConfig = {
  id: "docs", toolPrefix: "kb", networkScope: "external", endpoint: "https://example.invalid/mcp",
  transport: "streamable-http", enabled: true, timeoutMs: 3000, headers: {}, auth: { mode: "provider-credential" },
};
const policy = { default: "deny" as const, allow: ["kb.*"], deny: ["kb.prompt.blocked"] };
const entries: Scan["entries"] = [
  { kind: "resource", name: "guide", target: "doc://internal/guide?bearer=secret" },
  { kind: "resource", name: "guide", target: "doc://internal/more" },
  { kind: "prompt", name: "draft", target: "draft" },
  { kind: "prompt", name: "blocked", target: "blocked" },
];
function fixture(config: GatewayConfig = { upstreams: [upstream], toolPolicy: policy }) {
  const store = memoryPublications();
  const scan = vi.fn(async (): Promise<Scan> => ({ resource: "ok", prompt: "ok", entries }));
  const catalog = new CatalogManagement(config, "tenant", store, { scan });
  return { store, scan, catalog };
}

describe("managed catalog", () => {
  it("publishes only freshly verified identities, and keeps scopes, grant denies and flat names", async () => {
    const { store, scan, catalog } = fixture();
    const view = await catalog.inspect(actor, "docs", signal);
    expect(view.items.every(i => !i.selected)).toBe(true);
    expect(JSON.stringify(view)).not.toMatch(/internal|secret|private-session/);
    expect(view.items[0]!.exposed).not.toBe(view.items[1]!.exposed);
    expect(await catalog.visible(granted, ".")).toEqual({ resources: [], prompts: [] });
    await expect(catalog.save(actor, "docs", view.version, ["f".repeat(64)], signal))
      .rejects.toMatchObject({ reason: "catalog_changed" });
    const keys = view.items.slice(1).map(i => i.key);
    const saved = await catalog.save(actor, "docs", view.version, keys, signal);
    expect(scan).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(store.sharedPolicies.get("docs"))).not.toMatch(/internal|secret/);
    const exposed = await catalog.visible(granted, "_");
    expect(exposed.prompts.map(p => p.exposed)).toEqual(["kb_draft"]);
    expect(exposed.resources.map(r => r.exposed)).toEqual([view.items[1]!.exposed]);
    expect((await catalog.visible({ ...granted, scopes: ["tool:kb.prompt.draft"] }, ".")).resources).toEqual([]);
    expect((await catalog.visible({ ...granted, toolPatterns: [] }, ".")).prompts).toEqual([]);
    await expect(catalog.save(actor, "docs", view.version, [], signal)).rejects.toMatchObject({ reason: "version_conflict" });
    scan.mockResolvedValue({ resource: "unavailable", prompt: "unsupported", entries: [] });
    const down = await catalog.inspect(actor, "docs", signal);
    expect(down.items).toHaveLength(3);
    expect(down.items.every(i => !i.found && i.selected)).toBe(true);
    scan.mockClear();
    await catalog.save(actor, "docs", saved.version, [], signal);
    expect(scan).not.toHaveBeenCalled();
    expect(await catalog.visible(granted, ".")).toEqual({ resources: [], prompts: [] });
  });

  it("honors YAML until an explicit save and never transfers a saved choice to a new endpoint", async () => {
    const server = { ...upstream, catalog: { resources: [{ name: "manual", uri: entries[0]!.target }], prompts: ["draft"] } };
    const { catalog, store, scan } = fixture({ upstreams: [server], toolPolicy: policy });
    expect((await catalog.visible(granted, ".")).resources[0]?.exposed).toBe("gateway://kb/manual");
    const view = await catalog.inspect(actor, "docs", signal);
    expect(view.origin).toBe("yaml");
    const updated = await catalog.save(actor, "docs", view.version, [view.items[0]!.key], signal);
    expect((await catalog.visible(granted, ".")).prompts).toEqual([]);
    const changed = new CatalogManagement({ upstreams: [{ ...server, endpoint: "https://other.invalid" }],
      toolPolicy: policy }, "tenant", store, { scan });
    expect(await changed.visible(granted, ".")).toEqual({ resources: [], prompts: [] });
    await expect(changed.save(actor, "docs", updated.version, [], signal)).rejects.toMatchObject({ status: 409 });
    await catalog.save(actor, "docs", updated.version, [], signal);
    expect(await catalog.visible(granted, ".")).toEqual({ resources: [], prompts: [] });
  });

  it("isolates shared publications from personal endpoints and excludes organizations and dedicated sources", async () => {
    const { store, catalog, scan } = fixture({ upstreams: [upstream, { ...upstream, id: "off", enabled: false },
      { ...upstream, id: "contract", payloadContract: "agent-tools-cli-v1" },
      { ...upstream, id: "org", auth: { mode: "gateway-delegation", targetTenantId: "tenant", targetOrganizationId: "team", audience: "test" } },
    ], toolPolicy: policy, enterprisePolicy: { revision: 1, schemaVersion: 1, externalInspection: "disabled",
      organizations: [{ id: "team", userIds: ["employee"], upstreams: [] }] } });
    expect((await catalog.list(actor)).map(s => s.id)).toEqual(["docs"]);
    const item = { id: "tg_ups_1", isEnabled: true, toolPrefix: "personal", endpointUrl: "https://mine.invalid", updatedAt: "now" };
    store.custom = [item, { ...item, id: "collision", toolPrefix: "kb" }, { ...item, id: "disabled", isEnabled: false }];
    store.admin = false;
    expect((await catalog.list(actor)).map(s => s.id)).toEqual(["tg_ups_1"]);
    await expect(catalog.inspect(actor, "docs", signal)).rejects.toMatchObject({ status: 404 });
    await expect(catalog.list({ userId: "employee" })).rejects.toMatchObject({ status: 403 });
    expect(scan).not.toHaveBeenCalled();
    const view = await catalog.inspect(actor, item.id, signal);
    await catalog.save(actor, item.id, view.version, [view.items[2]!.key], signal);
    const principal = { ...granted, userId: actor.userId, toolPatterns: ["personal.*"] };
    expect((await catalog.visible(principal, ".")).prompts[0]?.exposed).toBe("personal.draft");
    expect((await catalog.visible({ ...principal, userId: "employee" }, ".")).prompts).toEqual([]);
    store.custom = [];
    expect((await catalog.visible(principal, ".")).prompts).toEqual([]);
  });

  it("caps simultaneous discovery without a queue and releases admission after failure or abort", async () => {
    const { catalog, scan } = fixture();
    let fail!: (error: Error) => void;
    const pending = new Promise<Scan>((_, reject) => { fail = reject; });
    scan.mockImplementation(() => pending);
    const first = catalog.inspect(actor, "docs", signal);
    const other = catalog.inspect({ userId: "b" }, "docs", signal);
    await expect(catalog.inspect(actor, "docs", signal)).rejects.toMatchObject({ status: 429 });
    await expect(catalog.inspect({ userId: "c" }, "docs", signal)).rejects.toMatchObject({ status: 429 });
    fail(new Error("offline"));
    expect((await Promise.allSettled([first, other])).every(r => r.status === "rejected")).toBe(true);
    await expect(catalog.inspect(actor, "docs", AbortSignal.abort())).rejects.toThrow();
    scan.mockResolvedValue({ resource: "ok", prompt: "ok", entries: [] });
    expect((await catalog.inspect(actor, "docs", signal)).items).toEqual([]);
  });

  it("does not let ambiguous underscore names route to a different prompt", async () => {
    const second = { ...upstream, id: "new", toolPrefix: "kb_team" };
    const { catalog, scan } = fixture({ upstreams: [upstream, second], toolPolicy: { ...policy, allow: ["*"] } });
    for (const [id, name] of [["docs", "team_search"], ["new", "search"]] as const) {
      scan.mockResolvedValue({ resource: "unsupported", prompt: "ok", entries: [{ kind: "prompt", name, target: name }] });
      const page = await catalog.inspect(actor, id, signal);
      await catalog.save(actor, id, page.version, [page.items[0]!.key], signal);
    }
    const user = { ...granted, toolPatterns: ["*"] };
    expect((await catalog.visible(user, ".")).prompts.map(p => p.exposed)).toEqual(["kb.team_search", "kb_team.search"]);
    expect((await catalog.visible(user, "_")).prompts).toEqual([]);
  });

  it("bounds aliases, audit keys and both kinds separately", () => {
    const source = catalogServer({ ...upstream, toolPrefix: "x".repeat(70) });
    const generated = proposedSelection(source, "prompt", "a.b", "💡 a.b");
    expect(generated.alias).toMatch(/^[A-Za-z0-9_-]{1,20}$/);
    expect(() => assertSelection([generated, generated], source.upstream.toolPrefix)).toThrow("invalid_selection");
    const tooMany = Array.from({ length: 129 }, (_, n) => ({
      kind: "resource" as const, key: entryKey("resource", "https://test/" + n), alias: "r" + n,
    }));
    expect(() => assertSelection(tooMany, "p")).toThrow("selection_limit");
  });
});

describe("authenticated catalog HTTP adapter", () => {
  it("keeps server input settings scoped to the SSO session and separate from publication", async () => {
    const { catalog, scan } = fixture();
    const app = Fastify();
    const origin = "https://gateway.invalid";
    const headers = { origin, cookie: "tg_session=session", "x-requested-with": "tools-gateway" };
    const version = "c".repeat(64);
    const setting = { id: "docs", prefix: "kb", version, form: true, tasks: false, domains: ["login.example.org"],
      personal: false, organization: false, changed: false };
    const elicitation = { list: vi.fn(async () => [setting]), save: vi.fn(async () => setting) };
    registerCatalogRoutes(app, { catalog, elicitation, origin, tenant: "tenant",
      resolveSession: async id => id === "session" ? {
        tenantId: "tenant", subject: "s", email: "e", userVersion: 1, iamAccessToken: actor.token,
      } : undefined, userId: async () => actor.userId });
    const post = (payload: object, extra: Record<string, string> = {}) =>
      app.inject({ method: "POST", url: "/api/v1/catalog", headers: { ...headers, ...extra }, payload });
    try {
      expect((await app.inject("/elicitation")).statusCode).toBe(302);
      const page = await app.inject({ url: "/elicitation", headers });
      expect(page.body).toBe(CONSOLE_HTML);
      expect(page.body).not.toMatch(/innerHTML|private-session/);
      expect(page.headers["cache-control"]).toBe("no-store");
      expect((await post({ action: "inputSettings" })).json()).toEqual({ servers: [setting] });
      expect(elicitation.list).toHaveBeenCalledWith(actor.userId);
      const save = { action: "saveInput", id: setting.id, version, form: true, domains: setting.domains };
      expect((await post(save, { cookie: "" })).statusCode).toBe(401);
      expect((await post(save, { origin: "https://evil.invalid" })).statusCode).toBe(403);
      expect((await post({ ...save, ownerId: "someone" })).statusCode).toBe(400);
      expect((await post({ ...save, domains: Array(17).fill("login.example.org") })).statusCode).toBe(400);
      expect((await post(save)).json()).toEqual(setting);
      expect(elicitation.save).toHaveBeenCalledExactlyOnceWith(actor.userId, setting.id, version, { form: true, domains: setting.domains });
      expect(scan).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });
  it("requires same-origin SSO and refuses addresses, extra fields, duplicate cookies and out-of-tenant sessions", async () => {
    const { catalog, scan } = fixture();
    const app = Fastify();
    const origin = "https://gateway.invalid";
    registerCatalogRoutes(app, { catalog, origin, tenant: "tenant",
      resolveSession: async id => id === "none" ? undefined : {
        tenantId: id === "other" ? "foreign" : "tenant", subject: "s", email: "e", userVersion: 1, iamAccessToken: actor.token,
      }, userId: async () => actor.userId });
    const headers = { origin, "x-requested-with": "tools-gateway", cookie: "tg_session=session" };
    const post = (payload: object, extra: Record<string, string> = {}) =>
      app.inject({ method: "POST", url: "/api/v1/catalog", headers: { ...headers, ...extra }, payload });
    try {
      const inspect = { action: "inspect", id: "docs" };
      expect((await app.inject("/catalog")).statusCode).toBe(302);
      const html = await app.inject({ url: "/catalog", headers });
      expect(html.body).toBe(CONSOLE_HTML);
      expect(html.body).not.toMatch(/innerHTML|private-session/);
      for (const cookie of ["", "tg_session=none", "tg_session=other", "tg_session=%", "tg_session=session; tg_session=session"]) {
        expect((await post(inspect, { cookie })).statusCode).toBe(401);
      }
      expect((await post(inspect, { origin: "https://evil.invalid" })).statusCode).toBe(403);
      expect((await post(inspect, { "x-requested-with": "" })).statusCode).toBe(403);
      expect((await post({ ...inspect, uri: "file:///test" })).statusCode).toBe(400);
      expect((await post({ action: "publish", id: "docs", version: "1", keys: ["file:///test"] })).statusCode).toBe(400);
      expect(scan).not.toHaveBeenCalled();
      const result = await post(inspect);
      expect(result.statusCode).toBe(200);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.body).not.toMatch(/private-session|internal|secret/);
      const { version, items } = result.json();
      const saved = await post({ action: "publish", id: "docs", version, keys: [items[0].key] });
      expect(saved.json()).toMatchObject({ count: 1 });
      expect((await post({ action: "servers" })).json().servers[0].count).toBe(1);
      scan.mockRejectedValue(new Error("private-session"));
      const failed = await post(inspect);
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toEqual({ error: "catalog_unavailable" });
    } finally { await app.close(); }
  });
});
