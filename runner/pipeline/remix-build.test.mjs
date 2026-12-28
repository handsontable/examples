// A saved Remix demo: the builder renders the document Remix itself does not write,
// and the stored files resolve under `/d/:id/` and `/embed/:id/`.
//
// Run: node --experimental-strip-types --test pipeline/remix-build.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { register } from "node:module";

import { setSandboxFactory } from "./fixtures/cloudflare-sandbox-stub.mjs";
import { ctx, demoRow, makeEnv } from "./fixtures/worker-harness.mjs";

register("./fixtures/worker-hooks.mjs", import.meta.url);

const { default: worker } = await import("../workers/api/src/index.ts");
const { runBuild, BuildFailure, buildCacheKey } = await import("../workers/api/src/share.ts");
const { BUILD_CONFIG } = await import("../workers/api/src/frameworks.generated.ts");

const REMIX = { framework: "remix", ...BUILD_CONFIG.remix };

// Shortened copies of what `remix vite:build` (2.17.5, vite 6.4) emits for a starter
// with a lazy-loaded grid that imports CSS, an image and a font.
const BUILT = {
  "index.html": `<!DOCTYPE html><html lang="en"><head><link rel="stylesheet" href="/assets/_index-Dv.css"/></head><body>`
    + `<a href="https://handsontable.com/assets/root-Bg.js">x</a>`
    + `<link rel="modulepreload" href="/assets/manifest-53.js"/>`
    + `<script>window.__remixContext = {"basename":"/","isSpaMode":true,"state":{"loaderData":{"root":null}}};</script>`
    + `<script type="module" async="">import "/assets/manifest-53.js";\nimport * as route0 from "/assets/root-Bg.js";\n`
    + `window.__remixRouteModules = {"root":route0};\nimport("/assets/entry.client-8o.js");</script></body></html>`,
  "favicon.ico": "ico",
  "assets/manifest-53.js": `window.__remixManifest={"entry":{"module":"/assets/entry.client-8o.js","imports":[],"css":[]},`
    + `"routes":{"root":{"path":"","module":"/assets/root-Bg.js","css":["/assets/_index-Dv.css"]}},"url":"/assets/manifest-53.js"};`,
  "assets/root-Bg.js": `const c="modulepreload",M=function(r){return"/"+r},g={};const pic="/assets/p-BS.png",home="/",api="/orders/list",dots="/faviconXico";`,
  "assets/entry.client-8o.js": "export {};",
  "assets/_index-Dv.css": `@font-face{src:url(/assets/f-Df.woff2?#iefix)}.a{background:url("/assets/p-BS.png")}.b{background:url(/elsewhere.png)}`,
  "assets/p-BS.png": "png",
  "assets/f-Df.woff2": "font",
};

/** A build container holding `files` as the build output; records what was written and run. */
function sandbox(files, answer = () => ({})) {
  const log = [];
  setSandboxFactory(() => ({
    mkdir: async () => {},
    writeFile: async (path) => { log.push(`write ${path}`); },
    readFile: async (path) => files[path.slice(path.indexOf("/client/") + "/client/".length)] ?? files[path.slice("/app/dist/".length)],
    destroy: async () => {},
    async exec(cmd) {
      log.push(cmd);
      const stdout = cmd.includes("find . -type f") ? Object.keys(files).map((f) => `./${f}`).join("\n") : "";
      return { success: true, exitCode: 0, stdout, stderr: "", ...answer(cmd) };
    },
  }));
  return log;
}

async function build(files = BUILT, entry = REMIX) {
  sandbox(files);
  try {
    return await runBuild({ SANDBOX_BUILDER: {} }, entry, { "/package.json": "{}" });
  } finally {
    setSandboxFactory(null);
  }
}

async function serve(files, path, framework = "remix") {
  const artifacts = Object.fromEntries(Object.entries(files).map(([p, body]) => [`demos/abc123/${p}`, body]));
  const { env } = makeEnv([demoRow({ framework })], [], artifacts);
  const res = await worker.fetch(new Request(new URL(path, "https://demos.handsontable.com")), env, ctx);
  assert.equal(res.status, 200, path);
  return res.text();
}

const INDEX_SCRIPT = /demo-remix-index\.mjs/;

