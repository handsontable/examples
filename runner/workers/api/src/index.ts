// Orchestration + sharing Worker for the Handsontable demo runner.
//
// Tier-2 live editing: per-session Cloudflare Sandbox container running the real
// framework dev server with HMR. proxyToSandbox() transparently proxies the
// preview URL (HTTP + WebSocket/HMR) back through this Worker.
//
// Sharing endpoints (POST/GET/PATCH/DELETE /api/demos) land in Deliverable 5.

import { getSandbox, proxyToSandbox, Sandbox as SandboxBase } from "@cloudflare/sandbox";
import * as Sentry from "@sentry/cloudflare";
import { mintSessionId } from "@handsontable/demo-runtime";
import { injectMonitor, injectScheme } from "./monitor-inject.js";
import { viteAllowedHostEnv } from "./preview-allowed-hosts.js";
import {
  PRODUCTION_HOST,
  apiSentryDsn,
  apiSentryEnvironment,
  rehomeBudgetAlert,
} from "./sentry-gate.js";
import type { Env } from "./env.js";
import { FRAMEWORK_DEV, BUILD_CONFIG } from "./frameworks.generated.js";
import { dependencyMetadataFingerprint } from "./dependency-metadata.js";
import { authenticate, authenticateService, isTokenIdentity, presentsToken, sameOwner } from "./auth.js";
import { hashToken, mintToken, normalizeTokenName } from "./token.js";
import { createToken, listTokens, revokeToken } from "./token-store.js";
import { MAX_TITLE, isValidationError, validateDescription, validateTitle } from "./demo-info.js";
import { isMcpCreated, isMcpValidationError, validateBuildToolchain, validateHtmlEntry, validateMcpFiles } from "./mcp-create.js";
import { editorVersionRef, fetchVersionCatalog, resolveHandsontableVersion } from "./ht-version.js";
import { demoListQuery, parseDemoScope } from "./demos-list.js";
import { errorPageResponse, wantsHtmlError } from "./error-page.js";
import { classifyPreviewBootFailure, isPreviewPortUnreachable } from "./preview-boot.js";
import { bootStatusCommand, splitBootStatus } from "./boot-phase.js";
import { bootScript, matchesPrimedContext } from "./boot-script.js";
import {
  ADMISSION_RETRY_MS,
  type AdmissionOutcome,
  admissionDeadline,
  admissionStep,
  attemptDeadline,
  AT_CAPACITY_CODE,
  atCapacityMessage,
  CONTAINER_STARTING_CODE,
  containerStartingMessage,
  destroyConfirmed,
  isAtCapacityFailure,
  isContainerRefusal,
  isContainerStartingFailure,
  isExpectedTeardownFailure,
  sessionGateVerdict,
  TOMBSTONE_ATTEMPTED,
  TOMBSTONE_DESTROYED,
  TOMBSTONE_SLEPT,
  TOMBSTONE_TTL_SECONDS,
} from "./session-lifecycle.js";
import { refAmbiguousMessage, refUnknownMessage } from "./session-listing.js";
import { ImportError, MAX_PAYLOAD_CHARS, importFromUrl, validatePayloadFiles } from "./import-url.js";
import { VERSION_QUERY_RE, sessionIdFits } from "./storage-key.js";
import { BuildFailure, buildFailureTags, createDemo, createPendingDemo, demoBuildState, getDemo, getDemoSource, hasCachedBuild, invalidateDemo, isUserBuildError, serveDemoAsset, shortId, updateDemo, userBuildErrorDetail, withEntryScript, type DemoRow } from "./share.js";
import { BuildJobBase, scheduleSnapshotBuild } from "./snapshot-jobs.js";
import { resolvePrSha } from "./pr-build.js";
import { refreshPrDemo } from "./pr-refresh.js";
import {
  budgetPausedMessage,
  countEgress,
  flushTraffic,
  getBudgetState,
  hasSessionMeter,
  invalidateBudgetState,
  KV_METER_TTL_SECONDS,
  meterSession,
  meterSessionReading,
  noteTraffic,
  publicBudget,
  recordLlmUsage,
  sessionDenial,
  startSessionMeter,
} from "./budget.js";
import { checkCostAlerts, gcRevokedArtifacts, reconcileBilling, rollupExampleDaily } from "./reconcile.js";
import { flushUsage, noteView, recordUsageEvent } from "./usage.js";
import { flushAnalytics, normalisePage, notePageView, pruneAnalytics } from "./analytics.js";
import { adminSessions, adminUsage, lookupSessionRef } from "./admin.js";
import {
  ChatUnavailableError,
  checkChatRateLimit,
  requestAnswer,
  searchDocPages,
  validateChatRequest,
} from "./chat.js";
import { loadSettings, resetSettings, saveSettings, validateSettings } from "./settings.js";
import { checkAvatarSize, normalizeProfileInput, sniffImage, MAX_AVATAR_BYTES } from "./profile.js";
import { putAvatar, readProfile, removeAvatar, saveProfile, serveAvatar } from "./profile-store.js";
import { requestTheme, validateStylePrompt } from "./theme-ai.js";
import {
  cronStep,
  demoIdFromPath,
  emitBudgetGauge,
  activeTraceId,
  emitPoint,
  emitPoolGauge,
  exampleSavedAttrs,
  resolveExampleSource,
  logCronTickLine,
  logErrorLine,
  logRequestLine,
  reportDiagnostic,
  routeClassOf,
  validSessionId,
  withSpan,
} from "./telemetry/index.js";
import { checkO11yHeartbeat } from "./o11y-watchdog.js";

// A real `WorkerEntrypoint`, not an HTTP route — see `o11y-usage.ts`'s own
// header for why. `workers/o11y/wrangler.jsonc` binds `API` to this exact
// name via `"entrypoint": "O11yUsage"`.
export { O11yUsage } from "./o11y-usage.js";

// proxyToSandbox() hard-requires a single DO namespace literally named `Sandbox`,
// so live-preview sessions all use ONE class backed by one generic image that
// resolves each demo's deps at session start (per-framework images can't be
// previewed by the SDK). The builder (no preview) keeps its own class.
// The client pings every 60s while its tab is visible, which keeps the dev server
// warm. Closing the tab tears the session down at once (ContainerRuntime's
// pagehide dispose), so the idle windows below only cover hidden tabs and vanished
// clients. The pool is finite (`max_instances`), so a long window lets those
// exhaust it. Disk is ephemeral, so a stopped session cold-boots on return.
/**
 * Sentry init options, shared by the fetch handler and both Durable Objects so
 * every event carries the same release and environment. Errors only — no
 * tracing, no profiling. See docs/run-and-deploy.md.
 *
 * Every decision here lives in `sentry-gate.ts`, which is import-free and unit
 * tested (`pipeline/sentry-gating.test.mjs`). In summary (DEV-2540):
 *
 * - Reporting needs TWO signals. `PREVIEW_HOST === PRODUCTION_HOST` was the only
 *   one, and it fails open: the committed `wrangler.jsonc` vars carry the
 *   production host, so the config default IS the production value and only the
 *   gitignored `.dev.vars` — a manual setup step — turns it off. A developer who
 *   skipped that step filed `wrangler dev` runs into the production project.
 *   `SENTRY_ENVIRONMENT` comes only from the `deploy` script's `--var`, so
 *   `wrangler dev` cannot produce it and the gate now fails closed. The cost is
 *   that a bare `wrangler deploy` ships reporting silently OFF — documented.
 * - `environment` is that same deploy var rather than a hardcoded literal, which
 *   is what stopped local runs from being labelled `api-production`.
 * - `beforeSend` re-homes the nightly spend alerts to their own `environment` so
 *   they stay filterable and rate-limitable apart from real faults. It drops
 *   nothing.
 *
 * The DSN var is deliberately NOT named `SENTRY_DSN`: the SDK's own
 * `getFinalOptions` falls back to `env.SENTRY_DSN` whenever the options object
 * omits a dsn, which would initialise the client straight from env and silently
 * defeat the gate. Under a different key that fallback finds nothing, so the only
 * path a DSN can take is the explicit line below. For the same reason the gate is
 * expressed as `dsn: undefined` (an inert client that never sends) rather than by
 * returning `undefined` — the SDK reads that as an empty options object and then
 * env-falls-back anyway.
 *
 * `CF_VERSION_METADATA` is optional-chained: local `wrangler dev` supplies a
 * throwaway id, and a missing release must never throw at init.
 */
const sentryOptions = (env: Env): Sentry.CloudflareOptions => ({
  dsn: apiSentryDsn(env),
  environment: apiSentryEnvironment(env),
  release: env.CF_VERSION_METADATA?.id,
  tracesSampleRate: 0,
  beforeSend: rehomeBudgetAlert,
});

/**
 * The literal value of the SDK's `PREVIEW_PROXY_HEADER`, pinned.
 *
 * `proxyToSandbox()` strips the four `x-sandbox-preview-*` names off the
 * incoming request and sets this one to "1" before calling `sandbox.fetch()`,
 * so it is the reliable "this DO fetch is preview traffic" signal. The constant
 * is `@internal` in the SDK and not exported, hence the copy. If the SDK renames
 * it, the check below stops matching and we degrade to today's behaviour — a 500
 * — which is the right direction for a guess to fail in.
 */
const PREVIEW_PROXY_HEADER = "x-sandbox-preview-proxy";

/** Marks our own boot-failure page so the proxy seam leaves it alone. */
const PREVIEW_BOOTING_HEADER = "x-demo-preview-booting";

/** Idle window of a session whose client is there. `AWAKE_WINDOW_SECONDS` must stay at or above it. */
const ATTENDED_SLEEP_AFTER = "5m";
const ATTENDED_IDLE_MS = 5 * 60 * 1000;

/** The SDK's own limit for one attempt to get an instance, the port its server listens on, and how long that server may take. */
const INSTANCE_GET_TIMEOUT_MS = 8_000;
const SANDBOX_SERVER_PORT = 3000;
const PORT_READY_TIMEOUT_MS = 30_000;

class SandboxBaseWithSleep extends SandboxBase {
  /** Short until the first status poll: a client polls right after its create, so a
   *  session nobody polls was abandoned and should not hold a slot for long. */
  sleepAfter = "90s";

  /** Last sign of a client. Starts at construction, so an object recreated in front
   *  of a running container gives it a full window. */
  private lastActivityAt = Date.now();

  /** Aborted when the session ends, so nothing asks the platform for a container again. */
  private readonly closing = new AbortController();

  /**
   * When the container this DO fronts last started, or when it first refused a
   * preview request. In-memory on purpose: it is a per-boot clock, and a DO
   * isolate recreated without `onStart()` having run falls back to the
   * first-refusal stamp, which biases toward under-reporting. That is the
   * correct direction here — over-reporting is the bug being fixed.
   */
  private bootStartedAt: number | null = null;
  /** One Sentry event per overrunning boot, not one per HMR retry. */
  private bootFailureReported = false;

  /** The framework this session was created with (`setFramework`), so a
   *  LATER request against this same DO can label `container.boot_ms
   *  window_exceeded`. Persisted to storage since "since container started"
   *  cannot be recomputed after an isolate eviction. */
  private framework: string | null = null;
  private static readonly FRAMEWORK_STORAGE_KEY = "o11y:boot-framework";
  /** The id this DO was created under, so its idle stop can end that session. */
  private static readonly SESSION_ID_STORAGE_KEY = "session-id";

  /**
   * Fires on every container start, which is exactly the clock DEV-2537 needs:
   * a refusal is only ever reachable inside the generation that exposed the port
   * (see `preview-boot.ts` — a restart makes every preview URL a 410 instead),
   * so "since this container started" is the right thing to measure. Stamped
   * before `super.onStart()` because the SDK's own start work is part of the
   * boot a visitor is waiting on.
   */
  override async onStart(): Promise<void> {
    this.bootStartedAt = Date.now();
    this.bootFailureReported = false;
    if (this.framework === null) {
      try {
        this.framework = (await this.ctx.storage.get<string>(SandboxBaseWithSleep.FRAMEWORK_STORAGE_KEY)) ?? null;
      } catch { /* best effort — see the field doc */ }
    }
    await super.onStart();
  }

  /**
   * Called once by the Worker right after create (`POST /api/session`), with
   * the framework already validated against `FRAMEWORK_DEV`/`BUILD_CONFIG`.
   * Best-effort in both directions: the Worker `.catch()`s this RPC, and this
   * method never throws, because losing the framework only means
   * `window_exceeded` falls back to today's framework-less point — it must
   * never fail the create. `sessionId` rides the same call for the idle stop.
   */
  async setFramework(framework: string, sessionId?: string): Promise<void> {
    this.framework = framework;
    try {
      await this.ctx.storage.put(SandboxBaseWithSleep.FRAMEWORK_STORAGE_KEY, framework);
      if (sessionId) await this.ctx.storage.put(SandboxBaseWithSleep.SESSION_ID_STORAGE_KEY, sessionId);
    } catch { /* best effort — see the field doc */ }
  }

  /**
   * Ask the platform for this session's container, and answer within a bound.
   *
   * Without this the first file write starts the container through the SDK's
   * transport, which retries a full pool for about 140 s per call.
   */
  async admitContainer(): Promise<AdmissionOutcome> {
    const closing = this.closing.signal;
    const startedAt = Date.now();
    let capacitySince: number | null = null;
    const refuse = (outcome: AdmissionOutcome): AdmissionOutcome => {
      // The platform may still hand over the instance we asked for.
      this.ctx.waitUntil(this.destroy().catch(() => {}));
      return outcome;
    };
    while (!closing.aborted) {
      const timeUp = new AbortController();
      const timer = setTimeout(() => timeUp.abort(), attemptDeadline(startedAt, capacitySince) - Date.now());
      const abort = AbortSignal.any([closing, timeUp.signal]);
      try {
        // Raced, because the SDK does not check its abort signal on every path.
        await Promise.race([
          this.startAndWaitForPorts({
            ports: SANDBOX_SERVER_PORT,
            cancellationOptions: {
              abort,
              instanceGetTimeoutMS: INSTANCE_GET_TIMEOUT_MS,
              portReadyTimeoutMS: PORT_READY_TIMEOUT_MS,
            },
          }),
          new Promise<never>((_, reject) => {
            abort.addEventListener("abort", () => reject(new Error("Container admission timed out")), { once: true });
          }),
        ]);
        return closing.aborted ? "closed" : "ready";
      } catch (err) {
        if (closing.aborted) return "closed";
        const step = admissionStep(err, { startedAt, capacitySince, now: Date.now() });
        if (step.next === "fail") throw err;
        if (step.next !== "retry") return refuse(step.next);
        capacitySince = step.capacitySince;
      } finally {
        clearTimeout(timer);
      }
      const deadline = admissionDeadline(startedAt, capacitySince);
      const pauseMs = Math.min(ADMISSION_RETRY_MS, deadline - Date.now());
      await new Promise<void>((resolve) => {
        const pause = setTimeout(resolve, pauseMs);
        closing.addEventListener("abort", () => { clearTimeout(pause); resolve(); }, { once: true });
      });
      // An attempt started now could only be cut off, and might take a slot first.
      if (!closing.aborted && Date.now() >= deadline) {
        return refuse(capacitySince === null ? "container_starting" : "at_capacity");
      }
    }
    return "closed";
  }

  override async destroy(): Promise<void> {
    this.closing.abort();
    await super.destroy();
  }

  /** Every SDK command goes through here (status polls, keepalive pings, edits); preview traffic does not. */
  override async containerFetch(
    requestOrUrl: Request | string | URL,
    portOrInit?: number | RequestInit,
    portParam?: number,
  ): Promise<Response> {
    // The SDK would boot an empty container for a call that arrives after the end.
    if (this.closing.signal.aborted) return new Response("session ended", { status: 410 });
    this.lastActivityAt = Date.now();
    return super.containerFetch(requestOrUrl, portOrInit, portParam);
  }

  /** Only the status route runs commands, so the first one means a client is there. */
  override async exec(...args: Parameters<SandboxBase["exec"]>): ReturnType<SandboxBase["exec"]> {
    try {
      await this.setSleepAfter(ATTENDED_SLEEP_AFTER);
    } catch { /* the short window still renews on every poll */ }
    return super.exec(...args);
  }

  /**
   * End a session that only an open socket keeps awake.
   *
   * The SDK never expires a container while a request is in flight, and a
   * background tab's HMR WebSocket is one, for as long as the tab exists.
   */
  override async alarm(...args: Parameters<SandboxBase["alarm"]>): Promise<void> {
    if (this.ctx.container?.running && Date.now() - this.lastActivityAt >= ATTENDED_IDLE_MS) {
      try {
        await this.onActivityExpired();
        // As the SDK does after its own idle stop, so it does not stop it twice.
        this.renewActivityTimeout();
      } catch (err) {
        // The SDK's alarm below re-arms itself, so the stop is tried again.
        console.warn("[session] idle stop failed:", err);
      }
    }
    await super.alarm(...args);
  }

