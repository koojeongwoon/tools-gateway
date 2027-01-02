import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayAccessStore } from "../src/database/gatewayAccessStore.js";
import { maximum, type ToolView, type Workspace } from "../src/domain/gatewayPermissions.js";
import { accessFixture, accessRequests } from "./accessFixture.js";

const url = process.env.USER_IDENTITY_TEST_DATABASE;
const clients = [
  { clientId: "alpha", name: "ChatGPT" },
  { clientId: "beta", name: "Codex" },
];
const search = "knowledge.search_wiki_knowledge";
const issue = "github.update_issue";

describe.skipIf(!url)("First client policy setup using PostgreSQL and signed MCP requests", () => {
  let f: Awaited<ReturnType<typeof accessFixture>>;
  let web: ReturnType<typeof accessRequests>["web"];
  let mcp: ReturnType<typeof accessRequests>["mcp"];
  beforeEach(async () => {
    f = await accessFixture(url!);
    ({ web, mcp } = accessRequests(f));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await f.close();
  });
  const scope = () => "user:" + f.users.one;
  const workspace = async (who = "one") => (await web(who, "GET", "access/clients")).json<Workspace>();
  const inventory = async () => (await web("one", "POST", "access/tools", {})).json<ToolView>();
  const save = (list = clients, revision: string | null = null) =>
    web("one", "PUT", "access/setup/clients", { revision, clients: list });
  const activate = (revision: string, options = {}) =>
    web("one", "POST", "access/setup/activate", {
      revision,
      activate: true,
      confirmBlocked: false,
      excluded: [],
      ...options,
    });
  const setTools = (draft: NonNullable<ToolView["setup"]>, changes: object[]) =>
    web("one", "PUT", "access/setup/tools", {
      revision: draft.revision,
      catalogRevision: draft.catalogRevision,
      changes,
    });
  async function start() {
    const saved = await save();
    expect(saved.statusCode, saved.body).toBe(200);
    const view = await inventory();
    expect(view).toMatchObject({ revision: null, clients: [], rules: [], setup: { clients, rules: [] } });
    return view.setup!;
  }
  async function prepare() {
    const draft = await start();
    const saved = await setTools(draft, [
      { id: draft.clients[0]!.id, tool: search, mode: "allow" },
      { id: draft.clients[1]!.id, tool: issue, mode: "ask" },
    ]);
    expect(saved.statusCode, saved.body).toBe(200);
    return saved.json().revision as string;
  }

  it("keeps the original list and execution until the whole document and audit commit together", async () => {
    const original = (await mcp("alpha")).json().result.tools;
    expect(original).toHaveLength(7);
    const revision = await prepare();
    const state = await workspace();
    expect(state).toMatchObject({ revision: null, clients: [], setup: { revision, clients } });
    expect(state.setup!.rules).toHaveLength(2);
    expect(JSON.stringify(state)).not.toContain("signature");
    expect((await workspace("two")).setup).toBeUndefined();
    expect(
      (await new GatewayAccessStore(f.pool, "another").setup(scope(), f.users.one!)).revision,
    ).toBeNull();
    expect((await web("one", "GET", "access/changes")).json()).toEqual([]);
    for (const client of ["alpha", "beta", "other"]) {
      expect((await mcp(client)).json().result.tools).toEqual(original);
      expect((await mcp(client, issue)).body).toContain("called");
    }
    expect((await activate(revision)).json()).toEqual({ error: "setup_seen_changed" });
    expect((await f.store.profiles(scope())).revision).toBeNull();
    const result = await activate(revision, { excluded: ["other"] });
    expect(result.statusCode, result.body).toBe(200);
    const active = await workspace();
    expect(active.setup).toBeUndefined();
    expect(active.clients).toEqual(state.setup!.clients);
    expect(active.revision).toBe(result.json().revision);
    expect((await f.store.setup(scope(), f.users.one!)).revision).toBeNull();
    expect((await mcp("alpha")).json().result.tools).toMatchObject([{ name: search }]);
    expect((await mcp("beta")).json().result.tools).toMatchObject([{ name: issue }]);
    expect((await mcp("alpha", search)).body).toContain("called");
    expect((await mcp("alpha", issue)).statusCode).toBe(403);
    expect((await mcp("beta", issue)).body).toContain("Approval required");
    expect((await mcp("other", search)).statusCode).toBe(403);
    expect((await mcp("alpha", undefined, "first", "two")).json().result.tools).toEqual(original);
    const changes = (await web("one", "GET", "access/changes")).json();
    expect(changes).toHaveLength(1);
    for (const text of ["활성화", "ChatGPT", "Codex", search, issue, "승인 필요"])
      expect(changes[0].description).toContain(text);
    expect((await activate(revision)).statusCode).toBe(409);
    expect((await save()).statusCode).toBe(409);
  });

  it("preserves only the same client's grants on reorder or rename and removes a draft without enrolling", async () => {
    const revision = await prepare();
    const before = (await workspace()).setup!;
    const updated = await save(
      [
        { clientId: "beta", name: "B" },
        { clientId: "new", name: "ChatGPT" },
      ],
      revision,
    );
    expect(updated.statusCode).toBe(200);
    const next = (await workspace()).setup!;
    expect(next.clients[0]!.id).toBe(before.clients[1]!.id);
    expect(next.clients[1]!.id).not.toBe(before.clients[0]!.id);
    expect(next.rules).toEqual([{ id: before.clients[1]!.id, tool: issue, mode: "ask" }]);
    expect((await activate(revision)).statusCode).toBe(409);
    expect((await activate(next.revision)).statusCode).toBe(400);
    expect((await save([], next.revision)).json().revision).toBeNull();
    expect((await workspace()).setup).toBeUndefined();
    expect((await activate(next.revision, { confirmBlocked: true })).statusCode).toBe(409);
    expect((await mcp("other", issue)).body).toContain("called");
  });

  it("rejects legacy enrollment, duplicate identities, untrusted rules and invalid batch entries", async () => {
    const legacy = await web("one", "POST", "access/clients", {
      revision: null,
      ...clients[0],
      activate: true,
    });
    expect(legacy.json()).toEqual({ error: "setup_required" });
    expect((await save([])).statusCode).toBe(400);
    expect((await save([clients[0]!, { clientId: "alpha", name: "B" }])).statusCode).toBe(409);
    expect((await save([clients[0]!, { clientId: "a", name: " ChatGPT " }])).statusCode).toBe(409);
    expect(
      (await save(Array.from({ length: 65 }, (_, i) => ({ name: String(i), clientId: String(i) }))))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await web("one", "PUT", "access/setup/clients", {
          revision: null,
          clients: [{ ...clients[0], rules: [] }],
        })
      ).statusCode,
    ).toBe(400);
    const draft = await start();
    const rule = { id: draft.clients[0]!.id, tool: search, mode: "allow" };
    expect((await setTools(draft, [rule, rule])).statusCode).toBe(400);
    expect((await setTools(draft, [rule, { ...rule, tool: "github.secret" }])).statusCode).toBe(403);
    expect((await setTools(draft, [{ ...rule, signature: "a".repeat(64) }])).statusCode).toBe(400);
    expect((await setTools(draft, [{ ...rule, id: randomUUID() }])).statusCode).toBe(404);
    expect((await setTools({ ...draft, catalogRevision: "x".repeat(64) }, [rule])).statusCode).toBe(409);
    expect((await workspace()).setup?.rules).toEqual([]);
    expect((await activate(draft.revision, { activate: false })).statusCode).toBe(400);
    expect((await activate(draft.revision, { confirmBlocked: true, clients })).statusCode).toBe(400);
    expect((await f.store.profiles(scope())).revision).toBeNull();
  });

  it("rolls back publication when the audit write fails and permits a retry", async () => {
    const revision = await prepare();
    await f.pool.query(
      "ALTER TABLE gateway_access_changes ADD CONSTRAINT force_rollback CHECK (false) NOT VALID",
    );
    expect((await activate(revision)).statusCode).toBe(503);
    expect((await f.store.profiles(scope())).revision).toBeNull();
    expect((await workspace()).setup?.revision).toBe(revision);
    expect((await mcp("alpha", issue)).body).toContain("called");
    await f.pool.query("ALTER TABLE gateway_access_changes DROP CONSTRAINT force_rollback");
    expect((await activate(revision)).statusCode).toBe(200);
    expect((await f.store.profiles(scope())).clients.map((c) => c.rules.length)).toEqual([1, 1]);
    expect(await f.store.changes(scope(), false)).toHaveLength(1);
  });

  it("rejects an overlapping discovery with 429 and only publishes the original request", async () => {
    const revision = await prepare();
    const permissions = f.apiKeys.permissions.bind(f.apiKeys);
    let overlapping: Awaited<ReturnType<typeof activate>> | undefined;
    // Start the second request while the real per-user discovery guard is held.
    vi.spyOn(f.apiKeys, "permissions").mockImplementationOnce(async (userId) => {
      overlapping = await activate(revision);
      return permissions(userId);
    });
    const winner = await activate(revision);
    expect(overlapping?.statusCode).toBe(429);
    expect(overlapping?.json()).toEqual({ error: "inventory_busy" });
    expect(winner.statusCode).toBe(200);
    expect((await f.store.profiles(scope())).revision).toBe(winner.json().revision);
    expect(await f.store.changes(scope(), false)).toHaveLength(1);
  });

  it("rejects a competing activation with 409 after both inventories were checked", async () => {
    const revision = await prepare();
    const publish = f.store.activateSetup.bind(f.store);
    let winner: Awaited<ReturnType<typeof activate>> | undefined;
    // Let a competing request commit in the gap between discovery and the
    // transaction. Both requests still use the real activation transaction.
    vi.spyOn(f.store, "activateSetup").mockImplementationOnce(async (...args) => {
      winner = await activate(revision);
      return publish(...args);
    });
    const late = await activate(revision);
    expect(winner?.statusCode).toBe(200);
    expect(late.statusCode).toBe(409);
    expect(late.json()).toEqual({ error: "setup_active" });
    const active = await f.store.profiles(scope());
    expect(active.revision).toBe(winner?.json().revision);
    expect(active.clients.map((c) => c.rules.length)).toEqual([1, 1]);
    expect(await f.store.changes(scope(), false)).toHaveLength(1);
  });

  it("does not publish a revision edited during discovery, or transfer grants after a server change", async () => {
    const revision = await prepare();
    const read = f.accessInventory.read.bind(f.accessInventory);
    const spy = vi.spyOn(f.accessInventory, "read");
    spy.mockImplementationOnce(async (...args) => {
      const inventory = await read(...args);
      expect((await save([...clients].reverse(), revision)).statusCode).toBe(200);
      expect((await mcp("beta", search)).body).toContain("called");
      return inventory;
    });
    expect((await activate(revision)).json()).toEqual({ error: "setup_changed" });
    const latest = (await workspace()).setup!.revision;
    spy.mockImplementationOnce(async (...args) => {
      const inventory = await read(...args);
      inventory.sources[0]!.signature = "a".repeat(64);
      return inventory;
    });
    expect((await activate(latest)).json()).toEqual({ error: "setup_catalog_changed" });
    await f.pool.query("DELETE FROM user_tool_permissions WHERE user_id=$1 AND tool_pattern='github.*'", [
      f.users.one,
    ]);
    expect((await activate(latest)).json()).toEqual({ error: "setup_catalog_changed" });
    expect((await f.store.profiles(scope())).revision).toBeNull();
    expect((await workspace()).setup?.revision).toBe(latest);
  });

  it("requires both menu grants before saving and again after discovery, with author and origin checks", async () => {
    const revision = await prepare();
    const payload = { revision, activate: true, confirmBlocked: false, excluded: [] };
    expect((await web("two", "POST", "access/setup/activate", payload)).statusCode).toBe(409);
    expect(
      (await web("one", "POST", "access/setup/activate", payload, "https://wrong.invalid")).statusCode,
    ).toBe(403);
    const read = f.accessInventory.read.bind(f.accessInventory);
    vi.spyOn(f.accessInventory, "read").mockImplementationOnce(async (...args) => {
      const inventory = await read(...args);
      await f.store.save(
        "role:personal",
        f.users.admin!,
        null,
        { ...maximum.personal, clients: "R" },
        "revoke C",
      );
      return inventory;
    });
    expect((await activate(revision)).statusCode).toBe(403);
    for (const denied of ["clients", "tools"]) {
      const role = await f.store.role("personal");
      await f.store.save(
        "role:personal",
        f.users.admin!,
        role.revision,
        { ...maximum.personal, [denied]: "R" },
        "restrict",
      );
      expect((await workspace()).setup).toBeUndefined();
      expect((await inventory()).setup).toBeUndefined();
      expect((await save([], revision)).statusCode).toBe(403);
      expect((await web("one", "PUT", "access/setup/tools", {})).statusCode).toBe(403);
      expect((await activate(revision)).statusCode).toBe(403);
    }
    expect((await f.store.profiles(scope())).revision).toBeNull();
  });

  it("keeps a concurrently revoked editor from reading a draft after discovery", async () => {
    await prepare();
    const read = f.accessInventory.read.bind(f.accessInventory);
    vi.spyOn(f.accessInventory, "read").mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      await f.store.save(
        "role:personal",
        f.users.admin!,
        null,
        { ...maximum.personal, tools: "R" },
        "revoke U",
      );
      return result;
    });
    const response = await web("one", "POST", "access/tools", {});
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: "menu_denied" });
    expect((await inventory()).setup).toBeUndefined();
    expect((await f.store.setup(scope(), f.users.one!)).clients).toHaveLength(2);
  });

  it("serializes competing first saves and rejects a stale save racing publication", async () => {
    const saves = await Promise.all([save(), save()]);
    expect(saves.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const { revision } = (await workspace()).setup!;
    const renamed = [{ ...clients[0]!, name: "Renamed" }];
    const [edit, publish] = await Promise.all([
      save(renamed, revision),
      activate(revision, { confirmBlocked: true }),
    ]);
    expect([edit.statusCode, publish.statusCode].sort()).toEqual([200, 409]);
    const after = await workspace();
    if (publish.statusCode === 200) {
      expect(after.setup).toBeUndefined();
      expect(after.clients).toMatchObject(clients);
      expect((await mcp("alpha", search)).statusCode).toBe(403);
    } else {
      expect(after.revision).toBeNull();
      expect(after.setup?.clients).toMatchObject(renamed);
      expect((await mcp("alpha", search)).body).toContain("called");
    }
  });

  it("isolates two organization managers' drafts and invalidates both on first publication", async () => {
    const a = { scope: "organization:team", userId: f.users.one!, role: "manager" as const };
    const b = { ...a, userId: f.users.two! };
    const [first, second] = await Promise.all(
      [a, b].map((owner, i) =>
        f.store.saveSetup(owner, null, [{ ...clients[i]!, id: randomUUID(), rules: [] }]),
      ),
    );
    expect((await f.store.setup(a.scope, b.userId)).clients[0]!.clientId).toBe("beta");
    const reviewed = new Set(clients.map((c) => c.clientId));
    await expect(f.store.activateSetup(a, second!, reviewed, "other draft")).rejects.toMatchObject({
      status: 409,
    });
    const results = await Promise.allSettled([
      f.store.activateSetup(a, first!, reviewed, "a"),
      f.store.activateSetup(b, second!, reviewed, "b"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await f.store.profiles(a.scope)).clients).toHaveLength(1);
    for (const owner of [a, b]) expect((await f.store.setup(a.scope, owner.userId)).revision).toBeNull();
    expect((await f.store.profiles(scope())).revision).toBeNull();
  });
});
