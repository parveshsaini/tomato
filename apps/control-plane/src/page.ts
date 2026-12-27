import { readFile } from "node:fs/promises";
import type { FastifyPluginCallback } from "fastify";

const files = {
  "/": ["index.html", "text/html"],
  "/page/app.css": ["app.css", "text/css"],
  "/page/icon.svg": ["icon.svg", "image/svg+xml"],
  ...Object.fromEntries(
    [
      "ab-tests",
      "app",
      "assistant",
      "charts",
      "dashboard",
      "evals",
      "html",
      "prompts",
      "teams",
      "traces",
    ].map((name) => [`/page/${name}.js`, [`${name}.js`, "text/javascript"]]),
  ),
} as Record<string, [string, string]>;

/** The screens for people. They get all they show from the same API as everyone else. */
export const page: FastifyPluginCallback = (app, _options, done) => {
  for (const [path, [file, type]] of Object.entries(files)) {
    app.get(path, async (_request, reply) => {
      reply
        .type(`${type}; charset=utf-8`)
        // Asks each time, so nobody keeps last week's screens after a release.
        .header("cache-control", "no-cache")
        .header("content-security-policy", "default-src 'self'; frame-ancestors 'none'");
      return readFile(`${import.meta.dirname}/../page/${file}`);
    });
  }
  done();
};
