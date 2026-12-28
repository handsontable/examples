// Self-enforced spend ceiling for the demo runner (DEV-2030).
//
// Why this file exists: Cloudflare offers **no hard spend cap** on Workers
// Paid. Its Budget alerts (Manage Account -> Billing -> Billable Usage) are
// informational — they email on projected spend and stop nothing. `containers
// .max_instances` is a real cap, but it only bounds container compute; egress,
// requests and R2 storage are unbounded and `POST /api/session` is public.
//
// So the ceiling has to be ours. The design goal is *graceful degradation*:
// static shares (`/d/:id`, `/embed/:id`) are served from R2, cost effectively
// nothing, and must keep working at 100% of budget. Only Tier-2 live sessions
// and builds — the parts that boot containers — are switched off, in stages.
//
// Accuracy is deliberately one-sided: every estimate here rounds *against* us,
// because under-billing ourselves is the failure mode that matters. The nightly
// reconciliation (reconcile.ts) replaces guesses with Cloudflare's own numbers.

import type { Env } from "./env.js";
import { loadSettings, type ResolvedBudgetSettings } from "./settings.js";
import { AWAKE_WINDOW_SECONDS } from "./session-listing.js";

/** Cloudflare Containers rates, USD. https://developers.cloudflare.com/workers/platform/pricing/#containers
 *  Memory and disk bill on *provisioned* size for every second the instance is
 *  awake; CPU bills on *actual* use (since the 2025-11-21 pricing change). */
const RATE = {
  memGiBSec: 0.0000025,
  vcpuSec: 0.000020,
  diskGBSec: 0.00000007,
  /** Container egress, NA/EU. Ignores the 1 TB/month included allowance. */
  egressUsdPerGB: 0.025,
  /** Workers requests, $0.30/million. Ignores the 10M/month included. */
  requestsUsdPerMillion: 0.30,
} as const;

/** Provisioned shape per predefined instance type.
 *  https://developers.cloudflare.com/containers/platform-details/limits/#instance-types */
const INSTANCE = {
  lite: { mem: 0.25, vcpu: 1 / 16, disk: 2 },
  basic: { mem: 1, vcpu: 1 / 4, disk: 4 },
  "standard-1": { mem: 4, vcpu: 1 / 2, disk: 8 },
  "standard-2": { mem: 6, vcpu: 1, disk: 12 },
  "standard-3": { mem: 8, vcpu: 2, disk: 16 },
  "standard-4": { mem: 12, vcpu: 4, disk: 20 },
} as const;

export type InstanceType = keyof typeof INSTANCE;

/** Both container classes in wrangler.jsonc run standard-1. */
export const SESSION_INSTANCE_TYPE: InstanceType = "standard-1";

export type BudgetTier =
  | "ok" // business as usual
  | "warn" // >=60%: surface a notice in the UI, keep serving
  | "anon_blocked" // >=80%: live sessions require a Handsontable login
  | "new_blocked" // >=95%: no new sessions or builds; running ones finish
  | "closed"; // >=100%: tear down live sessions, static shares only

export interface BudgetState {
  tier: BudgetTier;
  spendUsd: number;
  limitUsd: number;
  /** spendUsd / limitUsd, 0 when the limit is disabled. */
  pct: number;
  /** True when every ledger row behind `spendUsd` came from reconciled billing
   *  data rather than our own estimator. */
  reconciled: boolean;
  /** Whether the tier above is actually being acted on, or only observed.
   *  Carried on the state so a gate needs exactly one read to decide. */
  enforced: boolean;
  /** The dollar thresholds this tier was computed against (panel-editable). */
  settings: ResolvedBudgetSettings;
  asOf: number;
}

const KV_STATE_KEY = "budget:state";
const KV_STATE_TTL_SECONDS = 300;

/** Per-session awake-window meter. */
export const KV_METER_PREFIX = "session-meter:";
/** How long a meter key outlives the session it measures. Deliberately far past
 *  `sleepAfter`: `hasSessionMeter` is the liveness oracle for every
 *  `/api/session/:id/*` route at every budget tier (a meterless id is refused,
 *  DEV-3147), and flushes only happen on keepalive ticks from a
 *  VISIBLE tab, so a shorter TTL would start refusing hidden-then-resumed tabs at
 *  `anon_blocked`. The admin panel therefore has to filter on liveness (DEV-2567)
 *  rather than lean on this expiry. */
