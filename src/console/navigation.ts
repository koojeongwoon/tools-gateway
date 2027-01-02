import { useEffect, useRef, useState } from "react";
import { consolePath, consoleRoute, type ConsoleRoute } from "../domain/consoleRoutes";
import type { Menu } from "../domain/gatewayPermissions";

const read = (home?: Menu) =>
  consoleRoute(location.pathname + location.search, location.hash) ?? (home ? { menu: home } : undefined);

// Menu changes create history entries. Selection inside an editor replaces only
// the current entry so switching clients/servers never discards a draft.
export function useNavigation(home: Menu | undefined, blocked: boolean, onPage: () => void) {
  const [route, set] = useState<ConsoleRoute | undefined>(() => read(home));
  const previous = useRef<Partial<Record<Menu, ConsoleRoute>>>({});
  const index = useRef<number>(history.state?.gatewayIndex ?? 0);
  const [traversal, setTraversal] = useState<number>();
  const accepted = useRef(false);
  const path = route ? consolePath(route) : "/";

  useEffect(() => {
    if (route) previous.current[route.menu] = route;
  }, [route]);

  function destination(menu: Menu): ConsoleRoute {
    if (menu === route?.menu) return route;
    return previous.current[menu] ?? { menu };
  }

  useEffect(() => {
    // Canonicalize /, old hash bookmarks and one-time OAuth result parameters
    // without leaving an extra Back step in the browser.
    history.replaceState({ gatewayIndex: index.current }, "", path);
  }, [path]);

  useEffect(() => {
    function back(event: PopStateEvent) {
      const target = read(home);
      if (!target) return;
      const next = event.state?.gatewayIndex;
      const delta = typeof next === "number" ? next - index.current : 0;
      if (!delta && consolePath(target) === path) return;
      if (blocked && !accepted.current) {
        // Move back to our entry while the user decides. pushState here would
        // erase the Forward stack or leave duplicate entries after cancelling.
        if (delta) {
          history.go(-delta);
          setTraversal(delta);
        } else {
          history.replaceState({ gatewayIndex: index.current }, "", path);
        }
        return;
      }
      accepted.current = false;
      index.current += delta;
      set(target);
      onPage();
    }
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, [home, blocked, path, onPage]);

  function open(target: ConsoleRoute, replace = false) {
    if (!replace) {
      history.pushState({ gatewayIndex: ++index.current }, "", consolePath(target));
      onPage();
    }
    set(target);
  }

  function decide(discard: boolean) {
    if (discard && traversal) {
      accepted.current = true;
      history.go(traversal);
    }
    setTraversal(undefined);
  }

  return { route, destination, open, traversal, decide };
}
