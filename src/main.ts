import { WebMcpDelegation } from "./application/webMcpDelegation.js";
import { AccessInventory } from "./application/accessInventory.js";
import { ClientToolAccess } from "./application/clientToolAccess.js";
import { GatewayAccessStore } from "./database/gatewayAccessStore.js";
import { registerManagementAccess } from "./api/managementAccess.js";
import { registerAccessRoutes } from "./api/accessRoutes.js";
import { WebMcpAuthorization, webMcpConfig } from "./auth/webMcpAuthorization.js";
import { RedisWebGrants } from "./auth/redisWebGrants.js";
import { registerJobRoutes } from "./daemonManagement/jobs/routes.js";
import { JobSigner } from "./daemonManagement/jobs/signer.js";
import { JobService } from "./daemonManagement/jobs/service.js";
import { PostgresJobStore } from "./daemonManagement/jobs/store.js";
import { loadManagementConfig } from "./daemonManagement/config.js";
import { PostgresManagementStore } from "./daemonManagement/postgresStore.js";
import { ManagementVerifier } from "./daemonManagement/verifier.js";
import { IamDeviceReader } from "./daemonManagement/iamReader.js";
import { registerDaemonManagementRoutes } from "./daemonManagement/routes.js";
import Fastify from "fastify";
import { loadGatewayConfig } from "./config/upstreamConfig.js";
import {
  createDatabasePool,
  loadDatabaseConfig,
} from "./config/database.js";
import { initializeDatabase } from "./database/initializeDatabase.js";
import { DiscoveryCache } from "./upstream/discoveryCache.js";
import { requestConnections } from "./upstream/requestConnections.js";
import { RemoteMcpConnection } from "./upstream/remoteMcpConnection.js";
import { ResilientUpstreamConnection } from "./upstream/resilientUpstreamConnection.js";
import { ToolRegistry } from "./domain/toolRegistry.js";
import { RequestToolRegistryBuilder } from "./application/requestToolRegistryBuilder.js";
import { createRedisClient } from "./config/redis.js";
import { KeyVerifier } from "./auth/keyVerifier.js";
import { UserSyncConsumer } from "./events/userSyncConsumer.js";
import { UserLifecycleConsumer } from "./events/userLifecycleConsumer.js";
import { UserServiceAccessConsumer } from "./events/userServiceAccessConsumer.js";
import { loadOAuthConfig, OAuthSessionStore } from "./auth/oauthSession.js";
import { ApiKeyService } from "./api/apiKeyService.js";
import { CustomUpstreamService } from "./api/customUpstreamService.js";
import { EnvelopeCrypto } from "./crypto/envelopeCrypto.js";
import { AuditLogger } from "./audit/auditLogger.js";
import { EnterpriseReader, registerEnterpriseRoutes } from "./api/enterpriseRoutes.js";
import { TaskManagement } from "./application/taskManagement.js";
import { TaskRelay } from "./application/taskRelay.js";
import { PostgresTaskJournal } from "./database/taskJournal.js";
import { ElicitationRelay } from "./application/elicitation.js";
import { ElicitationSettings } from "./application/elicitationSettings.js";
import { PostgresInputSettings } from "./database/elicitationStore.js";
import { RedisInputSessions } from "./database/inputSessions.js";
import { CatalogManagement } from "./application/catalogManagement.js";
import { PostgresPublicationStore } from "./database/catalogPublicationStore.js";
import { RemoteCatalogProbe } from "./upstream/catalogProbe.js";
import { registerCatalogRoutes } from "./api/catalogRoutes.js";
import { registerManagementRoutes } from "./api/managementRoutes.js";
import { registerSecurityPlugins } from "./server/registerSecurityPlugins.js";
import { loadR2AuditConfig } from "./config/r2.js";
import { R2AuditArchiver } from "./audit/r2AuditArchiver.js";
import { registerMcpRoutes } from "./api/mcpRoutes.js";
import { loadMcpOAuthConfig, McpOAuthVerifier } from "./auth/mcpOAuthVerifier.js";
import { IamDelegationClient } from "./auth/iamDelegationClient.js";
import { loadJevConfig } from "./config/jev.js";
import { JevClient } from "./jev/jevClient.js";
import { JevGuardrail } from "./policy/jevGuardrail.js";
import { JevVirtualRouter } from "./jev/jevVirtualRouter.js";

const configPath = process.env.UPSTREAM_CONFIG ?? "config/upstreams.yaml";
const config = await loadGatewayConfig(configPath);
const databasePool = createDatabasePool(loadDatabaseConfig());
if (databasePool) {
  await initializeDatabase(databasePool);
}
const redis = databasePool ? createRedisClient() : undefined;
if (redis) await redis.connect();
const keyVerifier = databasePool && redis
  ? new KeyVerifier(databasePool, redis)
  : undefined;
