// The two decisions the Tier-2 session lifecycle makes about a container the
// platform will not give us (DEV-2556): what a *teardown* does when the pool
// refuses it, and what a visitor is told when a *create* is refused.
//
// Sentry DEMOS-1 caught the first half. Two `DELETE /api/session/:id` calls,
// 328 ms apart, threw "Maximum number of running container instances exceeded"
// out of `sandbox.destroy()`, through the outer catch in `index.ts`, into a 500
// and a Sentry event. The causal story is the inverse of what it looks like: an
// instance that cannot be allocated is not occupying one of the ten slots, so a
// failed teardown is a *symptom* of a full pool and never a contributor to one.
// Nothing leaked. And nobody read the 500 either — `deleteSession()` in
// packages/runtime/src/container.ts is `void fetch(…, { keepalive: true })
// .catch(() => {})`, fired from `pagehide`. The release path was the only
// `destroy()` in `index.ts` that was not already best-effort; its two siblings
// (`closedWhileCreating`, the closed-tier teardown) both swallow.
//
// Deliberately free of Cloudflare imports and of runtime sibling imports, and
// written in erasable syntax only (no enum, no parameter properties), so
// `pipeline/` can import this `.ts` directly under `--experimental-strip-types`
// — the same constraint `preview-boot.ts` and `monitor-inject.ts` document.
// `index.ts` is a Worker entrypoint and cannot be imported that way at all,
// which is exactly why both decisions are lifted out of it: this module is the
// only seam either one can be tested through.

// ---- the tombstone state machine ------------------------------------------
//
// `session-tombstone:<id>` in KV is written before a teardown and read by the
// resurrection gate in `index.ts` (any RPC on a destroyed session auto-boots a
// fresh container under the dead id, so every session-scoped route checks it
// first). It now carries two states instead of one, which is what makes a
// duplicate DELETE free rather than a container boot in order to destroy one.

/** A teardown was started for this session. What the gate has always written,
 *  kept byte-identical so a rolling deploy and any legacy marker still in KV
 *  keep working — `isTombstoned` treats any non-null value as tombstoned. */
export const TOMBSTONE_ATTEMPTED = "1";

/** `destroy()` resolved. The ONLY value that lets a later DELETE answer from KV
 *  without touching the sandbox. */
export const TOMBSTONE_DESTROYED = "destroyed";

/** The SDK is stopping the container after `sleepAfter`; the gate answers `session_slept` so the tab can offer a restart. */
export const TOMBSTONE_SLEPT = "slept";

/** Ten minutes, comfortably past `ATTENDED_SLEEP_AFTER` in `index.ts`: a marker
 *  must outlive the container it guards, or a straggler request resurrects one
 *  under a dead id. Also the ceiling on how long a DELETE stays idempotent. */
export const TOMBSTONE_TTL_SECONDS = 600;

/**
 * Whether this session's container is gone or being stopped by the platform.
 *
 * True for `destroyed` (we watched `destroy()` resolve) and `slept` (the SDK's
 * idle stop wrote it). `null` (no marker), `"1"` (a teardown was
 * attempted, outcome unknown) and anything unrecognised all mean "still needs
 * the RPC" — the direction a mistake has to fail in. Answering `true` for an
 * attempt would turn a transient destroy failure into a guaranteed leak, since
 * the retry a failed teardown depends on is the *next* DELETE.
 *
 * True is a statement about a container *generation*, not about an id, so it
 * only licenses a skip where nothing can have booted a fresh container under
 * the same id since. That holds for a repeated `DELETE /api/session/:id` (the
 * resurrection gate refuses every other route on a tombstoned session). It does
 * NOT hold in `closedWhileCreating`, whose entire premise is that a create kept
 * running past the DELETE and built a second container — that path must always
 * destroy, and only writes the confirmation afterwards.
 */
export function destroyConfirmed(marker: string | null | undefined): boolean {
  return marker === TOMBSTONE_DESTROYED || marker === TOMBSTONE_SLEPT;
}

/** What the `/api/session/:id/*` gate does with a request: let it through, answer
 *  it as a satisfied no-op, or report the session gone. */
export type SessionGateVerdict = "pass" | "noop" | "gone";

