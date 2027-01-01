import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";

function asset(directory: string, name: string, type: string) {
  const file = resolve(directory, name);
  const legacy = "/console/" + name;
  // Take one snapshot at startup so each URL always serves the bytes it names.
  // Source-only tools can import the routes before the console has been built.
  const bytes = existsSync(file) ? readFileSync(file) : undefined;
  const version = bytes && createHash("sha256").update(bytes).digest("hex").slice(0, 20);
  const url = version ? "/console/" + version + "/" + name : legacy;
  return { bytes, legacy, url, type: type + "; charset=utf-8" };
}

export function consoleBundle(directory: string) {
  const main = asset(directory, "main.js", "text/javascript");
  const styles = asset(directory, "main.css", "text/css");
  const theme = asset(directory, "gateway.css", "text/css");
  const html = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Tools Gateway</title>
  <link rel="stylesheet" href="${styles.url}">
  <link rel="stylesheet" href="${theme.url}">
  <script type="module" src="${main.url}"></script>
</head>
<body><section id="gateway" aria-label="Tools Gateway"><noscript>Tools Gateway를 사용하려면 JavaScript를 켜세요.</noscript></section></body>
</html>`;

  function register(app: FastifyInstance) {
    // Register only the three public outputs. Never resolve a path from a request.
    for (const { bytes, legacy, url, type } of [main, styles, theme]) {
      if (bytes) {
        app.get(url, async (_req, reply) =>
          reply.header("cache-control", "public, max-age=31536000, immutable").type(type).send(bytes),
        );
      }
      // Keep old HTML usable during a rolling update. A CDN may cache a fixed
      // URL despite revalidation headers, so new pages only use versioned paths.
      app.get(legacy, async (_req, reply) => {
        reply.header("cache-control", "no-store");
        if (!bytes) return reply.code(503).send({ error: "console_unavailable" });
        return reply.type(type).send(bytes);
      });
    }
  }
  return { html, register };
}

export const { html: CONSOLE_HTML, register: registerConsoleAssets } = consoleBundle(resolve("dist/console"));