  /** The SDK stops an idle container here; end its session first, without ever blocking the stop. */
  override async onActivityExpired(): Promise<void> {
    this.closing.abort();
    try {
      const sessionId = await this.ctx.storage.get<string>(SandboxBaseWithSleep.SESSION_ID_STORAGE_KEY);
      if (sessionId) await closeIdleSession(this.env as Env, sessionId);
    } catch { /* telemetry and KV are best effort here */ }
    await super.onActivityExpired();
  }

  /**
   * Turn "the container is up but nothing is listening on the dev-server port"
   * into an honest 503 instead of a thrown exception (DEV-2537).
   *
   * This has to live inside the Durable Object, not at the Worker's proxy seam:
   * `proxyToSandbox()` already catches and synthesises `500 Proxy routing error`,
   * so the Worker never sees the throw — and the Sentry event does not come from
   * `withSentry` on the fetch handler either. It comes from
   * `instrumentDurableObjectWithSentry`, which binds and wraps `obj.fetch` after
   * construction. Because it binds the *instance* method, this override is what
   * gets wrapped, so our catch runs first and Sentry never sees a throw. An event
   * captured here still ships: the wrapper's isolation scope holds the client for
   * the whole call and flushes it via `waitUntil` on the normal return path.
   */
  override async fetch(request: Request): Promise<Response> {
    // An HMR client reconnects its socket on its own, so only page requests count.
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") this.lastActivityAt = Date.now();
    let response: Response;
    try {
      response = await super.fetch(request);
    } catch (err) {
      // Anything we did not diagnose keeps today's status and today's report.
      // The intercept keys on a table of workerd message strings, so a wording
      // change must degrade to current behaviour, never to a swallowed error.
      // The header gate is load-bearing: "container is not running" is also
      // raised on non-preview paths (`exec`, `startProcess`, `exposePort`
      // against a stopped container), and only preview traffic carries this
      // header, so session-management failures keep throwing, keep their 500,
      // and keep their Sentry event.
      if (!isPreviewPortUnreachable(err) || request.headers.get(PREVIEW_PROXY_HEADER) !== "1") throw err;
      return this.previewBootFailureResponse(request, err);
    }
    // Cleared on any non-throwing return, so a dev server that dies mid-session
    // starts a fresh clock at its first refusal rather than being permanently
    // silenced by the successful boot that preceded it.
    this.bootStartedAt = null;
    this.bootFailureReported = false;
    return response;
  }

  private previewBootFailureResponse(request: Request, err: unknown): Response {
    if (this.bootStartedAt === null) this.bootStartedAt = Date.now();
    const elapsedMs = Date.now() - this.bootStartedAt;
    // `PREVIEW_PROXY_HEADERS` strips only the four `x-sandbox-preview-*` names,
    // so `Upgrade` and `Accept` are the client's own and are readable here.
    const descriptor = classifyPreviewBootFailure({
      elapsedMs,
      isUpgrade: request.headers.get("Upgrade")?.toLowerCase() === "websocket",
      wantsHtml: wantsHtmlError(new URL(request.url).pathname),
      acceptsHtml: (request.headers.get("Accept") ?? "").toLowerCase().includes("text/html"),
    });

    if (descriptor.report && !this.bootFailureReported) {
      this.bootFailureReported = true;
      const env = this.env as Env;
      // ADR-0041 §E.1: a diagnostic (handled) report, never sent to Sentry.
      reportDiagnostic(env, err, {
        context: "preview-boot-window-exceeded",
        routeClass: "api/session/:id/*",
      });
      // `container.boot_ms`, outcome `window_exceeded` — not `session.start`'s
      // `boot_timeout`: this DO fetch override can fire long after
      // `POST /api/session` already returned "ready" (a mid-session crash).
      // Double-counting `session.start` here would corrupt `SUM(double1)`
      // reads and any ratio alerts build on its outcome mix. `framework` is
      // best-effort via `this.framework`, set by `setFramework`.
      void emitPoint(
        env,
        "container.boot_ms",
        { duration_ms: elapsedMs },
        { framework: this.framework ?? undefined, outcome: "window_exceeded" },
      );
    }

    const response =
      descriptor.shape === "html"
        ? errorPageResponse({
            status: 503,
            title: descriptor.title,
            body: descriptor.body,
            refreshSeconds: descriptor.refreshSeconds,
            // Only the document shape can carry it — the other two shapes are a
            // bodyless upgrade refusal and a sub-resource, neither of which runs
            // a script (DEV-2547).
            previewState: descriptor.previewState,
          })
        : new Response(descriptor.shape === "bare" ? null : `${descriptor.title}. ${descriptor.body}`, {
            status: 503,
            headers: descriptor.shape === "bare" ? {} : { "Content-Type": "text/plain; charset=utf-8" },
          });

    // 503 stays the status for both branches. It is what `Retry-After` is for,
    // and it is in the SDK's `RETRYABLE_WEBSOCKET_UPGRADE_STATUSES` — the SDK's
    // own 410 "stale preview" would drop out of that set and change how HMR
    // reconnects. `refreshSeconds` and the copy carry the distinction instead.
    response.headers.set("Cache-Control", "no-store");
    response.headers.set("Retry-After", String(descriptor.retryAfterSeconds));
    response.headers.set(PREVIEW_BOOTING_HEADER, "1");
    return response;
  }
}

/** The builder is destroyed in runBuild's `finally`, so this window only ever
 *  covers the case where that never runs (Worker evicted or killed mid-build).
 *  Long enough not to cut a slow install short, short enough that a stranded
 *  builder cannot squat a pool slot — or bill — for long. */
class BuilderSandboxWithSleep extends SandboxBase {
  sleepAfter = "10m";
}

// Both DO classes are Sentry-instrumented: Tier-2 session orchestration and the
// share-build snapshotter run inside them, so a failure there never passes
// through the fetch handler's own error path. The export name `Sandbox` is
// load-bearing — proxyToSandbox() resolves the live-preview namespace by that
// literal name — so the wrapper is assigned to it rather than aliased.
// The `as unknown as typeof X` casts mirror the proxyToSandbox() cast below:
// the Sandbox SDK's recursive RPC generic hits TS2589 (deep instantiation) when
// a wrapper re-infers it.
export const Sandbox = Sentry.instrumentDurableObjectWithSentry(
  sentryOptions,
  SandboxBaseWithSleep as unknown as new (state: DurableObjectState, env: Env) => never,
) as unknown as typeof SandboxBaseWithSleep;

export const BuilderSandbox = Sentry.instrumentDurableObjectWithSentry(
  sentryOptions,
  BuilderSandboxWithSleep as unknown as new (state: DurableObjectState, env: Env) => never,
) as unknown as typeof BuilderSandboxWithSleep;

// The detached-snapshot-build DO (snapshot-jobs.ts): a failure in its alarm never
// passes through the fetch handler's error path either, so it is instrumented the
// same way as the two container classes above.
export const BuildJob = Sentry.instrumentDurableObjectWithSentry(
  sentryOptions,
  BuildJobBase as unknown as new (state: DurableObjectState, env: Env) => never,
) as unknown as typeof BuildJobBase;

const CONTAINER_ROOT = "/app";
const BOOT_LOG = "/tmp/boot.log";
/** Single-quote a trusted command fragment for embedding in `sh -lc`. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
class InvalidFilePathError extends Error {}

/**
 * Resolve a nonempty relative POSIX path under CONTAINER_ROOT.
 */
function resolveContainerPath(path: unknown): string {
  if (typeof path !== "string" || path.length === 0) throw new InvalidFilePathError("file path is required");
  const segments = path.split("/");
  if (
    path.startsWith("/")
    || path.includes("\\")
    || path.includes("\0")
    || segments.some((segment) => segment.length === 0 || segment === "." || segment === ".." || segment === "node_modules")
  ) {
    throw new InvalidFilePathError(`invalid file path: ${path}`);
  }
  return `${CONTAINER_ROOT}/${segments.join("/")}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Validate the full file map before creating any directories or files. */
function validateFiles(files: unknown): Record<string, string> {
  if (!isPlainRecord(files)) throw new InvalidFilePathError("files must be a plain record");
  for (const [path, contents] of Object.entries(files)) {
    resolveContainerPath(path);
    if (typeof contents !== "string") throw new InvalidFilePathError(`contents must be a string: ${path}`);
  }
  return files as Record<string, string>;
}

function validateFileWrite(body: unknown): { path: string; contents: string } {
  if (!isPlainRecord(body)) throw new InvalidFilePathError("file write must be a plain record");
  const { path, contents } = body;
  const full = resolveContainerPath(path);
  if (typeof contents !== "string") throw new InvalidFilePathError("contents must be a string");
  return { path: full, contents };
}

// Minimal structural view of the Sandbox stub — avoids deep instantiation of the
// full RPC proxy type (TS2589) while typing exactly the methods we call.
type SandboxLike = {
  mkdir(path: string, opts?: { recursive?: boolean }): Promise<unknown>;
  writeFile(path: string, contents: string): Promise<unknown>;
  deleteFile(path: string): Promise<unknown>;
  exec(cmd: string): Promise<{ success?: boolean; stdout?: string; stderr?: string }>;
  startProcess(cmd: string, opts?: { cwd?: string; env?: Record<string, string> }): Promise<unknown>;
  exposePort(port: number, opts?: { hostname?: string }): Promise<{ url?: string; exposedAt?: string }>;
  destroy(): Promise<unknown>;
  // Best-effort framework hand-off for `container.boot_ms window_exceeded`
  // — see `SandboxBaseWithSleep#setFramework`.
  setFramework(framework: string, sessionId?: string): Promise<void>;
  admitContainer(): Promise<AdmissionOutcome>;
};
// Cast the function itself so TS never instantiates its deep generic return.
const getSandboxShallow = getSandbox as unknown as (ns: unknown, id: string) => SandboxLike;
/** The single live-preview sandbox namespace (required by proxyToSandbox). */
const liveSbx = (env: Env, id: string): SandboxLike => getSandboxShallow(env.Sandbox, id);
/** True when DELETE /api/session/:id has tombstoned this session (see that
 *  handler). Every session-scoped handler must check this BEFORE any sandbox
 *  RPC: the SDK auto-boots a destroyed container on any call (containerFetch
 *  restarts it if it isn't running), so a straggler file write or status ping
 *  would resurrect an empty container under a dead id and squat a pool slot.
 *  A KV read failure counts as "no tombstone" — refusing healthy sessions on
 *  a KV hiccup is worse than falling back to the sleepAfter backstop. */
const isTombstoned = async (env: Env, sessionId: string): Promise<boolean> =>
  (await readTombstone(env, sessionId)) !== null;

const tombstoneKey = (sessionId: string) => `session-tombstone:${sessionId}`;

/** The marker's value, not just its presence — `TOMBSTONE_ATTEMPTED` (a teardown
 *  started, outcome unknown) vs `TOMBSTONE_DESTROYED` (we watched `destroy()`
 *  resolve). Only the second lets `DELETE /api/session/:id` answer without a
 *  sandbox RPC; see `destroyConfirmed`. A KV read failure reads as no marker,
 *  for the reason `isTombstoned` documents. */
const readTombstone = (env: Env, sessionId: string): Promise<string | null> =>
  env.CACHE.get(tombstoneKey(sessionId)).catch(() => null);

/** Write (or upgrade) a marker. Always best-effort: every caller is on a
 *  teardown path whose primary action is the destroy, and a KV hiccup there
 *  must not become the 500 this whole change exists to remove. Without the
 *  marker the mid-create race and the duplicate-DELETE skip both fall back to
 *  the `sleepAfter` backstop, which is where they were before DEV-2556. */
async function putTombstone(
  env: Env,
  sessionId: string,
  marker: string,
  ttlSeconds: number = TOMBSTONE_TTL_SECONDS,
): Promise<void> {
  try {
    await env.CACHE.put(tombstoneKey(sessionId), marker, { expirationTtl: ttlSeconds });
  } catch { /* defense-in-depth only */ }
}

/** `session.end`'s doubles: `value` is left off when no meter was read, so a missing figure is not plotted as a 0 s session. */
const sessionEndValues = (awakeSeconds: number | undefined) =>
  awakeSeconds === undefined ? { count: 1 } : { count: 1, value: Math.round(awakeSeconds) };

/** Shown on the error card, so it avoids the words App.tsx's local-dev heuristic matches. */
const SESSION_SLEPT_MESSAGE =
  "This demo was paused after a few minutes without activity. Restart the preview to continue.";

/**
 * End a session whose container the SDK is about to stop after `sleepAfter`.
 * Tombstoned first so `/api/session/:id/*` refuses instead of booting an empty
 * container under the old id, which could never serve the old preview URL.
 */
async function closeIdleSession(env: Env, sessionId: string): Promise<void> {
  if ((await readTombstone(env, sessionId)) !== null) return;
  await putTombstone(env, sessionId, TOMBSTONE_SLEPT, KV_METER_TTL_SECONDS);
  const { framework, awakeSeconds } = await meterSessionReading(env, sessionId, { final: true });
  void emitPoint(env, "session.end", sessionEndValues(awakeSeconds), { framework: framework ?? "", reason: "sleep_after" });
}

/**
 * Tear a live session down: close its awake window, tombstone it, destroy the
 * container. Idempotent, and never throws for a failure the platform owns.
 *
 * Extracted from `DELETE /api/session/:id` when the admin panel got a kill
 * button (DEV-2567). Sharing the path is the point: the panel must not be a
 * second, subtly different teardown — the tombstone ordering below is what keeps
 * a create still in flight from surviving the destroy, and it would be very easy
 * to write an admin-only variant that skips it and leaks the container it was
 * clicked to reclaim.
 *
 * `endReason` feeds `session.end` (contract §5): `"pagehide"` (default) or
 * `"admin"` from the panel's kill button, which emits no point (not one of
 * the contract's four closed reasons); `"teardown_failed"` overrides both
 * when the platform declines the destroy.
 */
async function teardownLiveSession(
  env: Env,
  sessionId: string,
  endReason: "pagehide" | "admin" = "pagehide",
): Promise<void> {
  // A session we have already watched go away answers from KV. Every sandbox
  // RPC boots a container if one isn't running, so a second teardown that
  // re-entered the sandbox would be asking for a slot in order to destroy
  // something that is not there — the create/delete race
  // (packages/runtime/src/container.ts) sends exactly that.
  const existingMarker = await readTombstone(env, sessionId);
  if (destroyConfirmed(existingMarker)) {
    // Still metered, even though every writer of a `destroyed` marker now closes
    // the window itself (`closedWhileCreating()` gained that call in DEV-2567).
    // Kept as the backstop for the ordering that produced the phantom rows in
    // the first place: whoever gets here last is the one that can be sure. A
    // no-op once the meter key is gone — `meterSessionUnsafe` returns early on a
    // missing meter — so the cost of keeping it is one KV read.
    await meterSession(env, sessionId, { final: true });
    // Keep the marker alive for as long as teardowns keep arriving: it is also
    // what the resurrection gate reads. A `slept` marker already outlives this
    // TTL and carries the reason the gate reports, so it stays.
    if (existingMarker !== TOMBSTONE_SLEPT) await putTombstone(env, sessionId, TOMBSTONE_DESTROYED);
    return;
  }
  // Tombstone BEFORE destroying: if a create for this id is still in flight
  // (tab closed mid-POST), destroy() alone hits a half-built session and the
  // create keeps going — the POST handler re-checks this marker when it
  // finishes and tears the orphan down. TTL keeps stale markers from
  // accumulating. Best-effort: a KV hiccup must not block the primary destroy
  // below (without the marker the mid-create race falls back to the sleepAfter
  // backstop).
  await putTombstone(env, sessionId, TOMBSTONE_ATTEMPTED);
  // Close the awake window before the container goes away: this is the one
  // teardown path that knows the session is over for good. It also drops the
  // meter key, which is what takes the row off the admin panel.
  //
  // `session.end` framework: the meter is the only state that lives from
  // create to teardown under this key, so its final read is also where the
  // `framework` blob comes from. `undefined` degrades to a framework-less point.
  const { framework, awakeSeconds } = await meterSessionReading(env, sessionId, { final: true });
  const sandbox = liveSbx(env, sessionId);
  // Releasing a container must not need one (DEV-2556, Sentry DEMOS-1).
  // When the pool is full the platform refuses `destroy()` itself, and this
  // route — the only unguarded destroy in the file — turned that into a thrown
  // 500 nobody could act on: the caller is a fire-and-forget `keepalive` fetch
  // from `pagehide` that discards the response. A refusal also means no slot is
  // being held by whatever we failed to reach, so there is nothing left to
  // reclaim here. Recognised platform messages become a 204; anything else
  // still throws to the outer catch and keeps today's status and today's
  // Sentry event.
  try {
    await sandbox.destroy();
    await putTombstone(env, sessionId, TOMBSTONE_DESTROYED);
    if (endReason !== "admin") {
      void emitPoint(env, "session.end", sessionEndValues(awakeSeconds), { framework: framework ?? "", reason: endReason });
    }
  } catch (err) {
    if (!isExpectedTeardownFailure(err)) throw err;
    // The destroy itself was refused — regardless of why teardown was asked
    // for, the session ends here as `teardown_failed`, not as `endReason`.
    void emitPoint(env, "session.end", sessionEndValues(awakeSeconds), { framework: framework ?? "", reason: "teardown_failed" });
    console.warn(
      `[session] teardown for ${sessionId} declined by the platform:`,
      err instanceof Error ? err.message : String(err),
    );
    // The log line alone is NOT the signal, and assuming it was is how this
    // swallow would have gone dark: `observability.head_sampling_rate` is 0.1
    // in wrangler.jsonc, so nine of ten of these console.warn lines are never
    // retained. Capacity events are rare (two in 90 days), which makes the
    // expected number of surviving log lines a fraction of one.
    //
    // So the event also goes through `reportDiagnostic` (a handled refusal,
    // ADR-0041 §E.1, not an escape): its structured line and `error.handled`
    // point are the always-on signal.
    //
    // This matters most for `container service is unreachable`, the weakest
    // member of `isExpectedTeardownFailure`: unlike the other three it does NOT
    // imply no slot is held, so a swallowed one can leave a container billing
    // until sleepAfter. 204 is still the right answer to a caller that
    // discards the response — but only because the failure is legible
    // somewhere, and this is that somewhere.
    reportDiagnostic(env, err, {
      context: "tier2-teardown-declined",
      routeClass: "api/session/:id",
    });
  }
}

