import { menus, roles, type Menu, type Role } from "./gatewayPermissions.js";

export interface ConsoleSelection {
  client?: string | undefined;
  server?: string | undefined;
  role?: Role;
}

export interface ConsoleRoute extends ConsoleSelection {
  menu: Menu;
}

export const menuPath = (menu: Menu) => "/" + menu;
export const pathMenu = (path: string) => menus.find((menu) => menuPath(menu) === path);

// Only navigation state belongs in a link. Never accept an OAuth ID, credentials,
// arbitrary redirect URLs, search text or edited policy values as a destination.
const serverId = /^[a-zA-Z0-9_-]{1,256}$/;
const profileId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function consolePath({ menu, server, client, role }: ConsoleRoute): string {
  const params = new URLSearchParams();
  if (menu === "tools" && client && profileId.test(client)) params.set("client", client);
  if ((menu === "catalog" || menu === "tools") && server && serverId.test(server)) params.set("server", server);
  if (menu === "roles" && role && roles.includes(role)) params.set("role", role);
  return menuPath(menu) + (params.size ? "?" + params : "");
}

export function consoleRoute(path: string, hash = ""): ConsoleRoute | undefined {
  const [pathname = "", query] = path.split("?", 2);
  // Old bookmarks used /#servers for a menu and /catalog#servers for a server ID.
  const menu = pathname === "/" ? menus.find((m) => hash === "#" + m) : pathMenu(pathname);
  if (!menu) return;
  const params = new URLSearchParams(query);
  const server = params.get("server") ?? (pathname === "/catalog" ? hash.slice(1) : "");
  const client = params.get("client");
  const role = roles.find((r) => r === params.get("role"));
  return {
    menu,
    ...(menu === "tools" && client && profileId.test(client) && { client }),
    ...((menu === "tools" || menu === "catalog") && serverId.test(server) && { server }),
    ...(menu === "roles" && role && { role }),
  };
}

// Rebuild a local path from known values at both ends of SSO.
export function consoleReturn(value: unknown): string {
  const route = typeof value === "string" && value.length <= 1024 && consoleRoute(value);
  return route ? consolePath(route) : "/";
}

export function loginUrl(path: string) {
  const next = consoleReturn(path);
  return "/api/v1/auth/login" + (next === "/" ? "" : "?next=" + encodeURIComponent(next));
}