/**
 * The resurrection gate's decision, kept out of `index.ts` so a test can execute
 * it (the Worker entrypoint cannot be imported there).
 *
 * A session is refused when it is tombstoned OR has no meter. The tombstone only
 * lasts `TOMBSTONE_TTL_SECONDS`; after that a torn-down id looks like any other
 * id, and the next sandbox RPC boots a container no meter books (DEV-3147). The
 * meter is written at create and deleted at teardown, so its absence is what
 * "unknown or destroyed" looks like once the tombstone is gone. A file delete
 * against such a session is a satisfied no-op; everything else reports it gone.
 */
export function sessionGateVerdict(
  session: { tombstoned: boolean; metered: boolean },
  request: { method: string; sub: string | undefined },
): SessionGateVerdict {
  if (!session.tombstoned && session.metered) return "pass";
  return request.method === "DELETE" && request.sub === "file" ? "noop" : "gone";
}

// ---- platform failure classification --------------------------------------

/** Bound on the `.cause` walk. A self-referencing cause is not hypothetical. */
const MAX_CAUSE_DEPTH = 5;

/** Test a message pattern against an error and its causes.
 *
 *  A bare string answers false everywhere: these messages are raised by workerd
 *  and by the containers SDK, which both throw error objects, so a string with
 *  the same words is somebody else's. The check reads `message` instead of using
 *  `instanceof`, because the runtime may raise them in another realm. */
function messageMatches(err: unknown, pattern: RegExp): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null || seen.has(current)) return false;
    seen.add(current);
    const { message, cause } = current as { message?: unknown; cause?: unknown };
    if (typeof message === "string" && pattern.test(message)) return true;
    current = cause;
  }
  return false;
}

/** The pool is full. The DEMOS-1 message, and the only one of the four that
 *  supports telling a visitor "we are at capacity". */
const AT_CAPACITY_PATTERN = /maximum number of running container instances exceeded/i;

/** The other two ways the platform says "there is no container here to talk to
 *  right now" — both seen on this project, the first in the same Sentry group. */
const SERVICE_UNREACHABLE_PATTERN = /container service is unreachable/i;
const NOT_RUNNING_PATTERN = /container is not running/i;

/** A fourth wording of the same refusal, from the DO/container allocation layer
 *  rather than from the sandbox: "There is no container instance that can be
 *  provided to this Durable Object, try again later" (Sentry DEMOS-32, one event
 *  on release 36129dc5 — the same release that produced a DEMOS-33 *warning*,
 *  which is what makes this a missed wording and not a missing fix). Like
 *  NOT_RUNNING and AT_CAPACITY, and unlike SERVICE_UNREACHABLE, it says the
 *  platform never handed us an instance, so there is no slot left to reclaim.
 *  A create sees it too, also when the pool is not full, so it reads as
 *  "still starting" there and never as "at capacity". */
const NO_INSTANCE_PATTERN = /no container instance (?:that can be provided|available at this time)/i;

/**
 * The wording a *create* sees while a container is still booting, not yet
 * refused outright: `Container is starting. Please retry in a moment.`, built
 * by the SDK's own `containerFetch` catch as a 503 body — never by this repo.
 * By the time it reaches `writeFiles` it is NOT a first attempt: `sandbox
 * .mkdir`/`.writeFile` route through `BaseTransport.fetch` ->
 * `fetchWithResponseRetry`, which already retries every 503 with
 * `shouldRetry: r => r.status === 503` for a budget of
 * `max(120_000, 30_000 + 90_000 + 30_000)` = 150s (~7 attempts over ~135s).
 * The transport's own retry is what gives up on it; this pattern exists to
 * recognise the exhausted end of that loop, not to start a new one.
 *
 * Deliberately narrow, like `AT_CAPACITY_PATTERN`: must NOT match
 * `NOT_RUNNING_PATTERN`'s "the container is not running" (a different fault —
 * that one is teardown-only, seen only after a container that WAS running
 * stopped) or the capacity wording. A visitor whose sandbox is merely slow to
 * boot must never be told "we are at capacity".
 *
 * DEGRADE DIRECTION, same as `isAtCapacityFailure` and `isPreviewPortUnreachable`:
 * this string comes from the platform, not from any package in this repo, so a
 * message match is the only signal available. If Cloudflare rewords it, this
 * predicate stops matching and the case falls back to today's report-and-500 —
 * noisy, never silent.
 */