function cors(resp: Response): Response {
  const h = new Headers(resp.headers);
  h.set("Access-Control-Allow-Origin", "*");
  // PUT is here for `/api/profile` and `/api/admin/settings`. Prod and the vite
  // dev proxy are both same-origin, so its absence never surfaced — but a dev
  // pointing VITE_API_BASE straight at :8787 fails preflight without it.
  h.set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  // `x-hot-session`: `apiHeaders()` is wired onto nearly every fetch call
  // site in `apps/authoring/src` (the o11y session join, contract §6). Prod
  // and the vite dev proxy are both same-origin, so its absence never
  // surfaced — same blind spot as the PUT comment above. A direct
  // cross-origin `VITE_API_BASE` build (the same shape
  // `e2e/telemetry-metrics.spec.ts` uses) fails CORS preflight on
  // `/api/profile`, `/api/versions`, `/api/budget`, `/api/beacon` and the
  // demo-save endpoint without it.
  h.set("Access-Control-Allow-Headers", "Content-Type, Authorization, x-hot-session");
  return new Response(resp.body, { status: resp.status, headers: h });
}

const json = (data: unknown, status = 200) =>
  cors(new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }));

const nowIso = () => new Date().toISOString();

/**
 * The capability fence on a persistent API token (ADR-0037).
 *
 * A token may do what its creator may, minus four things: change the guardrail
 * settings, kill somebody else's session, spend AI budget, and manage tokens.
 * The last is the one that matters most — a leaked token must not be able to
 * mint itself a successor or revoke the tokens that would be used to kill it.
 *
 * `token_forbidden` is a distinct wire code because the client's 403 branch
 * otherwise renders an ownership sentence ("this demo belongs to someone
 * else"), which is the wrong explanation and a reportable Sentry issue. The
 * `detail` is the sentence a person sees; see `apiError.ts`.
 */
const tokenForbidden = (what: string) =>
  json({ error: "token_forbidden", detail: `An API token cannot ${what}.` }, 403);

/** Write out whatever the in-memory meters have accumulated (bytes, requests,
 *  share views). Batched deliberately: one D1 write per asset served would
 *  cost more than the asset does. */
/**
 * Fold a caller-supplied framework into a known label.
 *
 * Anything that reaches `usage_daily` as a dimension has to come from a fixed
 * set, or a public endpoint becomes a way to grow the table one invented label
 * at a time. The catalog keys plus the four documentation flavours cover every
 * real value; everything else is "other".
 */
const KNOWN_DOC_FLAVOURS = new Set(["javascript", "react", "angular", "vue"]);
const knownFramework = (value: unknown): string => {
  if (typeof value !== "string") return "other";
  if (Object.prototype.hasOwnProperty.call(BUILD_CONFIG, value)) return value;
  return KNOWN_DOC_FLAVOURS.has(value) ? value : "other";
};

/** Fold a resolved Handsontable version (or `"next"`) into the contract §3
 *  closed set (`HT_MAJORS`) `hot.ht_major` must stay inside, or `toAePoint`
 *  throws. Anything unparseable or out of the supported range folds to
 *  `"none"` rather than risking a dropped point. */
const HT_MAJOR_VALUES = ["15", "16", "17", "18", "19", "next", "none"] as const;
type HtMajorValue = (typeof HT_MAJOR_VALUES)[number];
const htMajorOf = (htVersion: unknown): HtMajorValue => {
  if (typeof htVersion !== "string" || htVersion.length === 0) return "none";
  if (htVersion === "next") return "next";
  const major = htVersion.split(".")[0] ?? "";
  return (HT_MAJOR_VALUES as readonly string[]).includes(major) ? (major as HtMajorValue) : "none";
};

/** How long an ad-hoc payload stays openable (DEV-2516). Long enough to survive
 *  a "let me finish this tomorrow", short enough that nothing here is a store:
 *  a payload the author wants to keep is one Save away from being a real demo. */
const PAYLOAD_TTL_SECONDS = 24 * 60 * 60;

const flushMeters = (env: Env): Promise<void> =>
  Promise.all([flushTraffic(env), flushUsage(env), flushAnalytics(env)]).then(() => undefined);

/**
 * Budget gate for the two paths that boot a container: starting a Tier-2 live
 * session, and running a share build. Returns a response to send back, or null
 * to proceed.
 *
 * Two deliberate escape hatches. `BUDGET_ENFORCE != "1"` logs what it *would*
 * have refused and lets the request through — that is the observation week.
 * And a ledger read that throws (D1 hiccup, migration not applied yet) also
 * lets the request through: a broken meter must degrade to "no ceiling", never
 * to "nothing works".
 *
 * `isAuthenticated` is a thunk, not a boolean, because resolving an identity
 * means a round trip to the login broker. Only the `anon_blocked` tier cares
 * who the caller is, so every other tier skips that latency entirely.
 */
async function budgetGate(
  env: Env,
  opts: { isAuthenticated: () => Promise<boolean>; what: string },
): Promise<Response | null> {
  let denial: ReturnType<typeof sessionDenial> = null;
  let tier = "ok";
  let pct = 0;
  let enforced = false;
  try {
    const state = await getBudgetState(env);
    tier = state.tier;
    pct = state.pct;
    enforced = state.enforced;
    denial = sessionDenial(state, state.tier === "anon_blocked" ? await opts.isAuthenticated() : false);
  } catch (err) {
    console.warn("[budget] state unavailable, allowing:", err instanceof Error ? err.message : String(err));
    return null;
  }
  if (!denial) return null;
  const detail = `${opts.what}: tier=${tier} pct=${pct.toFixed(3)}`;
  if (!enforced) {
    console.log(`[budget] would deny ${detail} (observe-only)`);
    return null;
  }
  console.log(`[budget] denied ${detail}`);
  return json(denial.body, denial.status);
}

/**
 * At the `closed` tier, tear down a live session on its next keepalive ping.
 * Returns the 410 to send back, or null when the session may keep running.
 *
 * Reuses the existing tombstone machinery, so the client's own 410 handling
 * (stop polling, stop pinging, show the message) already covers this case.
 */
async function sessionSubrouteGuard(env: Env, sessionId: string): Promise<Response | null> {
  let state;
  try {
    state = await getBudgetState(env);
  } catch {
    return null; // A ledger read that fails must not kill running sessions.
  }
  if (!state.enforced) return null;

  // Every `/api/session/:id/*` route reaches the sandbox, and every sandbox RPC
  // boots a container if one isn't running. Gating only `POST /api/session`
  // would leave the ceiling trivially bypassable: an unauthenticated caller
  // could write a file to an invented id and get a container out of it —
  // sidestepping both the sign-in requirement at `anon_blocked` and the freeze
  // at `new_blocked`.
  //
  // So from `anon_blocked` upward a subroute is allowed only for a session we
  // actually created (it has a meter). An unknown id *is* a session creation
  // in disguise, so it gets the same answer `POST /api/session` would give an
  // anonymous caller — 401 "sign in" at `anon_blocked`, 503 at `new_blocked`.
  if (state.tier === "anon_blocked" || state.tier === "new_blocked") {
    if (await hasSessionMeter(env, sessionId)) return null;
    const denial = sessionDenial(state, false);
    if (denial) {
      console.log(`[budget] refused subroute for unknown session ${sessionId}: tier=${state.tier}`);
      return json(denial.body, denial.status);
    }
    return null;
  }

  if (state.tier !== "closed") return null;

  // See `teardownLiveSession`'s matching comment: the meter is the only
  // place this handler — which also only ever has a `sessionId` — can read
  // the session's framework back from, for `session.end`'s `framework` blob.
  const { framework, awakeSeconds } = await meterSessionReading(env, sessionId, { final: true });
  await putTombstone(env, sessionId, TOMBSTONE_ATTEMPTED);
  try {
    await liveSbx(env, sessionId).destroy();
    // Upgrade only on the resolved destroy, and inside the try: a marker that
    // said "destroyed" after a failed teardown would let the next DELETE skip
    // the RPC and strand the container until sleepAfter.
    await putTombstone(env, sessionId, TOMBSTONE_DESTROYED);
  } catch { /* best effort */ }
  console.log(`[budget] closed live session ${sessionId}: over the monthly ceiling`);
  void emitPoint(env, "session.end", sessionEndValues(awakeSeconds), { framework: framework ?? "", reason: "budget_closed" });
  return json({ error: "budget_exhausted", message: budgetPausedMessage, tier: "closed" }, 410);
}

const ROOT_HTML = `<!doctype html><meta charset="utf-8"><title>Handsontable Demos API</title>
<style>body{font:15px/1.6 -apple-system,Segoe UI,Roboto,sans-serif;max-width:640px;margin:12vh auto;padding:0 20px;color:#1f2933}
a{color:#1a8f5a}code{background:#f4f6f8;padding:1px 5px;border-radius:4px}h1{font-size:20px}</style>
<h1>Handsontable Demos — API &amp; orchestration</h1>
<p>This Worker serves shared demos and Tier-2 live sessions. It has no page at the root.</p>
<ul>
<li><code>GET /d/:id</code> — a shared demo (prebuilt, static)</li>
<li><code>GET /embed/:id</code> — docs-only embeddable demo</li>
<li><code>GET /api/health</code> — health check</li>
</ul>
<p>Create and share demos in the authoring app (internal, Handsontable login).</p>`;

/** Public demo JSON with a stale-while-revalidate cache header. */
function cacheableJson(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=60, stale-while-revalidate=300",
    },
  });
}

/** Strip internal columns from a demo row before returning it publicly. */
function publicView(row: DemoRow) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    framework: row.framework,
    tier: row.tier,
    ht_version: row.ht_version,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Write a validated FilesMap into CONTAINER_ROOT, creating directories. */
async function writeFiles(sandbox: SandboxLike, files: Record<string, string>) {
  const dirs = new Set<string>();
  const resolvedFiles = Object.entries(files).map(([path, contents]) => ({
    full: resolveContainerPath(path),
    contents,
  }));
  for (const { full } of resolvedFiles) {
    const dir = full.slice(0, full.lastIndexOf("/"));
    if (dir && dir !== CONTAINER_ROOT) dirs.add(dir);
  }
  for (const dir of dirs) {
    try {
      await sandbox.mkdir(dir, { recursive: true });
    } catch (err) {
      // "dir may exist" is the only failure this swallow was written for. A
      // container that never started is not that, and swallowing it costs a
      // whole extra SDK retry budget: the transport retries the 503 for ~140s,
      // we discard the result, and the first writeFile below opens a fresh one.
      // Sentry DEMOS-20 measured the sum — sessionElapsedMs 283943 for one
      // POST /api/session.
      if (isContainerRefusal(err)) throw err;
      /* dir may exist */
    }
  }
  for (const { full, contents } of resolvedFiles) {
    await sandbox.writeFile(full, contents);
  }
}

/**
 * ADR-0041 §D: one structured JSON line plus an `api.request` point per
 * non-proxy request (the preview proxy path emits nothing per request).
 * Never blocks the response (`ctx.waitUntil`).
 */
async function recordRequestSignal(
  env: Env,
  ctx: ExecutionContext,
  request: Request,
  response: Response,
  startedAt: number,
): Promise<void> {
  const durationMs = Date.now() - startedAt;
  const pathname = new URL(request.url).pathname;
  const routeClass = routeClassOf(request.method, pathname);
  const outcome = response.status < 300 ? "2xx" : response.status < 400 ? "3xx" : response.status < 500 ? "4xx" : "5xx";
  logRequestLine(env, {
    route_class: routeClass,
    status: response.status,
    duration_ms: durationMs,
    cf_ray: request.headers.get("cf-ray") ?? "",
    // `validSessionId`: kept only when shaped like a real page-load id — an
    // arbitrary client-controlled header value must not land verbatim in
    // Loki structured metadata.
    session_id: validSessionId(request.headers.get("x-hot-session")),
    demo_id: demoIdFromPath(pathname),
    trace_id: await activeTraceId(),
  });
  ctx.waitUntil(
    emitPoint(env, "api.request", { count: 1, duration_ms: durationMs }, {
      route_class: routeClass,
      outcome,
      ...(outcome === "5xx" ? { reason: String(response.status) } : {}),
    }),
  );
}

export default Sentry.withSentry(sentryOptions, {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Meter this request against the Workers-requests sku. Counting is batched
    // in isolate memory (see budget.ts), so this is free until a flush is due.
    if (noteTraffic(0, 1)) ctx.waitUntil(flushMeters(env));

    // 1) Preview-URL traffic (and its HMR WebSocket) is proxied to the container.
    // Cast to keep TS from instantiating the SDK's deep generic over Env (TS2589).
    const proxy = proxyToSandbox as unknown as (r: Request, e: Env) => Promise<Response | null>;
    const proxied = await proxy(request, env);
    // Preview responses are the one unbounded egress path we own — every asset
    // and dev-server payload of a live session leaves through here. Count the
    // bytes on the way out (WebSocket upgrades pass through unmeasured), after the
    // monitor rewrite so its bytes are metered too.
    // Our own boot-failure page (DEV-2537) is not a dev-server document and has
    // no demo to monitor or re-theme — skip both injections, but still meter the
    // bytes. Nothing is logged or pointed here (ADR-0041 §D): every module
    // request of every live preview would otherwise multiply it.
    if (proxied) {
      const body = proxied.headers.has(PREVIEW_BOOTING_HEADER)
        ? proxied
        : await injectScheme(await injectMonitor(proxied, env, PRODUCTION_HOST));
      return countEgress(body);
    }

    const startedAt = Date.now();
    const response = await handleNonProxyRequest(request, env, ctx);
    ctx.waitUntil(recordRequestSignal(env, ctx, request, response, startedAt));
    return response;
  },

  scheduled: workerScheduled,
});

