// SandpackRuntime — Tier-1 engine. Wraps @codesandbox/sandpack-client (the
// classic, client-side, in-browser bundler) behind the DemoRuntime interface.
// No server, no per-view cost. Phase 1 targets Sandpack's hosted bundler; set
// `bundlerURL` to a self-hosted deployment for Phase 2 (docs/self-host-bundler.md).
//
// White-label: showOpenInCodeSandbox is disabled and no CodeSandbox marks are
// surfaced. Sandpack is Apache-2.0 — license notice stays in source only.
//
// DOM-only: imported via the "@handsontable/demo-runtime/sandpack" subpath so it
// is never bundled into the (non-DOM) sharing Worker.

import { loadSandpackClient } from "@codesandbox/sandpack-client";
import type {
  CatalogEntry,
  DemoRuntime,
  FilesMap,
  HandsontableVersionRef,
  SandpackBundlerUnreachableEvent,
  SandpackCompileErrorEvent,
  SandpackCompileTimingEvent,
  WriteFileOptions,
} from "./types.js";
// Re-exported so existing `@handsontable/demo-runtime/sandpack` importers
// (`apps/authoring/src/telemetry/metrics.ts`) keep working — the interfaces
// themselves live in `types.ts`, so `DemoRuntime` can name the hook methods
// without a circular import.
export type {
  SandpackBundlerUnreachableEvent,
  SandpackCompileErrorEvent,
  SandpackCompileTimingEvent,
} from "./types.js";
import { isCompilerUnavailable, isTranspileFailure, transpileFilesForParcel } from "./transpile.js";
import { applyDepShims } from "./dep-shims.js";
import { HTML_ENTRY_ENVS, resolveSandboxEntry, toParcelEntry } from "./sandbox-entry.js";
import {
  MONITOR_COMPILE_MESSAGE_MAX,
  REPORTER_MODULE_LINE,
  injectReporter,
  postMonitorReset,
  redactPreviewHosts,
  truncateMessage,
} from "./monitor.js";
import { injectSchemeReceiver } from "./scheme.js";
import { injectPreviewLicenseKey } from "./license-key.js";
import { ensureEntryScript } from "./entry-script.js";
import { injectHeadAssets, stripInjectedHeadAssets } from "./head-assets.js";
import { applyHandsontableCss, applyHandsontableVersion } from "./version.js";

// Re-exported here rather than through a `./transpile` subpath: this is the DOM entry the
// authoring shell already imports, and the compiler-load failure is only reachable through
// it. The shell needs the predicate to classify the error and `rearmCompilerLoad` to give
// *Restart preview* one more attempt (DEV-2569).
export { isCompilerUnavailable, rearmCompilerLoad } from "./transpile.js";

// Derive Sandpack's option/setup types straight from the loader signature so we
// don't depend on the package's exported type names staying stable.
type SandpackClientInstance = Awaited<ReturnType<typeof loadSandpackClient>>;
type SandboxSetup = Parameters<typeof loadSandpackClient>[1];
type ClientOptions = Parameters<typeof loadSandpackClient>[2];

export interface SandpackRuntimeOptions {
  /** The shell's preview-iframe slot. Sandpack renders the preview into it. */
  iframe: HTMLIFrameElement;
  /** Phase-1 hosted bundler by default; set to a self-hosted URL for Phase 2. */
  bundlerURL?: string;
  /** Pin Handsontable to this version before mounting. */
  version?: HandsontableVersionRef;
  /**
   * Inject the demo-runtime monitor into the preview (DEV-2527). Passed in rather
   * than read from the environment here: this package is also loaded by the
   * (non-DOM) sharing Worker, and the flag lives in the app's build.
   */
  monitor?: boolean;
}

/**
 * DEV-2129: `parcel` is the only classic-bundler environment that shares
 * Handsontable's internal module registry across entry points — under the
 * `create-react-app(-typescript)` environments the registry is duplicated, so
 * plugin registration never reaches the grid (`getPlugin()` returns undefined,
 * context menu / sorting / dialog etc. are silently dead). Route every Tier-1
 * sandbox through `parcel`; its 2018-era transpiler can't parse TS/JSX/ES2018+,
 * so sources are pre-compiled client-side (see transpile.ts) before mounting.
 */
function normalizeEnv(env: string | null | undefined): string | undefined {
  if (env === "create-react-app" || env === "create-react-app-typescript") return "parcel";
  return env ?? undefined;
}

/**
 * Strip `<base>` tags from HTML files. A `<base href=".">` (used by some Vite
 * examples) breaks relative URL resolution inside the bundler's preview iframe,
 * leaving a blank preview even though the code compiled.
 */
function sanitizeHtml(files: FilesMap): FilesMap {
  let changed = false;
  const out: FilesMap = {};
  for (const [path, code] of Object.entries(files)) {
    if (path.toLowerCase().endsWith(".html") && /<base\b[^>]*>/i.test(code)) {
      out[path] = code.replace(/<base\b[^>]*>\s*/gi, "");
      changed = true;
    } else {
      out[path] = code;
    }
  }
  return changed ? out : files;
}

/**
 * The in-browser bundler only resolves top-level dependencies, but
 * handsontable's dist requires `@swc/helpers` at runtime (normally pulled in as
 * handsontable's own npm dependency). Add it explicitly so the bundler fetches
 * it. Extend this map if other transitive runtime deps surface.
 */