export const KV_METER_TTL_SECONDS = 60 * 60 * 24;
/** Don't write a KV/D1 round trip on every keepalive ping; a session pings
 *  every ~60s while visible and polls every 2.5s while booting. */
const METER_FLUSH_SECONDS = 60;
/** A gap between pings longer than the container's own idle window means the
 *  container slept in between and stopped billing — never charge the whole
 *  gap. Must stay >= `ATTENDED_SLEEP_AFTER` in index.ts. A background tab can keep
 *  its container up to 3 minutes longer, and those minutes are not charged.
 *
 *  Shared with the admin panel's awake/slept split (DEV-2567), which is a
 *  threshold on the same quantity for the same reason — a meter quiet for longer
 *  than this fronts a container that has scaled to zero. One definition, so the
 *  table and the ledger cannot disagree about where sleep begins. (They can
 *  still disagree about totals — see `MeterState.billableSeconds`.) */
const MAX_UNSEEN_AWAKE_SECONDS = AWAKE_WINDOW_SECONDS;

/**
 * Cost of one awake container-second.
 *
 * `cpuUtilisation` scales only the CPU term. The 0.35 default is pessimistic
 * for a dev server that is mostly idle between edits: at standard-1 it prices
 * an awake hour at $0.0505 against a $0.0380 idle floor and a $0.0740 ceiling
 * at 100% of the provisioned half-vCPU.
 */
export function containerUsdPerSecond(type: InstanceType, cpuUtilisation = 0.35): number {
  const i = INSTANCE[type];
  return i.mem * RATE.memGiBSec + i.disk * RATE.diskGBSec + i.vcpu * cpuUtilisation * RATE.vcpuSec;
}

/** Which tier a month-to-date dollar figure falls into. Thresholds come from
 *  the panel-editable settings, so this is pure arithmetic on dollars. */
export function tierFor(spendUsd: number, s: ResolvedBudgetSettings): BudgetTier {
  if (spendUsd >= s.closedUsd) return "closed";
  if (spendUsd >= s.newBlockUsd) return "new_blocked";
  if (spendUsd >= s.anonBlockUsd) return "anon_blocked";
  if (spendUsd >= s.warnUsd) return "warn";
  return "ok";
}

const utcDay = (at = Date.now()): string => new Date(at).toISOString().slice(0, 10);

/** Hot path: KV-cached, so `POST /api/session` never pays for a D1 aggregate.
 *  The cached copy embeds the thresholds it was computed with, which is why
 *  saving settings in the admin panel invalidates it explicitly. */
export async function getBudgetState(env: Env): Promise<BudgetState> {
  const cached = await env.CACHE.get(KV_STATE_KEY, "json").catch(() => null);
  if (cached) return cached as BudgetState;
  const fresh = await computeBudgetState(env);
  await env.CACHE.put(KV_STATE_KEY, JSON.stringify(fresh), { expirationTtl: KV_STATE_TTL_SECONDS })
    .catch(() => { /* cache miss next time is fine */ });
  return fresh;
}

/** Drop the cached state so the next read reflects a just-written ledger row. */
export const invalidateBudgetState = (env: Env): Promise<void> =>
  env.CACHE.delete(KV_STATE_KEY).catch(() => { /* stale-for-5-minutes is acceptable */ });

/**
 * Month-to-date spend, preferring reconciled billing rows over our estimates.
 *
 * Calendar month, not billing cycle — Cloudflare's own alerts follow the
 * billing cycle, so the two can disagree for a few days around the boundary.
 * That is a deliberate simplification: this ceiling is a backstop, and a
 * calendar month is the one boundary a Worker can compute without an API call.
 */
