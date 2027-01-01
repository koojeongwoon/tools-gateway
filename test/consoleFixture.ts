import { randomUUID } from "node:crypto";
import { registerCatalogRoutes } from "../src/api/catalogRoutes.js";
import { EnterpriseReader, registerEnterpriseRoutes } from "../src/api/enterpriseRoutes.js";
import { CatalogManagement } from "../src/application/catalogManagement.js";
import { ElicitationSettings } from "../src/application/elicitationSettings.js";
import { TaskManagement } from "../src/application/taskManagement.js";
import { TaskRelay } from "../src/application/taskRelay.js";
import type { GatewaySession } from "../src/auth/oauthSession.js";
import { EnvelopeCrypto } from "../src/crypto/envelopeCrypto.js";
import { PostgresPublicationStore } from "../src/database/catalogPublicationStore.js";
import { PostgresInputSettings } from "../src/database/elicitationStore.js";
import { PostgresTaskJournal } from "../src/database/taskJournal.js";
import { accessFixture, origin } from "./accessFixture.js";

// Use the real management routes, policy checks, task journal and settings stores.
// Keep discovery inside the fixture so no browser test needs live MCP credentials.
export async function consoleFixture(connectionString: string) {
  const f = await accessFixture(connectionString);
  const { app, config, tenant, pool, apiKeys, resolveSession, builder, logger } = f;
  const organizationServer = config.upstreams.find((s) => s.toolPrefix === "github")!;
  organizationServer.networkScope = "cluster";
  organizationServer.endpoint = "http://github.test.svc/mcp";
  organizationServer.auth = {
    mode: "gateway-delegation",
    audience: "github",
    targetTenantId: tenant,
    targetOrganizationId: "acme",
  };
  config.enterprisePolicy = {
    schemaVersion: 1,
    revision: 3,
    externalInspection: "disabled",
    organizations: [
      {
        id: "acme",
        userIds: [f.users.two!],
        upstreams: [
          {
            prefix: "github",
            tools: [
              { name: "update_issue", requires: "user" },
              { name: "run_workflow", requires: "registered-device" },
            ],
          },
        ],
      },
    ],
  };
  const login = { tenant, origin, resolveSession, userId: (s: GatewaySession) => apiKeys.ensureLocalUser(s) };
  const grants = async (id: string) =>
    (await apiKeys.permissions(id)) as { tools: string[]; customToolPatterns: string[] };
  const elicitation = new ElicitationSettings(config, tenant, new PostgresInputSettings(pool, tenant));
  const journal = new PostgresTaskJournal(pool, tenant, new EnvelopeCrypto(randomUUID()));
  const relay = new TaskRelay(config, builder, elicitation, journal, logger);
  const catalog = new CatalogManagement(
    config,
    tenant,
    new PostgresPublicationStore(
      pool,
      tenant,
      config.upstreams.map((s) => s.id),
    ),
    {
      scan: async ({ upstream }) => ({
        resource: "ok",
        prompt: "ok",
        entries: [
          {
            kind: "resource",
            name: upstream.toolPrefix + "-docs",
            target: "docs://index",
            description: "등록된 문서와 예제 목록입니다.",
          },
          {
            kind: "prompt",
            name: upstream.toolPrefix + "-summary",
            target: "summary",
            description: "선택한 문서의 내용을 요약합니다.",
          },
        ],
      }),
    },
  );
  registerCatalogRoutes(app, {
    ...login,
    catalog,
    elicitation,
    tasks: new TaskManagement(config, relay, elicitation, { tasks: async () => "ok" }, grants),
  });
  registerEnterpriseRoutes(app, {
    ...login,
    config,
    issuer: "issuer",
    reader: new EnterpriseReader(pool),
    grants: async (id) => (await grants(id)).tools,
  });
  return { ...f, journal };
}