function ensureSandpackDeps(files: FilesMap): FilesMap {
  const raw = files["/package.json"];
  if (raw === undefined) return files;
  let pkg: { dependencies?: Record<string, string>; [k: string]: unknown };
  try {
    pkg = JSON.parse(raw);
  } catch {
    return files;
  }
  const deps: Record<string, string> = { ...(pkg.dependencies ?? {}) };
  // handsontable's dist needs @swc/helpers at runtime.
  if (deps.handsontable && !deps["@swc/helpers"]) deps["@swc/helpers"] = "^0.5.17";
  // @handsontable/pikaday needs pikaday, which needs moment (+ jquery for the
  // jquery build). The in-browser bundler doesn't pull nested deps, so add them.
  if (deps["@handsontable/pikaday"]) {
    if (!deps.pikaday) deps.pikaday = "^1.8.2";
    if (!deps.moment) deps.moment = "^2.30.1";
    if (!deps.jquery) deps.jquery = "^3.7.1";
  }
  // Upstream pikaday (what docs examples import after DEV-2180) resolves moment
  // through `try { require('moment') }` in its UMD wrapper. Today's examples
  // import moment themselves; this only covers a picker-only example.
  else if (deps.pikaday && !deps.moment) {
    deps.moment = "^2.30.1";
  }
  return { ...files, "/package.json": JSON.stringify({ ...pkg, dependencies: deps }, null, 2) + "\n" };
}

/**
 * Which runtime instance last pointed a given iframe. The mount effect disposes the old
 * runtime and mounts a new one on the *same* iframe, so "am I disposed?" is not enough to
 * decide whether blanking is safe — the successor may already own the frame.
 */
const IFRAME_OWNER = new WeakMap<HTMLIFrameElement, object>();

/** Same paths, same contents. Compared key by key rather than by serialising both maps:
 *  this runs on every keystroke, and a sandbox carries the compiled sources *and* the
 *  dependency shims — hundreds of KB it would be pointless to stringify to learn that one
 *  character changed. */
function sameFiles(a: FilesMap, b: FilesMap | null): boolean {
  if (b === null) return false;
  const paths = Object.keys(a);
  if (paths.length !== Object.keys(b).length) return false;
  return paths.every((path) => a[path] === b[path]);
}

/**
 * A compile diagnostic from the in-browser bundler, as reported to the shell.
 *
 * Named, because it is the exception type Sentry puts in the issue title: a bare
 * `Error` there reads as an application crash, and the first line of a bundler
 * message about visitor-authored code was in fact read that way once (DEV-2550 was
 * filed against the app for text the bundler produced about a demo's own source).
 *
 * Always constructed from a string, never wrapped around an error the handler was
 * handed — see `boundCompileMessage`.
 */
export class SandpackCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandpackCompileError";
  }
}

/**
 * A `show-error` the bundler raised for a module that had already started evaluating
 * — i.e. the demo *ran* and threw (DEV-2552).
 *
 * Deliberately a sibling of `SandpackCompileError`, not a subclass: the whole point of
 * the distinction is that the shell must stand down for this class, and a subclass
 * makes reintroducing the double report as easy as writing
 * `instanceof SandpackCompileError`. It is also not a compile diagnostic, which is what
 * that class is documented to be.
 *
 * Why the shell stands down: a throw inside a running preview is *already* reported, by
 * the in-page reporter (`packages/runtime/src/monitor.ts`), and reported far better —
 * with the preview's own stack, the tier, the framework and the demo id, fingerprinted
 * per message. The shell's view of the same throw has this file's `onMessage` as its
 * stack, which says nothing, and a flat fingerprint that collapses every distinct
 * Tier-1 fault into one issue. See `reportRuntimeError` in apps/authoring/src/App.tsx.
 *
 * The message still goes through `boundCompileMessage`, and the error card still renders
 * it — only the Sentry report differs.
 */
export class SandpackEvaluationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandpackEvaluationError";
  }
}

// Observability contract §5 timing hooks: `SandpackCompileTimingEvent`,
// `SandpackCompileErrorEvent`, `SandpackBundlerUnreachableEvent` and the
// `onCompileTiming`/`onCompileError`/`onBundlerUnreachable` methods below are
// declared on `DemoRuntime` itself (`types.ts`), as OPTIONAL members — this
// module implements them, never imports `@handsontable/demo-runtime/telemetry`,
// and `apps/authoring/src/telemetry/metrics.ts#wireRuntimeMetrics` is what
// turns the callbacks into
// `sandpack.compile_ms`/`sandpack.compile_error`/`sandpack.bundler_unreachable`
// points against an injected `Telemetry`, through `runtime.onX?.(cb)` — no
// cast to the concrete class needed at the call site.

const COMPILE_ERROR_FALLBACK = "Sandpack compile error";

/** Inline source maps the bundler echoes back inside a compile message. A
 *  `data:application/json;base64,…` blob is kilobytes of noise around the one line
 *  that says what is wrong; the marker is kept so the line still reads. */