export async function computeBudgetState(env: Env, preloaded?: ResolvedBudgetSettings): Promise<BudgetState> {
  const monthPrefix = new Date().toISOString().slice(0, 7); // YYYY-MM
  const settings = preloaded ?? (await loadSettings(env));
  const limitUsd = settings.limitUsd;

  // One row per (day, sku): the 'billing' figure when the cron has reconciled
  // that day, else our own 'estimate'.
  const { results } = await env.DB.prepare(
    `SELECT COALESCE(MAX(CASE WHEN source = 'billing'  THEN usd END),
                     MAX(CASE WHEN source = 'estimate' THEN usd END), 0) AS usd,
            MAX(CASE WHEN source = 'billing' THEN 1 ELSE 0 END) AS reconciled
       FROM cost_ledger
      WHERE day LIKE ?1
      GROUP BY day, sku`,
  ).bind(`${monthPrefix}%`).all<{ usd: number; reconciled: number }>();

  const rows = results ?? [];
  const spendUsd = rows.reduce((sum, r) => sum + (r.usd ?? 0), 0);
  const pct = limitUsd > 0 ? spendUsd / limitUsd : 0;

  return {
    tier: tierFor(spendUsd, settings),
    spendUsd,
    limitUsd,
    pct,
    reconciled: rows.length > 0 && rows.every((r) => r.reconciled === 1),
    enforced: settings.enforce,
    settings,
    asOf: Date.now(),
  };
}

/** Additive upsert of one (day, sku) estimate row. */
function upsertEstimate(env: Env, day: string, sku: string, units: number, usd: number) {
  return env.DB.prepare(
    `INSERT INTO cost_ledger (day, sku, source, units, usd, updated_at)
          VALUES (?1, ?2, 'estimate', ?3, ?4, ?5)
     ON CONFLICT(day, sku, source) DO UPDATE
          SET units = units + ?3, usd = usd + ?4, updated_at = ?5`,
  ).bind(day, sku, units, usd, Date.now());
}

/**
 * Meter a closed container awake window. Additive per (day, sku) so concurrent
 * writers never clobber each other.
 *
 * `sku` (ADR-0041 §G) defaults to `"container"` — every existing call site
 * is unaffected. `o11y-usage.ts` calls this with `sku: "o11y_container"`,
 * a distinct SKU so its upsert never overwrites the app's `container` rows.
 */
export async function recordContainerUsage(
  env: Env,
  opts: { instanceType: InstanceType; awakeSeconds: number; sku?: string },
): Promise<void> {
  if (!(opts.awakeSeconds > 0)) return;
  const usd = opts.awakeSeconds * containerUsdPerSecond(opts.instanceType);
  await upsertEstimate(env, utcDay(), opts.sku ?? "container", opts.awakeSeconds, usd).run();
  await invalidateBudgetState(env);
}

/**
 * Month-to-date observability spend (`o11y_container` + `o11y_workers`
 * SKUs only), plus the ADR-0041 §G cap it is checked against. Deliberately
 * separate from {@link computeBudgetState}, whose `limitUsd`/tier machinery
 * keeps summing every sku unchanged (ADR §G: "Product tiers keep acting on
 * the total").
 */
export async function computeO11ySpend(env: Env): Promise<{ spendUsd: number; capUsd: number }> {
  const settings = await loadSettings(env);
  const monthPrefix = new Date().toISOString().slice(0, 7);
  const { results } = await env.DB.prepare(
    `SELECT COALESCE(MAX(CASE WHEN source = 'billing'  THEN usd END),
                     MAX(CASE WHEN source = 'estimate' THEN usd END), 0) AS usd
       FROM cost_ledger
      WHERE day LIKE ?1 AND sku IN ('o11y_container', 'o11y_workers')
      GROUP BY day, sku`,
  ).bind(`${monthPrefix}%`).all<{ usd: number }>();
  const spendUsd = (results ?? []).reduce((sum, r) => sum + (r.usd ?? 0), 0);
  return { spendUsd, capUsd: settings.o11yBudgetUsd };
}

/**
 * Meter one assistant answer (DEV-2047).
 *
 * The LiteLLM gateway reports what each call cost in a response header, so
 * unlike the other SKUs this one is a real figure rather than an estimate —
 * but it is still written as `estimate`, because no nightly reconciliation
 * covers it and a `billing` row must always mean "Cloudflare said so".
 */
export async function recordLlmUsage(env: Env, usd: number): Promise<void> {
  if (!(usd > 0)) return;
  await upsertEstimate(env, utcDay(), "llm", 1, usd).run();
  await invalidateBudgetState(env);
}

/** Meter proxied preview traffic + Worker requests (see the accumulator below). */
export async function recordTraffic(env: Env, egressBytes: number, requests: number): Promise<void> {
  const day = utcDay();
  const gb = egressBytes / 1e9;
  const batch = [];
  if (gb > 0) batch.push(upsertEstimate(env, day, "egress", gb, gb * RATE.egressUsdPerGB));
  if (requests > 0) {
    batch.push(upsertEstimate(env, day, "workers", requests, (requests / 1e6) * RATE.requestsUsdPerMillion));
  }
  if (!batch.length) return;
  await env.DB.batch(batch);
  await invalidateBudgetState(env);
}

