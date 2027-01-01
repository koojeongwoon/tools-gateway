import { randomUUID } from "node:crypto";
import { generateKeyPair, SignJWT } from "jose";
import { loadMcpOAuthConfig, McpOAuthVerifier } from "../src/auth/mcpOAuthVerifier.js";
import { Pool } from "pg";
import { describe, it, expect } from "vitest";
import { EnterpriseReader } from "../src/api/enterpriseRoutes.js";
import { AuditLogger } from "../src/audit/auditLogger.js";
import { migrations } from "../src/database/migrations.js";
import { PostgresManagementStore } from "../src/daemonManagement/postgresStore.js";
import { identity, report } from "./daemonJobFixtures.js";

const url = process.env.USER_IDENTITY_TEST_DATABASE;
describe.skipIf(!url)("enterprise context in PostgreSQL", () => {
  it("excludes a personal prefix matching the organization without losing explicit user grants", async () => {
    const schema = "grants_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: url });
    const pool = new Pool({ connectionString: url, options: "-c search_path=" + schema });
    try {
      await admin.query("CREATE SCHEMA " + schema);
      for (const version of [1, 2, 9, 10, 11, 12]) await pool.query(migrations.find(m => m.version === version)!.sql);
      await pool.query(`INSERT INTO iam_user_service_access_states
        (tenant_id,subject_id,client_id,service_access_status,access_version,last_event_id)
        VALUES ('t','subject','tools-gateway-service','ACTIVE',1,'test')`);
      const config = loadMcpOAuthConfig({ TOOLS_GATEWAY_TENANT_ID: "t", TOOLS_GATEWAY_SERVICE_ACCESS_ENFORCEMENT_ENABLED: "true" });
      const { publicKey, privateKey } = await generateKeyPair("RS256");
      const verifier = new McpOAuthVerifier(pool, config, async () => publicKey);
      const token = await new SignJWT({ tenant_id: "t", email: "subject@example.invalid", scope: "mcp",
        user_version: 1, service_access_version: 1 }).setProtectedHeader({ alg: "RS256" })
        .setSubject("subject").setAudience(config.resource).setIssuer(config.issuer)
        .setIssuedAt().setExpirationTime("5m").sign(privateKey);
      const id = (await verifier.verify(token))!.userId;
      await pool.query(`INSERT INTO user_mcp_upstreams (id, user_id, tool_prefix, endpoint_url, auth_type)
        VALUES ('private', $1, 'wiki', 'https://private.invalid', 'none')`, [id]);
      expect((await verifier.verify(token))?.toolPatterns).toEqual(["wiki.*"]);
      const reserved = new McpOAuthVerifier(pool, config, async () => publicKey, ["wiki"]);
      expect((await reserved.verify(token))?.toolPatterns).toEqual([]);
      expect((await verifier.verify(token, new Set([id])))?.toolPatterns).toEqual([]);
      await pool.query("INSERT INTO user_tool_permissions(id,user_id,tool_pattern) VALUES ('p',$1,'wiki.search')", [id]);
      expect((await verifier.verify(token, new Set([id])))?.toolPatterns).toEqual(["wiki.search"]);
      expect((await reserved.verify(token))?.toolPatterns).toEqual(["wiki.search"]);
      await pool.query("UPDATE iam_user_service_access_states SET service_access_status='WITHDRAWN'");
      expect(await verifier.verify(token, new Set([id]))).toBeUndefined();
    } finally {
      await pool.end();
      await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      await admin.end();
    }
  });
  it("separates trusted decisions from arbitrary input and projects only matching reports and events", async () => {
    const schema = "enterprise_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: url });
    const pool = new Pool({ connectionString: url, options: "-c search_path=" + schema });
    const logger = new AuditLogger(pool, { flushIntervalMs: 60000 });
    try {
      await admin.query("CREATE SCHEMA " + schema);
      for (const version of [1, 2, 3, 6, 7, 9, 13, 16, 18, 19, 20]) {
        await pool.query(migrations.find(m => m.version === version)!.sql);
      }
      await pool.query("INSERT INTO users(id,email,name,tenant_id) VALUES ('a','a@example.invalid','A','t'),('b','b@example.invalid','B','t')");
      const event = randomUUID();
      const entry = { userId: "a", toolName: "wiki.search", status: "SUCCESS" as const, durationMs: 3,
        statusCode: 200, arguments: { organization: "one", input: "PRIVATE" } };
      logger.log({ ...entry, requestId: event, enterprise: { organization: "one", revision: 2 } });
      logger.log({ ...entry, requestId: randomUUID(), userId: "b", enterprise: { organization: "one", revision: 2 } });
      logger.log({ ...entry, requestId: randomUUID(), enterprise: { organization: "two", revision: 3 } });
      logger.log({ ...entry, requestId: randomUUID() });
      logger.log({ ...entry, requestId: event, enterprise: { organization: "one", revision: 2 },
        elicitation: { decision: "accept", method: "tools/call", round: 1, mode: "form" } });
      await logger.flush();
      expect((await pool.query("SELECT elicitation_context FROM tool_usage_logs WHERE elicitation_context IS NOT NULL"))
        .rows).toEqual([{ elicitation_context: { decision: "accept", method: "tools/call", round: 1, mode: "form" } }]);
      const reader = new EnterpriseReader(pool);
      const rows = await reader.events("t", "one");
      expect(rows).toHaveLength(2);
      expect(JSON.stringify(rows)).not.toContain("PRIVATE");
      expect(await reader.events("t", "one", "a")).toHaveLength(1);
      expect(await reader.events("t", "one", "b", event)).toHaveLength(0);
      expect(await reader.events("t", "one", undefined, event)).toHaveLength(1);
      expect(await reader.events("other", "one")).toHaveLength(0);
      await new PostgresManagementStore(pool).accept(identity, report.report);
      const matching = await reader.reports(identity.issuer, identity.tenant, identity.organization);
      expect(matching.devices).toHaveLength(1);
      expect(JSON.stringify(matching)).not.toContain(identity.jkt);
      expect((await reader.reports(identity.issuer, identity.tenant, "elsewhere")).devices).toHaveLength(0);
    } finally {
      logger.stop();
      await pool.end();
      await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      await admin.end();
    }
  });
});