async function handleNonProxyRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));

    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean); // ["api","session",...]

    try {
      // POST /api/session  { framework, files, sessionId? } -> { sessionId, previewUrl }
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "session" && parts.length === 2) {
        // Unparseable JSON (this route is public — anonymous, and reachable
        // by anything that sends garbage) would otherwise fall through to
        // the fetch catch-all's generic 500, polluting the `api.request`
        // 5xx rate and the `api-5xx-rate` alert with what is really a 400-shaped client
        // mistake. `.catch(() => null)` here, same as every other public
        // POST route's `request.json()` call in this file, so a parse
        // failure reaches the existing `isPlainRecord` check (`null` fails
        // it) instead of throwing past this handler.
        const body = await request.json().catch(() => null) as {
          framework: string;
          files: unknown;
          sessionId?: string;
          htVersion?: string;
        } | null;
        if (!isPlainRecord(body)) return json({ error: "request body must be a plain record" }, 400);
        const dev = FRAMEWORK_DEV[body.framework];
        const cfg = BUILD_CONFIG[body.framework];
        if (!dev || !cfg) return json({ error: `Tier-2 not wired for framework: ${body.framework}` }, 400);
        const files = validateFiles(body.files);
        // The id becomes a KV key suffix and a DO name; an overlong one is a client mistake, not a 500.
        if (typeof body.sessionId === "string" && body.sessionId.trim() && !sessionIdFits(body.sessionId.trim())) {
          return json({ error: "invalid session id" }, 400);
        }
        // `session.start` (contract §5, "all outcomes"): one point per create
        // attempt regardless of how it ends, timed from here.
        const createStartedAt = Date.now();
        const sessionHtMajor = htMajorOf(body.htVersion);
        const emitSessionStart = (outcome: string) =>
          emitPoint(
            env,
            "session.start",
            { count: 1, duration_ms: Date.now() - createStartedAt },
            { framework: body.framework, ht_major: sessionHtMajor, outcome },
          );

        // Cost ceiling, before anything that can boot a container (every
        // sandbox RPC does). `POST /api/session` is public; the identity check
        // is what the `anon_blocked` tier degrades to — at >=80% of budget a
        // live session costs you a Handsontable login.
        const denied = await budgetGate(env, {
          isAuthenticated: async () => (await authenticate(request, env)) !== null,
          what: `session ${body.framework}`,
        });
        if (denied) {
          await recordUsageEvent(env, "session_denied", body.framework);
          void emitSessionStart("budget_denied");
          return denied;
        }

        const sessionId = body.sessionId?.trim() || mintSessionId(body.framework);
        const sandbox = liveSbx(env, sessionId);
        // Shared teardown for the create/delete race, used on BOTH create
        // exits (success and throw): a DELETE that landed before or during
        // this create means the container built here belongs to a client
        // that is already gone.
        const closedWhileCreating = async (): Promise<Response | null> =>
          (await isTombstoned(env, sessionId)) ? closeCreate() : null;
        const closeCreate = async (): Promise<Response> => {
          // Never skipped on a `destroyed` marker, unlike the DELETE handler: a
          // confirmed destroy here refers to the generation the DELETE tore
          // down, and the whole reason this check exists is that the create
          // kept running afterwards and booted a NEW container under the same
          // id. Skipping would leak exactly the container this is here to
          // reclaim. The marker below is written after the destroy resolves, so
          // it describes the container that actually just went away — which is
          // what makes the client's follow-up DELETE (container.ts sends one
          // when a create finishes after dispose) free instead of a boot.
          // Close the awake window here, and NOT only in the DELETE handler
          // (DEV-2567). This arm is reachable in an ordering where the DELETE
          // never had a meter to close: the tiny keepalive DELETE overtakes the
          // large POST body, `meterSession(final)` runs against a key that does
          // not exist yet and returns early, and THEN the create above writes
          // one via `startSessionMeter`. Nothing deleted it afterwards, so the
          // meter sat in KV for its full 24h TTL with no container behind it —
          // one phantom row on /admin per abandoned create, which is what filled
          // the panel with Angular sessions. Angular because it has the largest
          // starter payload and the slowest boot, so its create window is by far
          // the widest, and because it is the only container-engine flavour the
          // documentation embeds (see KNOWN_DOC_FLAVOURS) — every container
          // session a docs visitor starts is an Angular one.
          //
          // Ordered before the destroy for the reason the DELETE handler is: the
          // container really did run, and this books the seconds it was awake
          // (capped at one idle window) instead of dropping them.
          await meterSession(env, sessionId, { final: true });
          try {
            await sandbox.destroy();
            await putTombstone(env, sessionId, TOMBSTONE_DESTROYED);
          } catch { /* best effort */ }
          return json({ error: "session was closed while it was being created" }, 410);
        };

        // The pool is full: a refusal, not a fault, so a 503 with an
        // envelope phrased for the visitor. The client's Sentry event keeps it
        // countable; the log line is sampled and is only a convenience.
        const refuseAtCapacity = async (): Promise<Response> => {
          console.warn(
            `[session] refused ${body.framework} session ${sessionId}: container pool at capacity`,
          );
          await recordUsageEvent(env, "at_capacity", body.framework);
          void emitSessionStart("at_capacity");
          return json({ error: AT_CAPACITY_CODE, message: atCapacityMessage }, 503);
        };
        const refuseStillStarting = (err: unknown): Response => {
          console.warn(`[session] ${body.framework} session ${sessionId}: container never became ready`);
          // Handled refusal (ADR-0041 §E.1): visible through the
          // structured line and `error.handled` point.
          reportDiagnostic(env, err, {
            context: "tier2-session-container-starting",
            routeClass: "api/session",
          });
          void emitSessionStart("container_starting");
          return json({ error: CONTAINER_STARTING_CODE, message: containerStartingMessage }, 503);
        };

        // A tab closed while this create is in flight can only send one
        // best-effort DELETE (pagehide keepalive) and then it's gone — if that
        // DELETE lands mid-create, or even BEFORE this handler runs (the tiny
        // keepalive DELETE can overtake the large POST body), the container
        // built here would be orphaned until sleepAfter. The DELETE handler
        // drops a tombstone; it is re-checked when the create finishes —
        // successfully OR by throwing, since a failed step may equally have
        // left a recreated container behind. The tombstone is deliberately
        // never cleared here: wiping it up front would blind those checks to
        // a DELETE that already arrived. This requires session ids to be
        // unique per create (they are: client and server both mint a fresh
        // UUID suffix) — recreating a deleted id within the tombstone TTL
        // would be torn down by the end-of-create check.
        // ADR-0041 §D custom span, around the create's full try/catch (every
        // `return`/`throw` inside stays exactly as it was — `withSpan` only
        // wraps, it does not change control flow, see `spans.ts`).
        return await withSpan("session.start", async () => {
        // `container.boot_ms` timing, set only once the
        // `container.boot` span below actually starts — a throw earlier in
        // this try (metering, `writeFiles`) never booted a container, so it
        // must not count as a `container.boot_ms` outcome. `null` also
        // distinguishes "never reached the span" from "started at 0".
        let bootStartedAt: number | null = null;
        try {
          // Billing starts at the first sandbox RPC, so the awake-window meter
          // starts here rather than after a successful boot — a create that
          // throws half-way still ran a container. `session.end`'s
          // `framework` blob rides along on the same meter: it is the only
          // state that already lives from create
          // to teardown under this session id.
          await startSessionMeter(env, sessionId, undefined, body.framework);
          // Best-effort: lets a later, unrelated request (the DO's own
          // `previewBootFailureResponse`, hours or restarts away) attach this
          // session's framework to its own `container.boot_ms window_exceeded`
          // point (contract §5). A KV hiccup here
          // must not fail the create — the window_exceeded point already
          // degrades to framework-less if this never lands. Wrapped in a real
          // try/catch, not just `.catch()`: an RPC method the SDK's stub
          // failed to forward would throw SYNCHRONOUSLY before `.catch()`
          // ever attaches, and this call must never be the reason a create
          // fails.
          try {
            await sandbox.setFramework(body.framework, sessionId);
          } catch { /* best effort */ }
          await recordUsageEvent(env, "session_started", body.framework);
          // A failed call (an object still on the previous release, a reset, a start
          // that can never succeed) leaves the create to the SDK's own start below.
          let admission: AdmissionOutcome = "ready";
          try {
            admission = await sandbox.admitContainer();
          } catch (err) {
            console.warn(`[session] admission call failed for ${sessionId}:`, err);
          }
          if (admission === "closed") return await closeCreate();
          if (admission !== "ready") {
            const closed = await closedWhileCreating();
            if (closed) return closed;
            return admission === "at_capacity"
              ? await refuseAtCapacity()
              : refuseStillStarting(new Error("The container did not start within the admission window"));
          }
          await writeFiles(sandbox, files);
          // Boot asynchronously (returns immediately; UI polls /status for live
          // progress). Default boot seeds immutable baked dependencies, then runs
          // fast frozen pnpm reconciliation. Keep submitted starters frozen; only
          // custom package or lock metadata may update the lockfile.
          //
          // The fingerprint doubles as a content-addressed bucket selector
          // (DEV-2213): each baked (framework, bucket) context carries the hash
          // of its exact package.json+lock, so a session mounting a bucket's
          // pristine starter seeds that bucket's node_modules and stays frozen.
          const dependencyFingerprint = await dependencyMetadataFingerprint({
            packageJson: files["package.json"],
            pnpmLock: files["pnpm-lock.yaml"],
          });
          const bakedContext = dev.contexts.find(
            (c) => c.sourceDependencyFingerprint === dependencyFingerprint,
          );
          const bakedKey = bakedContext?.bakedKey ?? dev.defaultBakedKey;
          const metadataDiffersFromStarter = bakedContext === undefined;
          const installDependencies = files["pnpm-lock.yaml"] !== undefined
            ? [
                `if ! pnpm install --frozen-lockfile; then`,
                metadataDiffersFromStarter
                  ? `  echo '::frozen install failed for custom metadata; retrying non-frozen::'; pnpm install --no-frozen-lockfile`
                  : `  echo '::error::frozen install failed for generated starter metadata; refusing to modify its lockfile' >&2; exit 1`,
                `fi`,
              ]
            : metadataDiffersFromStarter
              ? [`echo '::no lockfile for custom metadata; installing non-frozen::'; pnpm install --no-frozen-lockfile`]
              : [`echo '::error::generated starter is missing its lockfile; refusing non-frozen install' >&2; exit 1`];
          const script = bootScript({
            root: CONTAINER_ROOT,
            bakedKey,
            installLines: installDependencies,
            devCmd: dev.cmd,
            restoreDevCache: matchesPrimedContext(bakedKey, bakedContext),
          });
          // Append the boot script's own exit code as a sentinel line so /status
          // can detect a failed install/boot (e.g. pnpm can't resolve the pinned
          // Handsontable version) instead of polling "not ready yet" forever.
          // Must be a subshell `( ... )`, not a brace group `{ ... }`: the script
          // sets `-e`, and a brace group shares the outer shell, so a failure
          // inside it kills the whole `sh -lc` process before the marker echo
          // ever runs. A subshell isolates that fatal exit so the parent always
          // reaches the marker append, whether the script failed or (for the
          // normal case) the dev server is still running in the foreground.
          // `env` (DEV-2541) makes vite accept the HMR WebSocket upgrade. The SDK's
          // preview proxy rewrites ordinary HTTP to `http://localhost:<port>` but
          // forwards a WS upgrade with the ORIGINAL preview `Host`, so vite's
          // `server.allowedHosts` check passes for the page and refuses the socket
          // with a 400. See preview-allowed-hosts.ts for the full mechanism —
          // in particular, this is NOT a `server.hmr` problem, so do not add
          // `--hmr.clientPort` / `--hmr.protocol` to `dev.cmd`: vite's CLI has no
          // `--hmr` option and aborts with CACError before it ever listens.
          // Passed out of band rather than as an `export` line inside the script:
          // the string is `shq`-quoted and runs under `set -e`, so splicing worker
          // config into it would make a bad value a boot failure.
          // ADR-0041 §D custom span, around exactly the two RPCs that boot the
          // dev server and open its port — the SDK calls this fix is scoped to
          // (DEV-2541/DEV-2537 above), not the file writes or budget checks
          // around it.
          //
          // The SAME two RPCs also give `container.boot_ms` (contract §5)
          // its clock — container start to port exposed, NOT dev-server ready
          // (that is the browser's own `session.start_ms`, through to
          // `data-preview-status="ready"`). Stamped immediately before the
          // span so a throw inside it is still timed.
          bootStartedAt = Date.now();
          const previewUrl = await withSpan("container.boot", async () => {
            await sandbox.startProcess(
              `sh -lc ${shq(`( ${script} ) > ${BOOT_LOG} 2>&1; echo "__RUNNER_EXIT__:$?" >> ${BOOT_LOG}`)}`,
              { env: viteAllowedHostEnv(env.PREVIEW_HOST) },
            );

            // Preview URL host: the wildcard domain in production (PREVIEW_HOST), or
            // the request host in local dev (localhost:8787 -> *.localhost:8787).
            const previewHost = env.PREVIEW_HOST && env.PREVIEW_HOST.length ? env.PREVIEW_HOST : url.host;
            const exposed = await sandbox.exposePort(dev.port, { hostname: previewHost });
            return (exposed as { url?: string; exposedAt?: string }).url
              ?? (exposed as { exposedAt?: string }).exposedAt;
          });
          // Measured HERE, right as the span resolves — not after the
          // `closedRace` check below, which is its own KV read and must not
          // inflate the boot clock.
          const bootMs = Date.now() - (bootStartedAt as number);

          // Create/delete race check: if the client's DELETE landed while this
          // create was still running — or arrived before it even started — its
          // destroy() hit nothing durable and the work since then booted a
          // container for a client that is already gone.
          // (KV reads are immediately consistent within a colo, and the DELETE
          // comes from the same client/colo as this POST; cross-colo lag is
          // covered by the sleepAfter backstop.)
          const closedRace = await closedWhileCreating();
          // "ready" here means the create request itself succeeded (the
          // container booted enough to hand back a preview URL), not that the
          // dev server is already serving — the client's own `session.start_ms`
          // (browser) is what measures through to `data-preview-status="ready"`.
          // A race with a client DELETE that arrived mid-create is not scored
          // either way: the visitor is already gone, so neither outcome is
          // meaningful.
          if (!closedRace) {
            void emitSessionStart("ready");
            // `bootStartedAt` is always set here — it is stamped right
            // before the span this branch's success depends on.
            void emitPoint(
              env,
              "container.boot_ms",
              { duration_ms: bootMs },
              { framework: body.framework, outcome: "ready" },
            );
          }
          return closedRace ?? json({ sessionId, previewUrl, port: dev.port });
        } catch (err) {
          // Measured at catch ENTRY, before `closedWhileCreating()`'s own
          // KV read (and everything else this branch does) can inflate it.
          const errorAt = Date.now();
          // A create step that throws may still have left a booted container
          // behind (every sandbox RPC auto-boots one), and if the client's
          // DELETE already landed there is no client left to clean it up —
          // run the same tombstone check before surfacing the error.
          const closed = await closedWhileCreating();
          if (closed) return closed;
          // Losing the container after admission: the same two refusals.
          if (isAtCapacityFailure(err)) return await refuseAtCapacity();
          // Never add a retry here: `startProcess` is not idempotent, and the
          // SDK has already spent its own retry budget by now.
          if (isContainerStartingFailure(err)) return refuseStillStarting(err);
          void emitSessionStart("error");
          // Only the genuinely unrecognised failures reach here —
          // `isAtCapacityFailure`/`isContainerStartingFailure` both returned
          // above with their own `session.start` outcome, which already
          // covers those refusals; double-counting them as `container.boot_ms
          // error` too would corrupt the panel's error rate. `bootStartedAt`
          // is null when the throw happened before the span even started
          // (metering, `writeFiles`), which is not a boot failure either.
          if (bootStartedAt !== null) {
            void emitPoint(
              env,
              "container.boot_ms",
              { duration_ms: errorAt - bootStartedAt },
              { framework: body.framework, outcome: "error" },
            );
          }
          throw err;
        }
        });
      }

      // Central resurrection gate for every /api/session/:id/* subroute: a
      // straggler request racing a tab-close DELETE (file write, status or
      // keepalive ping, file delete) must not touch the sandbox — any RPC
      // auto-boots the destroyed container. Create (length 2) and the session
      // DELETE itself (length 3) stay outside the gate. New subroutes are
      // covered by default instead of each hand-copying the check.
      if (parts[0] === "api" && parts[1] === "session" && parts.length >= 4) {
        const sessionId = parts[2]!;
        // An overlong id makes the tombstone/meter KV reads throw, which those
        // helpers swallow as "no marker" / "metered", waving an invented id
        // through to a sandbox boot.
        if (!sessionIdFits(sessionId)) return json({ error: "invalid session id" }, 400);
        const gateRequest = { method: request.method, sub: parts[3] };
        const refuse = (verdict: ReturnType<typeof sessionGateVerdict>) =>
          verdict === "noop" ? cors(new Response(null, { status: 204 })) : json({ error: "session closed" }, 410);
        const marker = await readTombstone(env, sessionId);
        const tombstoneVerdict = sessionGateVerdict({ tombstoned: marker !== null, metered: true }, gateRequest);
        if (tombstoneVerdict === "gone" && marker === TOMBSTONE_SLEPT) {
          return json({ error: "session_slept", message: SESSION_SLEPT_MESSAGE }, 410);
        }
        if (tombstoneVerdict !== "pass") return refuse(tombstoneVerdict);
        // The cost ceiling belongs here too, for the same reason the tombstone
        // check does: every subroute below reaches the sandbox, and every
        // sandbox RPC boots a container. Ahead of the meter check so an unknown
        // id at `anon_blocked`/`new_blocked` still gets the budget's own 401/503.
        const overBudget = await sessionSubrouteGuard(env, sessionId);
        if (overBudget) return overBudget;
        // No meter (a torn-down id whose tombstone has expired, or an id we never
        // created): a sandbox RPC would boot an unmetered container (DEV-3147).
        const meterVerdict = sessionGateVerdict({ tombstoned: false, metered: await hasSessionMeter(env, sessionId) }, gateRequest);
        if (meterVerdict !== "pass") return refuse(meterVerdict);
      }

      // POST /api/session/:id/file  { path, contents } -> 204   (streams an edit; HMR picks it up)
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "session" && parts[3] === "file") {
        const sessionId = parts[2]!;
        // Same trivial fix as POST /api/session above: unparseable JSON must
        // not throw past this handler. `validateFileWrite(null)` already
        // throws `InvalidFilePathError`, which the fetch catch-all already
        // answers with 400 — so this needs no new branch, just the `.catch`.
        const body = validateFileWrite(await request.json().catch(() => null));
        const sandbox = liveSbx(env, sessionId);
        const full = body.path;
        const dir = full.slice(0, full.lastIndexOf("/"));
        if (dir && dir !== CONTAINER_ROOT) {
          try { await sandbox.mkdir(dir, { recursive: true }); } catch { /* exists */ }
        }
        await sandbox.writeFile(full, body.contents);
        return cors(new Response(null, { status: 204 }));
      }

      // DELETE /api/session/:id/file?path= -> remove a file (file-tree delete/rename)
      if (request.method === "DELETE" && parts[0] === "api" && parts[1] === "session" && parts[3] === "file") {
        const sandbox = liveSbx(env, parts[2]!);
        const p = url.searchParams.get("path") ?? "";
        const full = resolveContainerPath(p);
        try { await sandbox.deleteFile(full); } catch { /* best effort */ }
        return cors(new Response(null, { status: 204 }));
      }

      // GET /api/session/:id/status?port=NNNN -> { ready, log } (boot progress)
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "session" && parts[3] === "status") {
        const sessionId = parts[2]!;
        // This route doubles as the client keepalive (a ping every 60s while
        // the tab is visible), which makes it the meter's tick. The budget
        // guard that tears sessions down at `closed` already ran above, for
        // this and every other subroute.
        ctx.waitUntil(meterSession(env, sessionId));

        const sandbox = liveSbx(env, sessionId);
        const port = Number(url.searchParams.get("port")) || 0;
        let ready = false;
        if (port) {
          // An HTTP GET of `/`, not a bare TCP connect (DEV-2547). A dev server that has
          // bound the port but is not yet serving — or is answering 5xx — accepts a
          // connection exactly like a healthy one, and the client points the iframe at
          // the preview the moment this says `ready`. The frame's first request then
          // races the server and can land on the Worker's own boot page, which is the
          // reported "ready, but no grid" signature.
          //
          // `< 500` rather than `=== 200`: a starter that redirects its root or answers
          // 404 there is still a server that is up, and this route is not the place to
          // judge routing. A 2s timeout keeps the poll (2.5s on the client) from queueing
          // on itself, and any error — refused, reset, timed out — reads as not ready,
          // the same as the old probe.
          const probe =
            `node -e "const h=require('http');const q=h.get({host:'127.0.0.1',port:${port},path:'/',` +
            `headers:{host:'localhost:${port}'},timeout:2000},s=>{s.resume();process.exit(s.statusCode<500?0:1)});` +
            `q.on('timeout',()=>{q.destroy();process.exit(1)});q.on('error',()=>process.exit(1))"`;
          try { ready = (await sandbox.exec(probe)).success === true; } catch { ready = false; }
        }
        let log = "";
        let phase: string | undefined;
        try {
          const r = await sandbox.exec(bootStatusCommand(BOOT_LOG));
          ({ phase, log } = splitBootStatus(r.stdout ?? ""));
        } catch { /* no log yet */ }
        // The boot script appends "__RUNNER_EXIT__:<code>" once it exits; a
        // nonzero code means install/boot failed and it'll never become ready.
        const exitMatch = /__RUNNER_EXIT__:(\d+)\s*$/.exec(log);
        const failed = exitMatch !== null && exitMatch[1] !== "0";
        if (exitMatch) log = log.slice(0, exitMatch.index).trimEnd();
        return json({ ready, log, failed, ...(phase ? { phase } : {}) });
      }

      // DELETE /api/session/:id -> destroy container. The client's own teardown
      // (`pagehide` -> `deleteSession`, a fire-and-forget keepalive fetch that
      // discards the response); the admin panel's kill button goes through the
      // same `teardownLiveSession`.
      if (request.method === "DELETE" && parts[0] === "api" && parts[1] === "session" && parts.length === 3) {
        if (!sessionIdFits(parts[2]!)) return json({ error: "invalid session id" }, 400);
        await teardownLiveSession(env, parts[2]!);
        return cors(new Response(null, { status: 204 }));
      }

      // ---- Sharing (D5) ----------------------------------------------------

      // POST /api/mcp/demos  (service auth) — headless create for the Handsontable
      // MCP (DEV-2501, ADR-0033). Same build path as the editor's Save; the only
      // differences are how the caller is authenticated and that an agent-supplied
      // file map has to be re-validated here (mcp-create.ts).
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "mcp" && parts[2] === "demos" && parts.length === 3) {
        const id = await authenticateService(request, env);
        if (!id) return json({ error: "unauthorized" }, 401);
        const body = (await request.json()) as {
          framework?: string;
          files?: unknown;
          title?: string;
          description?: string;
          htVersion?: string;
        };
        const cfg = body.framework ? BUILD_CONFIG[body.framework] : undefined;
        if (!body.framework || !cfg) {
          return json({ error: `unknown framework: ${body.framework ?? "(missing)"}` }, 400);
        }
        const title = validateTitle(body.title);
        if (isValidationError(title)) return json(title, 400);
        // A demo created from a prompt is read by people who were not in that
        // conversation, so the description is required here even though the editor
        // treats it as optional.
        if (!body.description || !body.description.trim()) {
          return json({ error: "description is required for MCP-created demos" }, 400);
        }
        const description = validateDescription(body.description);
        if (isValidationError(description)) return json(description, 400);
        const files = validateMcpFiles(body.files);
        if (isMcpValidationError(files)) return json(files, 400);
        // Before the budget gate, same reasoning as the version check just below:
        // the build command is fixed by BUILD_CONFIG and cannot succeed without
        // its binary, so a manifest that omits it is refused here rather than
        // costing a container boot on a doomed install (Sentry DEMOS-31).
        const toolchain = validateBuildToolchain(files, cfg.buildCommand);
        if (toolchain) return json(toolchain, 400);
        // Same reasoning again, for the other way a payload builds into nothing: an
        // HTML entry that loads no module compiles, builds and saves, then renders an
        // empty page on every surface (DEV-2741).
        const htmlEntry = validateHtmlEntry(files, cfg);
        if (htmlEntry) return json(htmlEntry, 400);
        // Before the budget gate: an unusable version is a 400, not a container
        // boot spent on an install that cannot succeed (DEV-2565).
        // `trustDistTag`: a tag from this path is the model's own request, not a
        // forwarded row value, and it is a machine caller's only lever.
        const version = await resolveHandsontableVersion(env, { htVersion: body.htVersion, files, trustDistTag: true });
        if (!version.ok) return json({ error: version.message }, version.status);
        // The cap has to hold on what gets stored, not on what was sent: the pin
        // re-serialises /package.json at two-space indent and swaps ranges for
        // pkg.pr.new URLs, and both only grow it.
        const pinnedFiles = validateMcpFiles(version.files);
        if (isMcpValidationError(pinnedFiles)) return json(pinnedFiles, 400);

        // A build is a container boot, so it answers to the same ceiling as any other.
        const buildDenied = await budgetGate(env, { isAuthenticated: async () => true, what: `mcp build ${body.framework}` });
        if (buildDenied) return buildDenied;
        await recordUsageEvent(env, "build", body.framework);

        // A cold tier-2 build outlives the MCP clients calling this route (they
        // abort the tool call at ~60s, cancelling the whole chain mid-build), so
        // it runs detached: record the demo as 'building', park the payload, hand
        // the build to the demo's BuildJob alarm, and answer now — same body as
        // the synchronous 201 below, so an existing hot-mcp needs no change. A
        // cached build is an R2 copy, and tier 1 finishes well inside every
        // caller's patience, so both keep the synchronous path and its
        // built-and-verified answer.
        // Once, so the cache check and the build agree on the PR commit.
        const prSha = await resolvePrSha(env, version.ref);
        if (cfg.tier === 2 && !(await hasCachedBuild(env, body.framework, version.ref, pinnedFiles, prSha))) {
          const pending = await createPendingDemo(env, {
            entry: { framework: body.framework, ...cfg },
            files: pinnedFiles,
            htVersion: version.ref,
            title,
            description: description ?? null,
            createdBy: id.email,
            forkedFrom: `mcp:${body.framework}`,
            now: nowIso(),
            prSha,
          });
          await scheduleSnapshotBuild(env, {
            demoId: pending.id,
            framework: body.framework,
            htVersion: version.ref,
            filesKey: `demos/${pending.id}/__source.json`,
            ...(prSha ? { prSha } : {}),
          });
          await recordUsageEvent(env, "share_created", body.framework);
          return json(
            {
              id: pending.id,
              url: `/d/${pending.id}`,
              embedUrl: `/embed/${pending.id}`,
              editUrl: `/edit/${pending.id}`,
              shareUrl: `/share/${pending.id}`,
              createdBy: id.email,
              htVersion: version.ref,
              // The async half of the contract: the links are minted but /d
              // serves a refreshing "still building" page until the alarm
              // finishes. Poll GET /api/mcp/demos/:id/status to know when.
              status: "building",
              statusUrl: `/api/mcp/demos/${pending.id}/status`,
            },
            202,
          );
        }

        const created = await createDemo(env, {
          entry: { framework: body.framework, ...cfg },
          files: pinnedFiles,
          htVersion: version.ref,
          title,
          description: description ?? null,
          createdBy: id.email,
          forkedFrom: `mcp:${body.framework}`,
          now: nowIso(),
          prSha,
        });
        await recordUsageEvent(env, "share_created", body.framework);
        return json(
          {
            id: created.id,
            url: `/d/${created.id}`,
            embedUrl: `/embed/${created.id}`,
            editUrl: `/edit/${created.id}`,
            shareUrl: `/share/${created.id}`,
            createdBy: id.email,
            // What was actually built, which is not always what was asked for: a
            // dist-tag resolves to a release, and it ranks below a pin the payload
            // already carried. Echoed so a machine caller can see which ref won
            // instead of reporting back whatever it sent (review of PR #230).
            htVersion: version.ref,
            // The PR commit the artifact was built from: the one `createDemo` was
            // handed, so it cannot differ from what was installed. Null for a
            // release, or a PR whose current commit pkg.pr.new could not report.
            builtCommit: prSha,
            status: "ready",
          },
          201,
        );
      }

      // GET /api/mcp/demos/:id/status  (service auth) — is the detached build done?
      // The polling half of the 202 contract above. No ownership check on purpose:
      // it reveals nothing the public /d page does not, and hot-mcp polls it for
      // demos it just created.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "mcp" && parts[2] === "demos" && parts[4] === "status" && parts.length === 5) {
        const id = await authenticateService(request, env);
        if (!id) return json({ error: "unauthorized" }, 401);
        const row = await getDemo(env, parts[3]!);
        if (!row) return json({ error: "not found" }, 404);
        if (row.revoked) return json({ error: "gone" }, 410);
        const state = demoBuildState(row, Date.now());
        return json({
          id: row.id,
          status: state,
          // A one-line cause by construction; the stale-'building' repair carries
          // its own explanation because no failure was ever recorded for it.
          error: state === "failed"
            ? (row.build_error ?? "the build never finished")
            : null,
          url: `/d/${row.id}`,
          htVersion: row.ht_version,
          // The commit /d serves right now: during a refresh to a newer PR commit,
          // still the old one, because that artifact is what keeps serving.
          builtCommit: row.ht_built_sha ?? null,
        });
      }

      // POST /api/demos  (auth) — fork -> build -> R2 -> short id -> /d/:id
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "demos" && parts.length === 2) {
        const id = await authenticate(request, env);
        if (!id) return json({ error: "unauthorized" }, 401);
        // Malformed JSON, or a JSON array where an object is expected, would
        // otherwise fall through to the fetch catch-all's generic 500 — same
        // class the session routes close, and the same fix:
        // `.catch(() => null)` reaches the existing `isPlainRecord` check
        // instead of throwing (unparseable body) or a bare property read on
        // a non-record throwing past this handler (an array body).
        const rawBody = await request.json().catch(() => null);
        if (!isPlainRecord(rawBody)) return json({ error: "request body must be a plain record" }, 400);
        const body = rawBody as {
          framework: string;
          files: Record<string, string>;
          title?: string;
          description?: string;
          htVersion?: string;
          forkedFrom?: string;
        };
        const cfg = BUILD_CONFIG[body.framework];
        if (!cfg) return json({ error: `unknown framework: ${body.framework}` }, 400);
        const title = validateTitle(body.title);
        if (isValidationError(title)) return json(title, 400);
        // Markdown, kept verbatim (DEV-2507) — only the length is our business.
        const description = validateDescription(body.description);
        if (isValidationError(description)) return json(description, 400);
        if (!body.files || !body.files["/package.json"]) return json({ error: "files must include /package.json" }, 400);
        // Repaired, not refused, on the browser paths (DEV-2741). The MCP routes 400 a
        // document that loads no module because their caller is a program that can be
        // told what to send; a person mid-edit gets the tag added instead, which is
        // already what their preview ran — Tier 1 adds it to the bundler's view of the
        // files too, so refusing here would fail a Save on a demo that was rendering.
        const saveFiles = withEntryScript(body.framework, body.files);
        const version = await resolveHandsontableVersion(env, { htVersion: body.htVersion, files: saveFiles });
        if (!version.ok) return json({ error: version.message }, version.status);

        // A build is a container boot too, so it answers to the same ceiling.
        // The caller is authenticated by definition here, so only the
        // new_blocked/closed tiers can refuse it.
        const buildDenied = await budgetGate(env, { isAuthenticated: async () => true, what: `build ${body.framework}` });
        if (buildDenied) return buildDenied;
        await recordUsageEvent(env, "build", body.framework);

        const created = await createDemo(env, {
          entry: { framework: body.framework, ...cfg },
          files: version.files,
          htVersion: version.ref,
          title,
          description: description ?? null,
          createdBy: id.email,
          forkedFrom: body.forkedFrom ?? `catalog:${body.framework}`,
          now: nowIso(),
        });
        await recordUsageEvent(env, "share_created", body.framework);
        return json(
          { id: created.id, url: `/d/${created.id}`, embedUrl: `/embed/${created.id}`, htVersion: version.ref },
          201,
        );
      }

      // PATCH /api/mcp/demos/:id  (service auth, owner) — fix a demo in place from the
      // MCP (DEV-2501, ADR-0033). Mirrors the editor's Save: same updateDemo(), same
      // budget gate. The ownership check is the whole point — the shared service secret
      // says a trusted service is calling, it does not say whose demos it may rewrite.
      if (request.method === "PATCH" && parts[0] === "api" && parts[1] === "mcp" && parts[2] === "demos" && parts.length === 4) {
        const id = await authenticateService(request, env);
        if (!id) return json({ error: "unauthorized" }, 401);
        const demoId = parts[3]!;
        const row = await getDemo(env, demoId);
        if (!row) return json({ error: "not found" }, 404);
        // A revoked demo is gone as far as every reader is concerned; rebuilding one
        // would quietly resurrect a link someone deliberately killed.
        if (row.revoked) return json({ error: "gone" }, 410);
        if (!sameOwner(row.created_by, id.email)) {
          return json({ error: "forbidden", detail: "this demo belongs to someone else" }, 403);
        }
        // Containment, not authentication (security review of PR #177). `X-Demo-Author` is
        // asserted under the same shared secret that grants access to this route, so the
        // ownership check above catches a wrong id — it cannot withstand misuse of the secret
        // itself. `isMcpCreated()` restricts the path to demos this service created (its JSDoc
        // carries the full rationale); tests import that same predicate, so keep the check on
        // it rather than re-inlining `forked_from` here.
        if (!isMcpCreated(row)) {
          return json(
            {
              error: "forbidden",
              detail:
                "this demo was not created through the MCP; edit it at /edit/<id> in the browser",
            },
            403,
          );
        }
        const patch = (await request.json()) as {
          title?: string;
          description?: string | null;
          files?: unknown;
          htVersion?: string;
        };
        const patchTitle = patch.title?.trim() ? validateTitle(patch.title) : undefined;
        if (isValidationError(patchTitle)) return json(patchTitle, 400);
        const patchDescription = validateDescription(patch.description);
        if (isValidationError(patchDescription)) return json(patchDescription, 400);

        if (patch.files !== undefined) {
          const files = validateMcpFiles(patch.files);
          if (isMcpValidationError(files)) return json(files, 400);
          const cfg = BUILD_CONFIG[row.framework];
          if (!cfg) return json({ error: `unknown framework: ${row.framework}` }, 400);
          // A rebuild boots the same container and burns the same budget as a
          // create — see the create handler above (Sentry DEMOS-31).
          const toolchain = validateBuildToolchain(files, cfg.buildCommand);
          if (toolchain) return json(toolchain, 400);
          // See the create handler (DEV-2741): a patch may be the edit that drops the
          // entry script, and the rebuilt artifact would be an empty page.
          const htmlEntry = validateHtmlEntry(files, cfg);
          if (htmlEntry) return json(htmlEntry, 400);
          // `row.ht_version` is a candidate, not an authority: rows created before
          // DEV-2565 hold the "latest" sentinel, which no consumer can use.
          const version = await resolveHandsontableVersion(env, {
            htVersion: patch.htVersion,
            files,
            previousRef: row.ht_version,
            trustDistTag: true, // service path — see the create handler above
          });
          if (!version.ok) return json({ error: version.message }, version.status);
          // See the create handler: the cap answers for the pinned map, not the sent one.
          const pinnedFiles = validateMcpFiles(version.files);
          if (isMcpValidationError(pinnedFiles)) return json(pinnedFiles, 400);
          // One build per demo at a time: the BuildJob object keys on the demo id
          // and last-write-wins, so a second payload accepted mid-build would race
          // the alarm over which files the finished demo was built from. Refused,
          // not queued — the caller can poll /status and resend. A row stuck in
          // 'building' past the stale window reads as failed and passes.
          if (demoBuildState(row, Date.now()) === "building") {
            return json(
              {
                error: "already_building",
                detail: "a build for this demo is already running; poll its status and retry when it finishes",
                statusUrl: `/api/mcp/demos/${demoId}/status`,
              },
              409,
            );
          }
          const rebuildDenied = await budgetGate(env, { isAuthenticated: async () => true, what: `mcp rebuild ${row.framework}` });
          if (rebuildDenied) return rebuildDenied;
          await recordUsageEvent(env, "build", row.framework);

          // Same reasoning as the create route: a cold tier-2 rebuild outlives the
          // MCP caller, so it runs detached. The payload waits in __job.json, not
          // __source.json — the stored source keeps matching the artifact still
          // being served until the rebuild actually succeeds — and metadata lands
          // now rather than riding along, so a failed build cannot eat a rename.
          const prSha = await resolvePrSha(env, version.ref);
          if (cfg.tier === 2 && !(await hasCachedBuild(env, row.framework, version.ref, pinnedFiles, prSha))) {
            await env.ARTIFACTS.put(
              `demos/${demoId}/__job.json`,
              JSON.stringify({ framework: row.framework, files: pinnedFiles }),
              { httpMetadata: { contentType: "application/json" } },
            );
            const sets = ["build_status='building'", "build_error=NULL", "updated_at=?"];
            const binds: unknown[] = [nowIso()];
            if (prSha) { sets.push("ht_attempt_sha=?"); binds.push(prSha); }
            if (patchTitle) { sets.push("title=?"); binds.push(patchTitle); }
            if (patchDescription !== undefined) { sets.push("description=?"); binds.push(patchDescription ?? null); }
            await env.DB.prepare(`UPDATE demos SET ${sets.join(", ")} WHERE id=?`).bind(...binds, demoId).run();
            await invalidateDemo(env, demoId);
            await scheduleSnapshotBuild(env, {
              demoId,
              framework: row.framework,
              htVersion: version.ref,
              filesKey: `demos/${demoId}/__job.json`,
              ...(prSha ? { prSha } : {}),
            });
            return json(
              {
                ok: true,
                id: demoId,
                url: `/d/${demoId}`,
                editUrl: `/edit/${demoId}`,
                rebuilt: true,
                htVersion: version.ref,
                status: "building",
                statusUrl: `/api/mcp/demos/${demoId}/status`,
              },
              202,
            );
          }
          await updateDemo(env, {
            id: demoId,
            entry: { framework: row.framework, ...cfg },
            files: pinnedFiles,
            htVersion: version.ref,
            // Absent means "leave the column alone" — never fall back to the row read
            // at the start of this handler, or a rename committed during the rebuild
            // would be reverted (the DEV-2495 lesson from the broker path above).
            ...(patchTitle ? { title: patchTitle } : {}),
            ...(patchDescription !== undefined ? { description: patchDescription } : {}),
            now: nowIso(),
            prSha,
          });
          // `htVersion` is what was built, not what was asked for — see the create handler.
          // `builtCommit` as on the create handler: the commit `updateDemo` was handed.
          return json({ ok: true, id: demoId, url: `/d/${demoId}`, editUrl: `/edit/${demoId}`, rebuilt: true, htVersion: version.ref, builtCommit: prSha });
        }

        if (patchTitle === undefined && patchDescription === undefined) {
          return json({ error: "nothing to update: pass files, title or description" }, 400);
        }
        await env.DB.prepare("UPDATE demos SET title=?, description=?, updated_at=? WHERE id=?")
          .bind(
            patchTitle ?? row.title,
            patchDescription !== undefined ? patchDescription : row.description,
            nowIso(),
            demoId,
          )
          .run();
        await invalidateDemo(env, demoId);
        return json({ ok: true, id: demoId, url: `/d/${demoId}`, editUrl: `/edit/${demoId}`, rebuilt: false });
      }

      // GET /api/demos  (auth) — the caller's demos, or `?scope=all` for the
      // team's (DEV-2506). Visibility only: editing still answers to
      // `created_by` in the PATCH/DELETE handlers below.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "demos" && parts.length === 2) {
        const id = await authenticate(request, env);
        if (!id) return json({ error: "unauthorized" }, 401);
        const scope = parseDemoScope(url.searchParams.get("scope"));
        const query = demoListQuery(scope, id.email);
        const rows = await env.DB.prepare(query.sql).bind(...query.binds).all();
        return json({ demos: rows.results, scope });
      }

      // GET /api/demos/:id/access  (auth) — may the caller edit this demo?
      //
      // Its own endpoint because `GET /api/demos/:id` is public *and* edge-cached
      // (`cacheableJson`): adding an auth-dependent field there would hand one
      // caller's answer to the next. One row, no cache, no body to speak of.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "demos" && parts[3] === "access" && parts.length === 4) {
        const id = await authenticate(request, env);
        if (!id) return json({ error: "unauthorized" }, 401);
        const row = await getDemo(env, parts[2]!);
        if (!row) return json({ error: "not found" }, 404);
        return json({ owned: sameOwner(row.created_by, id.email), revoked: !!row.revoked });
      }

      // GET /api/demos/:id/source  (public) — source snapshot for the read-only
      // share playground and for forking. A demo link is unlisted-but-public, so
      // its code is viewable by anyone with the link (revoked demos return 404).
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "demos" && parts[3] === "source") {
        const src = await getDemoSource(env, parts[2]!);
        if (!src) return json({ error: "not found" }, 404);
        // `htVersion` rides along with the snapshot because this is the one route
        // that has both halves in hand: demos saved before DEV-2565 hold the
        // "latest" sentinel in D1, and the editor adopts whatever version it is
        // given, so the snapshot's own pin is what repairs them. Null means the
        // editor falls back to npm latest, as it does for a fresh playground.
        const row = await getDemo(env, parts[2]!);
        // `builtCommit`: the PR commit /d serves — the status route's field, here
        // because this route is public and is how hot-mcp's `read_demo` reads a demo.
        return json({
          ...src,
          htVersion: editorVersionRef(row?.ht_version, src.files),
          builtCommit: row?.ht_built_sha ?? null,
        });
      }

      // GET /api/demos/:id  (public) — metadata; 410 if revoked
      //
      // Contract §5, ADR §F.2 "Share & build": this route serves THREE
      // different callers (edit/share loader, `FullMode`, ad hoc fetches),
      // but only counts `serve.share` when `?view=share` marks it as the
      // actual `/share/:id` client-route page view — the client's one-shot
      // signal, since this Worker never sees that route's own document
      // request.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "demos" && parts.length === 3) {
        const demoId = parts[2]!;
        const isShareView = url.searchParams.get("view") === "share";
        const row = await getDemo(env, demoId);
        if (!row) {
          if (isShareView) {
            ctx.waitUntil(emitPoint(env, "serve.share", { count: 1, bytes: 0 }, { outcome: "4xx", demo_id: demoId }));
          }
          return json({ error: "not found" }, 404);
        }
        if (row.revoked) {
          if (isShareView) {
            ctx.waitUntil(emitPoint(env, "serve.share", { count: 1, bytes: 0 }, { outcome: "4xx", demo_id: demoId }));
          }
          return json({ error: "revoked" }, 410);
        }
        const body = JSON.stringify(publicView(row));
        if (isShareView) ctx.waitUntil(
          emitPoint(
            env,
            "serve.share",
            { count: 1, bytes: new TextEncoder().encode(body).length },
            { outcome: "2xx", demo_id: demoId },
          ),
        );
        return cors(cacheableJson(publicView(row)));
      }

      // PATCH /api/demos/:id  (auth, owner) — update title/description/visibility
      if (request.method === "PATCH" && parts[0] === "api" && parts[1] === "demos" && parts.length === 3) {
        const id = await authenticate(request, env);
        if (!id) return json({ error: "unauthorized" }, 401);
        const demoId = parts[2]!;
        const row = await getDemo(env, demoId);
        if (!row) return json({ error: "not found" }, 404);
        if (!sameOwner(row.created_by, id.email)) return json({ error: "forbidden" }, 403);
        // Same handling as the create route above: malformed JSON or an
        // array body must not throw past this handler.
        const rawPatch = await request.json().catch(() => null);
        if (!isPlainRecord(rawPatch)) return json({ error: "request body must be a plain record" }, 400);
        const patch = rawPatch as {
          title?: string; description?: string | null; visibility?: string;
          files?: Record<string, string>; htVersion?: string; exampleHtMajor?: unknown;
        };
        // Validated once for both branches below. `undefined` still means "leave
        // it alone" and `null` "clear it" — the distinction the description edit
        // depends on (DEV-2507).
        // A blank title is dropped, not refused: master's rebuild branch treats
        // "supplied but empty" as "leave the column alone" (DEV-2495), and a 400
        // here would break that without protecting anything — the length cap and
        // the type check still apply to a real one.
        const patchTitle = patch.title?.trim() ? validateTitle(patch.title) : undefined;
        if (isValidationError(patchTitle)) return json(patchTitle, 400);
        const patchDescription = validateDescription(patch.description);
        if (isValidationError(patchDescription)) return json(patchDescription, 400);
        // Code change -> rebuild the snapshot in place (edit-page Save).
        if (patch.files) {
          if (!patch.files["/package.json"]) return json({ error: "files must include /package.json" }, 400);
          const cfg = BUILD_CONFIG[row.framework];
          if (!cfg) return json({ error: `unknown framework: ${row.framework}` }, 400);
          // Same guard as the MCP rebuild route, for the same reason: an
          // MCP-created demo whose detached build is still running is already
          // editable here, and a Save racing the BuildJob alarm would let
          // whichever build finishes last overwrite the other's artifact —
          // including the alarm replacing a person's save with the parked
          // payload (Bugbot, PR #305). Metadata-only PATCHes stay allowed: the
          // alarm never writes title or description.
          if (demoBuildState(row, Date.now()) === "building") {
            return json(
              {
                error: "already_building",
                detail: "A build for this demo is already running; save again when it finishes.",
              },
              409,
            );
          }
          // The editor sends the files it holds in memory, which for a saved demo
          // are the ones it loaded — nothing re-pins them client-side on a version
          // change (App.tsx:1554 / :1700). Pinning here is what keeps the rebuilt
          // artifact and the stored ref describing the same core (DEV-2565).
          // See the create handler: repaired, not refused, on a person's Save (DEV-2741).
          const version = await resolveHandsontableVersion(env, {
            htVersion: patch.htVersion,
            files: withEntryScript(row.framework, patch.files),
            previousRef: row.ht_version,
          });
          if (!version.ok) return json({ error: version.message }, version.status);
          // Same ceiling as a first build — a re-save boots a builder container.
          const rebuildDenied = await budgetGate(env, { isAuthenticated: async () => true, what: `rebuild ${row.framework}` });
          if (rebuildDenied) return rebuildDenied;
          await recordUsageEvent(env, "build", row.framework);
          const savedAttrs = exampleSavedAttrs(demoId, row.framework, patch.exampleHtMajor);
          // Registered with `waitUntil` so a visitor leaving mid-rebuild (8–9 s) does not
          // cancel the save or its point; still awaited, so a failure reaches the 5xx path.
          const saved = updateDemo(env, {
            id: demoId,
            entry: { framework: row.framework, ...cfg },
            files: version.files,
            htVersion: version.ref,
            // Forwarded only when the request carried them, and `row` is never used
            // as the fallback: a rebuild takes long enough for the Edit info dialog
            // to commit a rename in the middle of one, and re-writing the row this
            // handler read at the start would revert it (DEV-2495). Absent means the
            // UPDATE leaves the column alone; `null` on description still clears it,
            // which is the distinction the `!== undefined` check exists for.
            //
            // The values are the validated ones (DEV-2507): length-capped, CRLF
            // normalized, and — for the description — markdown kept verbatim.
            ...(patchTitle ? { title: patchTitle } : {}),
            ...(patchDescription !== undefined ? { description: patchDescription } : {}),
            now: nowIso(),
          }).then(async () => {
            if (!savedAttrs) return;
            // Attributed to the example this demo came from (ADR-0042 §2), so the funnel's
            // "saved" lands on its guide's row. Resolved here, inside the `waitUntil` chain,
            // so the lineage reads cannot delay or cancel the save; a failed read only costs
            // the attribution.
            const source = await resolveExampleSource(
              row.forked_from,
              async (parentId) => (await getDemo(env, parentId))?.forked_from,
            ).catch(() => null);
            await emitPoint(env, "example.saved", { count: 1 }, exampleSavedAttrs(demoId, row.framework, patch.exampleHtMajor, source) ?? savedAttrs);
          });
          ctx.waitUntil(saved.catch(() => {}));
          await saved;
          // The ref the rebuild actually used, which the picker may not have asked
          // for (a pin the payload carried outranks a dist-tag). `exampleSaved` tells
          // the editor this API counted the save (contract §5).
          return json({ ok: true, htVersion: version.ref, exampleSaved: savedAttrs !== null });
        }
        // Metadata-only update (title / description / visibility).
        await env.DB.prepare("UPDATE demos SET title=?, description=?, visibility=?, updated_at=? WHERE id=?")
          .bind(
            patchTitle ?? row.title,
            // See the rebuild branch above: `undefined` leaves it, `null` clears it.
            patchDescription !== undefined ? patchDescription : row.description,
            patch.visibility ?? row.visibility,
            nowIso(),
            demoId,
          )
          .run();
        await invalidateDemo(env, demoId);
        return json({ ok: true });
      }

      // DELETE /api/demos/:id  (auth, owner) — revoke (410 thereafter)
      if (request.method === "DELETE" && parts[0] === "api" && parts[1] === "demos" && parts.length === 3) {
        const id = await authenticate(request, env);
        if (!id) return json({ error: "unauthorized" }, 401);
        const demoId = parts[2]!;
        const row = await getDemo(env, demoId);
        if (!row) return json({ error: "not found" }, 404);
        if (!sameOwner(row.created_by, id.email)) return json({ error: "forbidden" }, 403);
        await env.DB.prepare("UPDATE demos SET revoked=1, revoked_at=?, updated_at=? WHERE id=?")
          .bind(nowIso(), nowIso(), demoId).run();
        await invalidateDemo(env, demoId);
        return cors(new Response(null, { status: 204 }));
      }

      // GET /d/:id[/*]  and  /embed/:id[/*]  — public static viewer / docs embed
      if (request.method === "GET" && (parts[0] === "d" || parts[0] === "embed") && parts.length >= 2) {
        const embed = parts[0] === "embed";
        const demoId = parts[1]!;
        const sub = parts.slice(2).join("/");
        // Redirect /d/:id -> /d/:id/ so relative asset paths (./assets/...) resolve
        // under the demo prefix rather than the site root.
        if (sub === "" && !url.pathname.endsWith("/")) {
          return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 308);
        }
        const asset = await serveDemoAsset(env, ctx, demoId, sub, {
          embed,
          // A view can start a build now, so it answers to the same ceiling as an
          // anonymous caller would.
          prRefresh: (row) => refreshPrDemo(env, row, {
            budgetDenied: async () => (await budgetGate(env, { isAuthenticated: async () => false, what: `pr refresh ${row.framework}` })) !== null,
            recordBuild: () => recordUsageEvent(env, "build", row.framework),
          }),
        });
        // Count the page load only, and only when it resolved to a real demo:
        // counting unresolved ids would let a crawler write arbitrary rows.
        //
        // Off the response path deliberately. This is the static degradation
        // path that has to stay cheap at every budget tier, and the visitor
        // hash costs a KV read plus a SHA-256 — none of which the reader
        // should wait for.
        if (sub === "" && asset.status === 200) {
          const countDue = noteView(embed ? "embed_view" : "share_view", demoId);
          ctx.waitUntil(
            notePageView(env, request, { page: normalisePage(url.pathname), demoId })
              .then((analyticsDue) => (countDue || analyticsDue ? flushMeters(env) : undefined)),
          );
        }
        return asset;
      }

      // GET /api/versions/exists?v=<version> (public) — does npm have this exact
      // version published? Used to detect an unresolvable deep-linked/pinned
      // next-dist-tag build (e.g. a local docs build's own commit stamp that was
      // never published) so the runner can fall back to the current next build
      // instead of failing the container's pnpm install.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "versions" && parts[2] === "exists") {
        const v = url.searchParams.get("v")?.trim() ?? "";
        if (!v) return json({ error: "v is required" }, 400);
        // Shape-check before the KV read: a KV key is capped at 512 bytes, so an
        // overlong `v` makes `get` throw and an anonymous caller would mint a 500.
        // Real versions and dist-tags are short ASCII.
        if (!VERSION_QUERY_RE.test(v)) return json({ error: "v is not a valid version" }, 400);
        const cacheKey = `version-exists:${v}`;
        const cached = await env.CACHE.get(cacheKey, "json");
        if (cached) return cors(cacheableJson(cached));
        try {
          const r = await fetch(`https://registry.npmjs.org/handsontable/${encodeURIComponent(v)}`);
          const payload = { exists: r.status === 200 };
          // A miss might just be "not published yet" for a version some other
          // request is about to publish; cache negatives briefly, positives longer.
          await env.CACHE.put(cacheKey, JSON.stringify(payload), { expirationTtl: payload.exists ? 3600 : 300 });
          return cors(cacheableJson(payload));
        } catch (e) {
          // The registry being unreachable silently re-pins docs examples onto a
          // version that may not exist — actionable, so report it (diagnostic:
          // handled here into a 502, not an escape — ADR-0041 §E.1).
          reportDiagnostic(env, e, {
            context: "npm-registry:version-exists",
            routeClass: "api/versions/exists",
          });
          return json({ error: e instanceof Error ? e.message : String(e) }, 502);
        }
      }

      // POST /api/import  (auth) — pull a workspace out of a JSFiddle or
      // StackBlitz URL (DEV-2504). Auth'd because it makes the Worker fetch a
      // user-supplied URL; `resolveSource` is the host gate.
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "import" && parts.length === 2) {
        const id = await authenticate(request, env);
        if (!id) return json({ error: "unauthorized" }, 401);
        const body = (await request.json().catch(() => ({}))) as { url?: string };
        if (!body.url?.trim()) return json({ error: "url is required" }, 400);
        const importStartedAt = Date.now();
        try {
          const imported = await withSpan("import.url", () => importFromUrl(body.url as string, {
            knownFrameworks: new Set(Object.keys(BUILD_CONFIG)),
          }));
          await recordUsageEvent(env, "import", imported.provider);
          void emitPoint(
            env,
            "import.url",
            { count: 1, duration_ms: Date.now() - importStartedAt },
            { provider: imported.provider, outcome: "ok" },
          );
          return json(imported);
        } catch (error) {
          // An ImportError is the user's problem to fix (wrong host, private
          // project) or a provider format change; either way its message is
          // written to be shown. Anything else is ours, and gets reported.
          if (error instanceof ImportError) {
            void emitPoint(
              env,
              "import.url",
              { count: 1, duration_ms: Date.now() - importStartedAt },
              { provider: "unknown", outcome: "refused" },
            );
            return json({ error: error.message }, error.status);
          }
          reportDiagnostic(env, error, { context: "import-url", routeClass: "api/import" });
          void emitPoint(
            env,
            "import.url",
            { count: 1, duration_ms: Date.now() - importStartedAt },
            { provider: "unknown", outcome: "error" },
          );
          return json({ error: "import failed" }, 500);
        }
      }

      // POST /api/payload (public, rate-limited) — hand the runner an ad-hoc
      // example that is in no catalog: the Theme Builder's generated project
      // (DEV-2516). Returns an id the playground boots from as `?payload=<id>`.
      //
      // Public on purpose, unlike /api/import above. That route is authenticated
      // because it makes the Worker fetch a user-supplied URL; this one fetches
      // nothing, and Theme Builder users are anonymous — an authenticate() line
      // here would 401 every real caller. The gate is the rate limit plus the
      // ceilings in validatePayloadFiles.
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "payload" && parts.length === 2) {
        // Cheap refusal first, so an oversized body is never buffered. JSON
        // escaping inflates the payload, so this ceiling is deliberately looser
        // than MAX_PAYLOAD_CHARS — the real check is on the parsed files, since
        // the header can be absent or a lie.
        const declared = Number(request.headers.get("Content-Length"));
        if (Number.isFinite(declared) && declared > MAX_PAYLOAD_CHARS * 4) {
          return json({ error: `That project is larger than ${MAX_PAYLOAD_CHARS / 1024} KB.` }, 413);
        }

        const ip = request.headers.get("cf-connecting-ip") ?? "";
        const limit = await checkChatRateLimit(env, ip, "payload");
        if (!limit.ok) {
          return cors(new Response(
            JSON.stringify({ error: "rate_limited", message: "Too many demos at once — give it a minute." }),
            { status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(limit.retryAfter) } },
          ));
        }

        // A body of literal `null` parses fine, so the catch never fires and the
        // reads below have to tolerate it — otherwise probing this public route
        // with `null` is a TypeError, which the handler downstream would report
        // to Sentry as our own 500 instead of answering 400.
        const body = (await request.json().catch(() => null)) as {
          files?: unknown;
          title?: unknown;
          framework?: unknown;
        } | null;
        return await withSpan("payload.boot", async () => {
        try {
          const { files, framework } = validatePayloadFiles(body?.files, {
            knownFrameworks: new Set(Object.keys(BUILD_CONFIG)),
            framework: typeof body?.framework === "string" ? body.framework : undefined,
          });
          // The title is cosmetic here — a demo is not being saved — so it is
          // clamped rather than validated: a long one must not 400 a project
          // that is otherwise fine.
          const title = (typeof body?.title === "string" ? body.title.trim() : "").slice(0, MAX_TITLE)
            || "Untitled example";

          const id = shortId();
          await env.CACHE.put(
            `payload:${id}`,
            JSON.stringify({ files, framework, title }),
            { expirationTtl: PAYLOAD_TTL_SECONDS },
          );
          ctx.waitUntil(recordUsageEvent(env, "payload", framework));
          void emitPoint(env, "payload.boot", { count: 1 }, { framework: knownFramework(framework), outcome: "ok" });
          return json({ id, framework, title }, 201);
        } catch (error) {
          // Every refusal in validatePayloadFiles is written to be shown; only a
          // KV failure gets here as something else, and that one is ours — a
          // diagnostic (handled into a 500, not an escape).
          if (error instanceof ImportError) return json({ error: error.message }, error.status);
          reportDiagnostic(env, error, { context: "payload-store", routeClass: "api/payload" });
          void emitPoint(env, "payload.boot", { count: 1 }, { framework: "other", outcome: "error" });
          return json({ error: "could not store that project" }, 500);
        }
        });
      }

      // GET /api/payload/:id (public) — what the playground boots from.
      //
      // 404, never 410, on a miss: KV cannot tell an expired key from one that
      // never existed (`get` returns null either way), and distinguishing them
      // would mean a D1 row or a tombstone for a record that is deliberately
      // throwaway. Every 410 elsewhere in this Worker is a stored flag.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "payload" && parts.length === 3) {
        // Shape-check before the lookup: a KV key is capped at 512 bytes, so an
        // overlong segment makes `get` throw, and a malformed request would then
        // be reported to Sentry as our 500. Ids are what `shortId` mints.
        const payloadId = parts[2]!;
        // A playground link that cannot boot is recorded here, where every failure is seen
        // (contract §5); the record's framework is unknown, hence `other`.
        const bootFailed = () =>
          ctx.waitUntil(emitPoint(env, "payload.boot", { count: 1 }, { framework: "other", outcome: "error" }));
        if (!/^[a-z0-9]{1,32}$/i.test(payloadId)) {
          bootFailed();
          return json({ error: "not found" }, 404);
        }
        let record: unknown;
        try {
          record = await env.CACHE.get(`payload:${payloadId}`, "json");
        } catch (error) {
          reportDiagnostic(env, error, { context: "payload-load", routeClass: "api/payload/:id" });
          bootFailed();
          return json({ error: "could not load that project" }, 500);
        }
        if (!record) {
          bootFailed();
          return json({ error: "not found" }, 404);
        }
        // Immutable under an unguessable id, so the edge may hold it.
        return cors(cacheableJson(record));
      }

      // GET /api/versions (public) — real published Handsontable versions.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "versions" && parts.length === 2) {
        try {
          // Shared with the API-side version resolution (ht-version.ts) so a
          // dist-tag resolves through exactly the picker's own view of npm.
          return cors(cacheableJson(await fetchVersionCatalog(env)));
        } catch (e) {
          // Version picker falls back to a stale list when this fails.
          reportDiagnostic(env, e, {
            context: "npm-registry:versions",
            routeClass: "api/versions",
          });
          return json({ error: e instanceof Error ? e.message : String(e) }, 502);
        }
      }

      // POST /api/chat (public, rate-limited) — "talk with this example".
      // The browser sends the question, the example's files, and the doc
      // chunks it retrieved from the docs-assistant; this Worker adds Algolia
      // page hits and asks the model, holding the LiteLLM key server-side.
      // See src/chat.ts for why retrieval is split that way.
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "chat" && parts.length === 2) {
        // Answers cost money and this route admits anonymous callers, so the
        // fence reads the header rather than an identity: "no credential" and
        // "a token credential" are different answers here (ADR-0037).
        if (presentsToken(request)) return tokenForbidden("use the AI features");
        const ip = request.headers.get("cf-connecting-ip") ?? "";
        const limit = await checkChatRateLimit(env, ip);
        if (!limit.ok) {
          ctx.waitUntil(recordUsageEvent(env, "chat_denied", "rate_limit"));
          void emitPoint(env, "chat.answer", { count: 1 }, { model: env.LITELLM_MODEL ?? "unknown", outcome: "denied" });
          return cors(new Response(
            JSON.stringify({ error: "rate_limited", message: "Too many questions — give it a minute." }),
            { status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(limit.retryAfter) } },
          ));
        }

        // Answers cost money, so they answer to the same ceiling as containers:
        // sign-in required at `anon_blocked`, nothing new at `new_blocked`.
        const chatDenied = await budgetGate(env, {
          isAuthenticated: async () => (await authenticate(request, env)) !== null,
          what: "chat",
        });
        if (chatDenied) {
          ctx.waitUntil(recordUsageEvent(env, "chat_denied", "budget"));
          void emitPoint(env, "chat.answer", { count: 1 }, { model: env.LITELLM_MODEL ?? "unknown", outcome: "denied" });
          return chatDenied;
        }

        const parsed = validateChatRequest(await request.json().catch(() => null));
        if (!parsed.ok) return json({ error: "invalid_request", message: parsed.error }, 400);

        const question = [...parsed.value.messages].reverse().find((m) => m.role === "user")?.content ?? "";
        const pages = await searchDocPages(env, question, parsed.value.framework);
        const chatStartedAt = Date.now();
        try {
          const answer = await withSpan("chat.answer", () => requestAnswer(env, parsed.value, pages));
          const chatDurationMs = Date.now() - chatStartedAt;
          ctx.waitUntil(Promise.all([
            recordLlmUsage(env, answer.usd),
            recordUsageEvent(env, "chat_message", knownFramework(parsed.value.framework)),
            answer.edits.length
              ? recordUsageEvent(env, "chat_edit", knownFramework(parsed.value.framework))
              : Promise.resolve(),
          ]).then(() => undefined));
          void emitPoint(
            env,
            "chat.answer",
            { count: 1, duration_ms: chatDurationMs, usd: answer.usd, tokens_in: answer.tokensIn, tokens_out: answer.tokensOut },
            { model: env.LITELLM_MODEL ?? "unknown", outcome: "answered" },
          );
          if (answer.edits.length) {
            void emitPoint(env, "chat.edit", { count: 1 }, { outcome: "proposed" });
          }
          return json({
            message: answer.message,
            edits: answer.edits,
            references: answer.references,
            pages,
          });
        } catch (err) {
          // §5's `chat.answer` row promises a point on every outcome, `error`
          // included: a network-level throw from `requestAnswer`'s `fetch`,
          // not only a `ChatUnavailableError`, must not skip it. Mirrors the
          // `theme.ai` catch below (same fix for its own raw `fetch`).
          void emitPoint(
            env,
            "chat.answer",
            { count: 1, duration_ms: Date.now() - chatStartedAt },
            { model: env.LITELLM_MODEL ?? "unknown", outcome: "error" },
          );
          if (err instanceof ChatUnavailableError) {
            ctx.waitUntil(recordUsageEvent(env, "chat_error", knownFramework(parsed.value.framework)));
            // Configuration faults (no `status`) are already logged in chat.ts;
            // a gateway failure (`status` set) is the ADR-0041 §E.1 diagnostic.
            if (err.status !== undefined) {
              reportDiagnostic(env, err, { context: "chat-gateway", routeClass: "api/chat" });
            }
            // the caller gets a sentence, not a stack trace.
            return json({ error: "chat_unavailable", message: err.message }, 503);
          }
          throw err;
        }
      }

      // POST /api/theme  { prompt, current, history? } -> a theme (public, rate-limited)
      // "Describe a style" in the theme panel. Same guards as /api/chat — it
      // is the same gateway and the same money — but its own tool and its own
      // whitelist, so a styling request can never return file edits.
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "theme" && parts.length === 2) {
        // Same gateway, same money, same fence as /api/chat.
        if (presentsToken(request)) return tokenForbidden("use the AI features");
        const limit = await checkChatRateLimit(env, request.headers.get("cf-connecting-ip") ?? "");
        if (!limit.ok) {
          ctx.waitUntil(recordUsageEvent(env, "chat_denied", "rate_limit"));
          void emitPoint(env, "theme.ai", { count: 1 }, { model: env.LITELLM_MODEL ?? "unknown", outcome: "denied" });
          return cors(new Response(
            JSON.stringify({ error: "rate_limited", message: "Too many requests — give it a minute." }),
            { status: 429, headers: { "Content-Type": "application/json", "Retry-After": String(limit.retryAfter) } },
          ));
        }
        const themeDenied = await budgetGate(env, {
          isAuthenticated: async () => (await authenticate(request, env)) !== null,
          what: "theme",
        });
        if (themeDenied) {
          ctx.waitUntil(recordUsageEvent(env, "chat_denied", "budget"));
          void emitPoint(env, "theme.ai", { count: 1 }, { model: env.LITELLM_MODEL ?? "unknown", outcome: "denied" });
          return themeDenied;
        }

        const body = await request.json().catch(() => null) as { prompt?: unknown; current?: unknown } | null;
        const parsed = validateStylePrompt(body);
        if (!parsed.ok) return json({ error: "invalid_request", message: parsed.error }, 400);

        const themeStartedAt = Date.now();
        try {
          const { suggestion, usd } = await withSpan("theme.ai", () => requestTheme(env, parsed.prompt, body?.current ?? {}, parsed.history));
          ctx.waitUntil(Promise.all([
            recordLlmUsage(env, usd),
            recordUsageEvent(env, "theme_prompt", ""),
          ]).then(() => undefined));
          void emitPoint(
            env,
            "theme.ai",
            { count: 1, duration_ms: Date.now() - themeStartedAt, usd },
            { model: env.LITELLM_MODEL ?? "unknown", outcome: "answered" },
          );
          return json(suggestion);
        } catch (err) {
          // §5's `theme.ai` row promises a point on every outcome, `error`
          // included: a network-level throw from `requestTheme`'s `fetch`,
          // not only a `ChatUnavailableError`, must not skip it. Mirrors the
          // `chat.answer` catch above (same fix for its own raw `fetch`).
          void emitPoint(
            env,
            "theme.ai",
            { count: 1, duration_ms: Date.now() - themeStartedAt },
            { model: env.LITELLM_MODEL ?? "unknown", outcome: "error" },
          );
          if (err instanceof ChatUnavailableError) {
            ctx.waitUntil(recordUsageEvent(env, "chat_error", "theme"));
            if (err.status !== undefined) {
              reportDiagnostic(env, err, { context: "theme-gateway", routeClass: "api/theme" });
            }
            return json({ error: "chat_unavailable", message: err.message }, 503);
          }
          throw err;
        }
      }

      // POST /api/chat/event  { event, framework } -> 204 (public)
      // Whether a proposed edit was actually applied is only knowable in the
      // browser, and it is the number that says whether the assistant is
      // useful rather than merely used. Aggregated like every other counter —
      // no per-request rows, nothing identifying.
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "chat" && parts[2] === "event") {
        const body = await request.json().catch(() => null) as { event?: unknown; framework?: unknown } | null;
        const event = body?.event;
        if (event !== "edit_applied" && event !== "edit_undone") {
          return json({ error: "unknown event" }, 400);
        }
        // Its own bucket, deliberately: sharing the chat counters would make
        // Apply/Undo spend the user's question quota, and would let anyone
        // exhaust an IP's paid budget through this free route.
        const eventLimit = await checkChatRateLimit(env, request.headers.get("cf-connecting-ip") ?? "", "event");
        if (!eventLimit.ok) return cors(new Response(null, { status: 429 }));
        ctx.waitUntil(recordUsageEvent(
          env,
          event === "edit_applied" ? "chat_edit_applied" : "chat_edit_undone",
          knownFramework(body?.framework),
        ));
        void emitPoint(env, "chat.edit", { count: 1 }, { outcome: event === "edit_applied" ? "applied" : "undone" });
        return cors(new Response(null, { status: 204 }));
      }

      // POST /api/beacon  { path } -> 204 (public, no body echoed)
      // The authoring app is a separate Worker serving static assets, so its
      // page views never reach this Worker on their own. One beacon per view
      // closes that gap. Nothing identifying is accepted from the client: the
      // path is normalised to a fixed label set here, and everything else
      // (country, device, referrer, the anonymous visitor hash) is derived
      // from the request itself. See analytics.ts for the privacy rules.
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "beacon" && parts.length === 2) {
        const body = await request.json().catch(() => null) as { path?: unknown } | null;
        const path = typeof body?.path === "string" ? body.path : "/";
        ctx.waitUntil(
          notePageView(env, request, { page: normalisePage(path) })
            .then((due) => (due ? flushMeters(env) : undefined)),
        );
        return cors(new Response(null, { status: 204 }));
      }

      // ---- profile (DEV-2166) ------------------------------------------------
      //
      // The caller's own row and nothing else: none of these routes takes an
      // email, so there is no "other user's profile" for them to reach. The one
      // public route serves an image by opaque key.

      // GET /api/profile (auth) — the caller's profile, or the derived defaults
      // if they have never saved one.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "profile" && parts.length === 2) {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);
        return json(await readProfile(env, identity));
      }

      // PUT /api/profile (auth) — name + description. The avatar is not touched
      // here; it has its own endpoints and its own immediate save.
      if (request.method === "PUT" && parts[0] === "api" && parts[1] === "profile" && parts.length === 2) {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);
        const parsed = normalizeProfileInput(await request.json().catch(() => null));
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        return json(await saveProfile(env, identity, parsed.value, nowIso()));
      }

      // POST /api/profile/avatar (auth) — raw image body.
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "profile"
        && parts[2] === "avatar" && parts.length === 3) {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);

        // Cheap refusal first, so a multi-megabyte body is never buffered. The
        // header is advisory — absent, or a lie — hence the real check below.
        const declared = Number(request.headers.get("Content-Length"));
        if (Number.isFinite(declared) && declared > MAX_AVATAR_BYTES) {
          return json({ error: `image is larger than ${Math.floor(MAX_AVATAR_BYTES / 1024)} KB` }, 413);
        }

        const bytes = await request.arrayBuffer();
        const size = checkAvatarSize(bytes.byteLength);
        if (!size.ok) return json({ error: size.error }, size.error === "empty upload" ? 400 : 413);

        // Magic bytes, not the request's Content-Type: whatever this returns is
        // what we store and later echo back to a browser.
        const contentType = sniffImage(new Uint8Array(bytes.slice(0, 16)));
        if (!contentType) return json({ error: "avatar must be a PNG, JPEG or WebP image" }, 415);

        return json(await putAvatar(env, identity, bytes, contentType, nowIso()));
      }

      // DELETE /api/profile/avatar (auth) — back to the monogram.
      if (request.method === "DELETE" && parts[0] === "api" && parts[1] === "profile"
        && parts[2] === "avatar" && parts.length === 3) {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);
        return json(await removeAvatar(env, identity, nowIso()));
      }

      // GET /api/profile/avatar/:key (public) — the image itself. Public because
      // it is an <img src> on pages that carry no token; safe because the key is
      // an opaque uuid, so the URL space cannot be walked back to an email.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "profile"
        && parts[2] === "avatar" && parts.length === 4) {
        return cors(await serveAvatar(env, parts[3]!));
      }

      // The persistent API tokens tab (DEV-2583, ADR-0037). The listing is
      // org-wide and so is revocation: a permanent credential only its author
      // can kill is worse than one anybody on the team can, because the author
      // will eventually be on holiday and the token will not expire on their
      // behalf. `token_hash` is never selected, so no response here can leak it.

      // GET /api/tokens (auth, people only) — every token in the organization.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "tokens" && parts.length === 2) {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);
        // Reading is fenced as well as writing, so the rule is simply "a token
        // cannot touch token management". The listing holds no digests, but it
        // does name every credential in the organization and who owns it — and
        // that is reconnaissance a leaked token has no business doing.
        if (isTokenIdentity(identity)) return tokenForbidden("read the token list");
        return json({ tokens: await listTokens(env) });
      }

      // POST /api/tokens (auth, people only) — mint one. The plaintext is in
      // this response and nowhere else, ever again.
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "tokens" && parts.length === 2) {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);
        if (isTokenIdentity(identity)) return tokenForbidden("mint another token");
        const parsed = normalizeTokenName(await request.json().catch(() => null));
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        const { id, token } = mintToken();
        const view = await createToken(env, {
          id,
          name: parsed.value,
          tokenHash: await hashToken(token),
          createdBy: identity.email,
          now: nowIso(),
        });
        console.log(`[tokens] ${identity.email} minted ${id}`);
        return json({ ...view, token }, 201);
      }

      // DELETE /api/tokens/:id (auth, people only) — revoke, from now on.
      // Anyone on the team, not just the author. Idempotent: revoking a dead
      // token keeps the first kill's timestamp and attribution.
      if (request.method === "DELETE" && parts[0] === "api" && parts[1] === "tokens" && parts.length === 3) {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);
        if (isTokenIdentity(identity)) return tokenForbidden("revoke a token");
        const existed = await revokeToken(env, { id: parts[2]!, revokedBy: identity.email, now: nowIso() });
        if (!existed) return json({ error: "not found" }, 404);
        console.log(`[tokens] ${identity.email} revoked ${parts[2]}`);
        return cors(new Response(null, { status: 204 }));
      }

      // GET /api/budget (public) — the degradation tier the client should
      // reflect. Dollar figures only for a signed-in Handsontable identity;
      // anonymous callers get the tier and the user-facing notice, which is
      // all the UI needs to explain why live editing is restricted.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "budget" && parts.length === 2) {
        const identity = await authenticate(request, env);
        try {
          const state = await getBudgetState(env);
          return json(publicBudget(state, { detailed: identity !== null }));
        } catch {
          // Never let a ledger read failure show the UI a scary banner.
          return json({ tier: "ok", pct: 0, enforced: false, notice: null });
        }
      }

      // GET /api/admin/settings (auth) — the effective guardrail settings,
      // and whether they come from the panel or from wrangler.jsonc.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "admin" && parts[2] === "settings") {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);
        return json(await loadSettings(env));
      }

      // PUT /api/admin/settings (auth) — change the ceiling, the tiers, the
      // alert thresholds or the enforcement switch, without a deploy.
      // DELETE reverts to the wrangler.jsonc defaults.
      if ((request.method === "PUT" || request.method === "DELETE")
        && parts[0] === "api" && parts[1] === "admin" && parts[2] === "settings") {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);
        // The spend ceiling and the enforcement switch are the reason the fence
        // exists: this credential lives in a public repository's secrets.
        if (isTokenIdentity(identity)) return tokenForbidden("change the guardrail settings");

        if (request.method === "DELETE") {
          const defaults = await resetSettings(env);
          await invalidateBudgetState(env);
          console.log(`[budget] settings reset to defaults by ${identity.email}`);
          return json(defaults);
        }

        const parsed = validateSettings(await request.json().catch(() => null));
        if (!parsed.ok) return json({ error: parsed.error }, 400);
        const saved = await saveSettings(env, parsed.value, identity.email);
        // The cached state embeds the old thresholds; drop it so the new ones
        // take effect on the very next request rather than in five minutes.
        await invalidateBudgetState(env);
        console.log(
          `[budget] settings updated by ${identity.email}: limit=$${saved.limitUsd} `
          + `warn=$${saved.warnUsd} signin=$${saved.anonBlockUsd} nonew=$${saved.newBlockUsd} `
          + `closed=$${saved.closedUsd} enforce=${saved.enforce}`,
        );
        return json(saved);
      }

      // GET /api/admin/usage?days=30 (auth) — internal cost + usage dashboard.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "admin" && parts[2] === "usage") {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);
        const requested = Number(url.searchParams.get("days"));
        const days = Math.min(90, Math.max(1, Number.isFinite(requested) ? requested : 30));
        // Flush the in-memory counters first so the panel is not systematically
        // missing the current batch of views.
        await flushMeters(env);
        return json(await adminUsage(env, days));
      }

      // GET /api/admin/sessions?awake=0&offset=&limit= (auth) — the live-session
      // table on its own (DEV-2567), so paging it and toggling the 24h tail into
      // view cost neither the D1 aggregates behind `/usage` nor the analytics
      // rollup. `awake` defaults to on; `awake=0` shows every meter still in KV.
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "admin"
        && parts[2] === "sessions" && parts.length === 3) {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);
        return json(await adminSessions(env, url.searchParams));
      }

      // DELETE /api/admin/sessions/:ref (auth) — kill a session from the panel.
      //
      // Addressed by the panel's display digest, not by a session id: ids are
      // bearer capabilities for the unauthenticated `/api/session/:id/*` routes,
      // so the panel is never given one and this route resolves the ref against
      // the live meter set instead. A ref that matches nothing is a 404 and a ref
      // that matches twice is a 409 — a digest collision must not get somebody
      // else's running work torn down (see `resolveSessionRef`).
      //
      // Unlike the client's own DELETE this one is worth an audit line: it is the
      // only path where one person's click ends another person's session, and it
      // is rare enough that `head_sampling_rate` 0.1 is not the problem it is on
      // a hot path.
      //
      // A kill holds against a viewer whose tab is still open, and it is worth
      // recording why, because the shape of this file argues the opposite:
      // `proxyToSandbox()` runs at the top of `fetch()`, ahead of the
      // resurrection gate, and reads no tombstone — so preview and HMR traffic
      // from a live tab looks like it should re-enter the DO and boot a fresh
      // container under the dead id, unmetered and invisible to this panel.
      //
      // It does not, and the guarantee is the SDK's rather than ours.
      // `Sandbox.doDestroy()` deletes `PORT_TOKENS_STORAGE_KEY` and clears the
      // active preview ports FIRST, before any await-heavy teardown, with the
      // stated intent that "concurrent preview traffic should observe missing
      // auth or runtime state and fail from DO-owned state without reaching the
      // container". `validatePreviewURLForRuntime()` then answers `invalid` (no
      // token) or `stale` (no activation / runtime mismatch / container not
      // running) purely out of `ctx.storage`, and `fetchPreviewIfRunning()` is
      // never reached. Verified locally: after a kill, three requests to the
      // dead preview URL each answered 404 in 3-5 ms with no container activity
      // — a boot is seconds, so the timing alone rules it out.
      //
      // DEGRADE DIRECTION: this rests on SDK internals (0.12.3), not on a
      // documented contract. If a future version stops clearing preview state
      // ahead of teardown, a killed session with a live tab becomes a container
      // that bills until `sleepAfter` and never reappears here. The check that
      // would catch it is a preview request against a killed session returning
      // anything other than a fast 4xx.
      if (request.method === "DELETE" && parts[0] === "api" && parts[1] === "admin"
        && parts[2] === "sessions" && parts.length === 4) {
        const identity = await authenticate(request, env);
        if (!identity) return json({ error: "unauthorized" }, 401);
        // One person's click ending another person's session is not a thing to
        // do on behalf of a credential in CI.
        if (isTokenIdentity(identity)) return tokenForbidden("kill a session");
        const ref = parts[3]!;
        const resolved = await lookupSessionRef(env, ref);
        if (!resolved.ok) {
          return resolved.reason === "ambiguous"
            // Sentence in `error`, not in `message` — see the note on these two
            // constants: this panel's reader renders `error` and ignores `message`.
            ? json({ error: refAmbiguousMessage }, 409)
            : json({ error: refUnknownMessage }, 404);
        }
        await teardownLiveSession(env, resolved.sessionId, "admin");
        console.log(`[session] ${identity.email} killed session ${resolved.sessionId} from /admin`);
        return json({ ref, killed: true });
      }

      if (parts[0] === "api" && parts[1] === "health") return json({ ok: true });

      // Friendly root (this is the API/orchestration worker, not a site).
      if (parts.length === 0) {
        return new Response(ROOT_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }

      // Unmatched. `/api/*` is machine traffic and keeps its JSON body; anything
      // else reached this worker from a browser address bar, so it gets the page
      // (T9 / DEV-2163 — same 404, branded body).
      if (parts[0] === "api") return json({ error: "not found" }, 404);
      return cors(
        errorPageResponse({
          status: 404,
          title: "Page not found",
          body: "There's nothing at this address.",
          homeUrl: "/",
        }),
      );
    } catch (err) {
      // Client input validation (a 400) is not a fault — never reported.
      if (err instanceof InvalidFilePathError) return json({ error: err.message }, 400);
      // This catch turns every unexpected throw into a 500 body, so withSentry()
      // never sees it. Report here or the error is invisible. ADR-0041 §E.1: an
      // escaped error, so it goes to Sentry, plus our own structured line (§D).
      if (err instanceof BuildFailure) {
        logErrorLine(env, "fetch-catch-all:build-failure", err, { phase: err.phase, code: err.code });
        // The demo's own input failing the build is a 4xx, out of `api-5xx-rate` (the
        // `snapshot-build-failed-rate` alert covers a systemic break); the stored demo is
        // untouched because the build runs first. It is the author's error, so it stays
        // out of Sentry and in the structured line above. `error` keeps the diagnostic
        // for MCP clients, which read only that field.
        if (isUserBuildError(err)) {
          const detail = userBuildErrorDetail(err);
          return json({ error: `${err.phase} failed: ${detail}`, code: "build_failed", detail }, 422);
        }
        Sentry.captureException(err, {
          tags: buildFailureTags(err),
          // Without a fingerprint the cause line groups per package and per version,
          // which is the same one-defect-many-issues shape DEV-2570 exists to end,
          // only better titled. Keyed by the machine code so the group stays
          // diagnosable; the title then tracks the newest event within it, which is
          // the accepted trade.
          // Bundler failures carry no machine code and therefore share the `other`
          // group — coarse, but their causes are specific (the picker takes the line
          // under a label like vite's "error during build:"), so the title still names
          // one, and `buildLog` carries the rest.
          fingerprint: ["snapshot-build", err.phase, err.code],
          // Bounded and picked apart in share.ts, and never in the message — a log in
          // an `Error.message` is what invented DEMOS-1Y's culprit.
          ...(err.log ? { extra: { buildLog: err.log } } : {}),
        });
        return json({ error: err.message }, 500);
      }
      logErrorLine(env, "fetch-catch-all", err);
      Sentry.captureException(err);
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
}

