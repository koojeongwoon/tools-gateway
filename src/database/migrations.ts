export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const migrations: readonly Migration[] = [
  {
    version: 1,
    name: "saas_core_tables",
    sql: `
CREATE TABLE users (
  id VARCHAR(64) PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  name VARCHAR(100) NOT NULL,
  system_role VARCHAR(20) NOT NULL DEFAULT 'USER'
    CHECK (system_role IN ('ADMIN', 'DEVELOPER', 'USER')),
  tier VARCHAR(20) NOT NULL DEFAULT 'FREE'
    CHECK (tier IN ('FREE', 'PRO', 'ENTERPRISE')),
  external_provider VARCHAR(50),
  external_subject_id VARCHAR(255),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX idx_users_external_identity
  ON users (external_provider, external_subject_id)
  WHERE external_provider IS NOT NULL AND external_subject_id IS NOT NULL;

CREATE TABLE user_service_permissions (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  service_name VARCHAR(50) NOT NULL,
  allowed_actions JSONB NOT NULL DEFAULT '["read"]'::jsonb
    CHECK (jsonb_typeof(allowed_actions) = 'array'),
  granted_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, service_name)
);

CREATE TABLE api_keys (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name VARCHAR(100) NOT NULL,
  key_prefix VARCHAR(16) NOT NULL,
  key_hash VARCHAR(64) UNIQUE NOT NULL,
  allowed_scopes JSONB NOT NULL DEFAULT '["*"]'::jsonb
    CHECK (jsonb_typeof(allowed_scopes) = 'array'),
  rate_limit_per_minute INT NOT NULL DEFAULT 60
    CHECK (rate_limit_per_minute > 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE user_mcp_upstreams (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool_prefix VARCHAR(50) NOT NULL
    CHECK (tool_prefix ~ '^[a-z][a-z0-9_]{0,49}$'),
  endpoint_url VARCHAR(500) NOT NULL,
  transport VARCHAR(20) NOT NULL DEFAULT 'streamable-http'
    CHECK (transport = 'streamable-http'),
  auth_type VARCHAR(20) NOT NULL DEFAULT 'bearer'
    CHECK (auth_type IN ('bearer', 'api_key', 'custom_header', 'none')),
  auth_header_name VARCHAR(100) NOT NULL DEFAULT 'Authorization',
  encrypted_auth_value TEXT,
  encryption_iv VARCHAR(32),
  encryption_tag VARCHAR(32),
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, tool_prefix),
  CHECK (
    (auth_type = 'none' AND encrypted_auth_value IS NULL
      AND encryption_iv IS NULL AND encryption_tag IS NULL)
    OR
    (auth_type <> 'none' AND encrypted_auth_value IS NOT NULL
      AND encryption_iv IS NOT NULL AND encryption_tag IS NOT NULL)
  )
);

CREATE TABLE tool_usage_logs (
  id BIGSERIAL PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  api_key_id VARCHAR(64) REFERENCES api_keys(id) ON DELETE SET NULL,
  tool_name VARCHAR(100) NOT NULL,
  status VARCHAR(20) NOT NULL
    CHECK (status IN ('SUCCESS', 'FORBIDDEN', 'ERROR')),
  status_code INT NOT NULL,
  duration_ms INT NOT NULL CHECK (duration_ms >= 0),
  ip_address INET,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_api_keys_lookup ON api_keys (key_prefix) WHERE is_active;
CREATE INDEX idx_user_perms ON user_service_permissions (user_id);
CREATE INDEX idx_usage_logs_user ON tool_usage_logs (user_id, created_at DESC);
`,
  },
  {
    version: 2,
    name: "tool_level_permissions",
    sql: `
CREATE TABLE user_tool_permissions (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool_pattern VARCHAR(150) NOT NULL
    CHECK (tool_pattern ~ '^[A-Za-z0-9_-]+\\.(\\*|[A-Za-z0-9_.-]+\\*?)$'),
  granted_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, tool_pattern)
);

CREATE INDEX idx_user_tool_permissions_user
  ON user_tool_permissions (user_id);
`,
  },
  {
    version: 3,
    name: "add_cost_and_capacity_metrics_to_tool_usage_logs",
    sql: `
ALTER TABLE tool_usage_logs
  ADD COLUMN request_bytes INT NOT NULL DEFAULT 0,
  ADD COLUMN response_bytes INT NOT NULL DEFAULT 0,
  ADD COLUMN input_tokens INT NOT NULL DEFAULT 0,
  ADD COLUMN output_tokens INT NOT NULL DEFAULT 0,
  ADD COLUMN credits_used NUMERIC(10, 4) NOT NULL DEFAULT 0.0000,
  ADD COLUMN arguments JSONB;
`,
  },
  {
    version: 4,
    name: "tool_semantic_search_and_embeddings",
    sql: `
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_search CASCADE;

CREATE TABLE tool_embeddings (
  id VARCHAR(64) PRIMARY KEY,
  tool_name VARCHAR(150) UNIQUE NOT NULL,
  upstream_prefix VARCHAR(50) NOT NULL,
  title VARCHAR(150) NOT NULL,
  description TEXT NOT NULL,
  input_schema JSONB,
  embedding VECTOR(1536),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_tool_embeddings_hnsw
  ON tool_embeddings USING hnsw (embedding vector_cosine_ops);

CREATE INDEX idx_tool_embeddings_bm25
  ON tool_embeddings USING bm25 (id, tool_name, title, description)
  WITH (key_field='id');
`,
  },
  {
    version: 5,
    name: "add_r2_audit_archive_tracking",
    sql: `
ALTER TABLE tool_usage_logs
  ADD COLUMN r2_archived_at TIMESTAMPTZ,
  ADD COLUMN r2_archive_key VARCHAR(255);

CREATE INDEX idx_tool_usage_logs_r2_pending
  ON tool_usage_logs (id)
  WHERE r2_archived_at IS NULL;
`,
  },
  {
    version: 6,
    name: "add_request_id_tracing_to_tool_usage_logs",
    sql: `
ALTER TABLE tool_usage_logs
  ADD COLUMN request_id VARCHAR(128);

CREATE INDEX idx_tool_usage_logs_request_id
  ON tool_usage_logs (request_id)
  WHERE request_id IS NOT NULL;
`,
  },
  {
    version: 7,
    name: "add_security_violation_status_to_tool_usage_logs",
    sql: `
ALTER TABLE tool_usage_logs
  DROP CONSTRAINT IF EXISTS tool_usage_logs_status_check;

ALTER TABLE tool_usage_logs
  ADD CONSTRAINT tool_usage_logs_status_check
  CHECK (status IN ('SUCCESS', 'FORBIDDEN', 'ERROR', 'SECURITY_VIOLATION'));
`,
  },
  {
    version: 8,
    name: "retire_legacy_sse_custom_upstreams",
    sql: `
UPDATE user_mcp_upstreams
   SET is_enabled = FALSE,
       transport = 'streamable-http',
       description = CASE
         WHEN description IS NULL OR description = '' THEN '[Disabled legacy SSE upstream]'
         ELSE '[Disabled legacy SSE upstream] ' || description
       END,
       updated_at = NOW()
 WHERE transport = 'sse';

ALTER TABLE user_mcp_upstreams
  DROP CONSTRAINT IF EXISTS user_mcp_upstreams_transport_check;

ALTER TABLE user_mcp_upstreams
  ADD CONSTRAINT user_mcp_upstreams_transport_check
  CHECK (transport = 'streamable-http');
`,
  },
  {
    version: 9,
    name: "add_tenant_user_lifecycle_identity",
    sql: `
ALTER TABLE users
  ADD COLUMN tenant_id VARCHAR(100) NOT NULL DEFAULT 'ten_9664c024babc4110',
  ADD COLUMN lifecycle_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
    CHECK (lifecycle_status IN ('ACTIVE', 'BLOCKED', 'WITHDRAWN')),
  ADD COLUMN user_version BIGINT NOT NULL DEFAULT 1;

DROP INDEX idx_users_external_identity;

CREATE UNIQUE INDEX idx_users_tenant_external_identity
  ON users (tenant_id, external_provider, external_subject_id)
  WHERE external_provider IS NOT NULL AND external_subject_id IS NOT NULL;
`,
  },
  {
    version: 10,
    name: "add_iam_user_lifecycle_inbox",
    sql: `
CREATE TABLE iam_user_lifecycle_states (
  tenant_id VARCHAR(100) NOT NULL,
  subject_id VARCHAR(255) NOT NULL,
  lifecycle_status VARCHAR(20) NOT NULL
    CHECK (lifecycle_status IN ('ACTIVE', 'BLOCKED', 'WITHDRAWN')),
  user_version BIGINT NOT NULL,
  last_event_id VARCHAR(100) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, subject_id)
);

CREATE TABLE iam_user_lifecycle_events (
  event_id VARCHAR(100) PRIMARY KEY,
  tenant_id VARCHAR(100) NOT NULL,
  subject_id VARCHAR(255) NOT NULL,
  user_version BIGINT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`,
  },
  {
    version: 11,
    name: "add_iam_lifecycle_consumer_health",
    sql: `
CREATE TABLE iam_user_lifecycle_health (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  last_seen_at TIMESTAMPTZ NOT NULL
);
INSERT INTO iam_user_lifecycle_health(singleton, last_seen_at) VALUES (TRUE, NOW())
ON CONFLICT (singleton) DO NOTHING;
`,
  },
  {
    version: 12,
    name: "add_iam_user_service_access_inbox",
    sql: `
CREATE TABLE iam_user_service_access_states (
  tenant_id VARCHAR(100) NOT NULL,
  subject_id VARCHAR(255) NOT NULL,
  client_id VARCHAR(100) NOT NULL,
  service_access_status VARCHAR(20) NOT NULL
    CHECK (service_access_status IN ('ACTIVE', 'DISABLED', 'WITHDRAWN')),
  access_version BIGINT NOT NULL,
  last_event_id VARCHAR(100) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, subject_id, client_id)
);

CREATE TABLE iam_user_service_access_events (
  event_id VARCHAR(100) PRIMARY KEY,
  tenant_id VARCHAR(100) NOT NULL,
  subject_id VARCHAR(255) NOT NULL,
  client_id VARCHAR(100) NOT NULL,
  access_version BIGINT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE iam_user_service_access_health (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  last_seen_at TIMESTAMPTZ NOT NULL
);
INSERT INTO iam_user_service_access_health(singleton, last_seen_at) VALUES (TRUE, NOW())
ON CONFLICT (singleton) DO NOTHING;
`,
  },
  {
    version: 13,
    name: "daemon_management_reports",
    sql: `
CREATE TABLE daemon_management_nonces (key CHAR(64) PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL);
CREATE INDEX daemon_management_nonces_expiry ON daemon_management_nonces(expires_at);
CREATE TABLE daemon_management_proofs (key CHAR(64) PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL);
CREATE INDEX daemon_management_proofs_expiry ON daemon_management_proofs(expires_at);
CREATE TABLE daemon_management_heads (
  key CHAR(64) PRIMARY KEY, issuer TEXT NOT NULL, tenant TEXT NOT NULL, subject TEXT NOT NULL,
  sequence BIGINT NOT NULL CHECK (sequence >= 0), identity JSONB, report JSONB, receipt JSONB
);
CREATE INDEX daemon_management_owner ON daemon_management_heads(issuer, tenant, subject);
CREATE TABLE daemon_management_reports (
  device_key CHAR(64) NOT NULL REFERENCES daemon_management_heads(key),
  report_id VARCHAR(255) NOT NULL, sequence BIGINT NOT NULL CHECK (sequence > 0),
  payload_hash CHAR(64) NOT NULL, receipt JSONB NOT NULL,
  PRIMARY KEY (device_key, report_id), UNIQUE (device_key, sequence)
);
`,
  },
  {
    version: 14,
    name: "daemon_management_jobs",
    sql: `
CREATE TABLE daemon_management_jobs (
  issuer TEXT NOT NULL, tenant TEXT NOT NULL, organization TEXT NOT NULL,
  request_id VARCHAR(128) NOT NULL, request_hash CHAR(64) NOT NULL,
  job_id UUID NOT NULL UNIQUE, device_id VARCHAR(128) NOT NULL, kid VARCHAR(128) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL, record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (issuer,tenant,organization,request_id)
);
CREATE INDEX daemon_management_jobs_pending ON daemon_management_jobs(issuer,tenant,organization,device_id,kid,expires_at);
`,
  },
  {
    version: 15,
    name: "daemon_management_job_results",
    sql: `
CREATE TABLE daemon_management_job_results (
  job_id UUID PRIMARY KEY REFERENCES daemon_management_jobs(job_id),
  device_key CHAR(64) NOT NULL REFERENCES daemon_management_heads(key),
  report_id VARCHAR(255) NOT NULL, sequence BIGINT NOT NULL CHECK (sequence > 0),
  result JSONB NOT NULL, observed_at TIMESTAMPTZ NOT NULL, received_at TIMESTAMPTZ NOT NULL,
  FOREIGN KEY (device_key, report_id) REFERENCES daemon_management_reports(device_key, report_id)
);
CREATE INDEX daemon_management_job_results_device ON daemon_management_job_results(device_key);
`,
  },
  {
    version: 16,
    name: "enterprise_tool_decisions",
    sql: `
-- Trusted policy context is never inferred from client-supplied tool arguments.
ALTER TABLE tool_usage_logs ADD COLUMN enterprise_context JSONB;
CREATE INDEX idx_usage_enterprise_events
  ON tool_usage_logs ((enterprise_context->>'organization'), created_at DESC, id DESC)
  WHERE enterprise_context IS NOT NULL;
`,
  },
  {
    version: 17,
    name: "mcp_catalog_publications",
    sql: `
CREATE TABLE mcp_catalog_publications (
  tenant_id VARCHAR(100) NOT NULL,
  source_id TEXT NOT NULL,
  personal BOOLEAN NOT NULL,
  custom_id VARCHAR(64) REFERENCES user_mcp_upstreams(id) ON DELETE CASCADE,
  signature CHAR(64) NOT NULL,
  revision UUID NOT NULL,
  selections JSONB NOT NULL CHECK (jsonb_typeof(selections) = 'array'
    AND jsonb_array_length(selections) <= 256 AND octet_length(selections::text) <= 65536),
  updated_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, personal, source_id),
  CHECK ((personal AND custom_id IS NOT NULL AND custom_id = source_id)
      OR (NOT personal AND custom_id IS NULL))
);
CREATE INDEX mcp_catalog_custom ON mcp_catalog_publications(custom_id) WHERE personal;
`,
  },
  {
    version: 18,
    name: "mcp_elicitation_policies",
    sql: `
ALTER TABLE tool_usage_logs ADD COLUMN elicitation_context JSONB;
CREATE TABLE mcp_elicitation_policies (
  tenant_id VARCHAR(100) NOT NULL,
  personal BOOLEAN NOT NULL,
  source_id TEXT NOT NULL,
  custom_id VARCHAR(64) REFERENCES user_mcp_upstreams(id) ON DELETE CASCADE,
  signature CHAR(64) NOT NULL,
  revision UUID NOT NULL,
  form BOOLEAN NOT NULL DEFAULT FALSE,
  domains TEXT[] NOT NULL DEFAULT '{}' CHECK (cardinality(domains) <= 16 AND octet_length(domains::text) <= 4608),
  updated_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, personal, source_id),
  CHECK ((personal AND custom_id IS NOT NULL AND custom_id = source_id) OR (NOT personal AND custom_id IS NULL))
);
CREATE INDEX mcp_elicitation_custom ON mcp_elicitation_policies(custom_id) WHERE personal;
`,
  },
  {
    version: 19,
    name: "mcp_tasks",
    sql: `
ALTER TABLE mcp_elicitation_policies ADD COLUMN tasks BOOLEAN;
CREATE TABLE mcp_tasks (
  id UUID PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL,
  owner_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL, prefix TEXT NOT NULL, tool TEXT NOT NULL,
  signature CHAR(64) NOT NULL, modes JSONB NOT NULL,
  remote JSONB, status TEXT NOT NULL DEFAULT 'creating'
    CHECK (status IN ('creating','working','input_required','completed','failed','cancelled')),
  progress SMALLINT CHECK (progress BETWEEN 0 AND 100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  checked_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  lease UUID, lease_until TIMESTAMPTZ,
  CHECK ((remote IS NULL) = (status = 'creating')),
  CHECK (octet_length(tool) <= 1024 AND octet_length(source_id) <= 512 AND octet_length(prefix) <= 512)
);
CREATE INDEX mcp_tasks_owner ON mcp_tasks(tenant_id,owner_id,created_at DESC);
CREATE INDEX mcp_tasks_expiry ON mcp_tasks(expires_at);
CREATE INDEX mcp_tasks_active ON mcp_tasks(tenant_id,source_id,owner_id)
  WHERE status IN ('creating','working','input_required');
`,
  },
  {
    version: 20,
    name: "gateway_menu_and_client_access",
    sql: `
-- A missing scope keeps pre-migration grants. An empty, configured scope denies all.
CREATE TABLE gateway_access_policies (
  tenant_id VARCHAR(100) NOT NULL, scope TEXT NOT NULL, revision UUID NOT NULL,
  document JSONB NOT NULL CHECK (octet_length(document::text) <= 1048576),
  updated_by VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, scope)
);
CREATE TABLE gateway_access_changes (
  id BIGSERIAL PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, scope TEXT NOT NULL,
  actor_id VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL,
  description TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX gateway_access_changes_scope ON gateway_access_changes(tenant_id,scope,id DESC);
CREATE TABLE gateway_client_observations (
  tenant_id VARCHAR(100) NOT NULL, scope TEXT NOT NULL, client_id VARCHAR(256) NOT NULL,
  last_seen TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, scope, client_id)
);
CREATE TABLE gateway_execution_approvals (
  id UUID PRIMARY KEY, tenant_id VARCHAR(100) NOT NULL, scope TEXT NOT NULL,
  revision UUID NOT NULL, user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id VARCHAR(256) NOT NULL, tool TEXT NOT NULL,
  fingerprint CHAR(64) NOT NULL, state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','approved','rejected','consumed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp() + INTERVAL '5 minutes'
);
CREATE UNIQUE INDEX gateway_execution_pending ON gateway_execution_approvals
  (tenant_id,user_id,fingerprint) WHERE state IN ('pending','approved','rejected');
CREATE INDEX gateway_execution_expiry ON gateway_execution_approvals(expires_at);
ALTER TABLE tool_usage_logs ADD COLUMN oauth_client_id VARCHAR(256), ALTER COLUMN tool_name TYPE TEXT;
ALTER TABLE mcp_tasks ADD COLUMN oauth_client_id VARCHAR(256);
`,
  },
  {
    version: 21,
    name: "gateway_first_client_setup",
    sql: `
-- Drafts are private to their author, even when preparing an organization policy.
-- The MCP request path only reads gateway_access_policies.
CREATE TABLE gateway_client_setups (
  tenant_id VARCHAR(100) NOT NULL, scope TEXT NOT NULL,
  owner_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision UUID NOT NULL,
  document JSONB NOT NULL CHECK (octet_length(document::text) <= 1048576
    AND jsonb_array_length(document) BETWEEN 1 AND 64),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, scope, owner_id)
);
`,
  },
];