test("the document is rendered after the build, for Remix only", async () => {
  const log = sandbox(BUILT);
  try {
    await runBuild({ SANDBOX_BUILDER: {} }, REMIX, { "/package.json": "{}" });
    const at = (re) => log.findIndex((line) => re.test(line));
    assert.ok(at(/remix vite:build/) !== -1);
    assert.ok(at(/remix vite:build/) < at(/node .*demo-remix-index\.mjs/), "rendered from the finished build");
    assert.ok(at(/node .*demo-remix-index\.mjs/) < at(/find \. -type f/), "rendered before the output is listed");

    const other = sandbox({ "index.html": "<!doctype html>", "assets/a.js": "1" });
    await runBuild({ SANDBOX_BUILDER: {} }, { framework: "astro", ...BUILD_CONFIG.astro }, { "/package.json": "{}" });
    assert.ok(!other.some((line) => INDEX_SCRIPT.test(line)));
  } finally {
    setSandboxFactory(null);
  }
});

test("a page that cannot be rendered fails the build with its cause", async () => {
  sandbox(BUILT, (cmd) => (INDEX_SCRIPT.test(cmd)
    ? { success: false, exitCode: 1, stderr: "Error: could not render the Remix page: API_URL is not set" }
    : {}));
  try {
    const err = await runBuild({ SANDBOX_BUILDER: {} }, REMIX, { "/package.json": "{}" }).then(() => null, (e) => e);
    assert.ok(err instanceof BuildFailure);
    assert.equal(err.phase, "build");
    assert.match(err.message, /API_URL is not set/);
  } finally {
    setSandboxFactory(null);
  }
});

test("served scripts and stylesheets point into the demo's own root", async () => {
  const stored = await build();
  for (const root of ["/d/abc123/", "/embed/abc123/"]) {
    const run = async (rel, names) => {
      const window = {};
      const values = new Function("window", `${await serve(stored, root + rel)}\nreturn { ${names} };`)(window);
      return { window, ...values };
    };

    const { window: { __remixManifest: manifest } } = await run("assets/manifest-53.js", "");
    assert.equal(manifest.entry.module, `${root}assets/entry.client-8o.js`);
    assert.equal(manifest.routes.root.module, `${root}assets/root-Bg.js`);
    assert.deepEqual(manifest.routes.root.css, [`${root}assets/_index-Dv.css`]);

    const chunk = await run("assets/root-Bg.js", "M, pic, home, api, dots");
    assert.equal(chunk.M("assets/_index-Dv.css"), `${root}assets/_index-Dv.css`, "Vite's preload helper");
    assert.equal(chunk.pic, `${root}assets/p-BS.png`);
    assert.deepEqual([chunk.home, chunk.api, chunk.dots], ["/", "/orders/list", "/faviconXico"], "the author's own strings stay");

    const css = [...(await serve(stored, `${root}assets/_index-Dv.css`)).matchAll(/url\("?([^")]+)"?\)/g)].map((m) => m[1]);
    assert.deepEqual(css, [`${root}assets/f-Df.woff2?#iefix`, `${root}assets/p-BS.png`, "/elsewhere.png"]);
  }
});

test("a file name inside other code leaves that code valid", async () => {
  const stored = await build({
    ...BUILT,
    "assets/odd.js": `const style={backgroundImage:"url('/favicon.ico')"},keys={"/favicon.ico":"Icon"},`
      + `rows=JSON.parse('[{"icon":"/favicon.ico"}]'),markup='<img src="/favicon.ico">',cdn="https://x.test/favicon.ico";`,
  });
  const code = await serve(stored, "/d/abc123/assets/odd.js");
  const odd = new Function(`${code}\nreturn { style, keys, rows, markup, cdn };`)();
  const icon = "/d/abc123/favicon.ico";
  assert.deepEqual(odd, {
    style: { backgroundImage: `url('${icon}')` },
    keys: { [icon]: "Icon" },
    rows: [{ icon }],
    markup: `<img src="${icon}">`,
    cdn: "https://x.test/favicon.ico",
  });
});

