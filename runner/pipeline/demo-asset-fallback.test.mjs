// What `/d/:id/*` and `/embed/:id/*` answer for a path the build never emitted:
// a client-routed deep link gets the app's index.html with refs that resolve,
// everything else gets a 404 a crawler cannot descend into.
//
// Run: node --experimental-strip-types --test pipeline/demo-asset-fallback.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import vm from "node:vm";

import { ctx as sharedCtx, demoRow, makeEnv } from "./fixtures/worker-harness.mjs";

register("./fixtures/worker-hooks.mjs", import.meta.url);

const { default: worker } = await import("../workers/api/src/index.ts");
const { captures } = await import("./fixtures/sentry-cloudflare-stub.mjs");

const ORIGIN = "https://demos.handsontable.com";
const PREFIXES = ["/d/abc123/", "/embed/abc123/"];

/** A demo with `files` as its artifact, plus the Analytics Engine points it writes. */
function setup(files, row = {}) {
  const artifacts = Object.fromEntries(
    Object.entries(files).map(([path, body]) => [`demos/abc123/${path}`, body]),
  );
  const { env } = makeEnv([demoRow(row)], [], artifacts);
  const points = [];
  env.RUNNER_EVENTS = { writeDataPoint: (p) => points.push(p) };
  env.PREVIEW_HOST = "demos.handsontable.com";
  const pending = [];
  const ctx = { ...sharedCtx, waitUntil: (p) => { pending.push(Promise.resolve(p).catch(() => {})); } };
  const get = async (path) => {
    const res = await worker.fetch(new Request(new URL(path, ORIGIN)), env, ctx);
    await Promise.all(pending.splice(0));
    return res;
  };
  const serves = () => points.filter((p) => /^serve\./.test(p.indexes[0]));
  return { env, get, serves };
}

const viteDocument = (base) => `<!doctype html><html><head>
<link rel="icon" href="${base}favicon.svg"><link rel="stylesheet" href="${base}assets/index-a1.css">
<script type="module" src="${base}assets/index-a1.js"></script></head><body><div id="root"></div></body></html>`;

const viteFiles = (base = "/") => ({
  "index.html": viteDocument(base),
  "favicon.svg": "<svg/>",
  "assets/index-a1.css": "body{}",
  "assets/index-a1.js": "console.log(1)",
});

const NEXT_DOCUMENT = `<!DOCTYPE html><html><head><link rel="stylesheet" href="/_next/static/css/a.css"/>
<script src="/_next/static/chunks/main.js" async=""></script></head><body>
<script>self.__next_f.push([1,"1:HL[\\"/_next/static/css/a.css\\",\\"style\\"]\\n5:I[1,[\\"static/chunks/main.js\\"]]"])</script></body></html>`;

const nextFiles = {
  "index.html": NEXT_DOCUMENT,
  "orders.html": NEXT_DOCUMENT.replace("<body>", "<body><h1>Orders</h1>"),
  "_next/static/css/a.css": "body{}",
  "_next/static/chunks/main.js": "console.log(1)",
};

const WEBPACK_RUNTIME = "static/chunks/webpack-b52e.js";
const webpackDocument = (assets = "/_next/") => `<!DOCTYPE html><html><head><meta charSet="utf-8"/>
<script src="${assets}static/chunks/450-11fe.js" async=""></script></head><body>
<script src="${assets}${WEBPACK_RUNTIME}" async=""></script></body></html>`;

/** The parts of webpack 5's browser runtime, as Next.js builds it, that decide where a chunk comes from. */
const WEBPACK_RUNTIME_SOURCE = `(() => {
  const d = {}, i = { 272: 0 };
  d.p = "/_next/";
  d.load = (file) => {
    const url = d.p + file;
    return { url, tagExists: [...document.getElementsByTagName("script")].some((s) => s.getAttribute("src") == url) };
  };
  const c = (push, [ids, modules, run]) => {
    if (ids.some((id) => i[id] !== 0) && run) run(d);
    if (push) push([ids, modules, run]);
    for (const id of ids) i[id] = 0;
  };
  const f = (self.webpackChunk_N_E = self.webpackChunk_N_E || []);
  f.forEach(c.bind(null, 0));
  f.push = c.bind(null, f.push.bind(f));
  self.runtime = d;
})();`;