// ---- Per-session awake-window meter -----------------------------------------
//
// A container bills from the first request until it scales to zero after
// `sleepAfter`. The client keepalive gives us a reliable liveness signal, so we
// meter incrementally: each ping past METER_FLUSH_SECONDS books the elapsed
// slice, and teardown books the remainder. An abandoned session (client gone,
// no DELETE) therefore under-counts by at most one idle window — the nightly
// reconciliation is what closes that gap.

export interface SessionMeter {
  startedAt: number;
  meteredThrough: number;
  instanceType: InstanceType;
  /** The session's framework (`session.end`, contract §5). Optional: a meter
   *  written before this field existed round-trips with it absent. Carried
   *  here because teardown call sites only ever have a `sessionId`. */
  framework?: string;
  /** Cumulative awake seconds `recordContainerUsage` has booked for this session,
   *  so `session.end` reports the ledger's figure and not the wall-clock span.
   *  Optional: a meter written before this field existed lacks it. */
  bookedSeconds?: number;
}

const meterKey = (sessionId: string) => `${KV_METER_PREFIX}${sessionId}`;

/**
 * The meter, duplicated into the key's KV list metadata (DEV-2567).
 *
 * `KV.list()` returns each key's metadata inline, so the admin panel can page
 * over every meter and classify each one with ZERO `get` round trips — it used
 * to spend one KV read per row and was capped at 50 rows partly because of it.
 * Short field names because metadata is capped at 1024 bytes per key; this is
 * nowhere near it, but there is no reason to spend the room either.
 *
 * A duplicate rather than a move: `get()` stays the source of truth, because a
 * `list` is eventually consistent and because nothing may make metering depend
 * on metadata surviving. Any key written before this shipped simply has none, and
 * `admin.ts` falls back to reading it — a branch that drains itself within one
 * `KV_METER_TTL_SECONDS`.
 */
export interface SessionMeterMetadata {
  s: number;
  m: number;
  i: InstanceType;
}

const meterMetadata = (meter: SessionMeter): SessionMeterMetadata =>
  // `instanceType` is defaulted rather than trusted: a meter written before the
  // field existed round-trips through the spread in `meterSessionUnsafe`, and an
  // absent instance type would price its row at NaN.
  ({ s: meter.startedAt, m: meter.meteredThrough, i: meter.instanceType ?? SESSION_INSTANCE_TYPE });

/**
 * Does this session id belong to a session we actually created?
 *
 * The meter key exists from the first sandbox RPC until teardown, which makes
 * it the cheapest available answer to "is this a live session, or an id
 * someone invented?". Used by the subroute gate at every tier: a write or status
 * call to an unknown or torn-down id would boot a brand-new, unmetered
 * container (DEV-3147). A KV failure answers "yes" — refusing real sessions on
 * a KV hiccup is worse than letting one through. A stale `null` from another
 * location is not covered by that; the meter is written before the create
 * returns, so a client's first poll normally reads it from the same one.
 */
export const hasSessionMeter = async (env: Env, sessionId: string): Promise<boolean> =>
  (await env.CACHE.get(meterKey(sessionId)).catch(() => "1")) !== null;

export async function startSessionMeter(
  env: Env,
  sessionId: string,
  instanceType: InstanceType = SESSION_INSTANCE_TYPE,
  framework?: string,
): Promise<void> {
  const now = Date.now();
  const meter: SessionMeter = { startedAt: now, meteredThrough: now, instanceType, ...(framework ? { framework } : {}) };
  const write = () =>
    env.CACHE.put(meterKey(sessionId), JSON.stringify(meter), {
      expirationTtl: KV_METER_TTL_SECONDS,
      metadata: meterMetadata(meter),
    });
  // Retried once: the gate treats a missing meter as a dead session (DEV-3147), so a
  // lost write would otherwise leave a booted container that refuses every request.
  await write().catch(() => write()).catch(() => { /* metering is best effort; never fail a session on it */ });
}

