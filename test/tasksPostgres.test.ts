import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { migrations } from "../src/database/migrations.js";
import { PostgresTaskJournal } from "../src/database/taskJournal.js";
import { EnvelopeCrypto } from "../src/crypto/envelopeCrypto.js";
import type { TaskProgress, TaskTarget } from "../src/domain/tasks.js";

const url = process.env.USER_IDENTITY_TEST_DATABASE;
const target: TaskTarget = { owner: "first", source: "knowledge", prefix: "knowledge",
  tool: "knowledge.save", signature: "a".repeat(64), modes: { form: true, url: false } };

describe.skipIf(!url)("durable task handles", () => {
  it("enforces all budgets across instances, isolates users and tenants, recovers leases and collects expiry", async () => {
    const schema = "tasks_" + randomUUID().replaceAll("-", "");
    const root = new Pool({ connectionString: url });
    const pool = new Pool({ connectionString: url, options: "-c search_path=" + schema, max: 5 });
    const key = randomUUID();
    const service = (tenant = "tenant") => new PostgresTaskJournal(pool, tenant,
      new EnvelopeCrypto(key), { active: 3, perUser: 1, perSource: 2, retained: 4 });
    const repo = service();
    const current: TaskProgress = { status: "working", progress: null, expires: new Date(Date.now() + 60_000) };
    try {
      await root.query("CREATE SCHEMA " + schema);
      for (const version of [1, 2, 8, 9, 18, 19, 20]) await pool.query(migrations.find(m => m.version === version)!.sql);
      await pool.query(`INSERT INTO users(id,email,name,tenant_id,system_role)
        SELECT i, i||'@example.org', i, 'tenant','USER' FROM unnest('{first,second,third,fourth}'::text[]) i`);
      const results = await Promise.all(Array.from({ length: 12 }, () => service().reserve(target)));
      expect(results.filter(Boolean)).toHaveLength(1);
      const id = results.find(Boolean)!;
      expect(await repo.history("first")).toEqual([]);
      await repo.commit("first", id, "private-remote-id", current);
      const [row] = (await pool.query("SELECT * FROM mcp_tasks")).rows;
      expect(JSON.stringify(row)).not.toContain("private-remote-id");
      expect(await service("other").acquire("first", id)).toBeUndefined();
      expect(await repo.acquire("second", id)).toBeUndefined();
      const second = await repo.reserve({ ...target, owner: "second" });
      expect(second).toBeTruthy();
      expect(await repo.reserve({ ...target, owner: "third" })).toBeUndefined();
      const third = await repo.reserve({ ...target, owner: "third", source: "another" });
      expect(third).toBeTruthy();
      expect(await repo.reserve({ ...target, owner: "fourth", source: "another" })).toBeUndefined();
      const outdated = new PostgresTaskJournal(pool, "tenant", new EnvelopeCrypto(randomUUID()));
      await expect(outdated.acquire("first", id)).rejects.toThrow("Cannot open upstream task");
      const leased = (await service().acquire("first", id))!;
      expect(leased.remote).toBe("private-remote-id");
      await expect(repo.acquire("first", id)).rejects.toThrow();
      await pool.query("UPDATE mcp_tasks SET lease_until=now()-interval '1 minute' WHERE id=$1", [id]);
      const recovered = await service().acquire("first", id);
      expect(recovered?.lease).not.toBe(leased.lease);
      await expect(repo.release(leased)).rejects.toThrow();
      await repo.release(recovered!, { ...current, status: "completed", progress: 100 });
      expect(await repo.history("first")).toMatchObject([{ id, progress: 100, status: "completed" }]);
      expect(await repo.history("second")).toEqual([]);
      const other = await repo.reserve({ ...target, owner: "fourth", source: "another" });
      expect(other).toBeTruthy();
      await repo.discard("fourth", other!);
      await pool.query("UPDATE mcp_tasks SET expires_at=clock_timestamp()-interval '1 minute'");
      expect(await repo.acquire("first", id)).toBeUndefined();
      expect(await repo.history("first")).toEqual([]);
      await repo.prune();
      expect((await pool.query("SELECT * FROM mcp_tasks")).rows).toEqual([]);
      expect(pool.waitingCount).toBe(0);
      expect(pool.idleCount).toBe(pool.totalCount);
    } finally {
      await pool.end();
      await root.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      await root.end();
    }
  });
});