/** Runs the inline scripts ahead of the first script file, then the webpack runtime: an async file may run before anything later. */
function bootWebpack(html) {
  const tags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  const scripts = tags.map(([, attrs]) => ({ getAttribute: (name) => new RegExp(`${name}="([^"]*)"`).exec(attrs)?.[1] ?? null }));
  const context = vm.createContext({
    document: { currentScript: null, getElementsByTagName: () => scripts, addEventListener() {} },
    addEventListener() {},
  });
  context.self = context.window = context.parent = context;
  // The unrelated receivers need more of a browser than this; only the webpack one matters here.
  const firstFile = tags.findIndex(([, attrs]) => /\ssrc=/.test(attrs));
  for (const [, , body] of tags.slice(0, firstFile)) if (body.includes("webpackChunk_N_E")) vm.runInContext(body, context);
  vm.runInContext(WEBPACK_RUNTIME_SOURCE, context);
  return context.runtime;
}

/** The document's own src/href values; injected scripts carry none. */
const refs = (html) => [...html.matchAll(/\s(?:src|href)\s*=\s*"([^"]*)"/g)].map((m) => m[1]);

test("a failed cache write does not fail the view", async () => {
  const { env, get } = setup(viteFiles());
  let attempts = 0;
  const put = env.CACHE.put;
  env.CACHE.put = async (key, ...rest) => {
    if (key !== "demo:abc123") return put.call(env.CACHE, key, ...rest);
    attempts += 1;
    throw new Error("KV PUT failed: 429 Too Many Requests");
  };
  const before = captures.length;
  const res = await get("/embed/abc123/");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /id="root"/);
  assert.equal(attempts, 1, "the write was attempted");
  assert.equal(captures.length, before);
});

