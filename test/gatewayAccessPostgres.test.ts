import { describe, expect, it, vi } from "vitest";
import { GatewayAccessStore } from "../src/database/gatewayAccessStore.js";
import { accessFixture, origin } from "./accessFixture.js";
import { modernRequest } from "./mcpHttpFixture.js";
import { maximum } from "../src/domain/gatewayPermissions.js";

const url = process.env.USER_IDENTITY_TEST_DATABASE;
type Fixture = Awaited<ReturnType<typeof accessFixture>>;
function requests(f: Fixture) {
  const web = (
    person: string,
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    payload?: object,
    from = origin,
  ) =>
    f.app.inject({
      method,
      url: "/api/v1/" + path,
      headers: { cookie: "tg_session=" + person, origin: from, "x-requested-with": "tools-gateway" },
      ...(payload && { payload }),
    });
  const mcp = async (client: unknown, name?: string, q = "first", user = "one", flat = false) => {
    const request = modernRequest(name ? "tools/call" : "tools/list", name ? { name, arguments: { q } } : {});
    return f.app.inject({
      method: "POST",
      url: flat ? "/mcp?delimiter=_" : "/mcp",
      ...request,
      headers: {
        ...request.headers,
        authorization: "Bearer " + (await f.token(user, client)),
        "x-client-id": "alpha",
        "user-agent": "alpha",
      },
    });
  };
  const register = async (clientId: string, revision: string | null = null) => {
    const result = await web("one", "POST", "access/clients", {
      name: clientId,
      clientId,
      revision,
      activate: true,
    });
    expect(result.statusCode, result.body).toBe(201);
    return result.json() as { id: string; revision: string };
  };
  return { web, mcp, register };
}

