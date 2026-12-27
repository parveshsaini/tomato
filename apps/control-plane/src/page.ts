import { readFile } from "node:fs/promises";
import type { FastifyPluginCallback } from "fastify";
import { openapi } from "./openapi.ts";

const ours = (file: string) => new URL(`../page/${file}`, import.meta.url);
const swagger = (file: string) => new URL(import.meta.resolve(`swagger-ui-dist/${file}`));

const files = {
  "/": [ours("index.html"), "text/html"],
  "/playground": [ours("playground.html"), "text/html"],
  "/playground/swagger-ui.css": [swagger("swagger-ui.css"), "text/css"],
  "/playground/swagger-ui.js": [swagger("swagger-ui-bundle.js"), "text/javascript"],
  "/page/app.css": [ours("app.css"), "text/css"],
  "/page/shell.css": [ours("shell.css"), "text/css"],
  "/page/playground.css": [ours("playground.css"), "text/css"],
  "/page/geist.woff2": [ours("geist.woff2"), "font/woff2"],
  "/page/icon.svg": [ours("icon.svg"), "image/svg+xml"],
  "/page/banner.png": [ours("banner.png"), "image/png"],
  ...Object.fromEntries(
    [
      "ab-tests",
      "app",
      "assistant",
      "charts",
      "dashboard",
      "evals",
      "home",
      "html",
      "icons",
      "playground",
      "prompts",
      "shell",
      "teams",
      "theme",
      "traces",
    ].map((name) => [`/page/${name}.js`, [ours(`${name}.js`), "text/javascript"]]),
  ),
} as Record<string, [URL, string]>;

// Swagger UI has its icons in its styles.
const rules = "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'";

/** The screens for people. They get all they show from the same API as everyone else. */
export const page: FastifyPluginCallback = (app, _options, done) => {
  for (const [path, [file, type]] of Object.entries(files)) {
    app.get(path, async (_request, reply) => {
      reply
        .type(`${type}; charset=utf-8`)
        // Asks each time, so nobody keeps last week's screens after a release.
        .header("cache-control", "no-cache")
        .header("content-security-policy", rules);
      return readFile(file);
    });
  }
  app.get("/openapi.json", () => openapi);
  done();
};