for (const prefix of PREFIXES) {
  test(`${prefix}: a missing file is a plain 404 and not a view`, async () => {
    const { get, serves } = setup(viteFiles());
    for (const path of ["assets/nope.css", "assets/nope.js", "orders/assets/nope.js", "logo.PNG", "feed.xml", "site.webmanifest", "font.otf", "wp-login.php"]) {
      const res = await get(prefix + path);
      assert.equal(res.status, 404, path);
      assert.doesNotMatch(await res.text(), /<html/i, path);
    }
    assert.equal(serves().length, 0);
  });

  for (const base of ["/", "./", ""]) {
    test(`${prefix}: a nested deep link loads its assets when the build emits "${base}assets/…"`, async () => {
      const { get, serves } = setup(viteFiles(base));
      for (const path of ["orders", "orders/5", "orders/5/"]) {
        const url = new URL(prefix + path, ORIGIN);
        const res = await get(url);
        assert.equal(res.status, 200, path);
        const found = refs(await res.text());
        assert.equal(found.length, 3);
        for (const ref of found) {
          const asset = await get(new URL(ref, url));
          assert.equal(asset.status, 200, `${ref} from ${path}`);
          assert.doesNotMatch(asset.headers.get("Content-Type"), /text\/html/, `${ref} from ${path}`);
        }
      }
      assert.equal(serves().length, 3, "each deep link is one view");
    });
  }

  test(`${prefix}: a route that only resembles a file still reaches the app`, async () => {
    const { get } = setup(viteFiles());
    for (const path of ["users/john.doe", "map", "docs/json"]) {
      assert.equal((await get(prefix + path)).status, 200, path);
    }
  });

  test(`${prefix}: links on fallback pages never lead outside a fixed set of URLs`, async () => {
    const { get } = setup({
      ...viteFiles("./"),
      "index.html": viteDocument("./").replace("<body>", '<body><a href="about">a</a><a href="./team/list">b</a>'),
    });
    const seen = new Set();
    const queue = [new URL(`${prefix}x/y/`, ORIGIN).href];
    while (queue.length) {
      const url = queue.pop();
      if (seen.has(url)) continue;
      seen.add(url);
      assert.ok(seen.size <= 20, `the crawl keeps growing: ${url}`);
      const res = await get(url);
      if (!/text\/html/.test(res.headers.get("Content-Type") ?? "")) continue;
      for (const ref of refs(await res.text())) queue.push(new URL(ref, url).href);
    }
    assert.deepEqual([...seen].map((u) => new URL(u).pathname.slice(prefix.length)).sort(), [
      "about", "assets/index-a1.css", "assets/index-a1.js", "favicon.svg", "team/list", "x/y/",
    ]);
  });

  test(`${prefix}: every way of writing a relative link stays inside the fixed set`, async () => {
    const links = ["<a href=about/>a</a>", '<a href=" about/">a</a>', '<a title="a > b" href="about/">a</a>',
      '<a href="~me/">a</a>', '<a href="-x/">a</a>', '<a href="\u017c\u00f3\u0142w/">a</a>'];
    for (const link of links) {
      const { get } = setup({ "index.html": `<html><head></head><body>${link}</body></html>` });
      const res = await get(`${prefix}x/y/`);
      const [, href] = /<a [^<]*href=\s*"?\s*([^"\s>]+)/.exec(await res.text());
      assert.ok(href.startsWith(prefix), `${link} became ${href}`);
    }
  });

  test(`${prefix}: a deep link anchors <base> and CSS urls, and leaves script bodies as built`, async () => {
    const script = `<script>const src = "/api/x", bg = "url(/api/y)", tag = '<a href="/z">';</script>`;
    const { get } = setup({
      "index.html": `<html><head><base href="/"><style>a{background:url(/a.png)}b{background:url("./b.png")}` +
        `c{background:url(data:image/png;base64,AA)}</style>${script}</head><body></body></html>`,
    });
    const html = await (await get(`${prefix}orders/5`)).text();
    assert.ok(html.includes(`<base href="${prefix}">`));
    assert.ok(html.includes(`url(${prefix}a.png)`));
    assert.ok(html.includes(`url("${prefix}b.png")`));
    assert.ok(html.includes("url(data:image/png;base64,AA)"));
    assert.ok(html.includes(script));
  });

  test(`${prefix}: a ">" inside a script attribute does not hide its src`, async () => {
    const { get } = setup({
      "index.html": `<html><head><script data-rule="a>b" src="/assets/app.js">let href="/x"</script></head><body></body></html>`,
    });
    const html = await (await get(`${prefix}orders/5`)).text();
    assert.ok(html.includes(`<script data-rule="a>b" src="${prefix}assets/app.js">let href="/x"</script>`), html.slice(-200));
  });

  test(`${prefix}: refs that do not point into the build are left alone`, async () => {
    const outside = ["#top", "?tab=2", "mailto:a@b.co", "//cdn.example/x.js", "https://example.com/x", "data:,x", "../up"];
    const { get } = setup({
      "index.html": `<html><head></head><body>${outside.map((h) => `<a href="${h}">x</a>`).join("")}</body></html>`,
    });
    assert.deepEqual(refs(await (await get(`${prefix}orders/5`)).text()), outside);
  });

  test(`${prefix}: a Next.js build answers 404 for any path it did not export`, async () => {
    for (const framework of ["next.js", "next-shadcn.js", "astro"]) {
      const { get, serves } = setup(nextFiles, { framework });
      for (const path of ["_next/static/chunks/", "static/chunks/", "static/chunks/static/chunks/", "nope"]) {
        const res = await get(prefix + path);
        assert.equal(res.status, 404, `${framework} ${path}`);
        assert.doesNotMatch(await res.text(), /static\/chunks/, `${framework} ${path}`);
      }
      assert.equal(serves().length, 0);
    }
  });

  test(`${prefix}: an exported Next.js route serves its own document`, async () => {
    const { get } = setup(nextFiles, { framework: "next.js" });
    const res = await get(`${prefix}orders`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /<h1>Orders<\/h1>/);
  });

  // The stored Turbopack runtime compares the raw attribute with "_next/…".
  test(`${prefix}: Next.js documents keep their relative _next/ refs`, async () => {
    const { get } = setup(nextFiles, { framework: "next.js" });
    for (const path of ["", "orders.html"]) {
      const html = await (await get(prefix + path)).text();
      assert.deepEqual(refs(html), ["_next/static/css/a.css", "_next/static/chunks/main.js"]);
      assert.ok(html.includes('HL[\\"_next/static/css/a.css\\"'), path);
    }
  });

  // Left alone, webpack requests "/_next/…" from the site root, which answers with the app's page.
  test(`${prefix}: a webpack build of Next.js finds its chunks under the demo`, async () => {
    for (const framework of ["next.js", "next-shadcn.js"]) {
      const { get } = setup({ "index.html": webpackDocument() }, { framework });
      const runtime = bootWebpack(await (await get(prefix)).text());
      const expected = { url: "_next/static/chunks/450-11fe.js", tagExists: true };
      assert.deepEqual({ ...runtime.load("static/chunks/450-11fe.js") }, expected, framework);
      // The Pages Router sets the public path again while it starts.
      runtime.p = "/_next/";
      assert.deepEqual({ ...runtime.load("static/chunks/450-11fe.js") }, expected, `${framework}, after a reset`);
    }
  });

  test(`${prefix}: only a webpack build with the default asset path gets the webpack script`, async () => {
    const documents = {
      turbopack: NEXT_DOCUMENT,
      "relative assetPrefix": webpackDocument("./_next/"),
      "assetPrefix on a CDN": webpackDocument("https://cdn.example/_next/"),
      "text that names the runtime": NEXT_DOCUMENT.replace("<body>", `<body><p>_next/${WEBPACK_RUNTIME}</p>`),
    };
    for (const [name, document] of Object.entries(documents)) {
      const { get } = setup({ "index.html": document }, { framework: "next.js" });
      assert.doesNotMatch(await (await get(prefix)).text(), /webpackChunk_N_E/, name);
    }
    const astro = setup({ "index.html": webpackDocument() }, { framework: "astro" });
    assert.doesNotMatch(await (await astro.get(prefix)).text(), /webpackChunk_N_E/, "another framework");
  });

  test(`${prefix}: files named in Next.js stylesheets resolve inside the demo`, async () => {
    const css = (root) => `a{background:url(${root}_next/static/media/pic.1.png)}b{background:url("${root}_next/static/media/a (1).png")}` +
      `c{background:url('${root}_next/static/media/b.png')}d{background:url(${root}public.png)}` +
      `e{background:url(data:image/png;base64,AA)}f{background:url(../media/x.png)}g{background:url(//cdn.example/x.png)}`;
    const { get } = setup({ "index.html": webpackDocument(), "_next/static/css/a.css": css("/") }, { framework: "next.js" });
    const res = await get(`${prefix}_next/static/css/a.css`);
    assert.equal(await res.text(), css(prefix));
    assert.match(res.headers.get("Content-Type"), /^text\/css/);
    assert.match(res.headers.get("Cache-Control"), /immutable/);
  });

  test(`${prefix}: images named in Next.js scripts resolve inside the demo, other paths stay as built`, async () => {
    const js = (root) => [
      `let r={src:"${root}_next/static/media/pic.1.png"}`,
      `a.q('${root}_next/static/media/pic.1.png')`,
      "`${root}_next/static/media/pic.1.png`".replace("${root}", root),
      `x={backgroundImage:"url(${root}_next/static/media/pic.1.png)"}`,
      `x={srcSet:"${root}_next/static/media/1.png 1x, ${root}_next/static/media/2.png 2x"}`,
      `load(e+"/_next/"+f);get("/_next/data/x.json")`,
      `"https://cdn.example/_next/static/media/pic.1.png"`,
      "`${p}/_next/static/media/pic.1.png`",
    ].join(";");
    const { get } = setup({ "index.html": webpackDocument(), "_next/static/chunks/pic.js": js("/") }, { framework: "next.js" });
    const res = await get(`${prefix}_next/static/chunks/pic.js`);
    assert.equal(await res.text(), js(prefix));
    assert.match(res.headers.get("Content-Type"), /javascript/);
    assert.match(res.headers.get("Cache-Control"), /immutable/);
  });

  test(`${prefix}: every image in a srcset and in an escaped inline style resolves inside the demo`, async () => {
    const body = (root) => `<img srcSet="${root}a.png 1x, ${root}a.png?two 2x"><img srcset='${root}b.png 1x,${root}c.png 2x, https://cdn.example/d.png 3x, //cdn.example/e.png 4x'>` +
      `<b style="background-image:url(&quot;${root}a.png&quot;)"></b><b style="background-image:url(&#x27;${root}a.png&#x27;)"></b>`;
    const { get } = setup({ "index.html": `<html><head></head><body>${body("/")}</body></html>` }, { framework: "next.js" });
    const html = await (await get(prefix)).text();
    assert.ok(html.includes(body("")), html.slice(html.indexOf("<img")));
  });

  test(`${prefix}: other files are served as stored`, async () => {
    const script = `const src="/_next/static/media/pic.1.png"`;
    const other = setup({ ...viteFiles(), "_next/static/chunks/a.js": script });
    assert.equal(await (await other.get(`${prefix}_next/static/chunks/a.js`)).text(), script);
    const bytes = new Uint8Array([0x89, 0x50, 0xff, 0xfe, 0x00, 0xc3]);
    const next = setup({ ...nextFiles, "_next/static/media/pic.1.png": bytes }, { framework: "next.js" });
    const res = await next.get(`${prefix}_next/static/media/pic.1.png`);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
  });
}

test("a missing file is a 404 while a rebuild runs or after it failed", async () => {
  for (const build_status of ["building", "failed"]) {
    const row = { build_status, updated_at: new Date().toISOString() };
    assert.equal((await setup(viteFiles(), row).get("/d/abc123/assets/nope.css")).status, 404, build_status);
    const first = await setup({}, row).get("/d/abc123/assets/nope.css");
    assert.equal(first.status, build_status === "building" ? 503 : 500, `${build_status}, no artifact yet`);
  }
});
