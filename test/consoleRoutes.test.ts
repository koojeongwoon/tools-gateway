import { describe, expect, it } from "vitest";
import { consolePath, consoleReturn, consoleRoute, loginUrl } from "../src/domain/consoleRoutes.js";
import { menus } from "../src/domain/gatewayPermissions.js";

describe("console navigation", () => {
  it("maps each menu and its old bookmark to the same canonical path", () => {
    for (const menu of menus) {
      expect(consolePath({ menu })).toBe("/" + menu);
      expect(consoleRoute("/" + menu)).toEqual({ menu });
      expect(consoleRoute("/", "#" + menu)).toEqual({ menu });
    }
    expect(consoleRoute("/")).toBeUndefined();
    expect(consoleRoute("/", "#unknown")).toBeUndefined();
    expect(consoleRoute("/servers", "#roles")).toEqual({ menu: "servers" });
    expect(consoleRoute("/catalog", "#servers")).toEqual({ menu: "catalog", server: "servers" });
    expect(consoleRoute("/catalog?server=context7", "#tools")).toEqual({
      menu: "catalog",
      server: "context7",
    });
  });

  it("keeps only relevant selections and omits OAuth client IDs and one-time results", () => {
    const client = "650f5dba-9baa-4ffc-8945-e53c54b6b05d";
    const query = "?client=" + client + "&server=source_2&role=manager&mcp=failed&secret=private";
    expect(consoleReturn("/tools" + query)).toBe("/tools?client=" + client + "&server=source_2");
    expect(consoleReturn("/roles" + query)).toBe("/roles?role=manager");
    expect(consoleReturn("/catalog" + query)).toBe("/catalog?server=source_2");
    expect(consoleReturn("/servers" + query)).toBe("/servers");
    expect(consoleReturn("/tools?client=oauth-app&server=../other")).toBe("/tools");
    expect(consoleReturn("/roles?role=root")).toBe("/roles");
    expect(loginUrl("/catalog?server=wiki")).toBe("/api/v1/auth/login?next=%2Fcatalog%3Fserver%3Dwiki");
  });

  it("never turns a login target into a redirect outside known local menu paths", () => {
    for (const target of [
      undefined,
      ["/roles"],
      "/",
      "/#servers",
      "//example.com",
      "https://example.com",
      "/%2fexample.com",
      "/api/v1/auth/login",
      "/mcp",
      "/servers/../tools",
      "/constructor",
      "/roles\r\nLocation: x",
    ]) {
      expect(consoleReturn(target)).toBe("/");
    }
  });
});
