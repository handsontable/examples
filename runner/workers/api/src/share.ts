// Sharing (D5) + build snapshotter (D7).
//
// On Share: version-inject files -> run the real framework build in a generic
// builder container -> upload the static output to R2 -> record metadata in D1 ->
// mint a short id. Client views serve immutable static artifacts from R2 (no live
// container). Builds are immutable per (framework, ht_version, files_hash) and
// cached forever (ADR-0006); for a PR build the version half is the PR's commit,
// not its number (pr-build.ts).

import { getSandbox } from "@cloudflare/sandbox";
import { injectSchemeIntoHtml } from "@handsontable/demo-runtime/scheme";
import { execFailureDetail } from "@handsontable/demo-runtime/failure-log";
import { handsontableDependencyRef } from "@handsontable/demo-runtime";
import { ensureEntryScript, hasAnyScript, localScriptTargets } from "@handsontable/demo-runtime/entry-script";
import { BUILD_CONFIG } from "./frameworks.generated.js";
import type { Env } from "./env.js";
import { errorPageResponse, wantsHtmlError } from "./error-page.js";
import { recordContainerUsage, SESSION_INSTANCE_TYPE } from "./budget.js";
import { htmlEntryLoadsModule, snapshotBuildCommand } from "./build-command.js";
import { htMajorFromVersion, injectLiteHtml } from "./monitor-inject.js";
import { emitPoint } from "./telemetry/points.js";
import { kvKeyFits, r2KeyFits } from "./storage-key.js";
import { cacheable, cacheRef, pinPrFiles, prNumber, resolvePrSha } from "./pr-build.js";
import type { PrRefresh } from "./pr-refresh.js";
import { NEXT_FRAMEWORKS, anchorRootFiles, injectWebpackPublicPath, mayNameRootFiles } from "./next-webpack.js";
import {
  REMIX_INDEX_COMMAND, REMIX_INDEX_SCRIPT, REMIX_INDEX_SCRIPT_PATH, hasDemoRoot, markDemoRoot, resolveDemoRoot,
} from "./remix-build.js";

type SandboxLike = {
  mkdir(path: string, opts?: { recursive?: boolean }): Promise<unknown>;
  writeFile(path: string, contents: string): Promise<unknown>;
  readFile(path: string): Promise<string | { content?: string; encoding?: string; isBinary?: boolean }>;
  exec(cmd: string): Promise<{ success?: boolean; stdout?: string; stderr?: string; exitCode?: number }>;
  destroy(): Promise<unknown>;
};
const builder = (env: Env, id: string): SandboxLike =>
  (getSandbox as unknown as (ns: unknown, id: string) => SandboxLike)(env.SANDBOX_BUILDER, id);

const CONTAINER_ROOT = "/app";

export interface DemoRow {
  id: string;
  title: string;
  description: string | null;
  framework: string;
  tier: number;
  ht_version: string;
  files_hash: string;
  r2_prefix: string;
  forked_from: string | null;
  visibility: string;
  revoked: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
  /** 'ready' | 'building' | 'failed' (0007). Optional: a KV-cached row serialized
   *  before the migration ran has no such key, and absent must read as 'ready' —
   *  the state every pre-migration row actually earned by finishing its build. */
  build_status?: string | null;
  /** One-line cause when build_status='failed'; never a log (the DEMOS-1Y rule). */
  build_error?: string | null;
  /** PR demos only (0010): the commit the served artifact was built from, and the
   *  last commit a build was started for — they differ while a refresh runs or
   *  after one failed. */
  ht_built_sha?: string | null;
  ht_attempt_sha?: string | null;
}

/** What a demo's build columns say right now, with one repair: a row stuck in
 *  'building' longer than any build can legitimately run (the alarm's 15-minute
 *  wall cap plus its bounded at-capacity retries) reads as failed rather than
 *  keeping its /d page refreshing forever and its PATCH route answering 409. */
export type DemoBuildState = "ready" | "building" | "failed";

export const STALE_BUILD_MS = 30 * 60 * 1000;

export function demoBuildState(
  row: Pick<DemoRow, "build_status" | "updated_at">,
  nowMs: number,
): DemoBuildState {
  const status = row.build_status ?? "ready";
  if (status === "building") {
    const since = Date.parse(row.updated_at);
    return Number.isFinite(since) && nowMs - since > STALE_BUILD_MS ? "failed" : "building";
  }
  return status === "failed" ? "failed" : "ready";
}

/** Minimal catalog entry shape needed for building. Every construction site spreads a
 *  `BUILD_CONFIG` row, so the two entry paths ride along; only the no-JavaScript check
 *  reads them, and only to name the file in its message. */
export interface BuildEntry {
  framework: string;
  tier: number;
  installCommand: string;
  buildCommand: string;
  outputDir: string;
  outputGlob: string | null;
  entry?: string;
  htmlEntry?: string | null;
}

/** Bump whenever the build pipeline changes what artifacts contain (runtime
 *  patching, binary handling, ...). Part of every build_cache key, so cached
 *  artifacts produced by an older pipeline are never reused. */
const BUILD_PIPELINE_VERSION = 3;

/** build_cache key for a (framework, version, files) triple. */
export function buildCacheKey(framework: string, htVersion: string, hash: string): string {
  return `v${BUILD_PIPELINE_VERSION}:${framework}:${htVersion}:${hash}`;
}

/** What the container installs: a PR demo's stored files stay on the PR number,
 *  the build gets the exact commit its cache key names. */
function buildFiles(files: Record<string, string>, htVersion: string, sha: string | null): Record<string, string> {
  const pr = sha ? prNumber(htVersion) : null;
  return pr && sha ? pinPrFiles(files, pr, sha) : files;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function filesHash(files: Record<string, string>): Promise<string> {
  const sorted = Object.keys(files).sort().map((k) => `${k}\u0000${files[k]}`).join("\u0001");
  return (await sha256Hex(sorted)).slice(0, 32);
}

export function shortId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => b.toString(36)).join("").slice(0, 10);
}

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  txt: "text/plain; charset=utf-8",
  wasm: "application/wasm",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
