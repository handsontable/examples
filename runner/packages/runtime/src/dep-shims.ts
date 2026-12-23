// DEV-2129 follow-up — dependency shims for the classic Sandpack `parcel`
// environment. The bundler's babel 6.26 parses every file it pulls into
// /node_modules, so a dependency whose published dist uses post-ES2017 syntax
// kills the sandbox at setup ("Setup failed"):
//
//   react-redux 9   optional catch binding (ES2019)
//   redux 5         ES2020 dist
//   jspdf 4         transitive fast-png uses optional chaining (ES2020)
//   @simonwep/pickr static class fields (ES2022) — no parseable version exists
//   @a2ui/web_core  import attributes (`with { type: "json" }`, ES2025) in two files
//
// For each dep listed in DEP_SHIMS we fetch its dist at the exact version
// pinned in the sandbox package.json, compile it to the babel 6 floor with the
// same babel 8 pass as example sources, and inject it as sandbox files under
// /node_modules/<pkg>/. Sandbox files shadow the packager's copy during module
// resolution, so babel 6 never sees the raw modern dist. The package stays in
// the root package.json so the packager still resolves its transitive deps
// (e.g. react-redux → use-sync-external-store).
//
// Two shapes. `{ file }` is a single self-contained dist (UMD or an ESM bundle
// that only imports peers): it becomes the package's `index.js` and a minimal
// package.json points `main` at it. `{ files }` is for unbundled packages where
// only a few files are unparseable: each listed file is shadowed at its own
// path and everything else, including the package.json with its `exports` map,
// stays the packager's copy — the same per-file shadowing `shimHandsontable`
// does for prerelease Handsontable builds.

import type { FilesMap } from "./types.js";
import { transpileDependencyDist } from "./transpile.js";
import { parsePkgPrNewFromUrl } from "./version.js";

/**
 * Deps that need shimming. `file`: the single self-contained dist to fetch —
 * UMD bundles (pickr, jspdf) inline their own dependencies; the redux ESM
 * dists only import peers the bundler already resolves. `files`: the package
 * is unbundled and only these files, shadowed in place, carry syntax babel 6
 * cannot parse.
 */
export type DepShim = { file: string; files?: never } | { files: string[]; file?: never };

export const DEP_SHIMS: Record<string, DepShim> = {
  "@simonwep/pickr": { file: "dist/pickr.min.js" },
  redux: { file: "dist/redux.mjs" },
  "react-redux": { file: "dist/react-redux.mjs" },
  jspdf: { file: "dist/jspdf.umd.min.js" },
  // 0.12: the two version entry points import their JSON schema with
  // `with { type: "json" }` (src/v0_9/index.js:44, src/v0_8/index.js:26); the
  // other ~140 files parse. Pre-transpiling strips the attribute clause.
  "@a2ui/web_core": { files: ["src/v0_9/index.js", "src/v0_8/index.js"] },
};

const CDN = "https://unpkg.com";

// DEV-3162 — Handsontable ships unbundled (~900 `.js` files), and builds cut from `develop`
// carry syntax the bundler's babel 6 cannot parse: logical assignment (`??=`, `||=`, `&&=`,
// sheetsBar/sheetModel.js) and regex lookbehind / named groups (utils/cellLinks). Optional
// chaining and `??` are fine — stable 18.1.2 is full of them and previews. Only the few files
// that use the blocking constructs are shadowed, so the rest of the package stays the
// packager's copy. Stable releases up to HOT_LAST_KNOWN_GOOD are verified clean; anything newer
// or any prerelease is scanned, because `develop` reaches a stable release eventually.
const HOT_LAST_KNOWN_GOOD = [18, 1, 4] as const;
const HOT_BLOCKING_SYNTAX = /(?:\?\?|\|\||&&)=|\(\?<[=!A-Za-z_$]/;
const REGISTRY = "https://registry.npmjs.org";

/** Prerelease builds and anything newer than the last stable verified clean; ranges are left alone. */
export function handsontableNeedsScan(version: string): boolean {
  if (/^0\.0\.0-/.test(version)) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!m) return false;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [gMajor, gMinor, gPatch] = HOT_LAST_KNOWN_GOOD;
  if (major !== gMajor) return major > gMajor;
  if (minor !== gMinor) return minor > gMinor;
  return patch > gPatch || (patch === gPatch && version.length > m[0].length);
}

/** Minimal tar reader: the regular files outside `dist/` whose path matches `path` and whose source
 *  `keep` accepts, by package-relative path. */
