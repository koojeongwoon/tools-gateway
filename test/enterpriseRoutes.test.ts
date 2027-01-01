import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { registerEnterpriseRoutes } from "../src/api/enterpriseRoutes.js";
import { CONSOLE_HTML } from "../src/ui/consoleHtml.js";
import { parseGatewayConfig } from "../src/config/upstreamConfig.js";
import { ManagementError } from "../src/daemonManagement/model.js";

const origin = "https://gateway.invalid";
const headers = { cookie: "tg_session=session", origin, "x-requested-with": "tools-gateway" };
const session = { tenantId: "tenant", subject: "sub", email: "owner@example.invalid", userVersion: 4,
  serviceAccessVersion: 6, iamAccessToken: "secret" };
const approved = { tenant_id: "tenant", organization_id: "org", subject: "sub", client_id: "gateway", role: "ORG_ADMIN" as const,
  authorized: true as const, user_version: "4", service_access_version: "6", checked_at: 1 };
function setup() {
  const app = Fastify();
  const config = parseGatewayConfig({
    upstreams: [{ id: "wiki", toolPrefix: "wiki", networkScope: "cluster", endpoint: "http://wiki.test.svc/mcp",
      transport: "streamable-http", auth: { mode: "gateway-delegation", audience: "knowledge", targetTenantId: "tenant", targetOrganizationId: "org" } }],
    toolPolicy: { default: "deny", allow: ["wiki.*"] },
    enterprisePolicy: { schemaVersion: 1, revision: 3, externalInspection: "disabled", organizations: [
      { id: "org", userIds: ["employee", "other"], upstreams: [{ prefix: "wiki", tools: [
        { name: "search", requires: "user" }, { name: "read", requires: "registered-device" }] }] },
    ] },
  });
  const resolveSession = vi.fn(async () => session);
  const events = vi.fn(async () => []);
  const reports = vi.fn(async () => ({ devices: [], truncated: false }));
  const authority = vi.fn(async () => approved);
  const userId = vi.fn(async () => "employee");
  registerEnterpriseRoutes(app, { config, tenant: "tenant", origin, issuer: "issuer", resolveSession, userId,
    grants: async () => ["wiki.search"], reader: { events, reports }, authority: { authority } });
  const post = (payload: object, overrides = {}) => app.inject({ method: "POST", url: "/api/v1/enterprise/overview",
    payload, headers: { ...headers, ...overrides } });
  return { app, post, authority, events, reports, resolveSession, userId };
}

describe("enterprise employee and organization views", () => {
  it("serves the shared console only after authenticating a direct link", async () => {
    const f = setup();
    try {
      expect((await f.app.inject("/enterprise")).statusCode).toBe(302);
      const page = await f.app.inject({ url: "/enterprise", headers });
      expect(page.body).toBe(CONSOLE_HTML);
      expect(page.headers["cache-control"]).toBe("no-store");
      expect(f.events).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  });
  it("limits an employee to their own organization and account", async () => {
    const f = setup();
    const event = randomUUID();
    const res = await f.post({ event });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).not.toMatch(/secret|other|email/);
    expect(res.json()).toMatchObject({ view: "employee", organization: "org", tools: [
      { name: "wiki.search", state: "check_on_call" }, { name: "wiki.read", state: "permission_denied" }] });
    expect(f.events).toHaveBeenCalledWith("tenant", "org", "employee", event);
    expect(f.reports).not.toHaveBeenCalled();
    expect((await f.post({ userId: "other" })).statusCode).toBe(400);
    f.userId.mockResolvedValueOnce("not-enrolled");
    expect((await f.post({})).json()).toEqual({ schema_version: 1, view: "personal", administration: true });
    expect(f.events).toHaveBeenCalledTimes(1);
    await f.app.close();
  });

  it("checks live organization authority for every read and drops a revoked session's next request", async () => {
    const f = setup();
    const response = await f.post({ organization: "org" });
    expect(response.json()).toMatchObject({ view: "organization", assigned_users: 2, reports: { devices: [] } });
    expect(f.reports).toHaveBeenCalledWith("issuer", "tenant", "org");
    expect(f.events).toHaveBeenCalledWith("tenant", "org", undefined, undefined);
    f.authority.mockRejectedValueOnce(new ManagementError(403, "job_not_authorized"));
    expect((await f.post({ organization: "org" })).statusCode).toBe(403);
    for (const patch of [{ user_version: "5" }, { service_access_version: "7" }, { subject: "other" },
      { organization_id: "other" }, { tenant_id: "elsewhere" }]) {
      f.authority.mockResolvedValueOnce({ ...approved, ...patch });
      expect((await f.post({ organization: "org" })).statusCode).toBe(403);
    }
    f.authority.mockRejectedValueOnce(new Error("secret"));
    const failed = await f.post({ organization: "org" });
    expect(failed.statusCode).toBe(503);
    expect(failed.body).not.toContain("secret");
    expect(f.reports).toHaveBeenCalledTimes(1);
    expect(f.events).toHaveBeenCalledTimes(1);
    await f.app.close();
  });

  it("rejects invalid origins, sessions, lookup keys and tenants before any records are read", async () => {
    const f = setup();
    expect((await f.post({}, { origin: "https://other.invalid" })).statusCode).toBe(403);
    for (const cookie of ["", "tg_session=%", "tg_session=x; tg_session=y"]) {
      expect((await f.post({}, { cookie })).statusCode).toBe(401);
    }
    expect((await f.post({ event: "raw query" })).statusCode).toBe(400);
    f.resolveSession.mockResolvedValueOnce({ ...session, tenantId: "elsewhere" });
    expect((await f.post({ organization: "org" })).statusCode).toBe(401);
    expect(f.authority).not.toHaveBeenCalled();
    expect(f.events).not.toHaveBeenCalled();
    await f.app.close();
  });
});
