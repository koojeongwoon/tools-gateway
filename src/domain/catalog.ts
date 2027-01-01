import type { UpstreamConfig } from "../config/upstreamConfig.js";
import type { ToolAccessPolicy } from "./toolAccessPolicy.js";

export interface Binding {
  id: string;
  prefix: string;
  grant: string;
  target: string;
  exposed: string;
  /** The target is a digest. Resolve it against the caller's current upstream listing. */
  discovered?: true;
}

export interface Catalog {
  prompts: Binding[];
  resources: Binding[];
}

/** Explicit YAML bindings remain the default until the first management save. */
export function visibleCatalog(
  upstreams: readonly UpstreamConfig[], policy: Pick<ToolAccessPolicy, "allows">, delimiter: string,
): Catalog {
  const result: Catalog = { prompts: [], resources: [] };
  for (const { id, toolPrefix: prefix, enabled, catalog } of upstreams) {
    if (!enabled || !catalog) continue;
    for (const name of catalog.prompts) {
      const grant = prefix + ".prompt." + name;
      if (policy.allows(grant)) result.prompts.push({ id, prefix, grant, target: name, exposed: prefix + delimiter + name });
    }
    for (const { name, uri } of catalog.resources) {
      const grant = prefix + ".resource." + name;
      if (policy.allows(grant)) result.resources.push({ id, prefix, grant, target: uri, exposed: "gateway://" + prefix + "/" + name });
    }
  }
  return result;
}
