import { z } from "zod";
import type { AuthenticatedPrincipal } from "../auth/scopeGuard.js";
import type { Mode } from "./gatewayPermissions.js";

export const oauthClientId = z.string().regex(/^[\x21-\x7e]{1,256}$/);
export const clientName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\p{C}]+$/u);
export const toolName = z
  .string()
  .min(3)
  .max(512)
  .regex(/^[^\p{C}\s]+$/u);
export const clientProfile = z
  .object({
    id: z.uuid(),
    name: clientName,
    clientId: oauthClientId,
    rules: z
      .array(
        z
          .object({
            tool: toolName,
            signature: z.string().length(64),
            mode: z.enum(["ask", "allow"]),
          })
          .strict(),
      )
      .max(2048),
  })
  .strict();
export const clientProfiles = z.array(clientProfile).max(64);
export type Profile = z.infer<typeof clientProfile>;
export type Rule = Profile["rules"][number];
export interface ClientPolicy {
  scope: string;
  revision: string;
  rules: ReadonlyMap<string, Rule>;
}

export const clientScope = (userId: string, organization?: string) =>
  organization ? "organization:" + organization : "user:" + userId;

// Only the absence of a policy document preserves the existing Gateway grants.
// Unknown, missing and deleted client IDs all have an empty allowlist after enrollment.
export function executionMode(principal: AuthenticatedPrincipal, name: string): Mode {
  if (!principal.clientPolicy) return "allow";
  return principal.clientPolicy.rules.get(name)?.mode ?? "deny";
}

export class AccessError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super(reason);
  }
}
