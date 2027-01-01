import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerCatalogRoutes } from "../src/api/catalogRoutes.js";
import { CONSOLE_HTML } from "../src/ui/consoleHtml.js";
import { TaskManagement } from "../src/application/taskManagement.js";
import type { TaskRelay } from "../src/application/taskRelay.js";
import type { GatewayConfig } from "../src/config/upstreamConfig.js";
import { catalogServer } from "../src/domain/catalogPublication.js";

const origin = "https://gateway.example";
const headers = { origin, "x-requested-with": "tools-gateway", cookie: "tg_session=mine" };
const config: GatewayConfig = { upstreams: [
  { id: "app", toolPrefix: "app", endpoint: "https://app.example/mcp", timeoutMs: 1000, enabled: true,
    networkScope: "external", transport: "streamable-http", auth: { mode: "provider-credential" }, headers: {} },
], toolPolicy: { default: "deny", allow: ["app.*"], deny: ["app.hidden"] } };

function fixture() {
  const id = randomUUID();
  const version = "e".repeat(64);
  const setting = { id: "app", prefix: "app", version, form: true, domains: ["safe.example"],
    personal: false, tasks: false, changed: false, organization: false };
  const settings = {
    list: vi.fn(async () => [setting]), manageable: vi.fn(async () => catalogServer(config.upstreams[0]!)),
    setTasks: vi.fn(async () => ({ ...setting, tasks: true })),
  };
  const summary = { id, tool: "app.save", status: "working", progress: 55,
    created: new Date(0), checked: new Date(1), expires: new Date(30000) };
  const history = vi.fn(async () => [summary, { ...summary, tool: "app.hidden" }, { ...summary, tool: "other.read" }]);
  const control = vi.fn(async () => true);
  const probe = { tasks: vi.fn(async () => "ok" as const) };
  const tasks = new TaskManagement(config, { control, journal: { history } } as unknown as TaskRelay,
    settings, probe, async () => ({ tools: ["app.*"], customToolPatterns: [] }));
  return { tasks, settings, probe, history, control, id, version };
}

describe("task dashboard", () => {
  it("exposes only own scoped metadata and checks session, tenant, origin and command shape", async () => {
    const f = fixture();
    const app = Fastify();
    registerCatalogRoutes(app, { tasks: f.tasks, origin, tenant: "t",
      resolveSession: async id => ({ tenantId: id === "mine" ? "t" : "other", subject: "s", email: "e",
        userVersion: 1, iamAccessToken: "private-session" }), userId: async () => "alice",
      catalog: { list: vi.fn(), inspect: vi.fn(), save: vi.fn() },
    });
    const post = (payload: object, extra: Record<string, string> = {}) =>
      app.inject({ method: "POST", url: "/api/v1/catalog", headers: { ...headers, ...extra }, payload });
    try {
      expect((await app.inject("/tasks")).statusCode).toBe(302);
      const page = await app.inject({ url: "/tasks", headers });
      expect(page.body).toBe(CONSOLE_HTML);
      expect(page.body).not.toMatch(/innerHTML|private-session/);
      expect(page.headers["cache-control"]).toBe("no-store");
      const command = { action: "taskControl", operation: "cancel", id: f.id };
      expect((await post(command, { cookie: "tg_session=foreign" })).statusCode).toBe(401);
      expect((await post(command, { origin: "https://untrusted.example" })).statusCode).toBe(403);
      expect((await post({ ...command, owner: "bob" })).statusCode).toBe(400);
      expect((await post({ ...command, operation: "update" })).statusCode).toBe(400);
      expect(f.control).not.toHaveBeenCalled();
      expect((await post({ action: "taskHistory" })).json().history).toMatchObject([{ id: f.id, progress: 55 }]);
      expect(f.history).toHaveBeenCalledWith("alice");
      expect((await post(command)).json()).toEqual({ acknowledged: true });
      expect(f.control).toHaveBeenCalledWith(expect.objectContaining({ principal: expect.objectContaining({ userId: "alice" }) }),
        f.id, "cancel");
      const policy = (await post({ action: "taskSettings" })).json();
      expect(policy.servers).toMatchObject([{ id: "app", tasks: false }]);
      expect(JSON.stringify(policy)).not.toContain("safe.example");
      expect((await post({ action: "probeTasks", id: "app" })).json()).toEqual({ support: "ok" });
      expect(f.settings.manageable).toHaveBeenCalledWith("alice", "app");
      expect((await post({ action: "saveTasks", id: "app", version: f.version, enabled: true })).json())
        .toEqual({ enabled: true, version: f.version });
      expect(f.settings.setTasks).toHaveBeenCalledWith("alice", "app", f.version, true);
    } finally { await app.close(); }
  });

  it("bounds simultaneous probes and releases the slot on completion", async () => {
    const f = fixture();
    f.probe.tasks.mockImplementationOnce(() => new Promise<"ok">(resolve => { finish = resolve; }));
    let finish: (result: "ok") => void;
    const signal = new AbortController().signal;
    const first = f.tasks.inspect({ userId: "alice" }, "app", signal);
    await expect(f.tasks.inspect({ userId: "alice" }, "app", signal)).rejects.toMatchObject({ status: 429 });
    finish!("ok");
    await first;
    expect(await f.tasks.inspect({ userId: "alice" }, "app", signal)).toBe("ok");
  });
});