function untar(tar: Uint8Array, path: RegExp, keep: (source: string) => boolean = () => true): Record<string, string> {
  const out: Record<string, string> = {};
  const dec = new TextDecoder();
  const field = (h: Uint8Array, from: number, len: number) => dec.decode(h.subarray(from, from + len)).replace(/\0.*$/s, "");
  let pendingPath: string | undefined;
  for (let off = 0; off + 512 <= tar.length; ) {
    const header = tar.subarray(off, off + 512);
    if (header[0] === 0) break;
    const size = parseInt(field(header, 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      pendingPath = /\d+ path=([^\n]+)\n/.exec(dec.decode(body))?.[1];
      continue;
    }
    if (type === "L") {
      pendingPath = dec.decode(body).replace(/\0.*$/s, "");
      continue;
    }
    const prefix = field(header, 345, 155);
    const name = pendingPath ?? (prefix ? `${prefix}/` : "") + field(header, 0, 100);
    pendingPath = undefined;
    if (type !== "0" && type !== "\0") continue;
    const rel = name.replace(/^package\//, "");
    if (!path.test(rel) || rel.startsWith("dist/")) continue;
    const source = dec.decode(body);
    if (keep(source)) out[rel] = source;
  }
  return out;
}

/** A `https://pkg.pr.new/handsontable@<ref>` dependency value (a PR preview build), host checked. */
export function isPkgPrNewHandsontable(value: string): boolean {
  if (parsePkgPrNewFromUrl(value) === null) return false;
  const path = new URL(value.trim()).pathname.replace(/\/+$/, "");
  return path.slice(path.lastIndexOf("/") + 1, path.lastIndexOf("@")) === "handsontable";
}

/** A macrotask boundary. A message rather than `setTimeout`, which Chrome throttles to one wake a
 *  second in a background tab, so a PR demo opened with a middle-click would crawl. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

/** Run `work` over `items` in slices of about `budgetMs`, yielding a macrotask in between. Babel's
 *  `transform` is synchronous, so `await`ing it only chains microtasks and the whole package would
 *  land as one multi-second long task that freezes the editor. */
async function timeSliced<T>(items: T[], work: (item: T) => Promise<void>, budgetMs = 40): Promise<void> {
  let sliceStart = performance.now();
  for (const item of items) {
    await work(item);
    if (performance.now() - sliceStart > budgetMs) {
      await yieldToEventLoop();
      sliceStart = performance.now();
    }
  }
}

// One registry tarball per version: fetching ~900 files from a CDN gets throttled (unpkg's
// 429/5xx carry no CORS headers, so the browser reports a blocked fetch, not a status) or
// crawls (jsDelivr took 7-20s per file for a fresh prerelease), while the npm registry serves
// the tarball in one request with `access-control-allow-origin: *`.
//
// A pkg.pr.new build is a URL dependency, so the bundler fetches the tarball itself and has no
// `isModule: false` metadata to skip babel 6 with: every file is parsed, and about a third of the
// package uses `?.`, `??`, `catch {` or object spread. The whole tree is shadowed instead of the
// scanned few. Its cache key is the URL, which names a PR rather than a commit, so a tab left
// open across a push keeps the older build until reload.
const hotShimCache = new Map<string, Promise<Record<string, string>>>();

async function gunzip(tgz: ArrayBuffer): Promise<Uint8Array> {
  const gz = new Blob([tgz]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(gz).arrayBuffer());
}

/** The shadow files for one Handsontable tarball (`.tgz` bytes): every blocking file, or the
 *  whole tree for a PR build, transpiled to the babel 6 floor. */
export async function buildHandsontableShims(
  tgz: ArrayBuffer,
  { wholeTree = false }: { wholeTree?: boolean } = {},
): Promise<Record<string, string>> {
  const shadowed = untar(await gunzip(tgz), /\.js$/, (s) => wholeTree || HOT_BLOCKING_SYNTAX.test(s));
  const out: Record<string, string> = {};
  await timeSliced(Object.entries(shadowed), async ([file, source]) => {
    out[file] = await transpileDependencyDist(source, file);
  });
  return out;
}

// A stable release a starter or docs bucket pins has its shadow files built at import time
// (`pipeline/hot-shims.mjs`) and served by the authoring app, so a mount fetches about 0.5 MB
// (gzipped) from its own origin instead of downloading and transpiling the registry tarball.
export const HOT_SHIMS_DIR = "hot-shims";

export interface HotShimAsset {
  version: string;
  files: Record<string, string>;
}

async function fetchPrebuiltShims(version: string, fetchImpl: typeof fetch): Promise<Record<string, string> | null> {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return null;
  try {
    const res = await fetchImpl(`/${HOT_SHIMS_DIR}/${version}.json`);
    // A missing asset comes back as the SPA's index.html with a 200, so the type decides.
    if (!res.ok || !/\bjson\b/.test(res.headers?.get("content-type") ?? "")) return null;
    const asset = (await res.json()) as Partial<HotShimAsset>;
    if (asset.version !== version || !asset.files || typeof asset.files !== "object") return null;
    return Object.values(asset.files).every((code) => typeof code === "string") ? asset.files : null;
  } catch {
    return null;
  }
}

function shimHandsontable(version: string, fetchImpl: typeof fetch): Promise<Record<string, string>> {
  let cached = hotShimCache.get(version);
  if (!cached) {
    cached = (async () => {
      const prBuild = isPkgPrNewHandsontable(version);
      if (!prBuild) {
        const prebuilt = await fetchPrebuiltShims(version, fetchImpl);
        if (prebuilt) return prebuilt;
      }
      const url = prBuild ? version.trim() : `${REGISTRY}/handsontable/-/handsontable-${version}.tgz`;
      const res = await fetchImpl(url);
      const label = prBuild ? "handsontable PR build" : `handsontable@${version}`;
      if (!res.ok) throw new Error(`Failed to fetch ${label} tarball: ${url} returned ${res.status}`);
      return buildHandsontableShims(await res.arrayBuffer(), { wholeTree: prBuild });
    })();
    // A failed download must not poison the cache — the next mount retries.
    cached.catch(() => hotShimCache.delete(version));
    hotShimCache.set(version, cached);
  }
  return cached;
}

// The bundler gets a package from CodeSandbox's packager as one JSON of all its modules. For some
// Handsontable releases (8.3 to 12, and 18.1.4) that answer holds `index.mjs` and little else. The
// bundler then requests every other module by itself, about 700 requests, and without the packager's
// metadata it parses them with babel 6, which modern syntax breaks. For those releases the modules
// come from the registry tarball instead. A release past HOT_LAST_KNOWN_GOOD is not checked: its
// blocking files are shadowed anyway.
const PACKAGER = "https://prod-packager-packages.codesandbox.io/v2/packages";
/** Incomplete answers stay under 200 KB; complete ones are over 2 MB. */
const COMPLETE_ANSWER_BYTES = 512 * 1024;
const PACKAGER_TIMEOUT_MS = 5_000;
const TARBALL_TIMEOUT_MS = 20_000;

/** True when the packager's answer ends early. Reads no further than it needs to tell, and any
 *  failure counts as complete, which leaves the release to the bundler. */
async function packagerAnswerIsIncomplete(version: string, fetchImpl: typeof fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${PACKAGER}/handsontable/${version}.json`, {
      signal: AbortSignal.timeout(PACKAGER_TIMEOUT_MS),
    });
    if (!res.ok || !res.body) return false;
    const reader = res.body.getReader();
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      bytes += value.byteLength;
      if (bytes >= COMPLETE_ANSWER_BYTES) {
        void reader.cancel().catch(() => {});
        return false;
      }
    }
  } catch {
    return false;
  }
}

// core-js goes inside the Handsontable folder and is imported by relative path: the bundler's own
// babel-runtime brings core-js 2, so it resolves a bare `core-js` import from Handsontable to an
// alias path that a shadow file cannot name in advance.
const CORE_JS_VERSION = "3.30.2";
const CORE_JS_DIR = "core-js";
/** Releases before this one are published in syntax babel 6 parses as is. */
const MODERN_SYNTAX_MAJOR = 13;

async function registryFiles(pkg: string, version: string, path: RegExp, fetchImpl: typeof fetch): Promise<Record<string, string>> {
  const res = await fetchImpl(`${REGISTRY}/${pkg}/-/${pkg}-${version}.tgz`, {
    signal: AbortSignal.timeout(TARBALL_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${pkg}@${version} tarball returned ${res.status}`);
  return untar(await gunzip(await res.arrayBuffer()), path);
}

/** Every ES module of a release, by package-relative path, ready for babel 6. */
async function moduleTree(version: string, fetchImpl: typeof fetch): Promise<Record<string, string>> {
  const hot = await registryFiles("handsontable", version, /\.mjs$/, fetchImpl);
  const modern = Number(version.split(".")[0]) >= MODERN_SYNTAX_MAJOR;
  const out: Record<string, string> = {};
  let usesCoreJs = false;
  await timeSliced(Object.entries(hot), async ([file, source]) => {
    const toRoot = "../".repeat(file.split("/").length - 1) || "./";
    const code = source.replace(/(["'])core-js\//g, `$1${toRoot}${CORE_JS_DIR}/`);
    if (code !== source) usesCoreJs = true;
    out[file] = modern ? await transpileDependencyDist(code, file) : code;
  });
  if (usesCoreJs) {
    const coreJs = await registryFiles("core-js", CORE_JS_VERSION, /^(?:modules|internals)\/.*\.js$/, fetchImpl);
    for (const [file, code] of Object.entries(coreJs)) out[`${CORE_JS_DIR}/${file}`] = code;
  }
  return out;
}

/** Shadow modules per version: null once a download failed. */
const completedCache = new Map<string, Promise<Record<string, string> | null>>();

/** The modules the packager left out of `version`, or none when it left out nothing. A failed download
 *  also gives none, since the bundler can often find the files by itself. Only a mount asks, or asks
 *  again after a failure: an edit reuses the answer, so it neither waits for the network nor swaps
 *  the modules under a running preview. */
async function missingModules(version: string, fetchImpl: typeof fetch, mount: boolean): Promise<Record<string, string>> {
  let modules = await completedCache.get(version);
  if (mount && !modules) {
    const asked = (async () => {
      if (!(await packagerAnswerIsIncomplete(version, fetchImpl))) return {};
      return moduleTree(version, fetchImpl).catch(() => null);
    })();
    completedCache.set(version, asked);
    modules = await asked;
  }
  return modules ?? {};
}

/** Transpiled dist cache, keyed by `<pkg>@<version>/<file>` — shims are immutable per version. */
const shimCache = new Map<string, Promise<string>>();

function fetchAndTranspile(
  pkg: string,
  version: string,
  file: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const key = `${pkg}@${version}/${file}`;
  let cached = shimCache.get(key);
  if (!cached) {
    cached = (async () => {
      const url = `${CDN}/${key}`;
      const res = await fetchImpl(url);
      if (!res.ok) {
        throw new Error(`Failed to fetch dependency shim for ${pkg}: ${url} returned ${res.status}`);
      }
      return transpileDependencyDist(await res.text(), file);
    })();
    // A failed fetch must not poison the cache — the next mount retries.
    cached.catch(() => shimCache.delete(key));
    shimCache.set(key, cached);
  }
  return cached;
}

/**
 * Inject transpiled dist shims for every DEP_SHIMS package present in the
 * sandbox package.json. Returns the input map unchanged when nothing to shim.
 * `mount` marks a first compile rather than an edit; see `missingModules`.
 */
export async function applyDepShims(
  files: FilesMap,
  opts: { fetchImpl?: typeof fetch; mount?: boolean } = {},
): Promise<FilesMap> {
  const raw = files["/package.json"];
  if (raw === undefined) return files;
  let deps: Record<string, string>;
  try {
    deps = JSON.parse(raw).dependencies ?? {};
  } catch {
    return files;
  }

  const targets = Object.keys(DEP_SHIMS).filter((pkg) => typeof deps[pkg] === "string");
  const hotVersion = deps.handsontable;
  const shimHot =
    typeof hotVersion === "string" && (isPkgPrNewHandsontable(hotVersion) || handsontableNeedsScan(hotVersion));
  const checkPackager = typeof hotVersion === "string" && !shimHot && /^\d+\.\d+\.\d+$/.test(hotVersion);
  if (!targets.length && !shimHot && !checkPackager) return files;

  const fetchImpl = opts.fetchImpl ?? fetch;
  const out: FilesMap = { ...files };
  if (shimHot) {
    const tree = await shimHandsontable(hotVersion, fetchImpl);
    for (const [file, code] of Object.entries(tree)) out[`/node_modules/handsontable/${file}`] = code;
  }
  if (checkPackager) {
    const modules = await missingModules(hotVersion, fetchImpl, opts.mount ?? false);
    for (const [file, code] of Object.entries(modules)) out[`/node_modules/handsontable/${file}`] = code;
  }
  await Promise.all(
    targets.map(async (pkg) => {
      const version = deps[pkg] as string;
      const shim = DEP_SHIMS[pkg] as DepShim;
      if (shim.files) {
        await Promise.all(
          shim.files.map(async (file) => {
            out[`/node_modules/${pkg}/${file}`] = await fetchAndTranspile(pkg, version, file, fetchImpl);
          }),
        );
        return;
      }
      const code = await fetchAndTranspile(pkg, version, shim.file, fetchImpl);
      out[`/node_modules/${pkg}/index.js`] = code;
      out[`/node_modules/${pkg}/package.json`] = JSON.stringify({
        name: pkg,
        version,
        main: "./index.js",
      });
    }),
  );
  return out;
}