const eventRedis = redis ? createRedisClient() : undefined;
if (eventRedis) await eventRedis.connect();
const userSyncConsumer = databasePool && eventRedis && keyVerifier
  ? new UserSyncConsumer(eventRedis, databasePool, keyVerifier)
  : undefined;
if (userSyncConsumer) {
  await userSyncConsumer.start();
}
const lifecycleRedis = redis ? createRedisClient() : undefined;
if (lifecycleRedis) await lifecycleRedis.connect();
const lifecycleConfig = loadMcpOAuthConfig();
const userLifecycleConsumer = databasePool && lifecycleRedis && keyVerifier
  ? new UserLifecycleConsumer(lifecycleRedis, databasePool, keyVerifier, {
      issuer: lifecycleConfig.issuer,
      tenantId: lifecycleConfig.tenantId,
    })
  : undefined;
if (userLifecycleConsumer) await userLifecycleConsumer.start();

const serviceAccessRedis = redis ? createRedisClient() : undefined;
if (serviceAccessRedis) await serviceAccessRedis.connect();
const userServiceAccessConsumer = databasePool && serviceAccessRedis && keyVerifier
  ? new UserServiceAccessConsumer(serviceAccessRedis, databasePool, keyVerifier, {
      issuer: lifecycleConfig.issuer,
      tenantId: lifecycleConfig.tenantId,
      clientId: lifecycleConfig.clientId,
      additionalClientIds: [lifecycleConfig.serviceAccessClientId ?? "tools-gateway-service"],
    })
  : undefined;
if (userServiceAccessConsumer) await userServiceAccessConsumer.start();

const connections = [];
for (const upstream of config.upstreams.filter(({ enabled, auth }) =>
  enabled && auth.mode === "provider-credential")) {
  const rawConnection = await RemoteMcpConnection.connect(upstream);
  const resilientConnection = new ResilientUpstreamConnection(rawConnection, {
    failureThreshold: 5,
    resetTimeoutMs: 30000,
  });
  connections.push(resilientConnection);
}

const registry = new ToolRegistry(connections);
await registry.refresh();

const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL || "info",
    // OAuth callback query strings contain short-lived credentials and state.
    serializers: { req: request => ({ method: request.method, url: request.url.split("?", 1)[0] ?? "" }) },
    redact: ["req.headers.authorization", "req.headers.dpop", "req.headers.cookie", "res.headers.set-cookie"],
  },
});

// Production Security Plugins (Helmet, CORS, Rate-Limiting)
await registerSecurityPlugins(app, {
  rateLimitMax: Number(process.env.RATE_LIMIT_MAX ?? 1000),
  rateLimitTimeWindow: process.env.RATE_LIMIT_WINDOW ?? "1 minute",
});

const isProduction = process.env.NODE_ENV === "production";
const defaultKey = "tools-gateway-default-encryption-key-2026";
if (isProduction && (!process.env.ENCRYPTION_MASTER_KEY || process.env.ENCRYPTION_MASTER_KEY === defaultKey)) {
  throw new Error("CRITICAL SECURITY VIOLATION: ENCRYPTION_MASTER_KEY must be securely configured in production!");
}
const masterSecret = process.env.ENCRYPTION_MASTER_KEY || defaultKey;
const envelopeCrypto = new EnvelopeCrypto(masterSecret);
const customUpstreamService = databasePool ? new CustomUpstreamService(databasePool, envelopeCrypto) : undefined;
const delegatedUpstreams = config.upstreams.filter(({ enabled, auth }) =>
  enabled && auth.mode === "gateway-delegation");
const delegationClient = delegatedUpstreams.length > 0
  ? new IamDelegationClient(
      process.env.AUTH_SERVER_URL ?? "https://auth.snappytory.com",
      process.env.TOOLS_GATEWAY_CLIENT_ID ?? "",
      process.env.TOOLS_GATEWAY_CLIENT_SECRET ?? "",
    )
  : undefined;
if (delegatedUpstreams.length > 0
    && (!process.env.TOOLS_GATEWAY_CLIENT_ID || !process.env.TOOLS_GATEWAY_CLIENT_SECRET)) {
  throw new Error("Gateway delegation requires Tools Gateway client credentials");
}
const reservedPrefixes = ["gateway", ...config.upstreams.map(s => s.toolPrefix)];
const discoveryCache = new DiscoveryCache();
const requestToolRegistryBuilder = new RequestToolRegistryBuilder(
  registry,
  customUpstreamService,
  requestConnections(discoveryCache),
  undefined,
  delegatedUpstreams,
  delegationClient,
  config.upstreams,
);
if (!databasePool || !customUpstreamService) throw new Error("MCP OAuth authentication requires database");
const probe = new RemoteCatalogProbe(customUpstreamService, delegationClient);
const catalog = new CatalogManagement(config, lifecycleConfig.tenantId,
  new PostgresPublicationStore(databasePool, lifecycleConfig.tenantId, config.upstreams.map(s => s.id)),
  probe);