// `cronStep` (run one cron step in isolation, with its own Sentry capture)
// moved to `telemetry/cron-step.ts` so it is directly
// testable with an injected capture function — imported above.

/**
 * ADR-0041 §D's 5-minute tick: `pool.gauge`, `budget.gauge`, the o11y
 * heartbeat check. Each gets its own `cronStep` — measured live, a
 * fresh local D1 without migrations applied throws `no such table:
 * cost_ledger` out of `emitBudgetGauge`, and a single shared try/catch would
 * have skipped the heartbeat check that follows it, which exists
 * specifically to alert when something else has gone stale (ADR §F.3) —
 * exactly the case a gauge hiccup must not itself cause.
 */
async function runFiveMinuteCron(env: Env): Promise<void> {
  // A structured line every tick, so o11y's `heartbeat.lastIngest` watchdog
  // check is a true end-to-end signal even during a real quiet period with
  // no user traffic — see `telemetry/lines.ts#logCronTickLine`'s doc
  // comment for why no normaliser change was needed.
  await cronStep(env, "cron:five-minute:tick", () => {
    logCronTickLine(env);
    return Promise.resolve();
  });
  await cronStep(env, "cron:five-minute:pool-gauge", () => emitPoolGauge(env));
  await cronStep(env, "cron:five-minute:budget-gauge", () => emitBudgetGauge(env));
  await cronStep(env, "cron:five-minute:heartbeat", () => checkO11yHeartbeat(env));
}

