import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createClient } from "redis";
import { describe, expect, it } from "vitest";
import { ElicitationSettings } from "../src/application/elicitationSettings.js";
import { PostgresInputSettings } from "../src/database/elicitationStore.js";
import { EnvelopeCrypto } from "../src/crypto/envelopeCrypto.js";
import { RedisInputSessions } from "../src/database/inputSessions.js";
import { migrations } from "../src/database/migrations.js";
import type { GatewayConfig } from "../src/config/upstreamConfig.js";

const database = process.env.USER_IDENTITY_TEST_DATABASE;
const redisUrl = process.env.ELICITATION_TEST_REDIS;

const config: GatewayConfig = { upstreams: [
  { id: "knowledge", toolPrefix: "knowledge", networkScope: "cluster", endpoint: "http://knowledge.svc/mcp",
    auth: { mode: "gateway-delegation", audience: "knowledge-service", targetTenantId: "tenant", targetOrganizationId: "org" },
    transport: "streamable-http", headers: {}, timeoutMs: 1000, enabled: true },
  { id: "docs", toolPrefix: "kb", networkScope: "external", endpoint: "https://docs.example.org/mcp",
    auth: { mode: "provider-credential" }, transport: "streamable-http", headers: {}, timeoutMs: 1000, enabled: true },
], toolPolicy: { default: "deny", allow: ["kb.*", "knowledge.*"], deny: [] } };

describe.skipIf(!database)("Elicitation policy in PostgreSQL", () => {
  it("restricts writes to active admins and owners, invalidates changed endpoints and handles competing edits", async () => {
    const schema = "elicitation_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: database });
    const pool = new Pool({ connectionString: database, options: "-c search_path=" + schema });
    try {
      await admin.query("CREATE SCHEMA " + schema);
      for (const version of [1, 2, 8, 9, 18, 19]) await pool.query(migrations.find(m => m.version === version)!.sql);
      await pool.query(`INSERT INTO users(id,email,name,tenant_id,system_role) VALUES
        ('admin','a@example.org','A','tenant','ADMIN'),('user','b@example.org','B','tenant','USER'),
        ('outsider','x@example.org','X','other','ADMIN')`);
      await pool.query(`INSERT INTO user_mcp_upstreams(id,user_id,tool_prefix,endpoint_url,auth_type)
        VALUES ('tg_ups_one','user','personal','https://example.org/mcp','none')`);
      const store = new PostgresInputSettings(pool, "tenant");
      const settings = new ElicitationSettings(config, "tenant", store);
      const disabled = { form: false, domains: [] };
      const allowed = { form: true, domains: ["Login.Example.org"] };
      await expect(settings.list("outsider")).rejects.toMatchObject({ status: 403 });
      const [knowledge, docs] = await settings.list("admin");
      expect(knowledge).toMatchObject({ id: "knowledge", organization: true, form: true, domains: [] });
      expect(knowledge?.tasks).toBe(true);
      expect(docs).toMatchObject({ id: "docs", form: false, tasks: false });
      await expect(settings.setTasks("user", "docs", docs!.version, true)).rejects.toMatchObject({ status: 404 });
      expect(await settings.list("user")).toHaveLength(1);
      const [personal] = await settings.list("user");
      expect(personal).toMatchObject({ personal: true, form: false });
      await expect(settings.save("user", "docs", docs!.version, allowed)).rejects.toMatchObject({ status: 404 });
      await expect(settings.save("admin", personal!.id, personal!.version, allowed)).rejects.toMatchObject({ status: 404 });
      const mine = await settings.save("user", personal!.id, personal!.version, allowed);
      expect(mine.domains).toEqual(["login.example.org"]);
      await expect(settings.grant("admin", personal!.id, "personal")).rejects.toThrow();
      const results = await Promise.allSettled(["a", "b"].map(() => settings.save("admin", "docs", docs!.version, allowed)));
      expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(await settings.grant("user", "docs", "kb")).toMatchObject({ form: true, domains: ["login.example.org"] });
      await expect(settings.save("admin", "docs", docs!.version, disabled)).rejects.toMatchObject({ status: 409 });
      const next = await settings.save("admin", "knowledge", knowledge!.version, disabled);
      expect(next.form).toBe(false);
      expect(await settings.grant("user", "knowledge", "knowledge")).toMatchObject({ form: false, tasks: true });
      const noTasks = await settings.setTasks("admin", "knowledge", next.version, false);
      expect(noTasks).toMatchObject({ form: false, tasks: false });
      await expect(settings.setTasks("admin", "knowledge", next.version, true)).rejects.toMatchObject({ status: 409 });
      expect(await settings.save("admin", "knowledge", noTasks.version, allowed)).toMatchObject({ form: true, tasks: false });
      await pool.query("UPDATE user_mcp_upstreams SET endpoint_url='https://new.example.org/mcp' WHERE id='tg_ups_one'");
      expect((await settings.list("user"))[0]).toMatchObject({ changed: true, ...disabled });
      await expect(settings.save("user", mine.id, mine.version, allowed)).rejects.toMatchObject({ status: 409 });
      await pool.query("DELETE FROM user_mcp_upstreams WHERE id='tg_ups_one'");
      expect((await pool.query("SELECT 1 FROM mcp_elicitation_policies WHERE personal")).rowCount).toBe(0);
      await pool.query("UPDATE users SET system_role='USER' WHERE id='admin'");
      await expect(settings.save("admin", "knowledge", next.version, allowed)).rejects.toMatchObject({ status: 404 });
    } finally {
      await pool.end();
      await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      await admin.end();
    }
  });
});

describe.skipIf(!redisUrl)("Redis single-use continuation", () => {
  it("hides state, limits pending rounds and atomically removes a ticket across clients", async () => {
    const redis = createClient({ url: redisUrl! });
    await redis.connect();
    const store = new RedisInputSessions(redis, new EnvelopeCrypto(randomUUID()));
    const user = randomUUID();
    const ids = Array.from({ length: 9 }, () => randomUUID());
    const round = { rules: { confirm: { mode: "form" as const } }, upstream: "secret-ticket", round: 1,
      expires: Date.now() + 60000 };
    try {
      await Promise.all(ids.slice(0, 8).map(id => store.issue(user, id, round)));
      await expect(store.issue(user, ids[8]!, round)).rejects.toThrow();
      const key = "gateway:{elicitation}:v1:session:" + ids[0];
      expect(await redis.get(key)).not.toContain(round.upstream);
      expect(await redis.ttl(key)).toBeGreaterThan(0);
      const results = await Promise.allSettled(ids.map(() => store.consume(user, ids[0]!)));
      expect(results.filter(r => r.status === "fulfilled")).toEqual([{ status: "fulfilled", value: round }]);
      await expect(store.issue(user, ids[8]!, { ...round, expires: Date.now() - 50 })).rejects.toThrow();
      await store.issue(user, ids[8]!, round);
      await redis.pExpire("gateway:{elicitation}:v1:session:" + ids[8], 0);
      await expect(store.consume(user, ids[8]!)).rejects.toThrow();
    } finally {
      await Promise.allSettled(ids.map(id => store.consume(user, id)));
      await redis.quit();
    }
  });
});
