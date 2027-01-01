import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { FastifyInstance } from "fastify";

export const CONSOLE_HTML = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Tools Gateway</title>
  <link rel="stylesheet" href="/console/main.css">
  <link rel="stylesheet" href="/console/gateway.css">
  <script type="module" src="/console/main.js"></script>
</head>
<body><section id="gateway" aria-label="Tools Gateway"><noscript>Tools Gateway를 사용하려면 JavaScript를 켜세요.</noscript></section></body>
</html>`;

// Only the public build outputs are served. No user data or environment
// configuration is included in the bundle, all reads use the authenticated API.
export function registerConsoleAssets(app: FastifyInstance) {
  for (const [asset, type] of [
    ["main.js", "text/javascript"],
    ["main.css", "text/css"],
    ["gateway.css", "text/css"],
  ] as const) {
    const file = resolve("dist/console", asset);
    app.get("/console/" + asset, async (_req, reply) => {
      return reply
        .header("cache-control", "no-cache")
        .type(type + "; charset=utf-8")
        .send(await readFile(file));
    });
  }
}