describe.skipIf(!url)("Gateway management and MCP access using PostgreSQL", () => {
  it("enforces the edited menu matrix on direct routes and protects administrator recovery", async () => {
    const f = await accessFixture(url!);
    const { web } = requests(f);
    try {
      expect((await web("none", "GET", "access")).statusCode).toBe(401);
      expect((await web("one", "GET", "access/roles")).statusCode).toBe(403);
      expect((await web("admin", "GET", "access/roles")).json()).toHaveLength(5);
      const save = (role: string, grants: object) =>
        web("admin", "PUT", "access/roles", { role, revision: null, grants });
      expect((await save("admin", {})).statusCode).toBe(403);
      expect((await save("personal", { roles: "RU" })).statusCode).toBe(403);
      expect((await save("personal", { tools: "U" })).statusCode).toBe(403);
      expect((await save("member", { ...maximum.member, tools: "RU" })).statusCode).toBe(403);
      expect((await save("personal", { clients: "R", tools: "R", servers: "R", keys: "R" })).statusCode).toBe(200);
      expect((await save("personal", maximum.personal)).statusCode).toBe(409);
      const context = (await web("one", "GET", "access")).json();
      expect(context.grants).toEqual({ clients: "R", tools: "R", servers: "R", keys: "R" });
      expect((await web("one", "GET", "keys")).statusCode).toBe(200);
      for (const [verb, path] of [
        ["POST", "keys"],
        ["DELETE", "keys/other"],
        ["GET", "keys/options"],
        ["POST", "upstreams"],
        ["PUT", "upstreams/other"],
        ["DELETE", "upstreams/other"],
        ["GET", "permissions"],
        ["POST", "access/clients"],
        ["PUT", "access/clients/other"],
        ["DELETE", "access/clients/other"],
        ["PUT", "access/tools"],
        ["GET", "access/changes"],
      ] as const) {
        expect((await web("one", verb, path, {})).statusCode, path).toBe(403);
      }
      expect((await web("admin", "POST", "access/clients", {}, "https://wrong.invalid")).statusCode).toBe(403);
      expect((await web("admin", "GET", "access/changes")).json()[0].description).toContain("개인 사용자");
      expect(
        (
          await web("admin", "POST", "access/clients", {
            name: "One",
            clientId: "one",
            revision: null,
            activate: false,
          })
        ).statusCode,
      ).toBe(403);
      expect((await web("admin", "GET", "access/clients")).json().clients).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it("scopes discovery and execution to the verified client and owner, even after deleting the last profile", async () => {
    const f = await accessFixture(url!);
    const { web, mcp, register } = requests(f);
    try {
      const first = await mcp("alpha");
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().result.tools).toHaveLength(7);
      expect((await web("one", "GET", "access/clients")).json().seen).toMatchObject([{ clientId: "alpha" }]);
      const alpha = await register("alpha");
      expect((await mcp("alpha")).json().result.tools).toEqual([]);
      const beta = await register("beta", alpha.revision);
      const tool = "knowledge.search_wiki_knowledge";
      const put = (who: string, revision: string, name: string, mode = "allow") =>
        web(who, "PUT", "access/tools", { revision, changes: [{ id: alpha.id, tool: name, mode }] });
      expect((await put("one", beta.revision, "github.secret")).statusCode).toBe(403);
      expect((await put("one", beta.revision, "knowledge.*")).statusCode).toBe(403);
      expect((await put("two", beta.revision, tool)).statusCode).toBe(409);
      const result = await put("one", beta.revision, tool);
      expect(result.statusCode, result.body).toBe(200);
      expect((await put("one", beta.revision, tool)).statusCode).toBe(409);
      expect((await mcp("alpha")).json().result.tools).toMatchObject([{ name: tool }]);
      expect((await mcp("beta")).json().result.tools).toEqual([]);
      expect((await mcp("alpha", undefined, "first", "two")).json().result.tools).toHaveLength(7);
      expect((await mcp("alpha", tool)).body).toContain("called");
      expect((await mcp("alpha", "knowledge_search_wiki_knowledge", "first", "one", true)).body).toContain(
        "called",
      );
      for (const client of ["beta", "unknown", undefined]) {
        expect((await mcp(client, tool)).statusCode).toBe(403);
      }
      expect((await mcp(["alpha"], tool)).statusCode).toBe(401);
      expect((await mcp("alpha", "github.delete_branch")).statusCode).toBe(403);
      expect(f.invocations).toEqual([tool, tool]);
      const check = await web("one", "POST", "access/check", { id: alpha.id, tool });
      expect(check.json()).toEqual({ mode: "allow", available: true });
      expect(f.invocations).toHaveLength(2);
      const overview = (await web("one", "POST", "access/tools", {})).json();
      expect(overview.groups.map((g: { prefix: string }) => g.prefix)).toEqual(["knowledge", "context7", "github"]);
      expect(JSON.stringify(overview)).not.toContain("secret");
      const races = await Promise.all([
        put("one", result.json().revision, tool, "deny"),
        put("one", result.json().revision, tool, "deny"),
      ]);
      expect(races.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect((await mcp("alpha", tool)).statusCode).toBe(403);
      let revision = races.find((r) => r.statusCode === 200)!.json().revision;
      for (const { id } of [alpha, beta]) {
        const deleted = await web("one", "DELETE", "access/clients/" + id, { revision });
        expect(deleted.statusCode).toBe(200);
        revision = deleted.json().revision;
      }
      expect((await mcp("alpha")).json().result.tools).toEqual([]);
      await f.logger.flush();
      expect((await web("one", "GET", "access/calls")).json()).toEqual(
        expect.arrayContaining([expect.objectContaining({ tool, clientId: "alpha", status: "SUCCESS" })]),
      );
      expect((await web("two", "GET", "access/calls")).json()).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it("rechecks grants before dispatch and fails closed on a policy read error", async () => {
    const f = await accessFixture(url!);
    const { web, mcp, register } = requests(f);
    try {
      const client = await register("alpha");
      const tool = "github.run_workflow";
      const change = (revision: string, mode: string) =>
        web("one", "PUT", "access/tools", {
          revision,
          changes: [{ id: client.id, tool, mode }],
        });
      const saved = await change(client.revision, "allow");
      expect(saved.statusCode).toBe(200);
      const isolated = new GatewayAccessStore(f.pool, "another-tenant");
      expect((await isolated.profiles("user:" + f.users.one)).clients).toEqual([]);
      const read = f.store.forClient.bind(f.store);
      const spy = vi.spyOn(f.store, "forClient");
      spy.mockRejectedValueOnce(new Error("database unavailable"));
      expect((await mcp("alpha", tool)).statusCode).toBe(503);
      spy.mockImplementationOnce(async (scope, clientId) => {
        const snapshot = await read(scope, clientId);
        const revoked = await change(saved.json().revision, "deny");
        expect(revoked.statusCode).toBe(200);
        return snapshot;
      });
      const pending = await mcp("alpha", tool);
      expect(pending.json().result.isError).toBe(true);
      expect(spy).toHaveBeenCalledTimes(3);
      expect((await mcp("alpha", tool)).statusCode).toBe(403);
      expect(f.invocations).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it("expires approvals without granting another signed client access to the same arguments", async () => {
    const f = await accessFixture(url!);
    const { web, mcp, register } = requests(f);
    try {
      const a = await register("alpha");
      const b = await register("beta", a.revision);
      const tool = "github.update_issue";
      const save = await web("one", "PUT", "access/tools", {
        revision: b.revision,
        changes: [a, b].map((c) => ({ id: c.id, tool, mode: "ask" })),
      });
      expect(save.statusCode).toBe(200);
      const q = "sensitive-test-value";
      await mcp("alpha", tool, q);
      const first = (await web("one", "GET", "access/approvals")).json()[0];
      expect(JSON.stringify(first)).not.toContain(q);
      const approve = (id: string) => web("one", "POST", "access/approvals/" + id, { approve: true });
      expect((await approve(first.id)).statusCode).toBe(200);
      expect((await mcp("beta", tool, q)).body).toContain("Approval required");
      const second = (await web("one", "GET", "access/approvals")).json()[0];
      expect(second.clientId).toBe("beta");
      await f.pool.query("UPDATE gateway_execution_approvals SET expires_at = now()-interval '1 second'");
      expect((await approve(second.id)).statusCode).toBe(409);
      await f.store.prune();
      expect((await mcp("alpha", tool, q)).body).toContain("Approval required");
      expect(f.invocations).toEqual([]);
      await f.logger.flush();
      const log = await f.pool.query("SELECT arguments FROM tool_usage_logs");
      expect(log.rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(log.rows)).not.toContain(q);
    } finally {
      await f.close();
    }
  });

  it("requires a human decision, consumes it once, and rejects changed arguments or an obsolete policy", async () => {
    const f = await accessFixture(url!);
    const { web, mcp, register } = requests(f);
    try {
      const { id, revision } = await register("alpha");
      const tool = "github.update_issue";
      const save = await web("one", "PUT", "access/tools", { revision, changes: [{ id, tool, mode: "ask" }] });
      expect(save.statusCode).toBe(200);
      const request = await mcp("alpha", tool);
      expect(request.body).toContain("Approval required");
      expect(f.invocations).toEqual([]);
      const pending = async () => (await web("one", "GET", "access/approvals")).json();
      const first = (await pending())[0];
      expect(request.body).toContain(first.id);
      expect((await web("two", "GET", "access/approvals")).json()).toEqual([]);
      const decide = (person: string, key: string, approve = true) =>
        web(person, "POST", "access/approvals/" + key, { approve });
      expect((await decide("two", first.id)).statusCode).toBe(409);
      expect((await decide("one", first.id)).statusCode).toBe(200);
      expect((await decide("one", first.id)).statusCode).toBe(409);
      expect((await mcp("alpha", tool, "second")).body).toContain("Approval required");
      expect(f.invocations).toEqual([]);
      await Promise.all([mcp("alpha", tool), mcp("alpha", tool)]);
      expect(f.invocations).toEqual([tool]);
      const third = (await pending())[0];
      await decide("one", third.id, false);
      expect((await mcp("alpha", tool)).body).toContain("declined");
      const previous = (await pending())[0];
      const revoke = await web("one", "PUT", "access/tools", {
        revision: save.json().revision,
        changes: [{ id, tool, mode: "deny" }],
      });
      expect(revoke.statusCode).toBe(200);
      expect((await pending()).length).toBe(0);
      expect((await decide("one", previous.id)).statusCode).toBe(409);
      expect((await mcp("alpha", tool, "second")).statusCode).toBe(403);
      expect(f.invocations).toEqual([tool]);
    } finally {
      await f.close();
    }
  });
});
