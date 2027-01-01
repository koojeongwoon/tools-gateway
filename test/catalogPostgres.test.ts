import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { PostgresPublicationStore } from "../src/database/catalogPublicationStore.js";
import { migrations } from "../src/database/migrations.js";
import { catalogServer, proposedSelection } from "../src/domain/catalogPublication.js";
import { customConfig } from "../src/application/requestToolRegistryBuilder.js";
import type { UpstreamConfig } from "../src/config/upstreamConfig.js";

const url = process.env.USER_IDENTITY_TEST_DATABASE;
const shared: UpstreamConfig = {
  id: "docs", toolPrefix: "kb", networkScope: "external", enabled: true,
  auth: { mode: "provider-credential" }, headers: {}, endpoint: "https://example.invalid",
  timeoutMs: 3000, transport: "streamable-http",
};

async function setup(test: (pool: Pool, store: PostgresPublicationStore) => Promise<void>) {
  const schema = "catalog_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: url });
  const pool = new Pool({ connectionString: url, options: "-c search_path=" + schema });
  try {
    await admin.query("CREATE SCHEMA " + schema);
    for (const version of [1, 2, 8, 9, 17]) await pool.query(migrations.find(m => m.version === version)!.sql);
    await pool.query(`INSERT INTO users(id,email,name,tenant_id,system_role) VALUES
      ('a','a@example.invalid','A','tenant','ADMIN'),
      ('u','u@example.invalid','U','tenant','USER'),
      ('v','v@example.invalid','V','other','ADMIN')`);
    await pool.query(`INSERT INTO user_mcp_upstreams (id,user_id,tool_prefix,endpoint_url,auth_type) VALUES
      ('tg_ups_owned','u','mine','https://private.invalid','none')`);
    await test(pool, new PostgresPublicationStore(pool, "tenant", ["docs", "extra"]));
  } finally {
    await pool.end();
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
  }
}

describe.skipIf(!url)("catalog publications in PostgreSQL", () => {
  it("keeps exactly one concurrent revision and persists an explicit empty override across restarts", async () => {
    await setup(async (pool, store) => {
      const server = catalogServer(shared);
      const items = [proposedSelection(server, "resource", "kb://private/guide?access=private", "Guide")];
      const concurrent = (expected?: string) => Promise.allSettled([
        store.replace("a", server, expected, items), store.replace("a", server, expected, items),
      ]);
      const first = await concurrent();
      expect(first.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(first.find(r => r.status === "rejected")).toMatchObject({ reason: { reason: "version_conflict" } });
      const before = (await store.load("a", true)).sharedPolicies.get("docs")!;
      expect((await concurrent(before.revision)).filter(r => r.status === "fulfilled")).toHaveLength(1);
      const after = (await store.load("u", false)).sharedPolicies.get("docs")!;
      expect(after.revision).not.toBe(before.revision);
      expect(after.selections).toEqual(items);
      expect(JSON.stringify((await pool.query("SELECT * FROM mcp_catalog_publications")).rows)).not.toContain("private");
      expect((await store.load("u", true)).sharedPolicies.size).toBe(0);
      await store.replace("a", server, after.revision, []);
      const otherInstance = new PostgresPublicationStore(pool, "tenant", ["docs"]);
      expect((await otherInstance.load("u", false)).sharedPolicies.get("docs")?.selections).toEqual([]);
    });
  });

  it("checks active admin and tenant at write time and isolates owner credentials and settings", async () => {
    await setup(async (pool, store) => {
      const server = catalogServer(shared);
      for (const user of ["u", "v"]) {
        await expect(store.replace(user, server, undefined, [])).rejects.toMatchObject({ status: 403 });
      }
      await expect(store.load("v", true)).rejects.toMatchObject({ status: 403 });
      await pool.query("UPDATE users SET system_role='USER' WHERE id='a'");
      await expect(store.replace("a", server, undefined, [])).rejects.toMatchObject({ status: 403 });
      expect((await store.load("u", false)).custom).toEqual([]);
      const custom = (await store.load("u", true)).custom[0]!;
      expect((await store.load("u", true, "docs")).custom).toEqual([]);
      expect((await store.load("u", true, custom.id)).custom).toEqual([custom]);
      const mine = catalogServer(customConfig(custom), true, custom.updatedAt);
      const entries = [proposedSelection(mine, "prompt", "write", "write")];
      await expect(store.replace("a", mine, undefined, entries)).rejects.toMatchObject({ status: 409 });
      const saved = await store.replace("u", mine, undefined, entries);
      await pool.query("UPDATE user_mcp_upstreams SET endpoint_url='https://other.invalid'");
      await expect(store.replace("u", mine, saved.revision, entries)).rejects.toMatchObject({ status: 409 });
      await pool.query("UPDATE user_mcp_upstreams SET endpoint_url='https://private.invalid'");
      expect((await store.load("u", false)).personalPolicies.get(custom.id)?.selections).toEqual(entries);
      expect((await store.load("a", false)).personalPolicies.size).toBe(0);
      await pool.query("UPDATE user_mcp_upstreams SET is_enabled=false");
      expect((await store.load("u", false)).personalPolicies.size).toBe(0);
      await pool.query("DELETE FROM user_mcp_upstreams");
      expect((await pool.query("SELECT 1 FROM mcp_catalog_publications")).rowCount).toBe(0);
      await pool.query("UPDATE users SET is_active=false WHERE id='u'");
      await expect(store.load("u", true)).rejects.toMatchObject({ status: 403 });
    });
  });

  it("limits open sources independently of selection count and frees the slot when unpublished", async () => {
    await setup(async pool => {
      const ids = Array.from({ length: 17 }, (_, i) => "docs" + i);
      const store = new PostgresPublicationStore(pool, "tenant", ids);
      const sources = ids.map(id => catalogServer({ ...shared, id }));
      const item = proposedSelection(sources[0]!, "prompt", "draft", "draft");
      const saved = await Promise.all(sources.slice(0, 16).map(s => store.replace("a", s, undefined, [item])));
      await expect(store.replace("a", sources[16]!, undefined, [item])).rejects.toMatchObject({ status: 422 });
      await store.replace("a", sources[0]!, saved[0]!.revision, []);
      await store.replace("a", sources[16]!, undefined, [item]);
      expect((await store.load("a", true, ids[16]!)).sharedPolicies.size).toBe(1);
    });
  });

  it("enforces an aggregate scope budget without preventing revocation", async () => {
    await setup(async (_, store) => {
      const server = catalogServer(shared), extra = catalogServer({ ...shared, id: "extra" });
      const items = Array.from({ length: 128 }, (_, n) => [
        proposedSelection(server, "resource", "file:///file" + n, "file"),
        proposedSelection(server, "prompt", "prompt" + n, "prompt" + n),
      ]).flat();
      const saved = await store.replace("a", server, undefined, items);
      await expect(store.replace("a", extra, undefined, items.slice(0, 1))).rejects.toMatchObject({ status: 422 });
      await store.replace("a", server, saved.revision, []);
      expect((await store.replace("a", extra, undefined, items.slice(0, 1))).selections).toHaveLength(1);
    });
  });
});
