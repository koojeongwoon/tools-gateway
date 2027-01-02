import { describe, it, expect } from "vitest";
import { parseGatewayConfig } from "../src/config/upstreamConfig.js";
import { menus } from "../src/domain/gatewayPermissions.js";
import { origin } from "./accessFixture.js";
import { consoleFixture } from "./consoleFixture.js";

const db = process.env.USER_IDENTITY_TEST_DATABASE;
const paths = ["/catalog", "/elicitation", "/tasks", "/enterprise"];

describe.skipIf(!db)("console deep links and menu grants", () => {
  it("serves one theme and no embedded settings, including direct refreshes and OAuth returns", async () => {
    const f = await consoleFixture(db!);
    try {
      const get = (url: string, user = "admin") => f.app.inject({ url, headers: { cookie: "tg_session=" + user } });
      const home = await get("/");
      expect(parseGatewayConfig(f.config).enterprisePolicy?.revision).toBe(3);
      expect(home.statusCode).toBe(200);
      for (const name of ["main.css", "gateway.css", "main.js"]) {
        expect(home.body).toContain("/" + name + '"');
      }
      expect(home.body).not.toMatch(/<style|data-readonly|<script>/);
      const available = menus.filter((m) => m !== "devices" && m !== "jobs").map((m) => "/" + m);
      for (const path of [...available, "/catalog?mcp=cancelled", "/tasks?mcp=failed", "/tools?server=context7"]) {
        const page = await get(path);
        expect(page.statusCode, path).toBe(200);
        expect(page.headers["cache-control"]).toBe("no-store");
        expect(page.body).toBe(home.body);
        const next = path.replace(/\?mcp=.*/, "");
        expect((await f.app.inject(path)).headers.location).toBe("/api/v1/auth/login?next=" + encodeURIComponent(next));
      }
      for (const path of ["/devices", "/jobs"]) expect((await get(path)).statusCode).toBe(403);
      expect((await get("/unknown-page")).statusCode).toBe(404);
      expect((await get("/servers/unknown")).statusCode).toBe(404);
      expect((await get("/roles", "one")).statusCode).toBe(403);
      expect((await get("/api/v1/access/roles", "one")).json()).toEqual({ error: "menu_denied" });
      expect((await get("/enterprise", "two")).statusCode).toBe(200);
      const employee = await f.app.inject({
        method: "POST",
        url: "/api/v1/enterprise/overview",
        payload: {},
        headers: { origin, cookie: "tg_session=two", "x-requested-with": "tools-gateway" },
      });
      expect(employee.json()).toMatchObject({ view: "employee", organization: "acme", administration: false });
      for (const path of [...paths.slice(0, 3), "/roles", "/changes"])
        expect((await get(path, "two")).statusCode, path).toBe(403);
    } finally {
      await f.close();
    }
  });
  it("persists per-server choices, then enforces read-only and revoked grants without a new session", async () => {
    const f = await consoleFixture(db!);
    const headers = { origin, cookie: "tg_session=admin", "x-requested-with": "tools-gateway" };
    const post = (payload: object, path = "catalog") =>
      f.app.inject({ method: "POST", url: "/api/v1/" + path, headers, payload });
    const grants = (revision: string | null, menus: object) =>
      f.app.inject({
        method: "PUT",
        url: "/api/v1/access/roles",
        headers,
        payload: { role: "admin", revision, grants: { roles: "RU", ...menus } },
      });
    try {
      const id = "context7";
      const inspect = { action: "inspect", id };
      const list = await post({ action: "servers" });
      expect(list.json().servers.map((s: { id: string }) => s.id)).toEqual(["knowledge", "context7"]);
      const { items, version } = (await post(inspect)).json();
      const publish = { action: "publish", id, version, keys: [items[0].key] };
      expect((await post(publish)).json().count).toBe(1);
      expect((await post(inspect)).json().items.map((item: { selected: boolean }) => item.selected)).toEqual([
        true,
        false,
      ]);
      expect((await post(publish)).statusCode).toBe(409);
      const settings = async () =>
        (await post({ action: "inputSettings" })).json().servers.find((s: { id: string }) => s.id === id);
      const input = {
        action: "saveInput",
        id,
        version: (await settings()).version,
        form: true,
        domains: ["login.example.com"],
      };
      const saved = (await post(input)).json();
      expect(saved.domains).toEqual(input.domains);
      const tasks = { action: "saveTasks", id, version: saved.version, enabled: true };
      expect((await post(tasks)).json().enabled).toBe(true);
      expect(await settings()).toMatchObject({ form: true, tasks: true, domains: input.domains });
      const readOnly = await grants(null, { catalog: "R", elicitation: "R", tasks: "R", enterprise: "R" });
      expect(readOnly.statusCode).toBe(200);
      for (const action of ["servers", "inputSettings", "taskSettings", "taskHistory"]) {
        expect((await post({ action })).statusCode, action).toBe(200);
      }
      expect((await post(inspect)).statusCode).toBe(200);
      expect((await post({}, "enterprise/overview")).statusCode).toBe(200);
      for (const payload of [
        publish,
        input,
        tasks,
        { action: "taskControl", operation: "cancel", id: "00000000-0000-4000-8000-000000000001" },
      ]) {
        expect((await post(payload)).json(), payload.action).toEqual({ error: "menu_denied" });
      }
      expect((await grants(readOnly.json().revision, {})).statusCode).toBe(200);
      for (const url of paths) expect((await f.app.inject({ url, headers })).statusCode, url).toBe(403);
      expect((await post(inspect)).statusCode).toBe(403);
      expect((await post({}, "enterprise/overview")).statusCode).toBe(403);
    } finally {
      await f.close();
    }
  });
});