/**
 * Nightly (04:17 UTC): replace yesterday's estimated ledger rows with
 * Cloudflare's own figures, flush in-memory meters, and — when enabled —
 * purge R2 artifacts of long-revoked demos. One `cronStep` for the billing
 * chain: these four awaits are a sequential dependency chain (alerts want
 * reconciled numbers, GC wants alerts to have run).
 *
 * The ADR-0042 `example_daily` rollup gets its OWN `cronStep`, run
 * unconditionally after the billing chain: nesting it inside would let an
 * earlier throw (e.g. `reconcileBilling`) skip it for the whole night.
 */
async function runNightlyCron(env: Env): Promise<void> {
  await cronStep(env, "cron:nightly", async () => {
    await flushMeters(env);
    await reconcileBilling(env);
    // Alerts run after reconciliation so they fire on the best numbers
    // available, not on last night's estimate.
    await checkCostAlerts(env);
    await gcRevokedArtifacts(env);
    await pruneAnalytics(env, Number(env.ANALYTICS_RETENTION_DAYS ?? 180));
  });
  // ADR-0042: the previous full UTC day's example_daily rollup.
  await cronStep(env, "cron:nightly:rollup", async () => {
    await rollupExampleDaily(env);
  });
}

/**
 * ADR-0041 §D adds the 5-minute tick above, dispatched on `controller.cron`
 * alongside the nightly one rather than as a separate `scheduled` export
 * (Workers has exactly one).
 */
async function workerScheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
  if (controller.cron === "*/5 * * * *") {
    ctx.waitUntil(runFiveMinuteCron(env));
    return;
  }
  ctx.waitUntil(runNightlyCron(env));
}

