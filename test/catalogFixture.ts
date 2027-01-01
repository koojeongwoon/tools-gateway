import type { CatalogState, PublicationStore } from "../src/application/catalogManagement.js";
import { CatalogError, type CatalogServer, type Selection } from "../src/domain/catalogPublication.js";

export function memoryPublications(): CatalogState & PublicationStore {
  let revision = 0;
  return {
    admin: true, custom: [], sharedPolicies: new Map(), personalPolicies: new Map(),
    async load() { return this; },
    async replace(_user: string, server: CatalogServer, previous: string | undefined, selections: Selection[]) {
      const policies = server.personal ? this.personalPolicies : this.sharedPolicies;
      if (policies.get(server.upstream.id)?.revision !== previous) throw new CatalogError(409, "version_conflict");
      const next = { revision: String(++revision), signature: server.signature, selections };
      policies.set(server.upstream.id, next);
      return next;
    },
  };
}