const CONTAINER_STARTING_PATTERN = /container is starting/i;

/**
 * Whether a failed `destroy()` is the platform declining rather than a teardown
 * regression.
 *
 * The caller answers 204 and files a `warning`-level Sentry event under its own
 * fingerprint; anything that does NOT match is rethrown and keeps today's status
 * and today's (bare, grab-bag) Sentry event. The 204 is for the caller's
 * benefit — a fire-and-forget `keepalive` fetch that discards the response — and
 * is only defensible because the failure stays legible in Sentry. A `console`
 * line is not that: `observability.head_sampling_rate` is 0.1 in wrangler.jsonc.
 *
 * The four messages are NOT equally strong evidence, and the weakest one is why
 * the report above is not optional. "Not running", "maximum instances
 * exceeded", and "no container instance that can be provided" all imply there
 * is no slot being held by whatever we failed to reach — nothing to reclaim.
 * "Service unreachable" does not: a container may well be running and billing,
 * and the teardown simply could not get to it. The `sleepAfter` backstop bounds
 * that, and it is exactly today's outcome (a 500 nobody retries either), so
 * this is not a regression — but it is the case a reviewer should expect to see
 * in the `tier2-teardown-declined` issue.
 *
 * DEGRADE DIRECTION, documented like `isPreviewPortUnreachable`: these strings come
 * from the platform, not from any package in this repo, so a message match is
 * the only signal available. If Cloudflare rewords one, this predicate stops
 * matching and the case falls back to report-and-500 — noisy, never silent.
 */
export function isExpectedTeardownFailure(err: unknown): boolean {
  return (
    messageMatches(err, AT_CAPACITY_PATTERN) ||
    messageMatches(err, SERVICE_UNREACHABLE_PATTERN) ||
    messageMatches(err, NOT_RUNNING_PATTERN) ||
    messageMatches(err, NO_INSTANCE_PATTERN)
  );
}

/**
 * Whether a failed *create* means the instance pool is full.
 *
 * Narrower than the teardown predicate on purpose: only the capacity message
 * supports the sentence below. "The container is not running" and "the service
 * is unreachable" are different faults, and the client already has an honest
 * tier for an unavailable service (`sessionStartMessage`, DEV-2553). The DO
 * "no container instance that can be provided" wording is deliberately not here:
 * the platform also raises it while the pool has free slots, so a create reports
 * it as a container that did not start in time.
 */
export function isAtCapacityFailure(err: unknown): boolean {
  return messageMatches(err, AT_CAPACITY_PATTERN);
}

/**
 * Whether a failed *create* is a container that never finished booting inside
 * the SDK's own retry budget — see `CONTAINER_STARTING_PATTERN` above for why
 * this is the exhausted end of a loop this repo does not own, and never a
 * signal to retry again ourselves. An instance the platform never provided is
 * the same thing to a visitor.
 */
export function isContainerStartingFailure(err: unknown): boolean {
  return messageMatches(err, CONTAINER_STARTING_PATTERN) || messageMatches(err, NO_INSTANCE_PATTERN);
}

/** Whether a failed sandbox call means there is no container to talk to, so every
 *  further call would cost another full SDK retry budget. */
export function isContainerRefusal(err: unknown): boolean {
  return isAtCapacityFailure(err) || isContainerStartingFailure(err);
}

// ---- admission: asking for a container before any file is written ----------

/** What `admitContainer()` answers. Returned rather than thrown, because a refusal is not a fault to report. */
export type AdmissionOutcome = "ready" | "at_capacity" | "container_starting" | "closed";

/** How long a create waits for a slot in a full pool. Long enough for a slot that is just being freed. */
export const CAPACITY_WAIT_MS = 10_000;

/** How long a create waits for its container to start at all. */
export const CONTAINER_START_WAIT_MS = 60_000;

/** Extra time for an attempt already running when the capacity limit passes. A full
 *  pool refuses at once, so an attempt that lasts has probably won a slot and is booting. */
