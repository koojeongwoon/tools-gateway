import type { ConnectionFactory } from "../application/requestToolRegistryBuilder.js";
import { DiscoveryCache, DiscoverySession, fingerprint } from "./discoveryCache.js";
import { RemoteMcpConnection } from "./remoteMcpConnection.js";
import { ResilientUpstreamConnection } from "./resilientUpstreamConnection.js";

export function requestConnections(cache: DiscoveryCache): ConnectionFactory {
  return async (config, headers, scope) => {
    // IAM grants are checked on every request. A newly minted delegated JWT
    // need not be byte-identical for the same subject token and IAM target.
    const partition = fingerprint([
      scope.principal.userId, scope.principal.apiKeyId, scope.principal.systemRole,
      scope.principal.scopes.toSorted(), scope.principal.toolPatterns.toSorted(),
      scope.revision, scope.subjectToken, config.id, config.endpoint, config.toolPrefix, config.auth,
      config.auth.mode === "provider-credential" ? [scope.updatedAt, headers] : undefined,
    ]);
    // Refresh only the requested lists. The SDK can still reuse the independently
    // expiring protocol verdict during a subscription poll.
    const session = new DiscoverySession(cache, partition);
    const remote = await RemoteMcpConnection.connect(config, headers, session, scope.signal);
    return new ResilientUpstreamConnection(remote, { failureThreshold: 3, resetTimeoutMs: 15000 });
  };
}