const auditLogger = new AuditLogger(databasePool);
const inputSettings = new ElicitationSettings(config, lifecycleConfig.tenantId,
  new PostgresInputSettings(databasePool, lifecycleConfig.tenantId));
const journal = new PostgresTaskJournal(databasePool, lifecycleConfig.tenantId,
  new EnvelopeCrypto("mcp-tasks-v1:" + masterSecret));
const tasks = new TaskRelay(config, requestToolRegistryBuilder, inputSettings, journal, auditLogger);
const accessStore = new GatewayAccessStore(databasePool, lifecycleConfig.tenantId);
const clientAccess = new ClientToolAccess(config, accessStore, customUpstreamService, masterSecret);
const jevConfig = loadJevConfig();
// A single bounded sweep, independent of the number of live tasks.
let sweep: Promise<void> | undefined;
const sweepTimer = setInterval(() => {
  sweep ??= Promise.all([journal.prune(), accessStore.prune()]).then(() => {})
    .catch(() => app.log.warn("MCP task or approval cleanup unavailable"))
    .finally(() => { sweep = undefined; });
}, 30_000).unref();
app.addHook("preClose", async () => { clearInterval(sweepTimer); await sweep; });

if (!redis) throw new Error("MCP input confirmations require Redis");
const elicitation = new ElicitationRelay(lifecycleConfig.tenantId, inputSettings,
  new RedisInputSessions(redis, new EnvelopeCrypto("mcp-input-v1:" + masterSecret)), auditLogger);
const r2AuditConfig = loadR2AuditConfig();
const r2AuditArchiver = databasePool && r2AuditConfig.enabled
  ? new R2AuditArchiver(r2AuditConfig, databasePool)
  : undefined;
if (r2AuditArchiver) {
  r2AuditArchiver.start();
}