/** What a meter read learned about its session. */
export interface MeterReading {
  /** `session.end`'s `framework` blob (contract §5); absent on a KV miss. */
  framework?: string;
  /** Awake seconds the ledger has booked for the session, first request to this read; absent when nothing was read. */
  awakeSeconds?: number;
}

/**
 * Book the slice of awake time since the last flush.
 * `final` (teardown) always books and then drops the meter.
 *
 * Returns the meter's `framework` (contract §5's `session.end` blob) when
 * on record — `undefined` on a KV miss. `void`-safe: every existing caller
 * already ignores the return value.
 */
export async function meterSession(
  env: Env,
  sessionId: string,
  opts: { final?: boolean } = {},
): Promise<string | undefined> {
  return (await meterSessionReading(env, sessionId, opts)).framework;
}

/**
 * `meterSession`, keeping what it read: `session.end` needs the framework and
 * the session's total booked awake seconds, and the final flush deletes the
 * only KV row that holds either.
 */
export async function meterSessionReading(
  env: Env,
  sessionId: string,
  opts: { final?: boolean } = {},
): Promise<MeterReading> {
  // Metering is telemetry, and telemetry must never be the reason a request
  // fails. The teardown path in particular: a throw here would skip the
  // `sandbox.destroy()` that follows it and leave a container billing until
  // its idle window lapses — the exact cost this file exists to prevent.
  try {
    return await meterSessionUnsafe(env, sessionId, opts);
  } catch (err) {
    console.warn("[budget] session metering failed:", err instanceof Error ? err.message : String(err));
    return {};
  }
}

/** Meters written before `bookedSeconds` existed have no running total; the wall-clock span is the closest available figure for those only. */
const wallClockBooked = (meter: SessionMeter): number => Math.max(0, (meter.meteredThrough - meter.startedAt) / 1000);

async function meterSessionUnsafe(
  env: Env,
  sessionId: string,
  opts: { final?: boolean },
): Promise<MeterReading> {
  const key = meterKey(sessionId);
  const meter = (await env.CACHE.get(key, "json").catch(() => null)) as SessionMeter | null;
  if (!meter) return {};

  const now = Date.now();
  const elapsedSeconds = Math.max(0, (now - meter.meteredThrough) / 1000);
  if (!opts.final && elapsedSeconds < METER_FLUSH_SECONDS) return { framework: meter.framework };

  const awakeSeconds = Math.min(elapsedSeconds, MAX_UNSEEN_AWAKE_SECONDS);
  if (opts.final) {
    await env.CACHE.delete(key).catch(() => { /* TTL cleans it up */ });
  } else {
    const ticked: SessionMeter = {
      ...meter,
      meteredThrough: now,
      bookedSeconds: (meter.bookedSeconds ?? wallClockBooked(meter)) + awakeSeconds,
    };
    await env.CACHE.put(key, JSON.stringify(ticked), {
      expirationTtl: KV_METER_TTL_SECONDS,
      // Re-stamped on every tick, which is what makes the metadata a liveness
      // clock and not just a copy of the start time.
      metadata: meterMetadata(ticked),
    }).catch(() => { /* next ping re-books the same slice; capped above */ });
  }
  await recordContainerUsage(env, { instanceType: meter.instanceType, awakeSeconds });
  // Exactly what the ledger holds for this session, so an abandoned or hidden-tab
  // session is not credited with the quiet gaps between its capped slices.
  const bookedSeconds = (meter.bookedSeconds ?? wallClockBooked(meter)) + awakeSeconds;
  return { framework: meter.framework, awakeSeconds: bookedSeconds };
}

// ---- Traffic accumulator -----------------------------------------------------
//
// Every proxied preview asset and every API request would be one D1 write if
// metered individually, which is absurd. Instead they accumulate in isolate
// memory and flush in batches. Isolate eviction drops the partial batch — an
// acceptable under-count for an estimate that the nightly job overwrites with
// Cloudflare's own `responseBodySize` figures.

let pendingEgressBytes = 0;
let pendingRequests = 0;
const FLUSH_EGRESS_BYTES = 64 * 1024 * 1024;
const FLUSH_REQUESTS = 2000;

/** Accumulate; returns true when the batch is worth a D1 write. */
export function noteTraffic(egressBytes: number, requests = 0): boolean {
  pendingEgressBytes += Math.max(0, egressBytes);
  pendingRequests += requests;
  return pendingEgressBytes >= FLUSH_EGRESS_BYTES || pendingRequests >= FLUSH_REQUESTS;
}