export const CAPACITY_BOOT_GRACE_MS = 10_000;

/** Pause between two start attempts. */
export const ADMISSION_RETRY_MS = 2_000;

/** The SDK's own list of start failures that no retry can fix (`isPermanentStartupError`). */
const PERMANENT_START_PATTERN =
  /ran out of memory|too many subprocesses|no application that matches|no container application assigned|no such image|did not call start/i;

/** When no further attempt is made: the capacity limit applies from the first capacity error on. */
export function admissionDeadline(startedAt: number, capacitySince: number | null): number {
  const startDeadline = startedAt + CONTAINER_START_WAIT_MS;
  return capacitySince === null ? startDeadline : Math.min(startDeadline, capacitySince + CAPACITY_WAIT_MS);
}

/** When an attempt that is still running is cut off. */
export function attemptDeadline(startedAt: number, capacitySince: number | null): number {
  const startDeadline = startedAt + CONTAINER_START_WAIT_MS;
  return capacitySince === null
    ? startDeadline
    : Math.min(startDeadline, capacitySince + CAPACITY_WAIT_MS + CAPACITY_BOOT_GRACE_MS);
}

/**
 * What to do after a failed start attempt.
 *
 * `capacitySince` is carried from one attempt to the next, because a full pool
 * answers with other errors in between and those must not restart its clock.
 * Unknown errors are retried, as the SDK does for its own starts.
 */
export function admissionStep(
  err: unknown,
  state: { startedAt: number; capacitySince: number | null; now: number },
): { next: "retry" | "at_capacity" | "container_starting" | "fail"; capacitySince: number | null } {
  if (messageMatches(err, PERMANENT_START_PATTERN)) return { next: "fail", capacitySince: state.capacitySince };
  const capacitySince = state.capacitySince ?? (isAtCapacityFailure(err) ? state.now : null);
  if (state.now < admissionDeadline(state.startedAt, capacitySince)) return { next: "retry", capacitySince };
  return { next: capacitySince === null ? "container_starting" : "at_capacity", capacitySince };
}

/** Machine-readable reason on the 503 envelope. `sessionStartMessage` in
 *  packages/runtime/src/container.ts matches this exact code to pass the
 *  sentence below through to the user unwrapped. */
export const AT_CAPACITY_CODE = "at_capacity";

/**
 * What a visitor sees when every live-preview slot is taken.
 *
 * Today they get the platform's own words instead — "…try configuring a higher
 * value for max_instances", an instruction to us, wrapped in a 500. Two things
 * constrain this sentence:
 *  - It must contain none of /failed to fetch|networkerror|load failed|session
 *    start failed|fetch/i. `describeRuntimeError` in apps/authoring/src/App.tsx
 *    REPLACES any container message matching that alternation with "install
 *    Docker and run the local API worker", which is the wrong answer for a
 *    visitor on demos.handsontable.com (DEMOS-9, DEV-2538/DEV-2553).
 *  - It must not leak `max_instances` or any other knob only we can turn.
 * `pipeline/session-lifecycle.test.mjs` pins both.
 */
export const atCapacityMessage =
  "All live-preview sandboxes are busy right now. Nothing is wrong with the code — try again in a minute.";

/** Machine-readable reason on the 503 envelope. `sessionStartMessage` in
 *  packages/runtime/src/container.ts matches this exact code to pass the
 *  sentence below through to the user unwrapped. */
export const CONTAINER_STARTING_CODE = "container_starting";

/**
 * What a visitor sees when a create is refused because the container never
 * finished booting inside our retry budget.
 *
 * Same two constraints `atCapacityMessage` above is pinned on: it must
 * contain none of /failed to fetch|networkerror|load failed|session start
 * failed|fetch/i (`describeRuntimeError` in apps/authoring/src/App.tsx would
 * otherwise replace it with "install Docker and run the local API worker"),
 * and it must not leak an internal knob. `pipeline/session-lifecycle.test.mjs`
 * pins both.
 */
export const containerStartingMessage =
  "The sandbox is still starting up and did not become ready in time. Nothing is wrong with the code — try \"Restart preview\".";
