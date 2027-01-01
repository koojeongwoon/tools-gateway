import type { ClientPolicy } from "../domain/clientPolicy.js";

export interface AuthenticatedPrincipal {
  userId: string;
  /** Only the verified IAM access token supplies this value. */
  oauthClientId?: string | undefined;
  clientPolicy?: ClientPolicy | undefined;
  apiKeyId?: string | undefined;
  systemRole: string;
  scopes: string[];
  toolPatterns: string[];
}

export class ScopeGuard {
  constructor(private readonly principal: AuthenticatedPrincipal) {}

  allows(toolName: string): boolean {
    return this.principal.toolPatterns.some((pattern) => matchesToolPattern(pattern, toolName)) &&
      this.principal.scopes.some((scope) =>
        scope.startsWith("tool:") && matchesToolPattern(scope.slice(5), toolName),
      );
  }
}

export { matchesToolPattern };
import { matchesToolPattern } from "../domain/toolPattern.js";