export function contentTypeFor(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

/** How much of a failed exec's output rides along as Sentry context. Generous —
 *  it is an `extra`, not a message — but bounded, because nothing upstream bounds
 *  an exec result the way the Tier-2 status route tails a boot log. */
const BUILD_LOG_MAX = 4000;

/** Lines kept before the cause is picked. Higher than the boot log's 40: a webpack
 *  or next build prints its error and then a long asset table after it. */
const BUILD_LOG_LINES = 120;

/**
 * A snapshot install/build that exited nonzero (DEV-2570).
 *
 * `message` is ONE line — the cause, as picked by `execFailureDetail`. The output it
 * came from is `log`, and it is never part of the message: the route catch-all
 * relays `err.message` to the browser as the 500 body, the browser turns that into
 * an `ApiError`, and a multi-line message there is fed to the SDK's stack-frame
 * regexes, which invents both a stack and a culprit out of the log's own lines
 * (Sentry DEMOS-1Y). Same reasoning, same shape as `ContainerBootFailure`.
 *
 * `phase` and `code` exist so the report site can fingerprint without re-parsing the
 * message — see the `BuildFailure` branch in index.ts.
 */
export class BuildFailure extends Error {
  // Written out rather than declared as constructor parameter properties: the
  // pipeline suites import this module through `--experimental-strip-types`, which
  // refuses them outright (ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX). Same erasable-syntax
  // constraint `apiError.ts` documents on the client side.
  readonly phase: "install" | "build";
  readonly code: string;
  readonly log: string;
  // Diagnostics only (Sentry DEMOS-31's theme-CSS event): which Handsontable
  // build the container installed, and which framework the demo was. `null`,
  // never `undefined`, when unknown — `buildFailureTags` relies on that
  // falsy sentinel to omit rather than fabricate a tag.
  readonly htRef: string | null;
  readonly framework: string | null;
  /** The failed command's exit code, `null` when the exec result carried none. */
  readonly exitCode: number | null;

  constructor(
    message: string,
    phase: "install" | "build",
    code: string,
    log = "",
    context: { htRef?: string | null; framework?: string | null; exitCode?: number | null } = {},
  ) {
    super(message);
    this.phase = phase;
    this.code = code;
    this.log = log;
    this.htRef = context.htRef ?? null;
    this.framework = context.framework ?? null;
    this.exitCode = context.exitCode ?? null;
  }
}

/** pnpm codes for a dependency the author named that does not resolve (contract §5). */
const USER_INSTALL_CODES = new Set([
  "ERR_PNPM_NO_MATCHING_VERSION",
  "ERR_PNPM_FETCH_404",
  "ERR_PNPM_SPEC_NOT_SUPPORTED_BY_ANY_RESOLVER",
  "ERR_PNPM_BAD_PM_VERSION",
]);

/** Output that names our infrastructure (network, memory, a killed worker, Next's Google
 *  Fonts fetch) whatever the exit code. A message-text rule: a tool that rewords these
 *  lines moves its failure into the 422 class. These are error codes and tool banners
 *  an author's own output does not print by accident. */
const INFRA_FAILURE_TEXT =
  /ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|heap out of memory|signal SIGKILL|worker exited|`next\/font` error|fonts\.googleapis\.com/i;

/** `fetch failed` (undici) and `Failed to fetch` (browsers) are plain words a build script can
 *  `console.log`, so they name infrastructure only on a line a tool formats as an error
 *  (`TypeError: fetch failed`, `[plugin] fetch failed`, `ERR_X ...`), never on a bare output line.
 *  An author who throws that text as an `Error` is still read as ours. */
const INFRA_FETCH_ERROR_LINE =
  /^\s*(?:npm ERR!\s+|ERR_\w+\s+|\[[^\]\n]+\]\s*|error:\s*|\w*Error:\s*).*\b(?:fetch failed|Failed to fetch)\b/i;

function namesInfrastructure(err: BuildFailure): boolean {
  const cause = err.message.replace(/^(?:build|install) failed:\s*/, "");
  if (INFRA_FAILURE_TEXT.test(`${err.message}\n${err.log}`)) return true;
  return `${cause}\n${err.log}`.split("\n").some((line) => INFRA_FETCH_ERROR_LINE.test(line));
}

/** The demo's own input failed the build (contract §5): client input, answered 422. That
 *  is a build command exiting 1–125, or an install refusing a dependency the author named.
 *  Anything whose output names infrastructure, a signal kill (128+), 126/127 (not
 *  executable, not found), a result without an exit code, and other install failures are ours. */
export function isUserBuildError(err: unknown): boolean {
  if (!(err instanceof BuildFailure)) return false;
  if (namesInfrastructure(err)) return false;
  if (err.phase === "install") return USER_INSTALL_CODES.has(err.code);
  return err.exitCode !== null && err.exitCode > 0 && err.exitCode <= 125;
}

/** Longest `detail` a 422 carries; the full output stays in the Sentry `buildLog`. */
const USER_BUILD_DETAIL_MAX = 300;

/** The one-line build error shown to the author: the cause without its `build failed:`
 *  or `install failed:` prefix, completed from the log when the cause is only headings (`error during build:
 *  Build failed with 1 error:`), with container paths made relative and the length bounded. */
export function userBuildErrorDetail(err: BuildFailure): string {
  let detail = err.message.replace(/^(build|install) failed:\s*/, "");
  const lines = err.log.split("\n").map((l) => l.trim()).filter(Boolean);
  let at = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (detail.endsWith(lines[i]!)) { at = i; break; }
  }
  while (/:\s*$/.test(detail) && at >= 0 && at + 1 < lines.length) {
    at += 1;
    detail = `${detail} ${lines[at]}`;
  }
  detail = detail.split(`${CONTAINER_ROOT}/`).join("");
  return detail.length > USER_BUILD_DETAIL_MAX ? `${detail.slice(0, USER_BUILD_DETAIL_MAX - 1)}…` : detail;
}

/** Describe a failed exec as a one-line cause plus its bounded output. Exported for
 *  `pipeline/failure-log.test.mjs`, which owns the "a message is never a log" rule. */
export function describeBuildFailure(
  phase: "install" | "build",
  r: { stdout?: string; stderr?: string; exitCode?: number },
  context: { htRef?: string | null; framework?: string | null } = {},
): BuildFailure {
  const { cause, tail, code } = execFailureDetail(r, {
    keepLines: BUILD_LOG_LINES,
    maxTailChars: BUILD_LOG_MAX,
    fallback: "no output",
  });
  return new BuildFailure(`${phase} failed: ${cause}`, phase, code, tail, {
    ...context,
    exitCode: typeof r.exitCode === "number" ? r.exitCode : null,
  });
}

/** Sentry tags for a snapshot build failure. A key is OMITTED when its value is
 *  unknown — never emitted as `undefined` or the string "null", which faceting
 *  cannot tell apart from a real value. Deliberately not part of the fingerprint
 *  (see the `BuildFailure` branch in index.ts): version cardinality is unbounded,
 *  and fingerprinting on it would shard the issue per build. */