const INLINE_SOURCE_MAP = /sourceMappingURL=data:[^\s'"*]*/gi;

/**
 * What the injected reporter line is replaced with inside a compile message
 * (DEV-2557). Kept, rather than deleted, so the code frame's line numbering still
 * lines up with what the message says.
 */
const INJECTED_REPORTER_MARKER = "<hot-runner monitor>";

/**
 * Strip the monitor's own injected line out of a compile message (DEV-2557).
 *
 * `REPORTER_MODULE_LINE` is one ~14.9 KB physical line at the top of the module entry
 * (DEV-2875 grew it from ~12.3 KB), and babel's code frame prints the two lines *above*
 * the fault verbatim — so a syntax error on authored line 1 or 2 renders that whole blob
 * into the message before the offending line is reached. Measured on the vue starter's
 * entry with an unterminated string on line 1: 294 characters of usable message with a
 * caret when the reporter was still inlined, 15,486 with it on one line, and
 * `MONITOR_COMPILE_MESSAGE_MAX` then cuts at 2,000 — so the diagnostic line and its
 * caret were gone. That is DEV-2550's
 * buried-diagnostic failure (DEMOS-15) coming back on the same channel, from our own
 * bytes rather than from a source map.
 *
 * Matched against the exported constant rather than a pattern, deliberately: the strip
 * has to stay coupled to the injection. A regex over the injected *shape* would keep
 * passing its own tests while silently ceasing to match a reworded injection, and the
 * burying would return with nothing red. `pipeline/sandpack-reload.test.mjs` runs a real
 * babel over a real `injectReporter` output and asserts the visitor's own source
 * survives the cap, so a change to either side fails there rather than in production.
 */
function stripInjectedReporter(message: string): string {
  return message.split(REPORTER_MODULE_LINE).join(INJECTED_REPORTER_MARKER);
}

/**
 * Bound the bundler's `show-error` string (DEV-2550).
 *
 * This is third-party output about code an anonymous visitor wrote, and it was the
 * only DEV-2527 channel that reached the error card and the error report unbounded —
 * the observed payload (DEMOS-15) was a babel code frame followed by a multi-kilobyte
 * inline source map, so the diagnostic was buried in the card and the report was
 * mostly base64. `reportDemoEvent` bounds its channel through
 * `sanitizeMonitorPayload`, container stderr through `truncateMessage`; this is the
 * same treatment for this one.
 *
 * Order is load-bearing three times over. Source maps and the injected reporter line
 * (see `stripInjectedReporter`) are stripped *first*, so the cap spends its budget on
 * the diagnostic instead of on half a blob. Hosts are then redacted *before* truncation
 * — the security property monitor.ts documents on `bound()`: truncating first can cut a
 * preview hostname in half and strand a live session token in a form the redactor no
 * longer recognises.
 *
 * Takes `unknown` and coerces, matching `truncateMessage`: the payload crossed an
 * origin boundary from a page running the visitor's code, so its shape is not a
 * promise. It never reads-and-writes a property of its input — the returned message
 * always goes into a *new* `SandpackCompileError`. A caught error can be frozen (a
 * babel `SyntaxError` carries a non-writable `message`, which is precisely what the
 * text in DEMOS-15 is about), and "rewrite the message in place" is the shape that
 * turns a report into a throw.
 *
 * The coercion itself is the other way this handler could throw instead of
 * reporting, and it predates this fix (`new Error(value)` stringifies too). `message`
 * is whatever survived a structured clone from the preview window, and a plain object
 * with a non-callable `toString` — `{ toString: 42 }`, perfectly clonable — makes
 * `String()` raise "Cannot convert object to primitive value". Sandpack's
 * `IFrameProtocol.eventListener` runs its channel listeners in a bare `forEach` with
 * no `try`, so that TypeError would abort the dispatch, leave the error card on the
 * last good state, and surface as an unrelated window-level fault. Fall back instead.
 */
function boundCompileMessage(value: unknown): string {
  let raw: string;
  if (typeof value === "string") raw = value;
  else if (value === undefined || value === null) raw = "";
  else {
    try {
      raw = String(value);
    } catch {
      return COMPILE_ERROR_FALLBACK;
    }
  }
  if (raw.trim() === "") return COMPILE_ERROR_FALLBACK;
  const withoutMaps = raw.replace(INLINE_SOURCE_MAP, "sourceMappingURL=<omitted>");
  const withoutReporter = stripInjectedReporter(withoutMaps);
  // Same treatment for the head-assets line (DEV-2576). It is appended, so it only
  // reaches a code frame for a fault within two lines of EOF — but when it does it is
  // the demo's whole head, and the cap below would spend its budget on that instead of
  // on the diagnostic. Matched against that module's exported constants for the reason
  // `stripInjectedReporter` states.
  const withoutHead = stripInjectedHeadAssets(withoutReporter);
  return truncateMessage(redactPreviewHosts(withoutHead), MONITOR_COMPILE_MESSAGE_MAX);
}

export class SandpackRuntime implements DemoRuntime {
  private readonly entry: CatalogEntry;
  private readonly opts: SandpackRuntimeOptions;
  private client: SandpackClientInstance | null = null;
  private files: FilesMap = {};
  private readonly readyCbs = new Set<() => void>();
  private readonly errorCbs = new Set<(e: Error) => void>();
  private unlisten: (() => void) | null = null;
  private didReady = false;
  /** Set by `dispose()`. `loadSandpackClient` points the iframe at the bundler itself,
   *  so a mount still in flight when we are disposed would resurrect a torn-down
   *  preview after the caller had already blanked it. */
  private disposed = false;

  // ---- Timing hooks ---------------------------------------------------
  private readonly compileTimingCbs = new Set<(e: SandpackCompileTimingEvent) => void>();
  private readonly compileErrorCbs = new Set<(e: SandpackCompileErrorEvent) => void>();
  private readonly bundlerUnreachableCbs = new Set<(e: SandpackBundlerUnreachableEvent) => void>();
  private readonly pushOutcomeCbs = new Set<(outcome: "rerun" | "unchanged") => void>();
  private readonly staleCbs = new Set<(stale: boolean) => void>();
  /** The newest push failed to transpile, so the preview still shows the last good run. */
  private lastPushFailed = false;
  /** Pushes still awaiting `start` when the newest push failed: their `start` is older than the failure and must not clear it. */
  private startsOlderThanFailure = 0;
  /** Pushes dispatched to the bundler whose `start` has not arrived yet. */
  private pushesAwaitingStart = 0;
  /** When the compile currently in flight was dispatched to the bundler — either
   *  `loadSandpackClient`'s initial compile (mount) or `updateSandbox` (an edit or
   *  `reload()`). Cleared once the terminal message for it arrives. Only ever one
   *  compile is in flight at a time: `pushUpdate`'s own sequence guard means a
   *  superseded push never reaches `updateSandbox`, and `mount()` is called once. */
  private compileDispatchedAt: number | null = null;

  /** Timing for every dispatched compile — the initial mount and every later push —
   *  resolved once (`ok` on a clean `done`, `error` on a `SandpackCompileError`). Fires
   *  once per real compile, never for a `sameFiles` no-op skip (nothing is dispatched,
   *  so nothing to time) and never twice for one dispatch. */
  onCompileTiming(cb: (e: SandpackCompileTimingEvent) => void): void {
    this.compileTimingCbs.add(cb);
  }
  /** A compile diagnostic (`sandpack.compile_error`, §5) — never the evaluation-error
   *  sibling, which is a runtime throw already reported elsewhere. */
  onCompileError(cb: (e: SandpackCompileErrorEvent) => void): void {
    this.compileErrorCbs.add(cb);
  }
  /** The hosted bundler's connection itself failed (§5 `sandpack.bundler_unreachable`) —
   *  see the interface doc comment for what this covers. */
  onBundlerUnreachable(cb: (e: SandpackBundlerUnreachableEvent) => void): void {
    this.bundlerUnreachableCbs.add(cb);
  }
  /** See the interface doc. `unchanged` fires for the newest push only, never for a
   *  failed transpile; `rerun` fires when the bundler starts a run. */
  onPushOutcome(cb: (outcome: "rerun" | "unchanged") => void): void {
    this.pushOutcomeCbs.add(cb);
  }

  /** Fires when the preview starts or stops showing a run older than the newest edit
   *  (its transpile failed). Immediate; the caller decides when an edit burst has settled. */
  onStaleChange(cb: (stale: boolean) => void): void {
    this.staleCbs.add(cb);
  }

  private setLastPushFailed(failed: boolean): void {
    if (this.lastPushFailed === failed) return;
    this.lastPushFailed = failed;
    for (const cb of this.staleCbs) cb(failed);
  }

  private resolveCompileTiming(outcome: "ok" | "error"): void {
    if (this.compileDispatchedAt === null) return;
    const durationMs = Math.round(performance.now() - this.compileDispatchedAt);
    this.compileDispatchedAt = null;
    for (const cb of this.compileTimingCbs) cb({ durationMs, outcome });
  }

  constructor(entry: CatalogEntry, opts: SandpackRuntimeOptions) {
    if (entry.engine !== "sandpack") {
      throw new Error(`SandpackRuntime requires engine 'sandpack'; ${entry.framework} is '${entry.engine}'`);
    }
    this.entry = entry;
    this.opts = opts;
  }

  onReady(cb: () => void): void {
    this.readyCbs.add(cb);
    if (this.didReady) cb();
  }

  onError(cb: (e: Error) => void): void {
    this.errorCbs.add(cb);
  }

  /** Fires on *every* clean compile, not just the first.
   *
   *  A `done` without `compilatonError` is the bundler saying the current sources
   *  compiled and evaluated — which is exactly the signal that a preview the user
   *  broke is working again. Suppressing repeats made the error state a one-way
   *  door: `show-error` set it, and no later success could clear it (the only exits
   *  were an example switch or a version change, both of which remount).
   *
   *  `didReady` stays, but only for what it is actually needed for — replaying
   *  readiness to a callback that subscribed after the first compile. */
  private emitReady() {
    this.didReady = true;
    for (const cb of this.readyCbs) cb();
  }

  private emitError(e: Error) {
    for (const cb of this.errorCbs) cb(e);
  }

  /** Apply version dispatch, then shape files into a Sandpack sandbox setup. */
  private async buildSetup(files: FilesMap): Promise<SandboxSetup> {
    let pinned = files;
    if (this.opts.version) {
      let deps = files;
      try {
        deps = applyHandsontableVersion(files, this.opts.version);
      } catch {
        // Only a missing or unparseable /package.json reaches here, and the file is
        // user-editable in the live editor — every intermediate keystroke is invalid
        // JSON (DEMOS-15). Mounting unpinned hands the failure to the bundler's own
        // install, which names the file and the syntax error, and — unlike a rejected
        // mount — leaves a client attached, so the next clean compile after the user
        // closes the brace re-emits ready. `pinHandsontableFiles` (version.ts:312) and
        // `ensureSandpackDeps` above make the same call on the same file.
      }
      // Not inside the try: the stylesheet rewrite never reads package.json
      // (version.ts:406-434 keys off /index.html), and skipping it would leave a
      // legacy stylesheet URL pinned to the wrong version in `this.files` for the
      // rest of the session.
      pinned = applyHandsontableCss(deps, this.opts.version);
    }
    // `this.files` always holds the authored sources; parcel's compiled view is
    // derived from it on every (re)build and never fed back into the editor.
    this.files = sanitizeHtml(ensureSandpackDeps(pinned));
    const sandbox = await this.sandboxFiles({ mount: true });
    // What the bundler is about to hold, for `pushUpdate`'s no-op check.
    this.published = sandbox;
    return this.setupFrom(sandbox);
  }

  private get env(): string | undefined {
    return normalizeEnv(this.entry.sandpackEnvironment);
  }

  /**
   * The files the bundler sees: pre-transpiled for parcel (with dependency
   * shims for dists babel 6 cannot parse — see dep-shims.ts), authored
   * otherwise. Shims are cached per package version, so streaming edits only
   * pay for them once.
   */
  private sandboxFiles({ mount = false } = {}): Promise<FilesMap> | FilesMap {
    // Before the pre-transpile: the JSX placeholder is a comment inside the opening
    // tag, and babel drops it.
    const source = injectPreviewLicenseKey(this.files);
    return this.env === "parcel"
      ? transpileFilesForParcel(source).then((f) => applyDepShims(f, { mount })).then((f) => this.withInjections(f))
      : this.withInjections(source);
  }

  /**
   * Add the runner's own injections to the bundler's view of the files.
   *
   * Applied here, to the *derived* map, and never to `this.files`: the authored map
   * is what Download-zip, fork and the StackBlitz/CodeSandbox exports read, and
   * neither the monitor nor the colour-scheme receiver may ship inside a demo
   * someone downloads. It also runs *after* the parcel pre-transpile, so babel
   * never has to parse either of them.
   *
   * Three injections, three lifetimes. The monitor is diagnostics behind a flag
   * (DEV-2527) and is gated on `opts.monitor`. The scheme receiver is how the
   * shell's toggle reaches the grid at all (DEV-2561, ADR-0035), so it is
   * unconditional — a preview that cannot be re-themed is the bug. The head assets
   * (DEV-2576) are the demo's own `<head>`, which the classic bundler discards, and
   * they are gated on the entry declaring an `htmlEntry`.
   *
   * The first two are byte-deterministic constants that learn what they need over
   * `postMessage`, and nothing here may carry a value *from outside the file map*:
   * `sameFiles` skips the compile when the sandbox is unchanged, so injecting the
   * current scheme would turn every toggle into a full Sandpack rebuild — the exact
   * cost DEV-2496's bridge exists to avoid. A value read *out of the sandbox files*
   * is a different thing and is fine, which is what the head injection does: same
   * files in, same bytes out, so `sameFiles` still holds. Editing the head is then a
   * real diff, and it should be — the preview has to pick up the new stylesheet.
   *
   * A missing entry is `setupFrom()`'s error to raise, with its own message
   * (DEV-2130) — every injector returns the map untouched rather than throwing a
   * second, less useful error from here.
   */
  private withInjections(files: FilesMap): FilesMap {
    // Both entries, when they differ. For `parcel` — every Tier-1 example — the
    // resolved sandbox entry is the HTML file, and whether the classic bundler
    // preserves a `<script>` we put in its head is not something this code can
    // guarantee. The JS module is the belt to that braces: it is evaluated either
    // way, and each injector's own marker makes the second injection inert, so
    // injecting twice costs one duplicated string and removes the failure mode.
    const targets: string[] = [];
    try {
      targets.push(resolveSandboxEntry(this.env, this.entry.entry, this.entry.htmlEntry, files));
    } catch {
      // A missing entry is `setupFrom()`'s error to raise, with its own message
      // (DEV-2130). Neither injection must pre-empt it with a worse one.
      return files;
    }
    const moduleEntry = this.env === "parcel" ? toParcelEntry(this.entry.entry) : this.entry.entry;
    if (!targets.includes(moduleEntry)) targets.push(moduleEntry);
    // Before anything is injected: a document that loads no module at all runs nothing,
    // and this tier is the one where that is invisible — the HTML file *is* the sandbox
    // entry, the bundler builds its graph from the document's `<script src>` tags, and a
    // compile with nothing in it still succeeds (DEV-2741). The API refuses that shape on
    // the way in and repairs stored demos on the way out; this covers what neither sees —
    // an ad-hoc `?payload=` boot, and an edit that deletes the tag mid-session.
    //
    // On the derived map only, like every other injection here: the authored file is what
    // Download-zip and the exports read, and it is not this code's to rewrite. The tag
    // names `moduleEntry`, which is the compiled name in the parcel view.
    const repaired = this.ensureEntryScript(files, moduleEntry);
    const withScheme = targets.reduce((acc, path) => injectSchemeReceiver(acc, path), repaired);
    const withMonitor = this.opts.monitor
      ? targets.reduce((acc, path) => injectReporter(acc, path), withScheme)
      : withScheme;
    // Cross-file, so not a step in the reduces above: it reads the authored `<head>`
    // out of the HTML entry and re-creates it from the module entry (DEV-2576). Keyed
    // on the catalog entry's own `htmlEntry` rather than `HTML_ENTRY_ENVS`, because on
    // `vue-cli` the resolved sandbox entry is the module while the document is still
    // `/index.html` — gating on the env would miss the one non-parcel Tier-1 starter.
    //
    // Last, and that is load-bearing: both injectors above decide idempotency with
    // `indexOf` over the whole entry source, and this payload carries arbitrary demo
    // text (a `<title>`, a CSS comment). A demo that happened to name `hot-runner-scheme`
    // would otherwise make the colour-scheme bridge inert. Running last means their
    // decision is made on demo bytes only.
    //
    // `injectHeadAssets` never throws by design; the catch is for the unforeseen. On
    // mount it would otherwise reject `buildSetup` and steal DEV-2130's "Setup failed"
    // message, and on an edit `pushUpdate`'s own catch would freeze the preview on its
    // last good render for every keystroke after it.
    try {
      return injectHeadAssets(withMonitor, this.entry.htmlEntry, moduleEntry);
    } catch {
      return withMonitor;
    }
  }

  /** The HTML entry with an entry `<script>` added when it has none (DEV-2741). Returns
   *  the same object when there is nothing to do, which is the overwhelming majority. */
  private ensureEntryScript(files: FilesMap, moduleEntry: string): FilesMap {
    const htmlPath = this.entry.htmlEntry;
    // Only where the document *is* the sandbox entry, so the bundler reads its
    // `<script src>` tags for the module graph. On `vue-cli` the entry is the module and
    // the document is along for the ride; a tag there would buy nothing and could load
    // the entry twice.
    if (!htmlPath || !this.env || !HTML_ENTRY_ENVS.has(this.env)) return files;
    const html = files[htmlPath];
    if (html === undefined || files[moduleEntry] === undefined) return files;
    const repaired = ensureEntryScript(html, moduleEntry);
    return repaired === html ? files : { ...files, [htmlPath]: repaired };
  }

  private setupFrom(files: FilesMap): SandboxSetup {
    const sandpackFiles: Record<string, { code: string }> = {};
    for (const [path, code] of Object.entries(files)) {
      sandpackFiles[path] = { code };
    }

    const env = this.env;
    // Throws when the resolved entry file is absent from the sandbox files
    // (DEV-2130) — on mount the rejection surfaces as "Setup failed" instead
    // of a silent blank preview; on streaming updates pushUpdate()'s catch
    // keeps the last good sandbox.
    const entryPath = resolveSandboxEntry(env, this.entry.entry, this.entry.htmlEntry, files);

    return {
      files: sandpackFiles,
      entry: entryPath,
      // Dependencies are read from the injected /package.json by the bundler.
      template: env,
    } as SandboxSetup;
  }

  private clientOptions(): ClientOptions {
    const options: Record<string, unknown> = {
      showOpenInCodeSandbox: false,
      showErrorScreen: true,
      // Off (DEV-2496). The flag rides every compile message the client sends, not just
      // the first, so the bundler threw its loading overlay over the preview on every
      // recompile — one more thing flashing on each keystroke. The client's own default
      // is `false`, and nothing here is left uncovered: the shell holds its own overlay
      // over the frame until `onReady`, which is the boot experience this stood in for.
      //
      // It was not the whole of the reported blink, though: measured on the react
      // starter, a theme edit rebuilt the grid element itself (see the base-commit run
      // of the DEV-2496 case in e2e/style-apply.spec.ts). This is the flash on top.
      showLoadingScreen: false,
    };
    if (this.opts.bundlerURL) options.bundlerURL = this.opts.bundlerURL;
    return options as ClientOptions;
  }

  async mount(files: FilesMap): Promise<{ previewUrl: string }> {
    // Claim the iframe before the first await, so a successor mounting on the same frame
    // takes ownership synchronously and this instance can tell it has been superseded.
    const claim = {};
    IFRAME_OWNER.set(this.opts.iframe, claim);

    let setup: SandboxSetup;
    try {
      setup = await this.buildSetup(files);
    } catch (err) {
      // A demo whose source does not parse at mount — a saved, shared or
      // `?payload=` demo, or a remount of a broken workspace — is a compile
      // error from the very first run, and counts at once (no edit burst to
      // collapse). Reported, then rethrown unchanged: the mount still rejects
      // exactly as before, so the error card, `preview.ready_ms
      // outcome=error` and the report downstream (`tier1Report`) see the
      // same error they always did.
      if (isTranspileFailure(err)) this.reportTranspileFailure(err);
      throw err;
    }
    // The dispatch clock for the initial compile (§5 `sandpack.compile_ms`). Started
    // right before `loadSandpackClient`, which both connects to the bundler AND runs
    // the first compile — `buildSetup` above is our own transpile/injection work, not
    // the bundler's, and must stay outside the measured window.
    const dispatchedAt = performance.now();
    this.compileDispatchedAt = dispatchedAt;
    let client: SandpackClientInstance;
    try {
      client = await loadSandpackClient(this.opts.iframe, setup, this.clientOptions());
    } catch (err) {
      // The client never connected — distinct from a `SandpackCompileError`/
      // `SandpackEvaluationError`, both of which only arrive over `onMessage` once a
      // client exists. See `SandpackBundlerUnreachableEvent`.
      if (this.compileDispatchedAt === dispatchedAt) this.compileDispatchedAt = null;
      const durationMs = Math.round(performance.now() - dispatchedAt);
      for (const cb of this.bundlerUnreachableCbs) cb({ durationMs });
      throw err;
    }

    // Both awaits above can outlive a `dispose()`. `loadSandpackClient` has by now pointed
    // the iframe at the bundler origin, so returning quietly is not enough — undo it, or a
    // preview the caller deliberately stopped comes back to life.
    if (this.disposed) {
      client.destroy?.();
      // Only if nobody else has claimed the frame since. The mount effect disposes the old
      // runtime and immediately mounts a new one on this same iframe, and blanking there
      // would kill the successor's live preview instead of our own dead one.
      if (IFRAME_OWNER.get(this.opts.iframe) === claim) this.opts.iframe.src = "about:blank";
      return { previewUrl: "" };
    }

    this.client = client;
    this.unlisten = this.client.listen((msg: unknown) => this.onMessage(msg));
    return { previewUrl: this.opts.iframe.src };
  }

  private onMessage(msg: unknown) {
    const m = msg as {
      type?: string;
      action?: string;
      compilatonError?: boolean;
      message?: unknown;
      payload?: { frames?: unknown };
    };
    switch (m.type) {
      // `rerun` at the bundler's `start`, not at dispatch: the bundler runs one compile at
      // a time, so what the previous run relays still arrives between the two. Only a
      // pushed compile's start counts; the mount's own compile is not an edit's run.
      case "start":
        if (this.pushesAwaitingStart === 0) break;
        this.pushesAwaitingStart -= 1;
        if (this.startsOlderThanFailure > 0) this.startsOlderThanFailure -= 1;
        else this.setLastPushFailed(false);
        for (const cb of this.pushOutcomeCbs) cb("rerun");
        break;
      case "done":
        // (`compilatonError` is misspelled in the upstream payload. Leave it.)
        if (m.compilatonError) return; // error surfaced via its own message; see "show-error"
        this.resolveCompileTiming("ok");
        this.emitReady();
        break;
      case "action":
        if (m.action === "show-error") {
          // Bounded and de-noised on the way in (DEV-2550): this string is the
          // bundler's, about the visitor's code, and it goes to the error card *and*
          // to Sentry. A fresh error carries it — nothing the handler received is
          // rewritten in place.
          //
          // `payload.frames` is the class split (DEV-2552). It is upstream's own
          // discriminator — `extractErrorDetails` in @codesandbox/sandpack-client takes
          // the stack-frame path exactly when it is populated — and it is declared on
          // `SandpackErrorMessage`, the type this action carries. Frames mean the module
          // evaluated, so the throw already reached the in-preview reporter with a real
          // stack; no frames mean the module never ran, and this channel is the *only*
          // one that can see the failure.
          //
          // The direction of the guess is deliberate: an unrecognised shape falls through
          // to `SandpackCompileError`, which over-reports (today's behaviour) rather than
          // losing a build diagnostic. `title === "SyntaxError"`, upstream's other branch,
          // is not usable here — the observed transpile payload (DEMOS-15) is a TypeError
          // raised while the bundler mutated a SyntaxError.
          const frames = m.payload?.frames;
          const evaluated = Array.isArray(frames) && frames.length > 0;
          const message = boundCompileMessage(m.message);
          // Only a real compile diagnostic (no frames — the module never evaluated)
          // resolves the compile clock and reports §5 `sandpack.compile_error`. An
          // evaluation error's compile already reached "done" (`ok`) — the module ran
          // and threw afterwards, a runtime fault, not a compile error.
          if (!evaluated) {
            this.resolveCompileTiming("error");
            for (const cb of this.compileErrorCbs) cb({ message, origin: "bundler" });
          }
          this.emitError(
            evaluated ? new SandpackEvaluationError(message) : new SandpackCompileError(message),
          );
        }
        break;
      case "console":
        break;
      default:
        break;
    }
  }

  /** Stream a single edit. Sandpack recompiles incrementally.
   *
   *  `quiet` keeps the file and skips the compile (DEV-2496) — for the Style panel,
   *  which has already put the change on screen through the theme bridge. Nothing
   *  else changes: `this.files` is the authored workspace either way, so the next
   *  ordinary edit, `reload()` or `flushQuiet()` carries the held-back file along.
   *  Only `published` lags, which is exactly what makes that next push a real diff
   *  rather than the no-op `pushUpdate` skips. */
  writeFile(path: string, contents: string, opts: WriteFileOptions = {}): void {
    if (!this.client) throw new Error("SandpackRuntime.writeFile called before mount()");
    this.files = { ...this.files, [path]: contents };
    if (opts.quiet) return;
    this.pushUpdate();
  }

  /** Compile whatever the quiet writes have accumulated. `pushUpdate` compares against
   *  `published`, so with nothing held back this is a no-op push rather than a
   *  preview-blanking byte-identical compile. */
  flushQuiet(): void {
    if (!this.client) return;
    void this.pushUpdate();
  }

  /**
   * Append a changing comment to the sandbox entry, so a compile the bundler would
   * otherwise see as "no module changed" carries a real diff.
   *
   * The bundler's no-change path resets the preview document without re-evaluating
   * anything: a blank frame, reported `done` with no compile error, and nothing in the
   * console. That is what a refresh asks for and never got. One line on the entry is
   * enough to put it back on the path that re-evaluates.
   *
   * A comment, so it cannot change behaviour, and matched to the file's language: a
   * parcel/static sandbox boots from HTML, where `//` would render as text.
   *
   * Both the sandbox entry *and* the example's own module are stamped. A parcel sandbox
   * boots from `index.html`, and a changed HTML shell alone does not get the module
   * re-evaluated (measured: refresh still blanked). The script it loads is what has to
   * look different.
   */
  private compileStamp = 0;
  private stampEntry(files: FilesMap): FilesMap {
    const paths = new Set<string>();
    try {
      paths.add(resolveSandboxEntry(this.env, this.entry.entry, this.entry.htmlEntry, files));
    } catch {
      // A missing entry is setupFrom()'s error to raise, with its own message.
      return files;
    }
    const modulePath = this.env === "parcel" ? toParcelEntry(this.entry.entry) : this.entry.entry;
    if (files[modulePath] !== undefined) paths.add(modulePath);

    const stamp = ++this.compileStamp;
    const out = { ...files };
    for (const path of paths) {
      out[path] =
        out[path] +
        (path.toLowerCase().endsWith(".html")
          ? `\n<!-- hot-runner-compile ${stamp} -->\n`
          : `\n// hot-runner-compile ${stamp}\n`);
    }
    return out;
  }

  /** Re-run the sandbox from the current sources — the refresh button. No new client, no
   *  reload of the bundler itself; an ordinary compile push does the whole job.
   *
   *  It must **not** ask for an initialization compile (DEV-2176). The bundler drops every
   *  `compile` carrying `isInitializationCompile: true` after the first one, and
   *  `loadSandpackClient` spends that single allowance itself when it replays the setup on
   *  the bundler's `initialized` message — so a refresh that set the flag was discarded in
   *  silence: no `start`, no `done`, no error, and the preview never re-ran. The flag
   *  suppresses re-compiles rather than requesting one, so a plain push it is.
   *
   *  A plain push is not sufficient on its own, though — that part of the DEV-2176 note was
   *  wrong. A non-initial compile with byte-identical sources does compile (`start` …
   *  `success`, `done` with no error) but re-evaluates nothing: the preview document is
   *  reset and left blank, with not even the Handsontable banner in the console. Refresh
   *  blanked the pane for exactly that reason. `force` is what fixes it: `pushUpdate` stamps
   *  the entry and the example module (see `stampEntry`) so the bundler has a real diff, and
   *  skips the no-op check it applies to ordinary edits.
   *
   *  Settles once our transpile is done and the update has been handed to the bundler, not
   *  on the bundler's `done`. `done` is available again now that the compile actually runs,
   *  but claiming it here would need a waiter keyed to *this* push, and `reload()` shares
   *  `updateSeq` with `writeFile` on purpose (see `pushUpdate`), so a refresh overtaken by
   *  a keystroke has no `done` of its own to wait for. The transpile-and-dispatch edge is
   *  work we perform and can time (48–62ms on a warm React starter). */
  reload(): Promise<void> {
    if (!this.client) return Promise.resolve();
    return this.pushUpdate({ force: true });
  }

  /** Remove a file and recompile (file-tree delete/rename). */
  deleteFile(path: string): void {
    if (!this.client) return;
    const next = { ...this.files };
    delete next[path];
    this.files = next;
    this.pushUpdate();
  }

  /**
   * Recompute the sandbox from `this.files` and push it. Transpilation is
   * async, so guard with a sequence number: only the newest edit wins, stale
   * results are dropped. A transpile failure (half-typed code) or a
   * transiently missing entry (mid-rename) keeps the last good sandbox
   * instead of surfacing an error for every keystroke.
   *
   * `reload()` shares this path rather than having its own so the sequence guard covers it
   * too: claiming the sequence *before* the await is the whole point, and a refresh that
   * claimed it afterwards could publish its own pre-keystroke transpile over a newer edit
   * and then make that edit's result look stale.
   *
   * Every push goes out as a non-initial compile. The bundler ignores initialization
   * compiles after its first (DEV-2176, see `reload()`), and a plain compile re-evaluates
   * the sandbox anyway.
   *
   * Returns a promise that settles once the push has been *dispatched* — or dropped as
   * superseded, or failed to transpile. `reload()` reports that edge as its completion.
   */
  private updateSeq = 0;
  /** Whether the terminal compiler-load failure has already reached `onError` from the
   *  edit path — see `pushUpdate`'s catch. */
  private compilerFailureEmitted = false;
  /** The sandbox the bundler currently holds, as published. Compared against the next
   *  candidate so a no-op compile is never sent — see `pushUpdate`. */
  private published: FilesMap | null = null;
  private pushUpdate(opts: { force?: boolean } = {}): Promise<void> {
    const seq = ++this.updateSeq;
    return Promise.resolve(this.sandboxFiles())
      .then((files) => {
        if (!this.client || seq !== this.updateSeq) return;
        const candidate = opts.force ? this.stampEntry(files) : files;
        // Skipping a byte-identical update is not an optimisation, it is the fix for a
        // blank preview. Break a source file and the transpile below throws, so nothing
        // reaches the bundler and the last good render stays on screen (correct). Undo
        // the break and the recomputed sandbox is identical to what the bundler already
        // has — and *that* compile blanks the preview, because the bundler's no-change
        // path resets the document without re-evaluating any module. Not sending it
        // leaves the render that is already correct exactly where it is.
        //
        // `reload()` passes `force`, and its stamp guarantees a diff, so the refresh
        // button still re-runs the sandbox rather than being skipped here.
        if (!opts.force && sameFiles(candidate, this.published)) {
          this.startsOlderThanFailure = 0;
          this.setLastPushFailed(false);
          for (const cb of this.pushOutcomeCbs) cb("unchanged");
          return;
        }
        // Recorded *after* the push, never before. `setupFrom` throws when the resolved
        // entry is transiently missing (mid-rename, the DEV-2130 guard), and a `published`
        // set ahead of that throw would claim the bundler holds a sandbox it never
        // received. Restoring those sources would then read as a real diff and send the
        // byte-identical compile this skip exists to prevent — the blank preview, back
        // again, on the rename path.
        const setup = this.setupFrom(candidate);
        // Dispatch clock for this compile (§5 `sandpack.compile_ms`) — right before the
        // bundler call, so `setupFrom`'s own DEV-2130 throw (caught below, not a compile
        // dispatch at all) never starts a clock nothing will stop.
        this.compileDispatchedAt = performance.now();
        this.resetMonitorBudget();
        this.client.updateSandbox(setup, false);
        this.published = candidate;
        this.pushesAwaitingStart += 1;
      })
      .catch((cause: unknown) => {
        /* mid-edit parse error — the user is still typing. Nothing reaches the bundler and
         * the last good render stays on screen (no error card per keystroke).
         *
         * It is still the preview's compile error, though, and the only place it exists:
         * reported to `onCompileError`, and only for the newest
         * push — a superseded keystroke's failure is already typed past, and reporting it
         * would put a stale diagnostic into the edit burst the authoring app collapses
         * (`demoEventCollapse.ts`), which counts once per burst. `emitError` is NOT
         * called: the card and the error report stay exactly as they were.
         *
         * One exception (DEV-2569): the compiler chunk itself failing to load is not the
         * visitor's half-typed code, and swallowing it here left a stranded tab silently
         * frozen on its last good render — no card, no report, on the path a visitor is
         * most likely to be on. Emitted once: `loadBabel` has latched by now, so every
         * later keystroke arrives here with the same terminal error, and the card is
         * already showing it. */
        if (isTranspileFailure(cause)) {
          if (this.client && seq === this.updateSeq) {
            this.startsOlderThanFailure = this.pushesAwaitingStart;
            this.setLastPushFailed(true);
            this.reportTranspileFailure(cause);
          }
          return;
        }
        if (this.compilerFailureEmitted || !isCompilerUnavailable(cause)) return;
        this.compilerFailureEmitted = true;
        this.emitError(cause as Error);
      });
  }

  /** Re-arm the in-preview reporter for the run about to be dispatched. Posted to the
   *  same window as the compile, so it is delivered first. */
  private resetMonitorBudget(): void {
    if (!this.opts.monitor) return;
    postMonitorReset(this.opts.iframe.contentWindow);
  }

  /** §5 `sandpack.compile_error` for a parcel pre-transpile failure — the babel
   *  parse error the bundler never sees. Same event, and the same bounded message, as a
   *  bundler `show-error` diagnostic; no compile clock is involved (nothing was
   *  dispatched, so `sandpack.compile_ms` has nothing to time). */
  private reportTranspileFailure(cause: unknown): void {
    const message = boundCompileMessage((cause as Error).message);
    for (const cb of this.compileErrorCbs) cb({ message, origin: "transpile" });
  }

  dispose(): void {
    this.disposed = true;
    try {
      this.unlisten?.();
    } finally {
      this.unlisten = null;
      this.client?.destroy?.();
      this.client = null;
      this.readyCbs.clear();
      this.errorCbs.clear();
      this.compileTimingCbs.clear();
      this.compileErrorCbs.clear();
      this.staleCbs.clear();
      this.bundlerUnreachableCbs.clear();
      this.compileDispatchedAt = null;
      // No reload bookkeeping to drain: `reload()` settles on its own transpile, and
      // `pushUpdate` always settles (it catches), so a dispose mid-refresh cannot leave a
      // promise hanging.
    }
  }
}