const oauthVerifier = new McpOAuthVerifier(databasePool, lifecycleConfig, undefined, reservedPrefixes);
const oauthConfig = loadOAuthConfig();
const managementConfig = loadManagementConfig();
if (config.enterprisePolicy && (!oauthConfig || !oauthConfig.serviceAccessEnforcementEnabled)) {
  throw new Error("Enterprise policy requires SSO and service access enforcement");
}
if (process.env.DAEMON_JOBS_SIGNING_KEY_FILE && !managementConfig) {
  throw new Error("Daemon jobs require daemon management");
}
if (managementConfig && (!oauthConfig || !databasePool || !redis)) {
  throw new Error("Daemon management requires database, Redis and SSO management");
}
if (oauthConfig) {
  if (!databasePool || !redis || !keyVerifier || !customUpstreamService) {
    throw new Error("SSO management API requires database, Redis and customUpstreamService");
  }
  const sessionStore = new OAuthSessionStore(redis, oauthConfig);
  const apiKeys = new ApiKeyService(databasePool, keyVerifier);
  const webClient = webMcpConfig(oauthConfig, lifecycleConfig);
  const delegation = delegationClient && webClient ? new WebMcpDelegation(
    new RedisWebGrants(redis, new EnvelopeCrypto("web-mcp-grant-v1:" + masterSecret)),
    new WebMcpAuthorization(webClient, oauthVerifier),
  ) : undefined;
  // Organization reads can use the existing IAM reader without enabling the device report routes.
  const readerConfig = managementConfig ?? (config.enterprisePolicy && process.env.DAEMON_DEVICE_READER_SECRET ? {
    issuer: oauthConfig.issuer, tenant: oauthConfig.tenantId, readerClient: "tools-gateway-device-reader",
    readerSecret: process.env.DAEMON_DEVICE_READER_SECRET,
  } : undefined);
  const onlineReader = readerConfig ? new IamDeviceReader(readerConfig, undefined, undefined, 0) : undefined;
  const authority = onlineReader ? { authority: (subject: string, org: string) =>
    onlineReader.authority(subject, org, oauthConfig.clientId) } : undefined;
  const actor = registerManagementAccess(app, {
    store: accessStore, config, tenant: oauthConfig.tenantId, origin: new URL(oauthConfig.redirectUri).origin,
    service: oauthConfig.clientId, resolveSession: id => sessionStore.resolve(id),
    userId: session => apiKeys.ensureLocalUser(session), authority,
    devices: !!managementConfig, jobs: !!(managementConfig && process.env.DAEMON_JOBS_SIGNING_KEY_FILE),
  });
  registerAccessRoutes(app, { store: accessStore, actor,
    inventory: new AccessInventory({ config, registry, builder: requestToolRegistryBuilder, custom: customUpstreamService,
      grants: async id => (await apiKeys.permissions(id)) as { tools: string[] },
      delegation, smartDispatch: jevConfig.routerEnabled }) });
  registerManagementRoutes(
    app,
    sessionStore,
    apiKeys,
    customUpstreamService,
    () => registry.list().map((tool) => tool.publicName),
    config,
    actor,
  );
  registerCatalogRoutes(app, {
    access: request => actor(request).context.grants,
    ...(delegation && { delegation }),
    tasks: new TaskManagement(config, tasks, inputSettings, probe,
      async id => (await apiKeys.permissions(id)) as { tools: string[]; customToolPatterns: string[] }),
    catalog, elicitation: inputSettings, tenant: oauthConfig.tenantId, origin: new URL(oauthConfig.redirectUri).origin,
    resolveSession: id => sessionStore.resolve(id), userId: session => apiKeys.ensureLocalUser(session),
  });
  registerEnterpriseRoutes(app, {
    config, tenant: oauthConfig.tenantId, issuer: oauthConfig.issuer, origin: new URL(oauthConfig.redirectUri).origin,
    resolveSession: id => sessionStore.resolve(id), userId: session => apiKeys.ensureLocalUser(session),
    grants: async id => (await apiKeys.permissions(id) as { tools: string[] }).tools,
    reader: new EnterpriseReader(databasePool),
    authority,
  });
  if (managementConfig) {
    const store = new PostgresManagementStore(databasePool);
    registerDaemonManagementRoutes(app, managementConfig, new ManagementVerifier(managementConfig, store),
      new IamDeviceReader(managementConfig), store, id => sessionStore.resolve(id));
    if (process.env.DAEMON_JOBS_SIGNING_KEY_FILE && onlineReader) {
      const signer = await JobSigner.fromFile(process.env.DAEMON_JOBS_SIGNING_KEY_FILE);
      const jobs = new JobService(managementConfig, new PostgresJobStore(databasePool), signer,
        { authority: (subject, org) => onlineReader.authority(subject, org, oauthConfig.clientId) }, onlineReader);
      registerJobRoutes(app, managementConfig, jobs, new ManagementVerifier(managementConfig, store),
        id => sessionStore.resolve(id));
    }
  }
}

app.get("/healthz", async () => ({ status: "ok" }));
app.get("/readyz", async () => ({
  status: "ready",
  tools: registry.list().length,
}));

const mcpOAuthConfig = lifecycleConfig;
const jevClient = new JevClient(jevConfig);
const jevGuardrail = jevConfig.guardrailEnabled
  ? new JevGuardrail(jevClient, {
      riskThreshold: jevConfig.riskThreshold,
      timeoutMs: jevConfig.timeoutMs,
      failOpen: true,
    })
  : undefined;
const jevVirtualRouter = jevConfig.routerEnabled
  ? new JevVirtualRouter(jevClient, {
      timeoutMs: jevConfig.timeoutMs,
    })
  : undefined;

registerMcpRoutes(app, {
  config,
  clientAccess,
  oauthConfig: mcpOAuthConfig,
  oauthVerifier,
  catalogReader: catalog,
  elicitation,
  tasks,
  requestToolRegistryBuilder,
  auditLogger,
  jevGuardrail,
  jevVirtualRouter,
});

const shutdown = async () => {
  await app.close();
  discoveryCache.clear();
  await registry.close();
  userSyncConsumer?.stop();
  userLifecycleConsumer?.stop();
  userServiceAccessConsumer?.stop();
  r2AuditArchiver?.stop();

  // Graceful Audit Flush: Flush in-memory queue to PostgreSQL, then trigger final R2 upload
  try {
    await auditLogger?.flush();
    if (r2AuditArchiver) {
      await r2AuditArchiver.archivePendingLogs();
    }
  } catch (err) {
    console.error("Error during graceful audit log flush:", err);
  }

  auditLogger?.stop();
  await eventRedis?.quit();
  await lifecycleRedis?.quit();
  await serviceAccessRedis?.quit();
  await redis?.quit();
  await databasePool?.end();
};

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

await app.listen({
  host: process.env.HOST ?? "0.0.0.0",
  port: Number(process.env.PORT ?? 3000),
});