export function buildFailureTags(err: BuildFailure): Record<string, string> {
  const tags: Record<string, string> = { context: "snapshot-build", build_phase: err.phase };
  if (err.htRef) tags.ht_version = err.htRef;
  if (err.framework) tags.framework = err.framework;
  return tags;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Artifact contents: text for source/markup, raw bytes for binary assets. */
export type ArtifactContents = string | Uint8Array;

/** Byte length of one artifact's contents — `TextEncoder`, the same primitive this
 *  file already uses for a byte count elsewhere (the lite-beacon egress record,
 *  below), rather than `Buffer`, which is not a global in a real Workers isolate. */
function contentsByteLength(contents: ArtifactContents): number {
  return typeof contents === "string" ? new TextEncoder().encode(contents).length : contents.byteLength;
}

/**
 * Turbopack's browser runtime registers each chunk by stripping a compiled
 * "/_next/" prefix from the script's `src` attribute; unmatched srcs keep the
 * prefix and never match the runtime's expected chunk ids. Our demos are
 * served under a path prefix (/d/:id/, /embed/:id/) with root-absolute refs
 * rewritten to relative ("_next/..."), so the prefix never matches, the entry
 * module never executes, and the page stays blank with no console errors.
 * Relax the compiled prefix to the relative form the rewritten HTML serves.
 */
function patchTurbopackRuntime(rel: string, contents: ArtifactContents): ArtifactContents {
  if (typeof contents !== "string" || !rel.endsWith(".js") || !contents.includes("globalThis.TURBOPACK")) {
    return contents;
  }
  return contents.replace(/(\blet [A-Za-z_$][\w$]*=|\bTURBOPACK_CHUNK_BASE_PATH:)"\/_next\/"/, '$1"_next/"');
}

/** A failed exec. `success` is optional in the structural `SandboxLike` above (the
 *  SDK's own `ExecResult` requires it, ours does not), so a result carrying only a
 *  nonzero `exitCode` used to pass `success === false` and let the build run against
 *  an empty node_modules. Both signals count. */
function execFailed(r: { success?: boolean; exitCode?: number }): boolean {
  return r.success === false || (typeof r.exitCode === "number" && r.exitCode !== 0);
}

/**
 * Is this entry document expected to produce no bundle at all? (DEV-2741)
 *
 * True only when it carries a script and none of them names a local file — an inline
 * boot, or a CDN `<script src>`. A document with no script whatsoever is *not* exempt:
 * that is the defect, and by the time a build runs it has already been refused (MCP) or
 * repaired (browser Save), so reaching the builder in that state means something
 * upstream let it through and the loud failure is the point.
 */
function nothingToBundle(entry: BuildEntry, files: Record<string, string>): boolean {
  const html = entry.htmlEntry ? files[entry.htmlEntry] : undefined;
  if (html === undefined) return false;
  return hasAnyScript(html) && localScriptTargets(html).length === 0;
}

/** The build shape the no-JavaScript check below is verified against: a tier-1 example
 *  bundled by `vite build` into a flat `dist/`. */
function isViteTier1(entry: BuildEntry): boolean {
  return entry.tier === 1 && snapshotBuildCommand(entry.buildCommand).trim() === "vite build";
}

/** Run the framework build in a builder container; return { relPath -> contents }. */
export async function runBuild(
  env: Env,
  entry: BuildEntry,
  files: Record<string, string>,
): Promise<Record<string, ArtifactContents>> {
  const sbx = builder(env, `build--${shortId()}`);
  // A build is a container awake window like any other; the finally below books
  // it against the cost ledger whether the build succeeded or threw.
  const startedAt = Date.now();
  try {
    // Diagnostics only (Sentry DEMOS-31): computed once, from `files` — what the
    // container actually installed — not from a threaded htVersion argument. For
    // a PR build the dependency value is the full pkg.pr.new URL, and
    // `handsontableDependencyRef` parses it back to the bare id.
    const failureContext = { htRef: handsontableDependencyRef(files), framework: entry.framework };
    // Write source into /app.
    const dirs = new Set<string>();
    for (const p of Object.keys(files)) {
      const full = CONTAINER_ROOT + (p.startsWith("/") ? p : `/${p}`);
      const dir = full.slice(0, full.lastIndexOf("/"));
      if (dir && dir !== CONTAINER_ROOT) dirs.add(dir);
    }
    for (const d of dirs) { try { await sbx.mkdir(d, { recursive: true }); } catch { /* exists */ } }
    for (const [p, c] of Object.entries(files)) {
      await sbx.writeFile(CONTAINER_ROOT + (p.startsWith("/") ? p : `/${p}`), c);
    }

    let install = await sbx.exec(`sh -lc "cd ${CONTAINER_ROOT} && ${entry.installCommand}"`);
    if (execFailed(install)) {
      // Authoring edits (e.g. re-pinning the Handsontable version) change
      // package.json without regenerating the lockfile, so a frozen install
      // can't succeed. The builder is ephemeral and never persists the
      // lockfile, so falling back to a non-frozen install is safe here
      // (mirrors the live-session policy for custom dependency metadata).
      install = await sbx.exec(
        `sh -lc "cd ${CONTAINER_ROOT} && ${entry.installCommand.replace(" --frozen-lockfile", "")} --no-frozen-lockfile"`,
      );
    }
    if (execFailed(install)) throw describeBuildFailure("install", install, failureContext);

    // Snapshots only need the bundle, not type-checking. Strip leading
    // type-check steps (tsc / vue-tsc) that often fail in ephemeral containers
    // and don't affect the built output.
    // A relative base makes built scripts and stylesheets find their images, fonts and
    // lazy chunks under the demo's path prefix.
    const buildCommand = snapshotBuildCommand(entry.buildCommand) + (isViteTier1(entry) ? " --base=./" : "");
    // Prepend node_modules/.bin so the raw build command resolves local binaries
    // (vite, ng, next, ...) without relying on an npm script.
    const build = await sbx.exec(
      `sh -lc "cd ${CONTAINER_ROOT} && export PATH=${CONTAINER_ROOT}/node_modules/.bin:$PATH && ${buildCommand}"`,
    );
    if (execFailed(build)) throw describeBuildFailure("build", build, failureContext);

    const isRemix = entry.framework === "remix";
    if (isRemix) {
      await sbx.writeFile(`${CONTAINER_ROOT}/${REMIX_INDEX_SCRIPT_PATH}`, REMIX_INDEX_SCRIPT);
      const index = await sbx.exec(`sh -lc "cd ${CONTAINER_ROOT} && ${REMIX_INDEX_COMMAND}"`);
      if (execFailed(index)) throw describeBuildFailure("build", index, failureContext);
    }

    // Resolve the output directory (angular nests under dist/<project>/browser).
    let outDir = `${CONTAINER_ROOT}/${entry.outputDir}`;
    if (entry.outputGlob) {
      const g = await sbx.exec(`sh -lc "ls -d ${CONTAINER_ROOT}/${entry.outputGlob} 2>/dev/null | head -1"`);
      if (g.stdout?.trim()) outDir = g.stdout.trim();
    }

    const list = await sbx.exec(`sh -lc "cd '${outDir}' && find . -type f"`);
    const rels = (list.stdout ?? "")
      .split("\n").map((s) => s.replace(/^\.\//, "").trim()).filter(Boolean);
    if (!rels.length) throw new Error(`build produced no files in ${outDir}`);
    // A build that emits HTML and no JS is the other way a demo comes out blank
    // (DEV-2741): `vite build` reads the entry document, and a document that loads no
    // module gives it nothing to bundle. It exits 0, `dist/` is non-empty, and the
    // artifact is stored as a success — the shape the emptiness check above cannot see.
    //
    // Scoped to the vite tier-1 builds whose output shape is known here. Next (`out/`,
    // with its own runtime patch below), Nuxt (`.output/public`), Astro and Angular
    // (`dist/*/browser`) each emit differently, and a false rejection would break
    // saving for a framework this check was never about.
    // `.mjs`/`.cjs` count: a demo is free to ship a `vite.config` that renames the entry
    // chunk, and `validateMcpFiles` has no opinion about that file.
    //
    // And a document whose only scripts are inline or on a CDN is exempt, because it is
    // *expected* to emit no bundle: `validateHtmlEntry` lets that shape through on
    // purpose (it cannot tell a CDN demo from a mistake), so failing it here would
    // reject on Save — after a billed container boot — a preview that already runs, with
    // a message claiming the page loads no module when it plainly does.
    if (isViteTier1(entry) && !rels.some((rel) => /\.[cm]?js$/i.test(rel)) && !nothingToBundle(entry, files)) {
      throw new Error(
        `build produced no JavaScript in ${outDir}: ${entry.htmlEntry ?? "the HTML entry"} `
        + `loads no module, so the demo would render as an empty page`
        + (entry.entry ? ` — add <script type="module" src="${entry.entry}"></script>` : ""),
      );
    }

    const out: Record<string, ArtifactContents> = {};
    for (const rel of rels) {
      const f = await sbx.readFile(`${outDir}/${rel}`);
      // The SDK auto-detects binary files and returns their content base64-
      // encoded; storing that string verbatim would serve base64 text (fonts,
      // images) — decode back to raw bytes for R2.
      const contents: ArtifactContents = typeof f === "string"
        ? f
        : f.encoding === "base64" || f.isBinary
          ? base64ToBytes(f.content ?? "")
          : (f.content ?? "");
      out[rel] = isRemix && typeof contents === "string"
        ? markDemoRoot(rel, contents, rels)
        : patchTurbopackRuntime(rel, contents);
    }
    return out;
  } finally {
    try { await sbx.destroy(); } catch { /* best effort */ }
    try {
      await recordContainerUsage(env, {
        instanceType: SESSION_INSTANCE_TYPE,
        awakeSeconds: (Date.now() - startedAt) / 1000,
      });
    } catch { /* metering must never fail a build */ }
  }
}

export interface CreateArgs {
  entry: BuildEntry;
  files: Record<string, string>;      // version-injected by the caller (index.ts -> resolveHandsontableVersion)
  htVersion: string;
  title: string;
  description?: string | null;
  createdBy: string;
  forkedFrom?: string | null;
  now: string;                          // ISO timestamp (Workers-safe: passed in)
  id?: string;                          // fixed id (render-ms compat); else random
  visibility?: string;                  // 'unlisted' (default) | 'public'
  prSha?: string | null;                // PR commit to build; undefined asks pkg.pr.new
}

/** Is an identical build already in the cache? The MCP create/update routes ask
 *  before deciding whether the caller can be answered synchronously (a cached
 *  artifact is an R2 copy, not a container boot). */
export async function hasCachedBuild(
  env: Env,
  framework: string,
  htVersion: string,
  files: Record<string, string>,
  prSha?: string | null,
): Promise<boolean> {
  const hash = await filesHash(files);
  const sha = await resolvePrSha(env, htVersion, prSha);
  if (!cacheable(htVersion, sha)) return false;
  const cached = await env.DB.prepare("SELECT r2_prefix FROM build_cache WHERE build_key = ?")
    .bind(buildCacheKey(framework, cacheRef(htVersion, sha), hash)).first<{ r2_prefix: string }>();
  return Boolean(cached);
}

/**
 * Record a demo whose build has not run yet (the async MCP path): park the source
 * snapshot in R2, insert the row as build_status='building', and return the id.
 * `finalize` is the BuildJob alarm calling `updateDemo()`, which flips the row to
 * 'ready'; until then /d and /embed serve the "still building" page. If scheduling
 * fails after this insert, the stale rule in `demoBuildState` is what unsticks the row.
 */
export async function createPendingDemo(env: Env, args: CreateArgs): Promise<{ id: string }> {
  const hash = await filesHash(args.files);
  const id = args.id ?? shortId();
  const r2Prefix = `demos/${id}/`;

  // Parked up front — the alarm reads it, and it is the same snapshot a finished
  // build would store, so /share/:id can show the code while the build runs.
  await env.ARTIFACTS.put(
    `${r2Prefix}__source.json`,
    JSON.stringify({ framework: args.entry.framework, files: args.files }),
    { httpMetadata: { contentType: "application/json" } },
  );

  // The commit being built counts as attempted, so a failed first build is not
  // retried by the first view (pr-refresh.ts).
  await env.DB.prepare(
    `INSERT OR REPLACE INTO demos (id,title,description,framework,tier,ht_version,files_hash,r2_prefix,forked_from,visibility,revoked,created_by,created_at,updated_at,build_status,build_error,ht_attempt_sha)
     VALUES (?,?,?,?,?,?,?,?,?, ?, 0, ?,?,?, ?, ?, ?)`,
  ).bind(
    id, args.title, args.description ?? null, args.entry.framework, args.entry.tier,
    args.htVersion, hash, r2Prefix, args.forkedFrom ?? null, args.visibility ?? "unlisted",
    args.createdBy, args.now, args.now, "building", null, args.prSha ?? null,
  ).run();
  await invalidateDemo(env, id);

  return { id };
}

/**
 * Wrap a `createDemo`/`updateDemo` finalize for the §5 `snapshot.build` point:
 * every synchronous ("inline") or detached-DO ("detached", `snapshot-jobs.ts`'s
 * alarm) call gets exactly one `ok`/`failed` point, timed end to end. A
 * `build_cache` hit that only copies R2 objects still emits `ok` — a cache
 * copy answering near-instantly is a real outcome, not something to hide.
 *
 * `fn` is handed an `addBytes` accumulator so either caller (a fresh build's
 * outputs, or a cache hit's copied objects) can report the built artifact's
 * total size into `bytes` (§5) as it writes each object.
 */
async function withSnapshotBuildPoint<T>(
  env: Env,
  framework: string,
  demoId: string,
  reason: "inline" | "detached",
  fn: (addBytes: (n: number) => void) => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  let bytes = 0;
  try {
    const result = await fn((n) => { bytes += n; });
    // `await`, not `ctx.waitUntil`/`void`: neither `createDemo`/`updateDemo` nor
    // their callers thread an `ExecutionContext` down to here, and `emitPoint`'s
    // own doc says a local ClickHouse-shim write only survives past the response
    // under `waitUntil` — an unawaited write here would race the handler's
    // return and could be cancelled before the local sink's HTTP POST lands
    // (never throws either way, so this cannot turn a build failure silent).
    await emitPoint(
      env,
      "snapshot.build",
      { count: 1, duration_ms: Date.now() - startedAt, bytes },
      { framework, outcome: "ok", reason, demo_id: demoId },
    );
    return result;
  } catch (err) {
    await emitPoint(
      env,
      "snapshot.build",
      { count: 1, duration_ms: Date.now() - startedAt },
      { framework, outcome: "failed", reason, demo_id: demoId },
    );
    throw err;
  }
}

/** Build (or reuse cached build), store to R2, insert into D1, return the demo id.
 *  `buildReason` picks the §5 `snapshot.build` reason this finalize reports under —
 *  callers on the synchronous request path leave it at its default `"inline"`;
 *  `snapshot-jobs.ts`'s DO alarm passes `"detached"`. */
export async function createDemo(
  env: Env,
  args: CreateArgs,
  buildReason: "inline" | "detached" = "inline",
): Promise<{ id: string }> {
  const id = args.id ?? shortId();
  const hash = await filesHash(args.files);
  // A create mints a fresh id per attempt, so one author retrying Save on the same broken
  // source would read as many demos. The source hash repeats across those retries.
  const demoKey = args.id ?? `src-${hash.slice(0, 12)}`;
  return withSnapshotBuildPoint(env, args.entry.framework, demoKey, buildReason, async (addBytes) => {
    const sha = await resolvePrSha(env, args.htVersion, args.prSha);
    const buildKey = buildCacheKey(args.entry.framework, cacheRef(args.htVersion, sha), hash);

    // Reuse a prior identical build if present.
    const useCache = cacheable(args.htVersion, sha);
    const cached = useCache
      ? await env.DB.prepare("SELECT r2_prefix FROM build_cache WHERE build_key = ?")
        .bind(buildKey).first<{ r2_prefix: string }>()
      : null;

    const r2Prefix = `demos/${id}/`;

    if (cached) {
      // Copy the cached artifact under the new id's prefix (cheap; keeps ids independent).
      const src = cached.r2_prefix;
      const listed = await env.ARTIFACTS.list({ prefix: src });
      for (const obj of listed.objects) {
        const body = await env.ARTIFACTS.get(obj.key);
        if (body) {
          const rel = obj.key.slice(src.length);
          await env.ARTIFACTS.put(r2Prefix + rel, body.body);
          // `body.size` is the real R2 byte length. Excludes a `__`-prefixed
          // rel (`__source.json`, `__job.json`): those are private files, not
          // the artifact, and would inflate "the built artifact's total size".
          if (!rel.split("/").some((seg) => seg.startsWith("__"))) addBytes(body.size);
        }
      }
    } else {
      const built = await runBuild(env, args.entry, buildFiles(args.files, args.htVersion, sha));
      for (const [rel, contents] of Object.entries(built)) {
        await env.ARTIFACTS.put(r2Prefix + rel, contents, {
          httpMetadata: { contentType: contentTypeFor(rel) },
        });
        addBytes(contentsByteLength(contents));
      }
      if (useCache) {
        await env.DB.prepare("INSERT OR REPLACE INTO build_cache (build_key, r2_prefix, created_at) VALUES (?,?,?)")
          .bind(buildKey, r2Prefix, args.now).run();
      }
    }

    // Store the source snapshot (for forking a saved demo). Served only via the
    // authenticated /api/demos/:id/source route, never as a public /d asset.
    await env.ARTIFACTS.put(
      `${r2Prefix}__source.json`,
      JSON.stringify({ framework: args.entry.framework, files: args.files }),
      { httpMetadata: { contentType: "application/json" } },
    );

    await env.DB.prepare(
      `INSERT OR REPLACE INTO demos (id,title,description,framework,tier,ht_version,files_hash,r2_prefix,forked_from,visibility,revoked,created_by,created_at,updated_at,ht_built_sha,ht_attempt_sha)
       VALUES (?,?,?,?,?,?,?,?,?, ?, 0, ?,?,?, ?,?)`,
    ).bind(
      id, args.title, args.description ?? null, args.entry.framework, args.entry.tier,
      args.htVersion, hash, r2Prefix, args.forkedFrom ?? null, args.visibility ?? "unlisted",
      args.createdBy, args.now, args.now, sha, sha,
    ).run();
    await invalidateDemo(env, id);

    return { id };
  });
}

export interface UpdateArgs {
  id: string;
  entry: BuildEntry;
  files: Record<string, string>;   // version-injected by the caller (index.ts -> resolveHandsontableVersion)
  htVersion: string;
  /** Metadata, only when the request actually carried it. Absent means "leave the
   *  stored value alone", and that distinction is load-bearing (DEV-2495): a
   *  rebuild runs a container and takes seconds to minutes, so its caller read the
   *  row long before this writes. Passing that stale row's title back in — which is
   *  what a required field forces — reverts any rename committed in the meantime,
   *  the metadata-writer race one level down from the client. */
  title?: string;
  description?: string | null;
  now: string;
  /** PR commit to build; undefined asks pkg.pr.new (see CreateArgs). */
  prSha?: string | null;
}

/** Rebuild a saved demo in place (edit-page Save): re-run the build for the new
 *  code, overwrite the demo's R2 artifacts + source snapshot, and update its row.
 *  The demo id, prefix, owner, and lineage are preserved. `buildReason` picks the
 *  §5 `snapshot.build` reason this finalize reports under — synchronous callers
 *  (the edit-page Save and MCP-fix routes in index.ts) leave it at its default
 *  `"inline"`; `snapshot-jobs.ts`'s DO alarm, finalizing both a create and a
 *  rebuild, passes `"detached"`. */
export async function updateDemo(
  env: Env,
  args: UpdateArgs,
  buildReason: "inline" | "detached" = "inline",
): Promise<void> {
  return withSnapshotBuildPoint(env, args.entry.framework, args.id, buildReason, async (addBytes) => {
    const hash = await filesHash(args.files);
    const sha = await resolvePrSha(env, args.htVersion, args.prSha);
    const buildKey = buildCacheKey(args.entry.framework, cacheRef(args.htVersion, sha), hash);
    const r2Prefix = `demos/${args.id}/`;

    const useCache = cacheable(args.htVersion, sha);
    const cached = useCache
      ? await env.DB.prepare("SELECT r2_prefix FROM build_cache WHERE build_key = ?")
        .bind(buildKey).first<{ r2_prefix: string }>()
      : null;

    if (cached && cached.r2_prefix !== r2Prefix) {
      const src = cached.r2_prefix;
      const listed = await env.ARTIFACTS.list({ prefix: src });
      for (const obj of listed.objects) {
        const body = await env.ARTIFACTS.get(obj.key);
        if (body) {
          const rel = obj.key.slice(src.length);
          await env.ARTIFACTS.put(r2Prefix + rel, body.body);
          // Same `__`-prefix exclusion as createDemo's own copy loop above.
          if (!rel.split("/").some((seg) => seg.startsWith("__"))) addBytes(body.size);
        }
      }
    } else if (!cached) {
      const built = await runBuild(env, args.entry, buildFiles(args.files, args.htVersion, sha));
      for (const [rel, contents] of Object.entries(built)) {
        await env.ARTIFACTS.put(r2Prefix + rel, contents, {
          httpMetadata: { contentType: contentTypeFor(rel) },
        });
        addBytes(contentsByteLength(contents));
      }
      if (useCache) {
        await env.DB.prepare("INSERT OR REPLACE INTO build_cache (build_key, r2_prefix, created_at) VALUES (?,?,?)")
          .bind(buildKey, r2Prefix, args.now).run();
      }
    }
    // (cached && cached.r2_prefix === r2Prefix): identical code already built here —
    // nothing is written, so nothing to add; `bytes` reports 0 for this outcome.

    await env.ARTIFACTS.put(
      `${r2Prefix}__source.json`,
      JSON.stringify({ framework: args.entry.framework, files: args.files }),
      { httpMetadata: { contentType: "application/json" } },
    );

    // Built column by column so an absent title or description is *not written*,
    // rather than written back as whatever the row held when the rebuild started.
    // A completed rebuild is a ready demo whatever state preceded it, so the build
    // columns reset unconditionally — this is also how the async path (BuildJob's
    // alarm calls this function) flips 'building' to 'ready'.
    const sets = ["ht_version=?", "files_hash=?", "updated_at=?", "build_status='ready'", "build_error=NULL", "ht_built_sha=?", "ht_attempt_sha=?"];
    const binds: unknown[] = [args.htVersion, hash, args.now, sha, sha];
    if (args.title !== undefined) { sets.push("title=?"); binds.push(args.title); }
    if (args.description !== undefined) { sets.push("description=?"); binds.push(args.description ?? null); }
    await env.DB.prepare(`UPDATE demos SET ${sets.join(", ")} WHERE id=?`).bind(...binds, args.id).run();
    await invalidateDemo(env, args.id);
  });
}

export async function getDemo(env: Env, id: string): Promise<DemoRow | null> {
  const cacheKey = `demo:${id}`;
  // A KV key is capped at 512 bytes; no minted id is near that, so an overlong one is a miss.
  if (!kvKeyFits(cacheKey)) return null;
  const cached = await env.CACHE.get(cacheKey, "json");
  if (cached) return cached as DemoRow;
  const row = await env.DB.prepare("SELECT * FROM demos WHERE id = ?").bind(id).first<DemoRow>();
  // KV allows one write per key per second, so a burst of cold reads can be refused; the row is still good.
  if (row) await env.CACHE.put(cacheKey, JSON.stringify(row), { expirationTtl: 300 }).catch(() => {});
  return row;
}

export async function invalidateDemo(env: Env, id: string): Promise<void> {
  await env.CACHE.delete(`demo:${id}`);
}

export interface DemoSource {
  framework: string;
  files: Record<string, string>;
}

/**
 * Repair a *stored* snapshot whose HTML entry loads no module at all (DEV-2741).
 *
 * `create_demo` published demos whose `/index.html` was a bare `<div id="grid"></div>`.
 * Nothing between the request and the artifact noticed, so they were saved, built and
 * served as an empty page — the Tier-1 bundler takes the HTML file as the sandbox entry
 * and walks its `<script src>` tags, and `vite build` reads the same document. The write
 * gate now refuses that payload (`validateHtmlEntry`), which does nothing for the demos
 * already stored, so they are repaired the first time their source is read.
 *
 * Repairing on read rather than in a migration costs nothing for the demos that are
 * already fine, and needs no list of the ones that are not.
 *
 * The `/d/:id` artifact is not repaired here — it has no bundle for the tag to point at,
 * so it needs a real rebuild, which the next Save (or `update_demo`) performs against
 * these repaired files.
 */
/**
 * The file map with an entry `<script>` added to the HTML entry when it has none
 * (DEV-2741) — the same object back when there is nothing to do, which is every demo
 * that was authored correctly.
 *
 * `ensureEntryScript` fires only for a document with *no* script of any kind, which is
 * never a shape that renders: the Tier-1 bundler takes the HTML file as the sandbox
 * entry and builds its module graph from that document's `<script src>` tags, and
 * `vite build` reads the same document on the `/d/:id` path. A demo booting some other
 * module, or from an inline or CDN script, is returned untouched.
 */
export function withEntryScript(
  framework: string,
  files: Record<string, string>,
): Record<string, string> {
  const cfg = BUILD_CONFIG[framework];
  // Only a vite HTML entry declares its own module; Angular's does not, and writing a
  // tag into it would break a document that was always correct (`htmlEntryLoadsModule`).
  if (!cfg || !cfg.htmlEntry || !htmlEntryLoadsModule(cfg)) return files;
  const html = files[cfg.htmlEntry];
  // No HTML entry, or no module to point the tag at: not something to guess at.
  if (html === undefined || files[cfg.entry] === undefined) return files;
  const repaired = ensureEntryScript(html, cfg.entry);
  return repaired === html ? files : { ...files, [cfg.htmlEntry]: repaired };
}

async function repairEntryScript(env: Env, row: DemoRow, src: DemoSource): Promise<DemoSource> {
  const files = withEntryScript(src.framework, src.files);
  if (files === src.files) return src;
  const next: DemoSource = { ...src, files };
  try {
    await env.ARTIFACTS.put(`${row.r2_prefix}__source.json`, JSON.stringify(next), {
      httpMetadata: { contentType: "application/json" },
    });
  } catch {
    // Serving a demo that renders matters more than persisting the repair; the next
    // read tries again.
  }
  return next;
}

/** Source snapshot for forking a saved demo: { framework, files }. */
export async function getDemoSource(env: Env, id: string): Promise<DemoSource | null> {
  const row = await getDemo(env, id);
  if (!row || row.revoked) return null;
  const obj = await env.ARTIFACTS.get(`${row.r2_prefix}__source.json`);
  if (!obj) return null;
  return repairEntryScript(env, row, JSON.parse(await obj.text()) as DemoSource);
}

/** §5's closed `serve.*` outcome set — `2xx`/`304`/`4xx`/`5xx`, never `3xx`:
 *  `serveDemoAsset` never itself answers a redirect. `null` skips the point
 *  entirely (`toAePoint` would otherwise throw on an out-of-enum value). */
export function serveOutcome(status: number): "2xx" | "304" | "4xx" | "5xx" | null {
  if (status === 304) return "304";
  if (status >= 200 && status < 300) return "2xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 500 && status < 600) return "5xx";
  return null;
}

/** File extensions that never end a client-side route. */
const FILE_EXTENSIONS = new Set([
  ...Object.keys(CONTENT_TYPES),
  "avif", "bmp", "cjs", "csv", "env", "eot", "htm", "mp3", "mp4", "otf", "pdf", "php", "webm", "webmanifest", "xml", "zip",
]);

/** Builds that write one document per route and ship no client-side router, unlike Nuxt's. */
const PRERENDERED_FRAMEWORKS = new Set([...NEXT_FRAMEWORKS, "astro"]);

/**
 * Whether a path with no object of its own may be a client-side route, answered
 * with `index.html`. Anything else must be a 404: a 200 document at every path
 * gives a crawler an endless supply of nested URLs.
 */
function mayBeClientRoute(framework: string, path: string): boolean {
  if (PRERENDERED_FRAMEWORKS.has(framework)) return false;
  const last = path.split("/").pop() ?? "";
  const dot = last.lastIndexOf(".");
  // Known extensions only, so a route like `/users/john.doe` still works.
  return dot === -1 || !FILE_EXTENSIONS.has(last.slice(dot + 1).toLowerCase());
}

/** Serve a built static asset for /d/:id/* (or /embed/:id/*). */
export async function serveDemoAsset(
  env: Env,
  ctx: ExecutionContext,
  id: string,
  subpath: string,
  opts: { embed: boolean; prRefresh?: (row: DemoRow) => Promise<PrRefresh | null> },
): Promise<Response> {
  // T9 (DEV-2163) gave the user-facing 404/410 a branded HTML body. Statuses and triggers are
  // unchanged; only document-ish requests get the page, so a missing hashed asset
  // still answers in plain text (`wantsHtmlError`). Inside `/embed/:id` the page
  // renders in someone else's docs article, so it gets no "back to" link.
  const html = wantsHtmlError(subpath);
  const homeUrl = opts.embed ? undefined : "/";

  // `serve.d`/`serve.embed` (contract §5) counts a *document* view — never
  // an individual asset under the same prefix, or every build would inflate
  // the count by however many files it emits. `isDocRequest` covers every
  // early-return branch; the HTML branch also records unconditionally for a
  // resolved `hitPath` ending in `.html` (a client-routed SPA's deep link
  // still falls through to `index.html`, a real document view). The
  // non-HTML branch never calls `record` — always an asset.
  //
  // Written here rather than at the `index.ts` call site: this is the one
  // place that knows both the real served bytes and the outcome for every
  // branch, without a second body read. Never blocks the response
  // (`ctx.waitUntil`).
  const isDocRequest = subpath === "";
  const metric = opts.embed ? "serve.embed" : "serve.d";
  const record = (status: number, bytes: number, demoId: string = id): void => {
    const outcome = serveOutcome(status);
    if (!outcome) return;
    ctx.waitUntil(emitPoint(env, metric, { count: 1, bytes }, { outcome, demo_id: demoId }));
  };

  const row = await getDemo(env, id);
  if (!row) {
    // `id` is the URL-supplied, unresolved id — writing it into `demo_id`
    // would let a crawler stuff arbitrary strings into that column. An empty
    // `demo_id` still counts the 404 view, just attributes it to nothing.
    if (isDocRequest) record(404, 0, "");
    return html
      ? errorPageResponse({
          status: 404,
          title: "Demo not found",
          body: "This link doesn't point at a demo. It may have been mistyped, or the demo may never have existed.",
          homeUrl,
        })
      : new Response("Not found", { status: 404 });
  }
  if (row.revoked) {
    if (isDocRequest) record(410, 0);
    return html
      ? errorPageResponse({
          status: 410,
          title: "This demo has been revoked",
          body: "Its owner deleted it, so the link no longer resolves. Nothing here is recoverable from this page.",
          homeUrl,
        })
      : new Response("This demo has been revoked.", { status: 410 });
  }

  // Before the artifact read, so a rebuild finishing in between serves its new
  // document rather than the one read before it.
  let refresh: PrRefresh | null = null;
  if (isDocRequest && opts.prRefresh) {
    try {
      refresh = await opts.prRefresh(row);
    } catch (err) {
      // A refresh that cannot be decided must never cost the demo its last good build.
      console.warn(`[pr-build] refresh check for ${id} failed, serving the current build:`, err);
    }
  }

  const clean = subpath.replace(/^\/+/, "");
  // Never serve the private source snapshot as a public asset. Stays plain text:
  // every `__`-prefixed path is a file request, never a document one — and
  // `isDocRequest` is always false here too (a `__`-prefixed segment requires
  // a non-empty `subpath`), so this never records regardless.
  if (clean.split("/").some((seg) => seg.startsWith("__"))) {
    if (isDocRequest) record(404, 0);
    return new Response("Not found", { status: 404 });
  }
  const own = clean === "" ? ["index.html"] : [clean, `${clean}/index.html`];
  if (clean !== "" && PRERENDERED_FRAMEWORKS.has(row.framework)) own.push(`${clean}.html`);
  const fallbackAllowed = clean !== "" && mayBeClientRoute(row.framework, clean);
  // R2 throws on an object key over 1024 bytes; an overlong path cannot name an object, so skip it.
  const candidates = (fallbackAllowed ? [...own, "index.html"] : own)
    .filter((c) => r2KeyFits(row.r2_prefix + c));

  let obj: R2ObjectBodyText | null = null;
  let hitPath = "index.html";
  for (const c of candidates) {
    obj = await env.ARTIFACTS.get(row.r2_prefix + c);
    if (obj) { hitPath = c; break; }
  }
  const isFallback = obj !== null && !own.includes(hitPath);
  // The build states below describe a demo with no artifact at all; a path missing from
  // an artifact that exists is a 404 even while a rebuild runs or after one failed.
  const missingFromArtifact = !obj && clean !== "" && !fallbackAllowed
    && (await env.ARTIFACTS.head(`${row.r2_prefix}index.html`)) !== null;
  // Nothing to serve. Before 0007 that could only mean a
  // build that never uploaded or a path the framework build never emitted; the
  // async MCP path adds two legitimate ways to be here — the first build is still
  // running, or it failed and there was no earlier artifact to keep serving. The
  // build columns say which. Checked only when serving found nothing: a demo
  // whose *rebuild* is running or just failed keeps serving its previous build,
  // exactly as the synchronous Save always has. The status flip reaches this read
  // because updateDemo/markSnapshotFailed both invalidate the KV row cache.
  if (!obj) {
    // A refresh claimed for a demo whose first build failed is a first build again.
    const buildState = refresh ? "building" : missingFromArtifact ? "ready" : demoBuildState(row, Date.now());
    if (buildState === "building") {
      if (isDocRequest) record(503, 0);
      return html
        ? errorPageResponse({
            status: 503,
            title: "This demo is still building",
            body: "Its first build is running right now — usually a minute or two. This page refreshes itself until the demo is ready.",
            homeUrl,
            refreshSeconds: 10,
          })
        : new Response("This demo is still building. Retry shortly.", {
            status: 503,
            headers: { "Retry-After": "10" },
          });
    }
    if (buildState === "failed") {
      if (isDocRequest) record(500, 0);
      return html
        ? errorPageResponse({
            status: 500,
            title: "This demo's build failed",
            body: "The last build of this demo did not succeed, so there is nothing to serve yet. Its owner can fix the code and rebuild it — the link stays the same.",
            homeUrl,
          })
        : new Response("This demo's build failed.", { status: 500 });
    }
    if (isDocRequest) record(404, 0);
    return html
      ? errorPageResponse({
          status: 404,
          title: "Page not found",
          body: "This demo exists, but it has nothing to serve at this path.",
          homeUrl,
        })
      : new Response("Not found", { status: 404 });
  }

  // A PR demo whose PR has moved on waits for the rebuild instead of showing a
  // reviewer the old commit as if it were current.
  if (refresh) {
    record(503, 0);
    return errorPageResponse({
      status: 503,
      title: "Updating to the latest commit",
      body: `Pull request #${refresh.pr} has a newer commit (${refresh.sha.slice(0, 7)}) than this demo was built from. It is rebuilding now — usually a minute or two. This page refreshes itself until the demo is ready.`,
      homeUrl,
      refreshSeconds: 10,
    });
  }

  const headers = new Headers();
  headers.set("Content-Type", contentTypeFor(hitPath));
  // Hashed assets are immutable; the HTML entry is re-served under the same URL
  // after an edit/rebuild, so it must not be cached long (or header changes and
  // saved edits would never reach clients).
  headers.set(
    "Cache-Control",
    hitPath.endsWith(".html") ? "public, max-age=0, must-revalidate" : "public, max-age=31536000, immutable",
  );
  if (opts.embed) {
    headers.set("Content-Security-Policy", `frame-ancestors ${env.EMBED_ALLOWED_ANCESTORS}`);
  } else {
    // Allow our own same-origin /share/:id page to frame the built demo, but no
    // third-party site (the docs embed goes through /embed/:id instead).
    headers.set("Content-Security-Policy", "frame-ancestors 'self'");
    headers.set("X-Frame-Options", "SAMEORIGIN");
  }

  const base = `/${opts.embed ? "embed" : "d"}/${row.id}/`;
  const marked = hasDemoRoot(row.framework, hitPath);

  // The demo is served under a path prefix (/d/:id/ or /embed/:id/), but framework
  // builds emit root-absolute asset refs (src="/assets/...", href="/_next/..."),
  // which would escape the prefix and hit the SPA at the site root. Rewrite the
  // HTML entry's root-absolute refs to relative so they resolve under the prefix
  // (the /d/:id -> /d/:id/ redirect guarantees a trailing slash to resolve against).
  // The fallback document sits at an arbitrary depth, so its refs are anchored instead.
  if (hitPath.endsWith(".html")) {
    // The colour-scheme receiver rides along with the root-path fix (DEV-2561):
    // `/d/:id` is what full mode frames, and a maximised demo that stopped
    // following the shell would be a visible seam against the pane it came from.
    // Inert wherever nothing posts to it — `/embed/:id` on the documentation site
    // is framed by a page that never sends the message.
    //
    // ADR §C.5: the standalone lite reporter rides the same seam, last —
    // after the scheme/root-path rewrites settle the document's final shape, so
    // its `insertInjectedTag` head/body detection sees exactly what ships.
    const source = await obj.text();
    const rooted = isFallback ? anchorHtmlRefs(source, base) : rewriteHtmlRoots(source);
    const settled = injectWebpackPublicPath(row.framework, marked ? resolveDemoRoot(rooted, base) : rooted);
    const withScheme = injectSchemeIntoHtml(settled);
    // R2 objects `env.ARTIFACTS.put` never carry a `Content-Encoding` (this
    // Worker's own puts never set one) — `null` is always the real answer
    // here, not a guess; the guard still runs, the same defence-in-depth
    // `injectMonitor` keeps for a Tier-2 proxy response that could carry one.
    const withLite = injectLiteHtml(withScheme, headers.get("Content-Type") ?? "text/html", null, {
      surface: opts.embed ? "embed" : "d",
      demo: id,
      ht: htMajorFromVersion(row.ht_version),
      fw: row.framework,
    });
    // Unconditional — a resolved `.html` is a document view even when
    // `subpath` was not empty (the client-routed-SPA fallback case above).
    record(200, new TextEncoder().encode(withLite).length);
    return new Response(withLite, { headers });
  }
  // No `record` here on purpose: everything that reaches this
  // return is a non-HTML asset — a JS chunk, a font, an image — never the
  // document itself, and counting one point per asset would inflate
  // `serve.d`/`serve.embed` by however many files a build happens to emit.
  if (marked) return new Response(resolveDemoRoot(await obj.text(), base), { headers });
  if (mayNameRootFiles(row.framework, hitPath)) {
    return new Response(anchorRootFiles(hitPath, await obj.text(), base), { headers });
  }
  return new Response(obj.body, { headers });
}

/** Strip a single leading slash from src/href/srcset/url() targets so root-absolute
 *  asset references resolve relative to the demo's path prefix. Leaves
 *  protocol-relative (//) and absolute (http(s)://, data:) URLs untouched.
 *  Also rewrites "/_next/..." refs inside inline scripts (React flight
 *  payload): the client runtime inserts stylesheet/font/chunk links from
 *  those strings verbatim, and root-absolute ones would escape the demo's
 *  path prefix and 404 — which silently blocks hydration commit. */
function rewriteHtmlRoots(html: string): string {
  return html
    .replace(/(\s(?:src|href)\s*=\s*)(["'])\/(?!\/)/gi, "$1$2")
    .replace(/(\s(?:image)?srcset\s*=\s*)("[^"]*"|'[^']*')/gi, (_match, before: string, value: string) =>
      before + value.replace(/(^["']\s*|,\s*)\/(?!\/)/g, "$1"))
    .replace(/(url\(\s*(?:["']|&quot;|&#x27;)?)\/(?!\/)/gi, "$1")
    .replace(/\\"\/_next\//g, '\\"_next/')
    .replace(/"\/_next\//g, '"_next/');
}

/** The start of a ref that points into the build: `/x`, `./x` or `x`, but not `//`, `../`, `#`, `?` or `scheme:`. */
const BUILD_REF = String.raw`(?:\/(?!\/)|\.\/|(?![a-z][a-z0-9+.-]*:)(?=[^\s"'<>()#?/.\\{$&]))`;
const ATTR_REF = new RegExp(String.raw`(\s(?:src|href)\s*=\s*["']?\s*)${BUILD_REF}`, "gi");
/** One opening tag; a quoted attribute value may contain `>`. */
const OPEN_TAG = String.raw`<[a-z](?:"[^"]*"|'[^']*'|[^"'>])*>`;
const OPEN_TAGS = new RegExp(OPEN_TAG, "gi");
const LEADING_TAG = new RegExp(`^${OPEN_TAG}`, "i");
const CSS_REF = new RegExp(String.raw`(url\(\s*["']?\s*)${BUILD_REF}`, "gi");

/**
 * Point the refs of an `index.html` served at a deeper path at the demo's own root,
 * where the build expects them to resolve. Script bodies are left as built. Not for
 * documents served at their own path: a stored Turbopack runtime matches the raw
 * `src="_next/…"` (`patchTurbopackRuntime`).
 */
function anchorHtmlRefs(html: string, base: string): string {
  const withBase = (_match: string, before: string): string => before + base;
  const anchor = (markup: string): string => markup
    .replace(OPEN_TAGS, (tag) => tag.replace(ATTR_REF, withBase))
    .replace(CSS_REF, withBase);
  return html.split(/(?=<script\b)/i).map((chunk) => {
    if (!/^<script\b/i.test(chunk)) return anchor(chunk);
    const bodyStart = LEADING_TAG.exec(chunk)?.[0].length ?? 0;
    const bodyLength = chunk.slice(bodyStart).search(/<\/script/i);
    const end = bodyLength === -1 ? chunk.length : bodyStart + bodyLength;
    return anchor(chunk.slice(0, bodyStart)) + chunk.slice(bodyStart, end) + anchor(chunk.slice(end));
  }).join("");
}

// R2 types (avoid importing the heavy generated types here).
interface R2ObjectBodyText { body: ReadableStream; text(): Promise<string>; size: number; }