/** Write and reset the accumulator. Safe to call when empty. */
export async function flushTraffic(env: Env): Promise<void> {
  const bytes = pendingEgressBytes;
  const requests = pendingRequests;
  if (!bytes && !requests) return;
  pendingEgressBytes = 0;
  pendingRequests = 0;
  try {
    await recordTraffic(env, bytes, requests);
  } catch {
    // Put it back rather than silently losing the slice.
    pendingEgressBytes += bytes;
    pendingRequests += requests;
  }
}

/**
 * Wrap a proxied container response so its body bytes land in the accumulator.
 *
 * WebSocket upgrades (HMR) carry no measurable body here and pass through
 * untouched — container egress is therefore a lower bound until the nightly
 * reconciliation replaces it.
 */
export function countEgress(response: Response): Response {
  const withSocket = response as Response & { webSocket?: unknown };
  if (withSocket.webSocket || !response.body) return response;
  try {
    let bytes = 0;
    const counter = new TransformStream({
      transform(chunk: Uint8Array, controller) {
        bytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush() {
        noteTraffic(bytes);
      },
    });
    return new Response(response.body.pipeThrough(counter), response);
  } catch {
    return response;
  }
}

// ---- Gates -------------------------------------------------------------------

/**
 * The one user-facing sentence for a paused live session.
 *
 * It says "monthly budget", not "billing cycle": the ledger and
 * `retryAfterSeconds` below both roll on the UTC calendar month, while
 * Cloudflare's billing cycle starts mid-month. Naming the wrong boundary would
 * point users at a date that is days away from when editing actually returns.
 */
export const budgetPausedMessage =
  "Live editing is paused until the monthly budget resets at the start of next month (UTC). "
  + "Shared demos and embeds still work — they are static builds and cost nothing to serve.";

/** Seconds until the ledger's month rolls over (what a client should wait). */
function retryAfterMonthEnd(): number {
  const now = new Date();
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return Math.ceil((next - now.getTime()) / 1000);
}

export interface BudgetDenial {
  status: number;
  body: { error: string; message: string; tier: BudgetTier; [k: string]: unknown };
}

/**
 * Gate for `POST /api/session` and the share build. Returns null when the
 * request may proceed. Static share reads are never passed through here —
 * they are the degradation path and must survive `closed`.
 */
export function sessionDenial(state: BudgetState, isAuthenticated: boolean): BudgetDenial | null {
  if (state.tier === "closed" || state.tier === "new_blocked") {
    return {
      status: 503,
      body: {
        error: "budget_exhausted",
        message: budgetPausedMessage,
        tier: state.tier,
        retryAfterSeconds: retryAfterMonthEnd(),
      },
    };
  }
  if (state.tier === "anon_blocked" && !isAuthenticated) {
    return {
      status: 401,
      body: {
        error: "budget_login_required",
        message: "Live editing is limited to signed-in Handsontable users while spend is high.",
        tier: state.tier,
        loginUrl: "/api/login",
      },
    };
  }
  return null;
}

/** The public shape of the budget state (no dollar figures for anonymous callers). */
export function publicBudget(state: BudgetState, opts: { detailed: boolean }) {
  const notice =
    state.tier === "warn"
      ? "Live-session budget is running high; sessions may soon require sign-in."
      : state.tier === "anon_blocked"
        ? "Live editing currently requires a Handsontable sign-in (budget guardrail)."
        : state.tier === "new_blocked" || state.tier === "closed"
          // Same boundary as retryAfterSeconds: the UTC calendar month, not
          // Cloudflare's billing cycle.
          ? "Live editing is paused until the monthly budget resets. Shared demos still work."
          : null;
  return {
    tier: state.tier,
    pct: Math.round(state.pct * 1000) / 1000,
    // Observe-only deployments report a tier but never act on it; the UI must
    // not tell users sessions are restricted when nothing is being refused.
    enforced: state.enforced,
    notice: state.enforced ? notice : null,
    ...(opts.detailed
      ? {
          spendUsd: Math.round(state.spendUsd * 100) / 100,
          limitUsd: state.limitUsd,
          reconciled: state.reconciled,
          asOf: state.asOf,
        }
      : {}),
  };
}