test("the served document loads everything from the demo's own root", async () => {
  const stored = await build();
  for (const [path, root] of [
    ["/d/abc123/", "/d/abc123/"],
    ["/embed/abc123/", "/embed/abc123/"],
    ["/d/abc123/orders/5", "/d/abc123/"],
    ["/embed/abc123/orders/5", "/embed/abc123/"],
  ]) {
    const html = await serve(stored, path);
    const imports = [...html.matchAll(/(?:import |from |import\()"([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(imports, ["manifest-53.js", "root-Bg.js", "entry.client-8o.js"].map((f) => `${root}assets/${f}`), path);
    const context = JSON.parse(/window\.__remixContext = (\{.*?\});<\/script>/.exec(html)[1]);
    assert.equal(context.basename, root, path);
    const links = [...html.matchAll(/<link [^>]*href="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(links, [`${root}assets/_index-Dv.css`, `${root}assets/manifest-53.js`], path);
    assert.match(html, /href="https:\/\/handsontable\.com\/assets\/root-Bg\.js"/);
    assert.doesNotMatch(html, /demo-root/);
  }
});

test("another framework's build is stored without these rewrites", async () => {
  const files = {
    "index.html": `<!doctype html><html><head></head><body><script type="module">import "/assets/a.js";</script></body></html>`,
    "assets/a.js": `const a="/assets/a.js";`,
  };
  const stored = await build(files, { framework: "astro", ...BUILD_CONFIG.astro });
  assert.deepEqual(stored, files);
  assert.match(await serve(stored, "/d/abc123/", "astro"), /import "\/assets\/a\.js";/);
});

test("a build cached before the document was rendered is not reused", () => {
  assert.notEqual(buildCacheKey("remix", "19.0.0", "hash"), "v2:remix:19.0.0:hash");
});

/** Run the real script in a project whose server bundle and Remix package are stand-ins. */
async function renderIndex({ routes = {}, answer = "", index, edit = (text) => text } = {}) {
  let script;
  setSandboxFactory(() => ({
    mkdir: async () => {},
    writeFile: async (path, text) => { if (INDEX_SCRIPT.test(path)) script = { path, text }; },
    readFile: async () => "",
    destroy: async () => {},
    exec: async (cmd) => ({ success: true, exitCode: 0, stdout: cmd.includes("find . -type f") ? "./index.html" : "" }),
  }));
  try {
    await runBuild({ SANDBOX_BUILDER: {} }, REMIX, { "/package.json": "{}" });
  } finally {
    setSandboxFactory(null);
  }
  const root = mkdtempSync(join(tmpdir(), "remix-index-"));
  try {
    const write = (rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
    write("package.json", `{"type":"module"}`);
    write(script.path.replace("/app/", ""), edit(script.text));
    write("build/client/assets/a.js", "");
    write("build/server/index.js", `export const isSpaMode=false,basename="/base",entry={module:{default(){}}},future={v3_lazyRouteDiscovery:true,other:true},routes=${JSON.stringify(routes)};`);
    write("node_modules/@remix-run/node/package.json", `{"type":"module","exports":"./index.js"}`);
    write("node_modules/@remix-run/node/index.js", `export const createRequestHandler = (build, mode) => async (request) => {
      ${answer}
      return new Response(JSON.stringify({ spa: build.isSpaMode, mode, path: new URL(request.url).pathname, future: build.future }));
    };`);
    if (index !== undefined) write("build/client/index.html", index);
    const run = spawnSync(process.execPath, [script.path.replace("/app/", "")], { cwd: root, encoding: "utf8" });
    const file = join(root, "build/client/index.html");
    return { status: run.status, stderr: run.stderr, html: existsSync(file) ? readFileSync(file, "utf8") : null };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a project without loaders is rendered in SPA mode, one with a loader as a normal page", async () => {
  const plain = await renderIndex({ routes: { root: { module: {} } } });
  assert.equal(plain.status, 0);
  assert.deepEqual(JSON.parse(plain.html), {
    spa: true, mode: "production", path: "/base", future: { v3_lazyRouteDiscovery: false, other: true },
  });
  const withLoader = await renderIndex({ routes: { root: { module: {} }, index: { module: { loader: true } } } });
  assert.equal(JSON.parse(withLoader.html).spa, false);
});

test("a document the project built itself is kept", async () => {
  const { status, html } = await renderIndex({ index: "<!doctype html>own" });
  assert.equal(status, 0);
  assert.equal(html, "<!doctype html>own");
});

test("a failed render exits 1, names the error and writes nothing", async () => {
  const cases = {
    "API_URL is not set": `build.entry.module.handleError(new Error("API_URL is not set")); return new Response("", { status: 500 });`,
    "status 404": `return new Response("", { status: 404 });`,
    "boom": `throw new Error("boom");`,
  };
  for (const [cause, answer] of Object.entries(cases)) {
    const { status, stderr, html } = await renderIndex({ answer });
    assert.equal(status, 1, cause);
    assert.match(stderr, new RegExp(`Error: could not render the Remix page: ${cause}`));
    assert.equal(html, null, cause);
  }
});

test("a page that never answers fails instead of holding the build", async () => {
  const { status, stderr } = await renderIndex({
    answer: "await new Promise(() => {});", edit: (text) => text.replace("30_000", "50"),
  });
  assert.equal(status, 1);
  assert.match(stderr, /no answer within 30 seconds/);
});

test("a build whose files are not at the site root fails, whoever wrote the document", async () => {
  const index = `<script type="module">import "/app/assets/manifest-1.js";</script>`;
  for (const project of [{ index }, { answer: `return new Response(${JSON.stringify(index)});` }]) {
    const { status, stderr } = await renderIndex(project);
    assert.equal(status, 1);
    assert.match(stderr, /remove the Vite base option/);
  }
});
