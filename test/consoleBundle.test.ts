import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { consoleBundle } from "../src/ui/consoleHtml.js";

describe("console asset cache isolation", () => {
  it("changes asset paths with content even if a browser cached all fixed URLs before deployment", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gateway-console-"));
    const app = Fastify();
    const before = { "main.js": "old console", "main.css": "core", "gateway.css": "old theme" };
    const after = { ...before, "main.js": "new console", "gateway.css": "new theme" };
    const publish = async (files: typeof before) => {
      for (const [name, body] of Object.entries(files)) await writeFile(join(directory, name), body);
      return consoleBundle(directory);
    };
    const address = (name: string, bytes: string) =>
      "/console/" + createHash("sha256").update(bytes).digest("hex").slice(0, 20) + "/" + name;
    try {
      const old = await publish(before);
      const next = await publish(after);
      expect((await publish(after)).html).toBe(next.html);
      next.register(app);
      await writeFile(join(directory, "main.js"), "bytes from another build");
      await writeFile(join(directory, "secret.txt"), "private");
      for (const [name, body] of Object.entries(after)) {
        const url = address(name, body);
        expect(next.html).toContain('"' + url + '"');
        expect(next.html).not.toContain('"/console/' + name + '"');
        const response = await app.inject(url);
        expect(response.statusCode).toBe(200);
        expect(response.body).toBe(body);
        expect(response.headers["cache-control"]).toContain("immutable");
        expect(response.headers["content-type"]).toContain(name.endsWith(".css") ? "text/css" : "text/javascript");
        const legacy = await app.inject("/console/" + name);
        expect(legacy.body).toBe(body);
        expect(legacy.headers["cache-control"]).toBe("no-store");
      }
      expect(old.html).toContain(address("main.css", after["main.css"]));
      for (const name of ["main.js", "gateway.css"] as const) {
        const stale = address(name, before[name]);
        expect(old.html).toContain(stale);
        expect(next.html).not.toContain(stale);
        expect((await app.inject(stale)).statusCode).toBe(404);
      }
      expect((await app.inject("/console/secret.txt")).statusCode).toBe(404);
      expect((await app.inject(address("secret.txt", "private"))).statusCode).toBe(404);
    } finally {
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
