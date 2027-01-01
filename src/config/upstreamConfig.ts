import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { z } from "zod";

const alias = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const catalogSchema = z.object({
  prompts: z.array(alias).max(128).default([]),
  resources: z.array(z.object({
    name: alias,
    uri: z.string().url().max(2048),
  }).strict()).max(128).default([]),
}).strict();

const upstreamSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    toolPrefix: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    networkScope: z.enum(["cluster", "external"]),
    endpoint: z.string().url(),
    transport: z.literal("streamable-http"),
    enabled: z.boolean().default(true),
    catalog: catalogSchema.optional(),
    payloadContract: z.literal("agent-tools-cli-v1").optional(),
    timeoutMs: z.number().int().positive().default(30_000),
    auth: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("provider-credential") }),
      z.object({
        mode: z.literal("gateway-delegation"),
        audience: z.string().min(1),
        targetTenantId: z.string().min(1),
        targetOrganizationId: z.string().min(1).optional(),
      }),
    ]),
    headers: z
      .record(
        z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/),
        z.object({ env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/) }),
      )
      .default({}),
  })
  .superRefine(({ endpoint, networkScope, auth, headers, payloadContract }, ctx) => {
    if (payloadContract && (networkScope !== "cluster" || auth.mode !== "gateway-delegation" || auth.audience !== "agent-tools")) {
      ctx.addIssue({ code: "custom", path: ["payloadContract"], message: "agent-tools data contract requires a cluster IAM-delegated agent-tools service" });
    }
    if (auth.mode === "gateway-delegation" && Object.keys(headers).length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["headers"],
        message: "gateway-delegation upstreams must not use static credential headers",
      });
    }
    const url = new URL(endpoint);

    if (networkScope === "cluster") {
      if (!isClusterServiceHostname(url.hostname)) {
        ctx.addIssue({
          code: "custom",
          path: ["endpoint"],
          message:
            "cluster upstream endpoint must use a Kubernetes Service hostname ending in .svc or .svc.cluster.local",
        });
      }
      return;
    }

    if (url.protocol !== "https:") {
      ctx.addIssue({
        code: "custom",
        path: ["endpoint"],
        message: "external upstream endpoint must use https",
      });
    }
    if (isForbiddenExternalHostname(url.hostname)) {
      ctx.addIssue({
        code: "custom",
        path: ["endpoint"],
        message:
          "external upstream endpoint must not target localhost, link-local, private, or Kubernetes Service addresses",
      });
    }
  });

const toolPolicySchema = z.object({
  default: z.literal("deny"),
  allow: z.array(z.string().min(1)),
  deny: z.array(z.string().min(1)).default([]),
});

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const enterprisePolicySchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  externalInspection: z.literal("disabled"),
  organizations: z.array(z.object({
    id: identifier,
    userIds: z.array(identifier.max(64)).max(10000),
    upstreams: z.array(z.object({
      prefix: z.string().regex(/^[a-zA-Z0-9_-]+$/),
      tools: z.array(z.object({
        name: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
        requires: z.enum(["user", "registered-device"]),
      }).strict()).max(1000),
    }).strict()).min(1),
  }).strict()).min(1),
}).strict();

const gatewayConfigSchema = z
  .object({
    upstreams: z.array(upstreamSchema),
    toolPolicy: toolPolicySchema,
    enterprisePolicy: enterprisePolicySchema.optional(),
  }).strict()
  .superRefine(({ upstreams, enterprisePolicy }, ctx) => {
    const promptAliases = new Set<string>();
    for (const { toolPrefix, catalog, payloadContract } of upstreams) {
      if (!catalog) continue;
      const names = [...catalog.resources.map(resource => resource.name)];
      if (payloadContract || new Set(names).size !== names.length ||
          new Set(catalog.resources.map(resource => resource.uri)).size !== names.length ||
          [...catalog.prompts, ...names].some(name => toolPrefix.length + name.length + 10 > 100)) {
        ctx.addIssue({ code: "custom", message: "invalid catalog bindings" });
      }
      for (const prompt of catalog.prompts) {
        const flat = toolPrefix + "_" + prompt;
        if (promptAliases.has(flat)) ctx.addIssue({ code: "custom", message: "ambiguous prompt alias" });
        promptAliases.add(flat);
      }
    }
    if (enterprisePolicy) {
      const seen = new Set<string>();
      const unique = (key: string) => {
        if (seen.has(key)) ctx.addIssue({ code: "custom", message: "ambiguous enterprise policy binding" });
        seen.add(key);
      };
      for (const org of enterprisePolicy.organizations) {
        unique("org:" + org.id);
        for (const user of org.userIds) unique("user:" + user);
        for (const entry of org.upstreams) {
          unique("prefix:" + entry.prefix);
          const source = upstreams.find(u => u.toolPrefix === entry.prefix);
          if (!source?.enabled || source.payloadContract || source.catalog || source.auth.mode !== "gateway-delegation"
            || source.auth.targetOrganizationId !== org.id || source.networkScope !== "cluster"
            || entry.prefix === "gateway") {
            ctx.addIssue({ code: "custom", message: "enterprise upstream requires a dedicated organization delegation" });
          }
          for (const tool of entry.tools) {
            const name = entry.prefix + "." + tool.name;
            if (name.length > 100) ctx.addIssue({ code: "custom", message: "enterprise tool exceeds audit capacity" });
            unique("tool:" + name.replace(".", "_"));
          }
        }
      }
    }
    for (const field of ["id", "toolPrefix"] as const) {
      const seen = new Set<string>();
      for (const upstream of upstreams) {
        if (seen.has(upstream[field])) {
          ctx.addIssue({
            code: "custom",
            message: `duplicate upstream ${field}: ${upstream[field]}`,
          });
        }
        seen.add(upstream[field]);
      }
    }
  });

export type UpstreamConfig = z.infer<typeof upstreamSchema>;
export type GatewayConfig = z.infer<typeof gatewayConfigSchema>;

export async function loadGatewayConfig(path: string): Promise<GatewayConfig> {
  const source = await readFile(path, "utf8");
  return gatewayConfigSchema.parse(parse(source));
}

export function parseGatewayConfig(value: unknown): GatewayConfig {
  return gatewayConfigSchema.parse(value);
}

export function resolveUpstreamHeaders(
  upstream: UpstreamConfig,
  environment: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const resolved: Record<string, string> = {};

  for (const [headerName, source] of Object.entries(upstream.headers)) {
    const value = environment[source.env];
    if (!value?.trim()) {
      throw new Error(
        `upstream '${upstream.id}' requires non-empty environment variable '${source.env}' for header '${headerName}'`,
      );
    }
    resolved[headerName] = value;
  }

  return resolved;
}

function isClusterServiceHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  return normalized.endsWith(".svc") || normalized.endsWith(".svc.cluster.local");
}

function isForbiddenExternalHostname(hostname: string): boolean {
  const normalized = hostname
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[|\]$/g, "");
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    isClusterServiceHostname(normalized)
  ) {
    return true;
  }

  const octets = normalized.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) {
    return normalized === "::1" || normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd");
  }

  const [first, second] = octets as [number, number, number, number];
  return (
    first === 10 ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}
