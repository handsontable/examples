// What a Remix build needs before it can be served as static files under
// `/d/:id/` and `/embed/:id/`: a document, which Remix writes only for projects
// that set `ssr: false`, and refs that resolve under a path prefix.

/** Stands for the demo's own root in stored text. Shaped like a URL scheme,
 *  so the root-path rewriters in share.ts leave refs that carry it alone. */
const DEMO_ROOT = "demo-root:/";

/** Written next to the project's `package.json`, so its imports resolve from there. */
export const REMIX_INDEX_SCRIPT_PATH = ".demo-remix-index.mjs";

export const REMIX_INDEX_COMMAND = `NODE_ENV=production node ${REMIX_INDEX_SCRIPT_PATH}`;

/**
 * Renders `build/client/index.html` from the server bundle, the way Remix does for
 * `ssr: false`. A project with a `loader` is rendered normally instead: SPA mode
 * would leave the page asking a server that does not exist for its data.
 */
export const REMIX_INDEX_SCRIPT = `import { existsSync, readFileSync, writeFileSync } from "node:fs";

const INDEX = "build/client/index.html";
const fail = (message) => {
  console.error("Error: could not render the Remix page: " + message);
  process.exit(1);
};

if (!existsSync(INDEX)) {
  setTimeout(() => fail("no answer within 30 seconds"), 30_000);
  try {
    const build = await import("./build/server/index.js");
    const { createRequestHandler } = await import("@remix-run/node");
    const hasLoader = Object.values(build.routes).some((route) => route.module.loader);
    let cause;
    const handleError = (error) => { cause ??= error; };
    const handler = createRequestHandler({
      ...build,
      isSpaMode: !hasLoader,
      // It asks the server for routes as they are linked.
      future: { ...build.future, v3_lazyRouteDiscovery: false },
      entry: { ...build.entry, module: { ...build.entry.module, handleError } },
    }, "production");
    const response = await handler(new Request("http://localhost" + build.basename));
    const html = await response.text();
    if (response.status !== 200) fail(cause?.message ?? "status " + response.status);
    writeFileSync(INDEX, html);
  } catch (error) {
    fail(error?.message ?? String(error));
  }
}
const manifest = /"([^"]*\\/manifest-[^"]*\\.js)"/.exec(readFileSync(INDEX, "utf8"))?.[1];
if (manifest && !existsSync("build/client" + manifest)) {
  fail("its files are not at the site root; remove the Vite base option");
}
process.exit(0);
`;

const REWRITTEN = /\.(?:html|js|mjs|css)$/;

/** Vite's preload helper joins the base and a dependency at runtime. */
const PRELOAD_BASE = /(["'`]modulepreload["'`][\s\S]{0,80}?\breturn\s*["'`])\/(?=["'`]\s*\+)/g;

/**
 * Mark the root-absolute refs of one built document, script or stylesheet with
 * `DEMO_ROOT`; `resolveDemoRoot` turns them into real paths per request, because one
 * artifact is copied between demo ids and served under two prefixes. Text replaces
 * text, so a ref inside JSON, an object key or a CSS string stays valid code.
 */
export function markDemoRoot(rel: string, contents: string, rels: string[]): string {
  if (!REWRITTEN.test(rel)) return contents;
  const paths = rels.map((file) => file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  // Only files the build emitted; any other path is the author's.
  const refs = new RegExp(`(?<=["'\`(=])/(?=(?:${paths})(?:["'\`)?#\\\\\\s>]|$))`, "g");
  return contents
    .replace(refs, DEMO_ROOT)
    .replace(PRELOAD_BASE, `$1${DEMO_ROOT}`)
    .replace(/(window\.__remixContext\s*=\s*\{"basename":)"[^"]*"/, `$1"${DEMO_ROOT}"`);
}

/** Does serving this file need `resolveDemoRoot`? */
export function hasDemoRoot(framework: string, rel: string): boolean {
  return framework === "remix" && REWRITTEN.test(rel);
}

/** Point stored text at the demo it is being served as. `base` ends with a slash. */
export function resolveDemoRoot(text: string, base: string): string {
  return text.replaceAll(DEMO_ROOT, base);
}
