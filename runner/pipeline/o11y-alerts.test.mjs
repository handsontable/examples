// ADR-0041 §F.3's alert cron: rules, state (`alert:<rule>`, contract §8), the
// AE query helper's allowlist, and the fire-once/resolve-once notify
// contract. Deterministic unit coverage over injected fakes; Docker-in-
// `node --test` would make a live ClickHouse/Slack pass slow and flaky.
// Run: node --experimental-strip-types --test pipeline/o11y-alerts.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./fixtures/o11y-worker-hooks.mjs", import.meta.url);

const inboxState = await import("../workers/o11y/src/alerts/inbox-state.ts");
const { memoryStorage, putChunked } = await import("../workers/o11y/src/inbox/storage.ts");
const { evaluateAndNotify, slackPoster, escapeSlackMrkdwn, writeNewFingerprintPoints, MAX_NEW_FINGERPRINT_POINTS_PER_TICK } = await import(
  "../workers/o11y/src/alerts/notify.ts"
);
const {
  aeOutboundDegradedRule,
  atCapacityRule,
  fiveXxRateRule,
  FIVE_XX_MIN_REQUESTS,
  previewReadyRateRule,
  PREVIEW_READY_MIN_SAMPLES,
  PREVIEW_READY_MIN_FAILURES,
  tier2LivenessRule,
  TIER2_LIVENESS_MIN_ATTEMPTS,
  previewSlowRule,
  PREVIEW_SLOW_MIN_SAMPLES,
  EMBED_ERROR_MIN_VIEWS,
  COMPILE_ERROR_DOUBLING_FLOOR,
  sessionStartP95Rule,
  SESSION_START_P95_MIN_SAMPLES,
  embedErrorRateRule,
  compileErrorDoublingRule,
  litellmErrorRateRule,
  LITELLM_MIN_CALLS,
  snapshotBuildFailedRateRule,
  backlogAgeRule,
  rejectedKeyRule,
  admissionOverflowRule,
  newFingerprintRule,
  o11yCapRule,
  alertEvalErrorRule,
} = await import("../workers/o11y/src/alerts/rules.ts");
const { assertAllowedAeQuery, findDisallowedAeFunctions, findUnsupportedAeConstructs, ALLOWED_AE_FUNCTIONS, runAeQuery } =
  await import("../workers/o11y/src/alerts/ae-query.ts");
const { inboxKeyStorageKey, AE_COLUMNS } = await import("@handsontable/demo-runtime/telemetry");
const { newFingerprintWrites } = await import("../workers/o11y/src/inbox/registry.ts");
const { InboxWriter } = await import("../workers/o11y/src/inbox/writer.ts");
const { readHeartbeatReport } = await import("../workers/o11y/src/heartbeat.ts");
const { canWakeForBacklog, runAlerts, ALERT_EVAL_ERROR_DETAIL_KEY } = await import("../workers/o11y/src/alerts/index.ts");
const { makeEnv, makeDurableObjectStorage } = await import("./fixtures/o11y-harness.mjs");
const { makeFakeAeQuery } = await import("./fixtures/fake-ae-query.mjs");

const DAY_MS = 24 * 60 * 60 * 1000;

// ---- alerts/ae-query.ts: the allowlist ------------------------------------

test("ae-query: refuses a disallowed function (COUNT)", () => {
  assert.throws(() => assertAllowedAeQuery("SELECT COUNT(*) FROM runner_events"), /COUNT/);
});

test("ae-query: refuses an undocumented aggregate (quantileTDigestWeighted)", () => {
  const disallowed = findDisallowedAeFunctions(
    "SELECT quantileTDigestWeighted(0.95)(double2, _sample_interval) FROM runner_events",
  );
  assert.deepEqual(disallowed, ["quantileTDigestWeighted"]);
});

test("ae-query: allows every function this task's own queries use", () => {
  for (const fn of ["sum", "sumIf", "avg", "quantileExactWeighted", "toStartOfInterval", "toUInt32", "toDateTime", "now"]) {
    assert.ok(ALLOWED_AE_FUNCTIONS.has(fn), `expected ${fn} to be allowed`);
  }
  assert.doesNotThrow(() =>
    assertAllowedAeQuery(
      "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE timestamp >= now() - INTERVAL '3600' SECOND",
    ),
  );
});

test("ae-query: refuses the ClickHouse-only shapes Analytics Engine rejects", () => {
  const cases = {
    "SELECT DISTINCT blob3 FROM runner_events": "SELECT DISTINCT",
    "SELECT blob3 FROM default.runner_events": "schema-qualified",
    "SELECT blob3 FROM $table": "$table",
    "SELECT a FROM runner_events JOIN other ON 1 = 1": "JOIN",
    "SELECT a FROM runner_events UNION ALL SELECT a FROM runner_events": "UNION",
    "WITH x AS (SELECT 1) SELECT * FROM runner_events": "WITH",
    "SELECT a FROM (SELECT blob3 AS a FROM runner_events)": "subquery in FROM",
    "SELECT sum(x) OVER (PARTITION BY y) FROM runner_events": "window function",
  };
  for (const [sql, label] of Object.entries(cases)) {
    const found = findUnsupportedAeConstructs(sql);
    assert.ok(found.some((f) => f.includes(label)), `expected "${label}" for: ${sql}, got ${JSON.stringify(found)}`);
    assert.throws(() => assertAllowedAeQuery(sql), /unsupported construct/, sql);
  }
});

test("ae-query: refuses WITH TOTALS / WITH FILL / WITH ROLLUP / WITH CUBE (not documented as supported)", () => {
  const cases = {
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events GROUP BY blob3 WITH TOTALS": "WITH TOTALS",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events GROUP BY blob3 ORDER BY blob3 WITH FILL": "WITH FILL",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events GROUP BY blob3 WITH ROLLUP": "WITH ROLLUP",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events GROUP BY blob3 WITH CUBE": "WITH CUBE",
  };
  for (const [sql, label] of Object.entries(cases)) {
    const found = findUnsupportedAeConstructs(sql);
    assert.deepEqual(found, [label], sql);
    assert.throws(() => assertAllowedAeQuery(sql), /unsupported construct/, sql);
  }
});

test("ae-query: refuses a string literal compared with timestamp (AE: cannot combine DateTime and String), accepts toDateTime() bounds", () => {
  const bad = [
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE timestamp >= '2026-09-28 00:00:00'",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE timestamp < '2026-09-29 00:00:00'",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE timestamp<='2026-09-29'",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE timestamp > '2026-09-29'",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE timestamp = '2026-09-29'",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE '2026-09-29' <= timestamp",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE timestamp BETWEEN '2026-09-28' AND '2026-09-29'",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE timestamp BETWEEN toDateTime('2026-09-28 00:00:00') AND '2026-09-29'",
  ];
  for (const sql of bad) {
    const found = findUnsupportedAeConstructs(sql);
    assert.ok(found.some((f) => f.includes("string literal compared with timestamp")), `${sql} -> ${JSON.stringify(found)}`);
  }
  const good = [
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE timestamp >= toDateTime('2026-09-28 00:00:00') AND timestamp < toDateTime('2026-09-29 00:00:00')",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE timestamp BETWEEN toDateTime('2026-09-28 00:00:00') AND toDateTime('2026-09-29 00:00:00') AND blob3 = 'x'",
    "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE blob3 = 'timestamp' AND timestamp >= now() - INTERVAL '1' DAY",
  ];
  for (const sql of good) assert.deepEqual(findUnsupportedAeConstructs(sql), [], sql);
});

test("ae-query: a quoted 'union' literal is not a construct", () => {
  assert.deepEqual(findUnsupportedAeConstructs("SELECT sum(x) FROM runner_events WHERE blob3 = 'union'"), []);
});

test("ae-query: SQL comments are ignored by both scans (line and block)", () => {
  const sql =
    "SELECT sum(_sample_interval * double1) AS c -- SELECT DISTINCT, count(x), JOIN, $table\n" +
    "FROM runner_events /* UNION ALL SELECT 1 FROM default.t WITH TOTALS, quantile(1)(x) */ WHERE blob3 = 'x'";
  assert.deepEqual(findUnsupportedAeConstructs(sql), []);
  assert.deepEqual(findDisallowedAeFunctions(sql), []);
  assert.doesNotThrow(() => assertAllowedAeQuery(sql));
  // A construct after the comment on the next line is still found.
  assert.ok(findUnsupportedAeConstructs("SELECT a -- harmless\nFROM runner_events JOIN t ON 1 = 1").includes("JOIN"));
  // A comment marker inside a literal is not a comment: the JOIN after it is still found.
  assert.ok(findUnsupportedAeConstructs("SELECT '--' FROM runner_events JOIN t ON 1 = 1").includes("JOIN"));
  assert.ok(findUnsupportedAeConstructs("SELECT '/*' FROM runner_events JOIN t ON 1 = 1").includes("JOIN"));
});

test("ae-query: a backslash-escaped quote does not end the string literal", () => {
  // The literal is `it\'s UNION ALL`; a scanner that ends it at the escaped quote reads UNION as SQL.
  const escaped = "SELECT sum(_sample_interval * double1) AS c FROM runner_events WHERE blob3 = 'it\\'s UNION ALL JOIN foo('";
  assert.deepEqual(findUnsupportedAeConstructs(escaped), []);
  assert.deepEqual(findDisallowedAeFunctions(escaped), []);
  // The SQL after the literal is still scanned.
  assert.ok(findUnsupportedAeConstructs(`${escaped} UNION SELECT 1`).includes("UNION"));
});

test("ae-query: a quoted identifier named like a keyword is not a construct", () => {
  for (const q of ["`join`", '"join"', '"union"', "`over`"]) {
    const sql = `SELECT sum(_sample_interval * double1) AS ${q} FROM runner_events`;
    assert.deepEqual(findUnsupportedAeConstructs(sql), [], sql);
  }
  assert.ok(findUnsupportedAeConstructs("SELECT a FROM runner_events JOIN t ON 1 = 1").includes("JOIN"));
});

// ---- alerts/ae-query.ts: transient SQL API failures ------------------------

const AE_ENV = { CLOUDFLARE_ACCOUNT_ID: "acct", AE_SQL_TOKEN: "token" };
const AE_SQL = "SELECT blob1 AS a FROM runner_events WHERE index1 = 'x'";

function scriptedFetch(...responses) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const next = responses.shift();
    return new Response(JSON.stringify(next.body ?? { data: next.data ?? [] }), { status: next.status });
  };
  return { fetchImpl, calls };
}

test("ae-query: one 5xx from the SQL API is retried, so a transient blip does not fail the rule", async () => {
  const { fetchImpl, calls } = scriptedFetch(
    { status: 500, body: { success: false, errors: [{ code: 10500, message: "Internal authentication error" }] } },
    { status: 200, data: [{ a: "ok" }] },
  );
  const rows = await runAeQuery(AE_ENV, AE_SQL, fetchImpl, 0);
  assert.deepEqual(rows, [{ a: "ok" }]);
  assert.equal(calls.length, 2);
});

test("ae-query: a second 5xx still throws, and a 4xx is never retried", async () => {
  const twice = scriptedFetch({ status: 500 }, { status: 503 });
  await assert.rejects(runAeQuery(AE_ENV, AE_SQL, twice.fetchImpl, 0), /Analytics Engine SQL API failed, 503/);
  assert.equal(twice.calls.length, 2);

  const badRequest = scriptedFetch({ status: 400 }, { status: 200 });
  await assert.rejects(runAeQuery(AE_ENV, AE_SQL, badRequest.fetchImpl, 0), /Analytics Engine SQL API failed, 400/);
  assert.equal(badRequest.calls.length, 1);
});

// ---- alerts/inbox-state.ts: pure InboxWriter helpers ----------------------

test("inbox-state: heartbeat defaults to {0,0}, stampCronHeartbeat preserves lastIngest", async () => {
  const storage = memoryStorage();
  assert.deepEqual(await inboxState.readHeartbeat(storage), { lastCron: 0, lastIngest: 0 });
  await storage.put({ heartbeat: { lastCron: 0, lastIngest: 555 } });
  await inboxState.writeCronHeartbeat(storage, 999);
  assert.deepEqual(await inboxState.readHeartbeat(storage), { lastCron: 999, lastIngest: 555 });
});

test("inbox-state: backlogOldestAgeMs is null with no backlog, and only counts 'written' keys", async () => {
  const storage = memoryStorage();
  assert.equal(await inboxState.backlogOldestAgeMs(storage), null);

  // A committed key must NOT count as backlog.
  await storage.put({ [inboxKeyStorageKey("inbox/worker/2026-09-20/10/000000000001.ndjson.gz")]: "committed" });
  assert.equal(await inboxState.backlogOldestAgeMs(storage), null);

  // A written key from 2026-09-20 10:00 UTC counts, measured as a lower
  // bound from the END of that hour (10:59:59.999Z).
  await storage.put({ [inboxKeyStorageKey("inbox/worker/2026-09-20/10/000000000002.ndjson.gz")]: "written" });
  const nowMs = Date.parse("2026-09-20T13:00:00.000Z");
  const ageMs = await inboxState.backlogOldestAgeMs(storage, nowMs);
  const expected = nowMs - Date.parse("2026-09-20T10:59:59.999Z");
  assert.equal(ageMs, expected);
});

test("inbox-state: backlogOldestAgeMs picks the OLDEST written key, not the newest", async () => {
  const storage = memoryStorage();
  await storage.put({
    [inboxKeyStorageKey("inbox/worker/2026-09-20/10/000000000001.ndjson.gz")]: "written",
    [inboxKeyStorageKey("inbox/worker/2026-09-20/12/000000000002.ndjson.gz")]: "written",
  });
  const nowMs = Date.parse("2026-09-20T13:00:00.000Z");
  const ageMs = await inboxState.backlogOldestAgeMs(storage, nowMs);
  const expectedOldest = nowMs - Date.parse("2026-09-20T10:59:59.999Z");
  assert.equal(ageMs, expectedOldest);
});

test("inbox-state: rejectedKeyCount counts only rejected:* states", async () => {
  const storage = memoryStorage();
  await storage.put({
    [inboxKeyStorageKey("a")]: "written",
    [inboxKeyStorageKey("b")]: "rejected:too_far_behind",
    [inboxKeyStorageKey("c")]: "rejected:other",
    [inboxKeyStorageKey("d")]: "committed",
  });
  assert.equal(await inboxState.rejectedKeyCount(storage), 2);
});

test("inbox-state: newFingerprintsAfterKey (no cursor yet) returns only entries first-seen strictly after fallbackSinceMs", async () => {
  const storage = memoryStorage();
  // Seeded via the real `newFingerprintWrites` (registry.ts), not a raw
  // `fp:<fp>` put — the read is bounded via the `fpts:` time-index twin
  // that only `newFingerprintWrites` knows how to write, so a test that
  // skips it would silently pass against an index that was never
  // populated.
  await storage.put(await newFingerprintWrites(storage, ["old-fp"], 1000));
  await storage.put(await newFingerprintWrites(storage, ["new-fp"], 5000));

  const sinceOld = await inboxState.newFingerprintsAfterKey(storage, null, 2000);
  assert.deepEqual(sinceOld.entries.map((e) => e.name), ["new-fp"]);
  assert.equal(sinceOld.truncated, false);
  assert.equal(sinceOld.entries[0].firstSeenMs, 5000);

  const sinceNew = await inboxState.newFingerprintsAfterKey(storage, null, 5000);
  assert.deepEqual(sinceNew.entries, []);
});

test("inbox-state: newFingerprintsAfterKey is safe against a fingerprint containing ':'", async () => {
  const storage = memoryStorage();
  await storage.put(await newFingerprintWrites(storage, ["docs-example-load:fetch:deadbeefdeadbeef"], 3000));
  const result = await inboxState.newFingerprintsAfterKey(storage, null, 2000);
  assert.deepEqual(
    result.entries.map((e) => e.name),
    ["docs-example-load:fetch:deadbeefdeadbeef"],
  );
});

test("inbox-state: newFingerprintsAfterKey truncates at the scan bound and reports it", async () => {
  const storage = memoryStorage();
  // Comfortably over NEW_FINGERPRINT_SCAN_LIMIT (2000) — write in
  // storage-limit-sized chunks (this is a direct `put`, not through
  // `putChunked`, to keep the test self-contained and fast; 2100 is small
  // enough that a manual chunk loop is clearer here than importing the
  // helper).
  const total = 2100;
  for (let i = 0; i < total; i += 100) {
    const writes = {};
    for (let j = i; j < i + 100; j++) {
      const fp = `authoring:${j.toString(16).padStart(16, "0")}`;
      Object.assign(writes, await newFingerprintWrites(storage, [fp], 1000 + j));
    }
    await putChunked(storage, writes); // N2: 200 entries/iteration (fp: + fpts: per name)
  }
  const result = await inboxState.newFingerprintsAfterKey(storage, null, 0);
  assert.equal(result.truncated, true);
  assert.equal(result.entries.length, 2000);
  assert.equal(result.entries.at(-1).firstSeenMs, 1000 + 1999);
});

test("inbox-state: newFingerprintsAfterKey (keyset resume) advances past 2,100 entries sharing ONE first-seen ms, across two calls chained by key", async () => {
  // Every entry here shares one ms, and there are more of them than
  // NEW_FINGERPRINT_SCAN_LIMIT (2000). A keyset cursor must still be able
  // to move past this ms; a later, real fingerprint at a later ms must
  // still be reachable.
  const storage = memoryStorage();
  const floodMs = 1_000_000;
  const total = 2100;
  for (let i = 0; i < total; i += 100) {
    const writes = {};
    for (let j = i; j < i + 100; j++) {
      const fp = `flood-fp-${j.toString().padStart(5, "0")}`;
      Object.assign(writes, await newFingerprintWrites(storage, [fp], floodMs));
    }
    await putChunked(storage, writes);
  }
  await storage.put(await newFingerprintWrites(storage, ["real-later-fingerprint"], floodMs + 1000));

  const first = await inboxState.newFingerprintsAfterKey(storage, null, floodMs - 1);
  assert.equal(first.truncated, true);
  assert.equal(first.entries.length, 2000);
  const firstNames = first.entries.map((e) => e.name);
  assert.equal(firstNames[0], "flood-fp-00000");

  const lastKeyOfFirst = first.entries.at(-1).key;
  const second = await inboxState.newFingerprintsAfterKey(storage, lastKeyOfFirst, floodMs - 1);
  assert.equal(second.truncated, false, "the remaining 101 entries fit comfortably under the scan limit");
  const secondNames = second.entries.map((e) => e.name);
  // The key point: the second read's first name must differ from the
  // first read's first name, proving the keyset cursor advanced rather
  // than re-reading the same page.
  assert.notEqual(secondNames[0], firstNames[0]);
  assert.equal(secondNames[0], "flood-fp-02000");
  assert.ok(secondNames.includes("real-later-fingerprint"), "a later, real fingerprint past the flood must be reachable, not stalled forever");
});

test("inbox-state: drainsPaused defaults false, round-trips true", async () => {
  const storage = memoryStorage();
  assert.equal(await inboxState.readDrainsPaused(storage), false);
  await inboxState.writeDrainsPaused(storage, true);
  assert.equal(await inboxState.readDrainsPaused(storage), true);
});

test("inbox-state: alert state and alertMeta round-trip", async () => {
  const storage = memoryStorage();
  assert.equal(await inboxState.readAlertState(storage, "some-rule"), undefined);
  await inboxState.writeAlertState(storage, "some-rule", { state: "firing", since: 1, lastNotified: 1 });
  assert.deepEqual(await inboxState.readAlertState(storage, "some-rule"), { state: "firing", since: 1, lastNotified: 1 });

  assert.equal(await inboxState.readAlertMeta(storage, "cursor"), undefined);
  await inboxState.writeAlertMeta(storage, "cursor", "42");
  assert.equal(await inboxState.readAlertMeta(storage, "cursor"), "42");
});

// ---- alerts/notify.ts: fire-once / resolve-once ---------------------------

function fakeInboxWriter() {
  const alertState = new Map();
  return {
    async alertState(rule) {
      return alertState.get(rule);
    },
    async setAlertState(rule, state) {
      alertState.set(rule, state);
    },
    _alertState: alertState,
  };
}

function fakeAeSink() {
  const points = [];
  return { writeDataPoint(p) { points.push(p); }, _points: points };
}

const COMMON_ATTRS = { service_name: "demos-o11y", service_version: "test", environment: "local" };

test("notify: fires once on the first firing tick, stays silent while still firing", async () => {
  const writer = fakeInboxWriter();
  const sink = fakeAeSink();
  const slackCalls = [];
  const postSlack = async (text) => slackCalls.push(text);

  const t1 = await evaluateAndNotify(
    { rule: "r1", firing: true, detail: "d1" },
    { inboxWriter: writer, postSlack, aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs: 1000 },
  );
  assert.equal(t1, "fired");
  assert.equal(slackCalls.length, 1);
  assert.match(slackCalls[0], /r1/);
  assert.match(slackCalls[0], /firing/);

  const t2 = await evaluateAndNotify(
    { rule: "r1", firing: true, detail: "d1 still" },
    { inboxWriter: writer, postSlack, aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs: 2000 },
  );
  assert.equal(t2, undefined, "must not notify again while still firing");
  assert.equal(slackCalls.length, 1, "still exactly one Slack line");
});

test("notify: resolves once when firing clears, then stays silent", async () => {
  const writer = fakeInboxWriter();
  const sink = fakeAeSink();
  const slackCalls = [];
  const postSlack = async (text) => slackCalls.push(text);

  await evaluateAndNotify({ rule: "r2", firing: true, detail: "d" }, { inboxWriter: writer, postSlack, aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs: 1000 });
  const resolved = await evaluateAndNotify({ rule: "r2", firing: false, detail: "d" }, { inboxWriter: writer, postSlack, aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs: 2000 });
  assert.equal(resolved, "resolved");
  assert.equal(slackCalls.length, 2);
  assert.match(slackCalls[1], /resolved/);

  const again = await evaluateAndNotify({ rule: "r2", firing: false, detail: "d" }, { inboxWriter: writer, postSlack, aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs: 3000 });
  assert.equal(again, undefined);
  assert.equal(slackCalls.length, 2, "no repeat 'resolved' notifications");
});

test("notify: writes an o11y.alert point with the closed outcome set (fired/resolved)", async () => {
  const writer = fakeInboxWriter();
  const sink = fakeAeSink();
  await evaluateAndNotify(
    { rule: "r3", firing: true, detail: "d" },
    { inboxWriter: writer, postSlack: async () => {}, aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs: 1000 },
  );
  assert.equal(sink._points.length, 1);
  assert.equal(sink._points[0].indexes[0], "o11y.alert");
});

test("notify: a missing Slack webhook never throws (slackPoster no-ops)", async () => {
  const post = slackPoster(undefined);
  await assert.doesNotReject(() => post("hello"));
});

// ---- alerts/rules.ts: InboxWriter-only rules (no AE query needed) --------

test("backlogAgeRule: fires only past the 2h threshold", async () => {
  const writerUnder = { backlogOldestAgeMs: async () => 60 * 60 * 1000 }; // 1h
  const under = await backlogAgeRule(writerUnder);
  assert.equal(under.firing, false);

  const writerOver = { backlogOldestAgeMs: async () => 3 * 60 * 60 * 1000 }; // 3h
  const over = await backlogAgeRule(writerOver);
  assert.equal(over.firing, true);
});

test("rejectedKeyRule: fires on a RECENT rejection, resolves once none are recent", async () => {
  const writerNone = { rejectedKeyCount: async () => 0, recentRejectionCount: async () => 0 };
  assert.equal((await rejectedKeyRule(writerNone)).firing, false);

  const writerRecent = { rejectedKeyCount: async () => 1, recentRejectionCount: async () => 1 };
  assert.equal((await rejectedKeyRule(writerRecent)).firing, true);

  // `rejected:` key: entries are never pruned, so a plain "total > 0"
  // firing condition never resolves once any key has ever been rejected.
  // A total that stays > 0 with no recent events must resolve.
  const writerStale = { rejectedKeyCount: async () => 5, recentRejectionCount: async () => 0 };
  const stale = await rejectedKeyRule(writerStale);
  assert.equal(stale.firing, false, "an old, unresolved rejection with nothing recent must not keep firing forever");
  assert.match(stale.detail, /5 rejected key/);
});

// Fix round (C cross-note): the cursor now lags `nowMs` by a fixed grace
// period rather than advancing all the way to `nowMs` — see `rules.ts`'s
// own doc comment on `CURSOR_GRACE_MS` for the race this closes (a
// fingerprint whose `InboxWriter` write commits after a tick's list() call,
// but was stamped before that tick's `nowMs`, must never permanently fall
// below the cursor). Realistic epoch-scale `nowMs` values here, not small
// integers, so `nowMs - CURSOR_GRACE_MS` behaves the way it does in
// production.
const REALISTIC_NOW_MS = 1_700_000_000_000;
const CURSOR_GRACE_MS = 2 * 60 * 1000;
// `rules.ts#NEW_FINGERPRINT_CURSOR_META_KEY`. The rule also keeps a second
// alertMeta key (the announced set), so a fake must keep them apart.
const CURSOR_META_KEY = "newFingerprintCursorKey";

test("newFingerprintRule: fires when a new fingerprint appears since the cursor, and advances the KEYSET cursor to the entry's own key (not into the grace window)", async () => {
  let cursor;
  const meta = new Map();
  const seen = [];
  // Comfortably OUTSIDE the grace window (500s before nowMs, grace is
  // 120s) — the second call's cursor must have advanced past this by
  // then, so it does not reappear (unlike the dedicated grace-window test
  // below, which deliberately places a fingerprint INSIDE the window).
  const fingerprintFirstSeenMs = REALISTIC_NOW_MS - 500_000;
  const entry = { key: "fpts:000000001699999500000:fp-a", name: "fp-a", firstSeenMs: fingerprintFirstSeenMs };
  const writer = {
    async getAlertMeta(k) {
      return k === CURSOR_META_KEY ? cursor : meta.get(k);
    },
    async setAlertMeta(k, v) {
      if (k === CURSOR_META_KEY) cursor = v;
      else meta.set(k, v);
    },
    async newFingerprintsAfterKey(afterKey) {
      seen.push(afterKey);
      return afterKey === null ? { entries: [entry], truncated: false } : { entries: [], truncated: false };
    },
  };
  const first = await newFingerprintRule(writer, REALISTIC_NOW_MS);
  assert.equal(first.firing, true);
  assert.match(first.detail, /fp-a/);
  // The persisted cursor is the exact key of the entry read (a keyset
  // cursor), never a millisecond derived from `nowMs`/grace — a ms-based
  // scheme lets a shared millisecond stall forever (see the probe test
  // below).
  assert.equal(cursor, entry.key, "cursor advances to the exact key of the entry actually read");

  // A full ten-minute cron interval later — comfortably past the grace
  // period — the same underlying data source reports nothing new past
  // that cursor.
  const second = await newFingerprintRule(writer, REALISTIC_NOW_MS + 10 * 60 * 1000);
  assert.equal(second.firing, false);
});

test("newFingerprintRule: never advances the cursor past an entry inside the grace window, so a late-committed fingerprint is still read on the next tick, and the in-window one is announced only once", async () => {
  // The race the grace lag exists for: fp-late (firstSeen inside the last
  // CURSOR_GRACE_MS of tick N) is read and announced on tick N. fp-slow was
  // stamped BEFORE fp-late but its InboxWriter write committed only after
  // tick N listed, so tick N never saw it. Tick N+1 must still find fp-slow,
  // which is only possible because the cursor did not move past fp-late.
  // Tick N+1 reads fp-late again and must not announce it a second time.
  let cursor;
  const meta = new Map();
  const late = { key: "fpts:000000001699999970000:fp-late", name: "fp-late", firstSeenMs: REALISTIC_NOW_MS - 30_000 };
  // Sorts BEFORE fp-late: a cursor that had moved to fp-late would skip it.
  const slow = { key: "fpts:000000001699999960000:fp-slow", name: "fp-slow", firstSeenMs: REALISTIC_NOW_MS - 40_000 };
  let slowCommitted = false;
  const writer = {
    async getAlertMeta(k) {
      return k === CURSOR_META_KEY ? cursor : meta.get(k);
    },
    async setAlertMeta(k, v) {
      if (k === CURSOR_META_KEY) cursor = v;
      else meta.set(k, v);
    },
    async newFingerprintsAfterKey(afterKey) {
      const all = slowCommitted ? [slow, late] : [late];
      return { entries: all.filter((e) => afterKey === null || e.key > afterKey), truncated: false };
    },
  };
  const tickN = await newFingerprintRule(writer, REALISTIC_NOW_MS);
  assert.equal(tickN.detail, "new fingerprint(s): fp-late");
  assert.equal(cursor, undefined, "an entry inside the grace window must not advance the cursor at all");

  slowCommitted = true;
  const tickN1 = await newFingerprintRule(writer, REALISTIC_NOW_MS + 10 * 60 * 1000);
  assert.equal(tickN1.firing, true, "the late-committed fingerprint must not be missed");
  assert.equal(tickN1.detail, "new fingerprint(s): fp-slow", "fp-late was announced on tick N and must not be announced again");
  assert.equal(cursor, late.key, "both entries are now outside the grace window");

  const tickN2 = await newFingerprintRule(writer, REALISTIC_NOW_MS + 20 * 60 * 1000);
  assert.equal(tickN2.firing, false);
});

test("newFingerprintRule: caps the Slack detail at 10 names, with an overflow count", async () => {
  const names = Array.from({ length: 15 }, (_, i) => `authoring:${i.toString(16).padStart(16, "0")}`);
  const entries = names.map((name, i) => ({
    key: `fpts:${String(1_699_999_500_000 + i).padStart(15, "0")}:${name}`,
    name,
    firstSeenMs: REALISTIC_NOW_MS - 500_000,
  }));
  let cursor;
  const meta = new Map();
  const writer = {
    async getAlertMeta(k) {
      return k === CURSOR_META_KEY ? cursor : meta.get(k);
    },
    async setAlertMeta(k, v) {
      if (k === CURSOR_META_KEY) cursor = v;
      else meta.set(k, v);
    },
    async newFingerprintsAfterKey() {
      return { entries, truncated: false };
    },
  };
  const result = await newFingerprintRule(writer, REALISTIC_NOW_MS);
  assert.equal(result.firing, true);
  for (const name of names.slice(0, 10)) assert.match(result.detail, new RegExp(name));
  assert.ok(!result.detail.includes(names[14]), "the 15th name must not appear verbatim");
  assert.match(result.detail, /\+5 more/);
});

test("newFingerprintRule: a truncated newFingerprintsAfterKey read advances the cursor only to the last KEY it actually read, never past it", async () => {
  // A bounded scan can report `truncated: true` with entries short of
  // `nowMs`. The cursor must stop at the last entry's own key: it is always
  // literally the key of an entry this call read, never an inferred value
  // past it.
  const lastMs = REALISTIC_NOW_MS - 400_000; // well outside the grace window
  const entries = [
    { key: "fpts:000000001699999600000:fp-a", name: "fp-a", firstSeenMs: lastMs - 1000 },
    { key: "fpts:000000001699999600000:fp-b", name: "fp-b", firstSeenMs: lastMs },
  ];
  let cursor;
  const meta = new Map();
  const writer = {
    async getAlertMeta(k) {
      return k === CURSOR_META_KEY ? cursor : meta.get(k);
    },
    async setAlertMeta(k, v) {
      if (k === CURSOR_META_KEY) cursor = v;
      else meta.set(k, v);
    },
    async newFingerprintsAfterKey() {
      return { entries, truncated: true };
    },
  };
  await newFingerprintRule(writer, REALISTIC_NOW_MS);
  assert.equal(cursor, entries.at(-1).key, "the cursor must stop exactly at the last entry this call actually read");
});

test("newFingerprintRule (real InboxWriter + registry): the keyset cursor progresses across ticks even when 2,100 fingerprints share ONE first-seen ms, and never stalls", async () => {
  // Drives the real InboxWriter DO (not a stub), through the real
  // `writer.ingest` path, so it also exercises the real
  // `newFingerprintsAfterKey` RPC wiring: 2,100 fingerprints share one
  // first-seen ms, over 4 ticks.
  const doStorage = makeDurableObjectStorage();
  const { env } = makeEnv(InboxWriter, { doStorage });
  const writer = env.INBOX_WRITER.jurisdiction("eu").get();

  const floodMs = REALISTIC_NOW_MS - 500_000; // outside the grace window throughout
  const total = 2100;
  // Seeded straight into storage: the global admission cap would (rightly)
  // refuse 2,100 new fingerprints in one window through `writer.ingest`, and
  // this test is about the cursor over a registry that already holds them.
  const floodFingerprints = Array.from({ length: total }, (_, i) => `flood-fp-${i.toString().padStart(5, "0")}`);
  await putChunked(doStorage, await newFingerprintWrites(memoryStorage(), floodFingerprints, floodMs));
  // A later, real fingerprint that must still be reachable.
  await writer.ingest("worker", floodMs + 1000, [{ hash: "real-hash", fingerprint: "real-later-fingerprint" }]);

  const tick1 = await newFingerprintRule(writer, REALISTIC_NOW_MS);
  const tick2 = await newFingerprintRule(writer, REALISTIC_NOW_MS + 10 * 60 * 1000);
  await newFingerprintRule(writer, REALISTIC_NOW_MS + 20 * 60 * 1000);
  const tick4 = await newFingerprintRule(writer, REALISTIC_NOW_MS + 30 * 60 * 1000);

  assert.equal(tick1.firing, true);
  const firstNameTick1 = tick1.detail.match(/new fingerprint\(s\): ([^,]+)/)?.[1];
  const firstNameTick2 = tick2.detail.match(/new fingerprint\(s\): ([^,]+)/)?.[1];
  assert.equal(firstNameTick1, "flood-fp-00000");
  // Tick 2 must read a different page than tick 1, proving the cursor
  // advanced rather than re-reading the same page forever.
  assert.notEqual(firstNameTick2, firstNameTick1, "tick 2 must read a different page than tick 1 — the cursor must have advanced");

  // No permanent stall: by the 4th tick every flood fingerprint AND the
  // later real one must have been consumed, so the feed goes quiet.
  assert.equal(tick4.firing, false, "the cursor must fully catch up within a few ticks, including the later real fingerprint — not stall forever");
});

test("newFingerprintRule: a failed publish saves no announced state, so the next tick announces the fingerprint again (DEV-3143)", async () => {
  let cursor;
  const meta = new Map();
  const entry = { key: "fpts:000000001699999500000:fp-a", name: "fp-a", firstSeenMs: REALISTIC_NOW_MS - 500_000 };
  const writer = {
    async getAlertMeta(k) {
      return k === CURSOR_META_KEY ? cursor : meta.get(k);
    },
    async setAlertMeta(k, v) {
      if (k === CURSOR_META_KEY) cursor = v;
      else meta.set(k, v);
    },
    async newFingerprintsAfterKey(afterKey) {
      return { entries: afterKey === null ? [entry] : [], truncated: false };
    },
  };
  await assert.rejects(
    () => newFingerprintRule(writer, REALISTIC_NOW_MS, async () => { throw new Error("sink down"); }),
    /sink down/,
  );
  assert.equal(cursor, undefined, "the cursor must not advance past a fingerprint whose point was not written");
  assert.equal(meta.size, 0, "the announced set must not record a fingerprint whose point was not written");

  const published = [];
  const retry = await newFingerprintRule(writer, REALISTIC_NOW_MS + 60_000, async (fresh) => { published.push(...fresh); });
  assert.deepEqual(published, ["fp-a"], "the retry publishes the fingerprint the failed tick lost");
  assert.equal(retry.firing, true);
  assert.equal(cursor, entry.key);
});

test("newFingerprintRule: publishes once per fingerprint, and never for one an earlier tick already published", async () => {
  let cursor;
  const meta = new Map();
  const late = { key: "fpts:000000001699999970000:fp-late", name: "fp-late", firstSeenMs: REALISTIC_NOW_MS - 30_000 };
  const writer = {
    async getAlertMeta(k) {
      return k === CURSOR_META_KEY ? cursor : meta.get(k);
    },
    async setAlertMeta(k, v) {
      if (k === CURSOR_META_KEY) cursor = v;
      else meta.set(k, v);
    },
    async newFingerprintsAfterKey(afterKey) {
      return { entries: afterKey === null ? [late] : [late].filter((e) => e.key > afterKey), truncated: false };
    },
  };
  const published = [];
  const publish = async (fresh) => { published.push(...fresh); };
  await newFingerprintRule(writer, REALISTIC_NOW_MS, publish); // inside the grace window: read again next tick
  await newFingerprintRule(writer, REALISTIC_NOW_MS + 60_000, publish);
  assert.deepEqual(published, ["fp-late"]);
});

test("writeNewFingerprintPoints: rejects when the sink throws or rejects, or the contract refuses the point (DEV-3143)", async () => {
  const throwing = { writeDataPoint() { throw new Error("binding unavailable"); } };
  await assert.rejects(() => writeNewFingerprintPoints(throwing, COMMON_ATTRS, ["embed:aaaaaaaaaaaaaaaa"]), /binding unavailable/);

  const rejecting = { writeDataPoint: () => Promise.reject(new Error("clickhouse 503")) };
  await assert.rejects(() => writeNewFingerprintPoints(rejecting, COMMON_ATTRS, ["embed:aaaaaaaaaaaaaaaa"]), /clickhouse 503/);

  // A point the contract refuses can never be written: fail the tick instead of recording it as announced.
  const sink = fakeAeSink();
  await assert.rejects(
    () => writeNewFingerprintPoints(sink, { ...COMMON_ATTRS, environment: "not-an-environment" }, ["embed:bbbbbbbbbbbbbbbb"]),
    /not an allowed "environment"/,
  );
  assert.equal(sink._points.length, 0);
});

test("writeNewFingerprintPoints: one o11y.new_fingerprint point per fingerprint, carrying the fingerprint in its own column, and no alert state", async () => {
  const sink = fakeAeSink();
  const written = await writeNewFingerprintPoints(sink, COMMON_ATTRS, ["embed:2ac0e4fe7b87628d", "tier2-runtime:449d0ca4eac7175c"]);
  assert.equal(written, 2);
  assert.equal(sink._points.length, 2);
  for (const point of sink._points) assert.equal(point.indexes[0], "o11y.new_fingerprint");
  const fingerprintSlot = Number(AE_COLUMNS.fingerprint.replace("blob", "")) - 1;
  assert.deepEqual(
    sink._points.map((p) => p.blobs[fingerprintSlot]),
    ["embed:2ac0e4fe7b87628d", "tier2-runtime:449d0ca4eac7175c"],
  );
});

test("writeNewFingerprintPoints: caps one tick's points below Analytics Engine's per-invocation write limit", async () => {
  const sink = fakeAeSink();
  const flood = Array.from({ length: MAX_NEW_FINGERPRINT_POINTS_PER_TICK + 50 }, (_, i) => `embed:${String(i).padStart(16, "0")}`);
  const written = await writeNewFingerprintPoints(sink, COMMON_ATTRS, flood);
  assert.equal(written, MAX_NEW_FINGERPRINT_POINTS_PER_TICK);
  assert.equal(sink._points.length, MAX_NEW_FINGERPRINT_POINTS_PER_TICK);
  assert.ok(MAX_NEW_FINGERPRINT_POINTS_PER_TICK < 250, "Analytics Engine allows 250 data points per Worker invocation");
});

test("newFingerprint panel query: passes the Analytics Engine guard (proves our guard only, not that Analytics Engine accepts it)", async () => {
  const dashboard = JSON.parse(
    (await import("node:fs")).readFileSync(
      new URL("../containers/o11y/grafana/dashboards/observability-self.json", import.meta.url),
      "utf8",
    ),
  );
  const panel = dashboard.panels.find((p) => p.title === "New handled-error fingerprints (first seen)");
  assert.ok(panel, "the Observability self dashboard must carry the new-fingerprint table panel");
  assert.equal(dashboard.uid, "o11y-observability-self");
  const query = panel.targets[0].query
    .replace("$timeFilterByColumn(timestamp)", "timestamp >= now() - INTERVAL '21600' SECOND")
    .replace("$environment", "production");
  assert.ok(query.includes("index1 = 'o11y.new_fingerprint'"), "the panel must read the metric the cron writes");
  assert.ok(query.includes(AE_COLUMNS.fingerprint), "the panel must select the fingerprint column");
  assert.doesNotThrow(() => assertAllowedAeQuery(query));
});

test("escapeSlackMrkdwn escapes &, < and > in Slack's own order", () => {
  assert.equal(escapeSlackMrkdwn("<!channel> A & B <https://evil.example|link>"), "&lt;!channel&gt; A &amp; B &lt;https://evil.example|link&gt;");
  assert.equal(escapeSlackMrkdwn("plain text"), "plain text");
});

test("evaluateAndNotify escapes an untrusted rule detail before posting to Slack", async () => {
  const posted = [];
  const postSlack = async (text) => posted.push(text);
  const inboxWriter = {
    async alertState() {
      return undefined;
    },
    async setAlertState() {},
  };
  const aeSink = { writeDataPoint() {} };
  const commonAttrs = { service_name: "demos-o11y", service_version: "abc", environment: "production" };

  await evaluateAndNotify(
    { rule: "new-fingerprint", firing: true, detail: "new fingerprint(s): <!channel> pwned" },
    { inboxWriter, postSlack, aeSink, commonAttrs },
  );

  assert.equal(posted.length, 1);
  assert.ok(!posted[0].includes("<!channel>"), "raw Slack mrkdwn markup must never reach the posted text");
  assert.match(posted[0], /&lt;!channel&gt;/);
});

test("o11yCapRule: fires at or above the cap, not below it", async () => {
  const under = await o11yCapRule({ spendUsd: 14.99, capUsd: 15 });
  assert.equal(under.firing, false);
  const atCap = await o11yCapRule({ spendUsd: 15, capUsd: 15 });
  assert.equal(atCap.firing, true);
  const over = await o11yCapRule({ spendUsd: 20, capUsd: 15 });
  assert.equal(over.firing, true);
});

// The LEDGER half of the rollover (last month's spend never leaking into
// this month's `computeO11ySpend` read) is pinned directly in
// `pipeline/o11y-cost.test.mjs` against the real month-prefix LIKE query.
// This pins the ALERT-STATE half: over-cap spend right before the calendar
// rolls over, then near-zero spend right after must drive `o11yCapRule` +
// `evaluateAndNotify` through a genuine fired -> resolved transition, write
// `alert:o11y-spend-cap` = "resolved", and (through `runAlerts`'s own
// level-triggered wiring) unpause drains. `alert:<rule>` state carries no
// month key at all, which is why spend not resetting would otherwise leave
// a breach paged forever.
test("o11yCapRule + evaluateAndNotify: alert state correctly resolves when spend resets across a month rollover", async () => {
  const writer = fakeInboxWriter();
  const sink = fakeAeSink();
  const posted = [];
  const postSlack = async (text) => posted.push(text);

  // "Before the rollover": last month's spend was well over the cap.
  const beforeRollover = await o11yCapRule({ spendUsd: 42, capUsd: 15 });
  assert.equal(beforeRollover.firing, true);
  const fired = await evaluateAndNotify(beforeRollover, { inboxWriter: writer, postSlack, aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs: 1000 });
  assert.equal(fired, "fired");
  assert.equal(posted.length, 1);
  assert.match(posted[0], /o11y-spend-cap/);

  // "After the rollover": the month-prefix LIKE read now sums only the new
  // month's (so far near-zero) rows — nothing about `alert:<rule>` state
  // itself changed; only the spend value the caller reads did.
  const afterRollover = await o11yCapRule({ spendUsd: 0.10, capUsd: 15 });
  assert.equal(afterRollover.firing, false);
  const resolved = await evaluateAndNotify(afterRollover, { inboxWriter: writer, postSlack, aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs: 2000 });
  assert.equal(resolved, "resolved", "the alert must actually resolve, not stay stuck firing forever across the boundary");
  assert.equal(posted.length, 2);
  assert.match(posted[1], /resolved/);
  assert.equal((await writer.alertState("o11y-spend-cap")).state, "resolved");
});

// ---- Through the REAL InboxWriter Durable Object (not just the pure -----
// helpers) — proves the RPC wiring in writer.ts, the same "route-level
// proof through the real class" rule o11y-routes.test.mjs/o11y-box.test.mjs
// already follow for their own surfaces.

test("InboxWriter (real DO): drainsPaused defaults false, round-trips through setDrainsPaused", async () => {
  const { env } = makeEnv(InboxWriter);
  const writer = env.INBOX_WRITER.jurisdiction("eu").get();
  assert.equal(await writer.drainsPaused(), false);
  await writer.setDrainsPaused(true);
  assert.equal(await writer.drainsPaused(), true);
  await writer.setDrainsPaused(false);
  assert.equal(await writer.drainsPaused(), false);
});

test("InboxWriter (real DO): alertState/setAlertState round-trip, distinct rules don't collide", async () => {
  const { env } = makeEnv(InboxWriter);
  const writer = env.INBOX_WRITER.jurisdiction("eu").get();
  assert.equal(await writer.alertState("rule-a"), undefined);
  await writer.setAlertState("rule-a", { state: "firing", since: 1, lastNotified: 1 });
  await writer.setAlertState("rule-b", { state: "resolved", since: 2, lastNotified: 2 });
  assert.deepEqual(await writer.alertState("rule-a"), { state: "firing", since: 1, lastNotified: 1 });
  assert.deepEqual(await writer.alertState("rule-b"), { state: "resolved", since: 2, lastNotified: 2 });
});

test("InboxWriter (real DO): stampCronHeartbeat + heartbeat, and backlogOldestAgeMs off the real ingest path", async () => {
  const { env } = makeEnv(InboxWriter);
  const writer = env.INBOX_WRITER.jurisdiction("eu").get();
  assert.deepEqual(await writer.heartbeat(), { lastCron: 0, lastIngest: 0 });
  await writer.stampCronHeartbeat(12345);
  assert.deepEqual(await writer.heartbeat(), { lastCron: 12345, lastIngest: 0 });

  // ingest() stamps lastIngest AND produces the `key:*` rows backlogOldestAgeMs reads.
  const result = await writer.ingest("worker", 100, [
    {
      hash: "h1",
      record: {
        body: "hello",
        timeUnixNano: "100000000",
        resourceAttributes: { "service.name": "demos-api" },
      },
    },
  ]);
  assert.equal(result.results[0].outcome, "accepted");
  assert.equal((await writer.heartbeat()).lastIngest, 100);
});

test("readHeartbeatReport (heartbeat.ts): composes InboxWriter's heartbeat + backlog into one report", async () => {
  const { env } = makeEnv(InboxWriter);
  const writer = env.INBOX_WRITER.jurisdiction("eu").get();
  await writer.stampCronHeartbeat(555);
  const report = await readHeartbeatReport(env);
  assert.equal(report.lastCron, 555);
  assert.equal(report.lastIngest, 0);
  assert.equal(report.backlogOldestAgeMs, null, "no backlog yet");
});

test("canWakeForBacklog: true when drains are not paused, false once the cap sets them", async () => {
  const { env } = makeEnv(InboxWriter);
  assert.equal(await canWakeForBacklog(env), true);
  const writer = env.INBOX_WRITER.jurisdiction("eu").get();
  await writer.setDrainsPaused(true);
  assert.equal(await canWakeForBacklog(env), false);
});

// ---- The 7 AE-query rules + their shared SQL helpers ----------------------
//
// Each test drives the real rule function over an injected fake `queryFn`
// (`fixtures/fake-ae-query.mjs`) — no live ClickHouse/AE endpoint, fully
// deterministic. Every test also asserts the SQL the rule actually issued
// names the right AE_COLUMNS slot (imported, never hand-numbered) for at
// least one column central to that rule.

test("atCapacityRule: over threshold (6 > 5) fires; under threshold (5) does not", async () => {
  const over = makeFakeAeQuery([{ metric: "session.start", outcome: "at_capacity", count: 6 }]);
  const overResult = await atCapacityRule({}, over.queryFn);
  assert.equal(overResult.firing, true);
  assert.match(overResult.detail, /^6 at_capacity/);
  assert.ok(over.calls[0].includes(AE_COLUMNS.outcome), "SQL must reference the outcome column (AE_COLUMNS.outcome)");

  const under = makeFakeAeQuery([{ metric: "session.start", outcome: "at_capacity", count: 5 }]);
  const underResult = await atCapacityRule({}, under.queryFn);
  assert.equal(underResult.firing, false);
});

test("aeOutboundDegradedRule: one o11y.ae_degraded point in the window fires; none, or one older than 2 h, does not", async () => {
  const one = makeFakeAeQuery([{ metric: "o11y.ae_degraded", reason: "start", count: 1 }]);
  const fired = await aeOutboundDegradedRule({}, one.queryFn);
  assert.equal(fired.rule, "ae-outbound-degraded");
  assert.equal(fired.firing, true);
  assert.match(fired.detail, /^1 wake/);
  assert.ok(one.calls[0].includes(AE_COLUMNS.reason), "SQL must reference the reason column (AE_COLUMNS.reason)");
  assert.ok(one.calls[0].includes("INTERVAL '7200' SECOND"), "a 2 h window");

  const none = makeFakeAeQuery([]);
  assert.equal((await aeOutboundDegradedRule({}, none.queryFn)).firing, false);

  const stale = makeFakeAeQuery([{ metric: "o11y.ae_degraded", reason: "reload", count: 1, ageMs: 3 * 60 * 60 * 1000 }]);
  assert.equal((await aeOutboundDegradedRule({}, stale.queryFn)).firing, false);
});

test("fiveXxRateRule: over threshold (5%) fires; under threshold (0.5%) does not", async () => {
  const over = makeFakeAeQuery([
    { metric: "api.request", outcome: "2xx", count: 95 },
    { metric: "api.request", outcome: "5xx", count: 5 },
  ]);
  const overResult = await fiveXxRateRule({}, over.queryFn);
  assert.equal(overResult.firing, true);
  assert.ok(over.calls[0].includes(AE_COLUMNS.outcome));
  assert.ok(over.calls[0].includes(AE_COLUMNS.count), "SQL must sum the count column (AE_COLUMNS.count)");

  const under = makeFakeAeQuery([
    { metric: "api.request", outcome: "2xx", count: 199 },
    { metric: "api.request", outcome: "5xx", count: 1 },
  ]);
  const underResult = await fiveXxRateRule({}, under.queryFn);
  assert.equal(underResult.firing, false);
});

// Two techniques, matching `rules.ts`'s own doc comment on `fiveXxRateRule`:
//  - at_capacity/container_starting (api/session) and chat_unavailable
//    (api/chat, api/theme) are subtracted as exact counts, read from
//    session.start/chat.answer/theme.ai's own outcome breakdown — every
//    other 5xx on those same route classes still counts.
//  - the "still building" placeholder (d/:id, embed/:id) has no matching
//    exact count anywhere, so it is excluded by status: the 503 in `reason`
//    (the DEV-3143 tests below pin that a build-failed 500 still counts).
test("fiveXxRateRule: excludes deliberate refusals via exact counts, and still-building 503s, on an otherwise-healthy tick", async () => {
  const rows = [
    // Real, healthy traffic: 0.1% 5xx on its own.
    { metric: "api.request", route_class: "api/demos", outcome: "2xx", count: 999 },
    { metric: "api.request", route_class: "api/demos", outcome: "5xx", count: 1 },
    // Capacity surge on api/session, exactly matched by session.start.
    { metric: "api.request", route_class: "api/session", outcome: "5xx", count: 500 },
    { metric: "session.start", outcome: "at_capacity", count: 300 },
    { metric: "session.start", outcome: "container_starting", count: 200 },
    // Gateway outage on api/chat + api/theme, exactly matched.
    { metric: "api.request", route_class: "api/chat", outcome: "5xx", count: 300 },
    { metric: "chat.answer", outcome: "error", count: 300 },
    { metric: "api.request", route_class: "api/theme", outcome: "5xx", count: 200 },
    { metric: "theme.ai", outcome: "error", count: 200 },
    // Build backlog: "still building" 503s on the two route-excluded classes.
    { metric: "api.request", route_class: "d/:id", outcome: "5xx", count: 500 },
    { metric: "api.request", route_class: "embed/:id", outcome: "5xx", count: 500 },
  ];
  const fake = makeFakeAeQuery(rows);
  const result = await fiveXxRateRule({}, fake.queryFn);
  assert.equal(result.firing, false, "fully-matched deliberate degradations must not push the rate over threshold");
  assert.match(result.detail, /^0\.10% 5xx over the last hour \(1\/1000/);
  assert.ok(fake.calls.some((sql) => sql.includes(AE_COLUMNS.route_class)), "SQL must filter on the route_class column");
});

test("fiveXxRateRule: a genuine api/session 500 with NO matching session.start refusal count still counts (not hidden by exclusion)", async () => {
  const rows = [
    { metric: "api.request", route_class: "api/demos", outcome: "2xx", count: 999 },
    // A real fault in the session-create handler — session.start is either
    // absent or its own "error" outcome, never at_capacity/container_starting,
    // so nothing here is eligible for the exact-count subtraction.
    { metric: "api.request", route_class: "api/session", outcome: "5xx", count: 15 },
    { metric: "session.start", outcome: "error", count: 15 },
  ];
  const fake = makeFakeAeQuery(rows);
  const result = await fiveXxRateRule({}, fake.queryFn);
  assert.equal(result.firing, true, "a genuine api/session fault must still be able to fire the rule");
  assert.match(result.detail, /^1\.48% 5xx over the last hour \(15\/1014/);
});

test("fiveXxRateRule: a real problem on a normal route still fires even alongside a full load of excluded degradation noise", async () => {
  const rows = [
    // A genuine 5% error rate on an ordinary route.
    { metric: "api.request", route_class: "api/demos", outcome: "2xx", count: 95 },
    { metric: "api.request", route_class: "api/demos", outcome: "5xx", count: 5 },
    // Heavy, fully-matched degradation noise across every excluded shape.
    { metric: "api.request", route_class: "api/session", outcome: "5xx", count: 1000 },
    { metric: "session.start", outcome: "at_capacity", count: 1000 },
    { metric: "api.request", route_class: "api/chat", outcome: "5xx", count: 1000 },
    { metric: "chat.answer", outcome: "error", count: 1000 },
    { metric: "api.request", route_class: "d/:id", outcome: "5xx", count: 1000 },
  ];
  const fake = makeFakeAeQuery(rows);
  const result = await fiveXxRateRule({}, fake.queryFn);
  assert.equal(result.firing, true, "the excluded noise must not mask a real problem on a normal route");
  assert.match(result.detail, /^5\.00% 5xx over the last hour \(5\/100/);
});

test("fiveXxRateRule: a still-building 503 on d/:id and embed/:id is excluded, but a build-failed 500 there counts (DEV-3143)", async () => {
  const healthy = [
    { metric: "api.request", route_class: "api/demos", outcome: "2xx", count: 900 },
    { metric: "api.request", route_class: "d/:id", outcome: "2xx", count: 100 },
    // Build backlog: the placeholder answers 503, carried in `reason`.
    { metric: "api.request", route_class: "d/:id", outcome: "5xx", reason: "503", count: 400 },
    { metric: "api.request", route_class: "embed/:id", outcome: "5xx", reason: "503", count: 400 },
  ];
  const ok = await fiveXxRateRule({}, makeFakeAeQuery(healthy).queryFn);
  assert.equal(ok.firing, false, ok.detail);

  const broken = makeFakeAeQuery([
    ...healthy,
    // A genuine build-failed 500 on the same routes.
    { metric: "api.request", route_class: "d/:id", outcome: "5xx", reason: "500", count: 20 },
    { metric: "api.request", route_class: "embed/:id", outcome: "5xx", reason: "500", count: 10 },
  ]);
  const fired = await fiveXxRateRule({}, broken.queryFn);
  assert.equal(fired.firing, true, "a build-failed 500 on d/:id / embed/:id must not be hidden");
  assert.match(fired.detail, /^2\.91% 5xx over the last hour \(30\/1030/);
  assert.ok(broken.calls.some((sql) => sql.includes(AE_COLUMNS.reason)), "SQL must filter on the reason column carrying the status");
});

test("fiveXxRateRule: points written before the status column existed (no reason) on d/:id still read as still-building, so a deploy does not page", async () => {
  const fake = makeFakeAeQuery([
    { metric: "api.request", route_class: "api/demos", outcome: "2xx", count: 1000 },
    { metric: "api.request", route_class: "d/:id", outcome: "5xx", count: 500 },
  ]);
  const result = await fiveXxRateRule({}, fake.queryFn);
  assert.equal(result.firing, false, result.detail);
});

function apiRows(ok, bad) {
  return [
    { metric: "api.request", route_class: "api/demos", outcome: "2xx", count: ok },
    { metric: "api.request", route_class: "api/demos", outcome: "5xx", count: bad },
  ];
}

// The fake engine only proves the SQL passes the guard and the arithmetic is right, not that Analytics Engine accepts it.
test("fiveXxRateRule sample floor: below 100 requests even 100% 5xx does not fire, at 100 it fires above 1%", async () => {
  assert.equal(FIVE_XX_MIN_REQUESTS, 100);
  const single = await fiveXxRateRule({}, makeFakeAeQuery(apiRows(0, 1)).queryFn);
  assert.equal(single.firing, false, "one 500 out of one request is 100% but says nothing");
  assert.match(single.detail, /only 1 request\(s\), below the 100 needed/);

  const allBad = await fiveXxRateRule({}, makeFakeAeQuery(apiRows(0, 99)).queryFn);
  assert.equal(allBad.firing, false, allBad.detail);

  const oneInNinetyNine = await fiveXxRateRule({}, makeFakeAeQuery(apiRows(98, 1)).queryFn);
  assert.equal(oneInNinetyNine.firing, false, "1/99 is 1.01% but below the floor");

  const atFloorOne = await fiveXxRateRule({}, makeFakeAeQuery(apiRows(99, 1)).queryFn);
  assert.equal(atFloorOne.firing, false, "1/100 is exactly 1%, not above it: a single error never fires at the floor");

  const atFloor = await fiveXxRateRule({}, makeFakeAeQuery(apiRows(98, 2)).queryFn);
  assert.equal(atFloor.firing, true, atFloor.detail);
  assert.match(atFloor.detail, /^2\.00% 5xx over the last hour \(2\/100,/);

  const healthy = await fiveXxRateRule({}, makeFakeAeQuery(apiRows(500, 0)).queryFn);
  assert.equal(healthy.firing, false);
});

test("fiveXxRateRule: reads a 1 h window, so traffic spread over 45 min still counts and traffic older than 1 h does not", async () => {
  const spread = makeFakeAeQuery([
    { metric: "api.request", route_class: "api/demos", outcome: "2xx", count: 98, ageMs: 45 * 60_000 },
    { metric: "api.request", route_class: "api/demos", outcome: "5xx", count: 2, ageMs: 45 * 60_000 },
  ]);
  const result = await fiveXxRateRule({}, spread.queryFn);
  assert.equal(result.firing, true, result.detail);
  assert.ok(spread.calls.every((sql) => sql.includes("INTERVAL '3600' SECOND")), "1-hour window");

  const stale = makeFakeAeQuery([
    { metric: "api.request", route_class: "api/demos", outcome: "2xx", count: 98, ageMs: 70 * 60_000 },
    { metric: "api.request", route_class: "api/demos", outcome: "5xx", count: 2, ageMs: 70 * 60_000 },
  ]);
  const staleResult = await fiveXxRateRule({}, stale.queryFn);
  assert.equal(staleResult.firing, false, "70 minutes ago is outside the window");
});

test("fiveXxRateRule sample floor: the floor counts the ADJUSTED total, not the raw one", async () => {
  const rows = [
    ...apiRows(0, 5),
    { metric: "api.request", route_class: "api/session", outcome: "5xx", count: 200 },
    { metric: "session.start", outcome: "at_capacity", count: 200 },
  ];
  const result = await fiveXxRateRule({}, makeFakeAeQuery(rows).queryFn);
  assert.equal(result.firing, false, "205 raw requests but only 5 after exclusions");
});

test("fiveXxRateRule sample floor: a firing alert resolves once traffic drops below the floor", async () => {
  const writer = fakeInboxWriter();
  const slackCalls = [];
  const deps = { inboxWriter: writer, postSlack: async (t) => slackCalls.push(t), aeSink: fakeAeSink(), commonAttrs: COMMON_ATTRS, nowMs: 1000 };
  const firing = await fiveXxRateRule({}, makeFakeAeQuery(apiRows(95, 5)).queryFn);
  assert.equal(await evaluateAndNotify(firing, deps), "fired");
  const quiet = await fiveXxRateRule({}, makeFakeAeQuery(apiRows(0, 1)).queryFn);
  assert.equal(await evaluateAndNotify(quiet, { ...deps, nowMs: 2000 }), "resolved");
  assert.match(slackCalls[1], /resolved/);
});

test("previewReadyRateRule: tier 1 below 97% fires, tier 2 within threshold does not (mixed)", async () => {
  const fake = makeFakeAeQuery([
    { metric: "preview.ready_ms", tier: "1", outcome: "ready", count: 90 },
    { metric: "preview.ready_ms", tier: "1", outcome: "error", count: 10 },
    { metric: "preview.ready_ms", tier: "2", outcome: "ready", count: 96 },
    { metric: "preview.ready_ms", tier: "2", outcome: "error", count: 4 },
  ]);
  const result = await previewReadyRateRule({}, fake.queryFn);
  assert.equal(result.firing, true, "tier 1 at 90% ready is below its 97% threshold");
  assert.match(result.detail, /tier 1/);
  assert.doesNotMatch(result.detail, /tier 2/, "tier 2 (96% ready, threshold 95%) must not be listed as an offender");
  assert.ok(fake.calls.some((s) => s.includes(AE_COLUMNS.tier)), "SQL must filter on the tier column (AE_COLUMNS.tier)");

  const healthy = makeFakeAeQuery([
    { metric: "preview.ready_ms", tier: "1", outcome: "ready", count: 98 },
    { metric: "preview.ready_ms", tier: "1", outcome: "error", count: 2 },
    { metric: "preview.ready_ms", tier: "2", outcome: "ready", count: 96 },
    { metric: "preview.ready_ms", tier: "2", outcome: "error", count: 4 },
  ]);
  const healthyResult = await previewReadyRateRule({}, healthy.queryFn);
  assert.equal(healthyResult.firing, false);
});

// `abandoned` (the user simply navigated away before the preview finished)
// must be excluded from both the numerator (already true by construction —
// it is never `ready`) and the denominator. Counting it in the denominator
// only ever drags the computed ready% down, so the bug direction is always
// a false fire, never a masked real one.
test("previewReadyRateRule: a large abandoned burst must not drag a healthy tier below threshold (false-fire guard)", async () => {
  // Tier 1: 97 ready / 3 error = exactly 97% of REAL outcomes — right at the
  // threshold, so it must NOT fire. 1000 abandoned navigations alongside
  // that, if counted in the denominator, would compute ~8.8% and false-fire.
  const withAbandoned = makeFakeAeQuery([
    { metric: "preview.ready_ms", tier: "1", outcome: "ready", count: 97 },
    { metric: "preview.ready_ms", tier: "1", outcome: "error", count: 3 },
    { metric: "preview.ready_ms", tier: "1", outcome: "abandoned", count: 1000 },
    { metric: "preview.ready_ms", tier: "2", outcome: "ready", count: 96 },
    { metric: "preview.ready_ms", tier: "2", outcome: "error", count: 4 },
  ]);
  const result = await previewReadyRateRule({}, withAbandoned.queryFn);
  assert.equal(result.firing, false, `a navigation-away burst must not fire the alert: ${result.detail}`);
});

test("previewReadyRateRule: a real below-threshold tier still fires correctly alongside an abandoned burst", async () => {
  // Tier 1: 80 ready / 20 error = 80% of real outcomes — a genuine problem,
  // below the 97% threshold, and must still fire even with abandoned noise
  // mixed in (the exclusion must not accidentally suppress a real firing).
  const fake = makeFakeAeQuery([
    { metric: "preview.ready_ms", tier: "1", outcome: "ready", count: 80 },
    { metric: "preview.ready_ms", tier: "1", outcome: "error", count: 20 },
    { metric: "preview.ready_ms", tier: "1", outcome: "abandoned", count: 300 },
    { metric: "preview.ready_ms", tier: "2", outcome: "ready", count: 96 },
    { metric: "preview.ready_ms", tier: "2", outcome: "error", count: 4 },
  ]);
  const result = await previewReadyRateRule({}, fake.queryFn);
  assert.equal(result.firing, true, result.detail);
  assert.match(result.detail, /tier 1: 80\.0% ready over the last 6 h \(80\/100,/, "abandoned must not appear in the reported denominator");
});

function previewRows(tier, ready, error, abandoned = 0) {
  return [
    { metric: "preview.ready_ms", tier, outcome: "ready", count: ready },
    { metric: "preview.ready_ms", tier, outcome: "error", count: error },
    ...(abandoned > 0 ? [{ metric: "preview.ready_ms", tier, outcome: "abandoned", count: abandoned }] : []),
  ];
}

test("previewReadyRateRule sample floor: 9 non-abandoned previews at 44% ready do not fire, 10 at 50% do", async () => {
  assert.equal(PREVIEW_READY_MIN_SAMPLES, 10);
  const below = await previewReadyRateRule({}, makeFakeAeQuery(previewRows("1", 4, 5)).queryFn);
  assert.equal(below.firing, false, `below the floor the tier is not evaluated: ${below.detail}`);

  const belowTier2 = await previewReadyRateRule({}, makeFakeAeQuery(previewRows("2", 1, 1)).queryFn);
  assert.equal(belowTier2.firing, false, "the classic 1/2 = 50% page");

  const atFloor = await previewReadyRateRule({}, makeFakeAeQuery(previewRows("1", 5, 5)).queryFn);
  assert.equal(atFloor.firing, true, atFloor.detail);
  assert.match(atFloor.detail, /tier 1: 50\.0% ready over the last 6 h \(5\/10,/);

  const healthyAtFloor = await previewReadyRateRule({}, makeFakeAeQuery(previewRows("1", 10, 0)).queryFn);
  assert.equal(healthyAtFloor.firing, false);
});

test("previewReadyRateRule failure floor: 97 ready + 2 failed does not fire even when the rate is under threshold, 3 failed does", async () => {
  assert.equal(PREVIEW_READY_MIN_FAILURES, 3);
  const twoFailed = await previewReadyRateRule({}, makeFakeAeQuery(previewRows("2", 8, 2)).queryFn);
  assert.equal(twoFailed.firing, false, `8/10 = 80% ready but only 2 failures: ${twoFailed.detail}`);

  const threeFailed = await previewReadyRateRule({}, makeFakeAeQuery(previewRows("2", 7, 3)).queryFn);
  assert.equal(threeFailed.firing, true, threeFailed.detail);
  assert.match(threeFailed.detail, /tier 2: 70\.0% ready over the last 6 h \(7\/10, 3 failed,/);

  const timeouts = await previewReadyRateRule({}, makeFakeAeQuery([
    ...previewRows("2", 7, 1),
    { metric: "preview.ready_ms", tier: "2", outcome: "timeout", count: 2 },
  ]).queryFn);
  assert.equal(timeouts.firing, true, `timeouts count as failures: ${timeouts.detail}`);
});

test("previewReadyRateRule: reads a 6 h window (a failure burst 5 h ago still counts, one 7 h ago does not)", async () => {
  const HOUR = 3_600_000;
  const recent = makeFakeAeQuery(previewRows("2", 7, 3).map((r) => ({ ...r, ageMs: 5 * HOUR })));
  const recentResult = await previewReadyRateRule({}, recent.queryFn);
  assert.equal(recentResult.firing, true, recentResult.detail);
  assert.ok(recent.calls.every((sql) => sql.includes("INTERVAL '21600' SECOND")), "6-hour window");

  const stale = makeFakeAeQuery(previewRows("2", 7, 3).map((r) => ({ ...r, ageMs: 7 * HOUR })));
  const staleResult = await previewReadyRateRule({}, stale.queryFn);
  assert.equal(staleResult.firing, false, "7 h ago is outside the window");
});

test("previewReadyRateRule sample floor: abandoned previews never count toward the floor", async () => {
  const result = await previewReadyRateRule({}, makeFakeAeQuery(previewRows("1", 2, 3, 1000)).queryFn);
  assert.equal(result.firing, false, "5 real previews plus 1000 abandoned is still below the floor");
});

test("previewReadyRateRule sample floor: a firing alert resolves once the tier drops below the floor", async () => {
  const writer = fakeInboxWriter();
  const slackCalls = [];
  const deps = { inboxWriter: writer, postSlack: async (t) => slackCalls.push(t), aeSink: fakeAeSink(), commonAttrs: COMMON_ATTRS, nowMs: 1000 };

  const firing = await previewReadyRateRule({}, makeFakeAeQuery(previewRows("1", 5, 5)).queryFn);
  assert.equal(await evaluateAndNotify(firing, deps), "fired");

  const quiet = await previewReadyRateRule({}, makeFakeAeQuery(previewRows("1", 1, 1)).queryFn);
  assert.equal(quiet.firing, false);
  assert.equal(await evaluateAndNotify(quiet, { ...deps, nowMs: 2000 }), "resolved");
  assert.equal(slackCalls.length, 2);
  assert.match(slackCalls[1], /resolved/);
});

function tier2Rows(ready, error, abandoned = 0, tier = "2") {
  return previewRows(tier, ready, error, abandoned);
}

test("tier2LivenessRule: zero ready with at least 5 attempts fires; below 5 attempts, any ready, or Tier-1 only does not", async () => {
  assert.equal(TIER2_LIVENESS_MIN_ATTEMPTS, 5);
  const dead = makeFakeAeQuery(tier2Rows(0, 5));
  const deadResult = await tier2LivenessRule({}, dead.queryFn);
  assert.equal(deadResult.firing, true, deadResult.detail);
  assert.equal(deadResult.rule, "tier2-liveness");
  assert.match(deadResult.detail, /5 attempted/);
  assert.ok(dead.calls.every((sql) => sql.includes("INTERVAL '21600' SECOND")), "6-hour window");
  assert.ok(dead.calls.every((sql) => sql.includes(`${AE_COLUMNS.tier} = '2'`)), "Tier 2 only");

  const quiet = await tier2LivenessRule({}, makeFakeAeQuery(tier2Rows(0, 4)).queryFn);
  assert.equal(quiet.firing, false, `4 attempts is a quiet period: ${quiet.detail}`);

  const oneReady = await tier2LivenessRule({}, makeFakeAeQuery(tier2Rows(1, 20)).queryFn);
  assert.equal(oneReady.firing, false, "a single ready proves the tier is alive");

  const abandonedOnly = await tier2LivenessRule({}, makeFakeAeQuery(tier2Rows(0, 0, 500)).queryFn);
  assert.equal(abandonedOnly.firing, false, "abandoned previews are not attempts");

  const tier1Dead = await tier2LivenessRule({}, makeFakeAeQuery(tier2Rows(0, 50, 0, "1")).queryFn);
  assert.equal(tier1Dead.firing, false, "a dead Tier 1 is not a Tier-2 outage");

  const outOfWindow = await tier2LivenessRule({}, makeFakeAeQuery(tier2Rows(0, 9).map((r) => ({ ...r, ageMs: 7 * 3_600_000 }))).queryFn);
  assert.equal(outOfWindow.firing, false, "failures older than 6 h are outside the window");
});

test("tier2LivenessRule: a firing alert resolves once a preview reaches ready", async () => {
  const writer = fakeInboxWriter();
  const slackCalls = [];
  const deps = { inboxWriter: writer, postSlack: async (t) => slackCalls.push(t), aeSink: fakeAeSink(), commonAttrs: COMMON_ATTRS, nowMs: 1000 };
  const dead = await tier2LivenessRule({}, makeFakeAeQuery(tier2Rows(0, 6)).queryFn);
  assert.equal(await evaluateAndNotify(dead, deps), "fired");
  const alive = await tier2LivenessRule({}, makeFakeAeQuery(tier2Rows(1, 6)).queryFn);
  assert.equal(await evaluateAndNotify(alive, { ...deps, nowMs: 2000 }), "resolved");
});

function readyDurations(n, ms, tier = "2") {
  return Array.from({ length: n }, () => ({ metric: "preview.ready_ms", tier, outcome: "ready", duration_ms: ms }));
}

test("previewSlowRule: Tier-2 ready p95 above 180 s fires with 10 ready previews; at 180 s, below the floor, or other tiers/outcomes do not", async () => {
  assert.equal(PREVIEW_SLOW_MIN_SAMPLES, 10);
  const slow = makeFakeAeQuery([...readyDurations(8, 40_000), ...readyDurations(2, 200_000)]);
  const slowResult = await previewSlowRule({}, slow.queryFn);
  assert.equal(slowResult.firing, true, slowResult.detail);
  assert.equal(slowResult.rule, "preview-slow");
  assert.match(slowResult.detail, /p95 200\.0s over the last 6 h \(threshold 180s/);
  assert.ok(slow.calls.every((sql) => sql.includes("INTERVAL '21600' SECOND")), "6-hour window");
  assert.ok(slow.calls.some((sql) => sql.includes(AE_COLUMNS.duration_ms)), "reads duration_ms");
  assert.ok(slow.calls.every((sql) => sql.includes(`${AE_COLUMNS.outcome} = 'ready'`)), "ready only");

  const atThreshold = await previewSlowRule({}, makeFakeAeQuery([...readyDurations(8, 40_000), ...readyDurations(2, 180_000)]).queryFn);
  assert.equal(atThreshold.firing, false, "exactly 180 s is not above the threshold");

  const belowFloor = await previewSlowRule({}, makeFakeAeQuery(readyDurations(9, 500_000)).queryFn);
  assert.equal(belowFloor.firing, false, `9 ready previews are below the floor: ${belowFloor.detail}`);
  assert.match(belowFloor.detail, /9 ready Tier-2 preview\(s\)/);

  const healthy = await previewSlowRule({}, makeFakeAeQuery(readyDurations(30, 60_000)).queryFn);
  assert.equal(healthy.firing, false);

  const wrongTier = await previewSlowRule({}, makeFakeAeQuery(readyDurations(30, 500_000, "1")).queryFn);
  assert.equal(wrongTier.firing, false, "Tier 1 durations must not feed the Tier-2 p95");

  const errorsExcluded = await previewSlowRule({}, makeFakeAeQuery([
    ...readyDurations(20, 60_000),
    ...Array.from({ length: 10 }, () => ({ metric: "preview.ready_ms", tier: "2", outcome: "timeout", duration_ms: 600_000 })),
  ]).queryFn);
  assert.equal(errorsExcluded.firing, false, "timeouts carry long durations but are not ready times");
});

// PR preview builds (pkg.pr.new refs) and `-next` prereleases both report
// `ht_major = 'next'`. Their traffic is mostly a link-opening bot whose
// requests never reach a container, so it must not page the release rules.
const asNext = (rows) => rows.map((r) => ({ ...r, ht_major: "next" }));

test("preview rules: failures on ht_major 'next' never page, release failures in the same window still do", async () => {
  const nextOnly = makeFakeAeQuery(asNext(tier2Rows(0, 30)));
  const rate = await previewReadyRateRule({}, nextOnly.queryFn);
  assert.equal(rate.firing, false, `0/30 on next builds must not fire: ${rate.detail}`);
  assert.ok(nextOnly.calls.every((sql) => sql.includes(`${AE_COLUMNS.ht_major} NOT IN ('next')`)), "every query excludes next");

  const liveness = await tier2LivenessRule({}, makeFakeAeQuery(asNext(tier2Rows(0, 30))).queryFn);
  assert.equal(liveness.firing, false, `next-only attempts are not a dead tier: ${liveness.detail}`);

  const slow = await previewSlowRule({}, makeFakeAeQuery(asNext(readyDurations(20, 500_000))).queryFn);
  assert.equal(slow.firing, false, `slow next builds do not feed the p95: ${slow.detail}`);

  const mixed = makeFakeAeQuery([...asNext(tier2Rows(0, 30)), ...tier2Rows(7, 3).map((r) => ({ ...r, ht_major: "18" }))]);
  const mixedRate = await previewReadyRateRule({}, mixed.queryFn);
  assert.equal(mixedRate.firing, true, mixedRate.detail);
  assert.match(mixedRate.detail, /tier 2: 70\.0% ready over the last 6 h \(7\/10, 3 failed/);
});

test("sessionStartP95Rule: over 20s fires, under does not; outcome='ready' filter is real, not decorative", async () => {
  const over = makeFakeAeQuery([
    ...Array.from({ length: 19 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 5000 })),
    ...Array.from({ length: 5 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 30_000 })),
  ]);
  const overResult = await sessionStartP95Rule({}, over.queryFn);
  assert.equal(overResult.firing, true, `expected p95 > 20s: ${overResult.detail}`);
  assert.ok(over.calls[0].includes(AE_COLUMNS.duration_ms), "SQL must read the duration_ms column (AE_COLUMNS.duration_ms)");
  assert.ok(
    over.calls[0].includes(`${AE_COLUMNS.outcome} = 'ready'`),
    "SQL must filter to outcome='ready' (controller ruling, fix round Minor 3)",
  );

  const under = makeFakeAeQuery(
    Array.from({ length: 20 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 5000 })),
  );
  const underResult = await sessionStartP95Rule({}, under.queryFn);
  assert.equal(underResult.firing, false);

  // The filter is load-bearing: a huge non-'ready' outcome (a fast refusal
  // that happens to carry a stale/garbage duration) must NOT be allowed to
  // drag the computed p95 up. If the filter were dropped, this fake would
  // include the 999999ms row and firing would flip to true.
  const filtered = makeFakeAeQuery([
    ...Array.from({ length: 20 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 1000 })),
    ...Array.from({ length: 5 }, () => ({ metric: "session.start", outcome: "at_capacity", duration_ms: 999_999 })),
  ]);
  const filteredResult = await sessionStartP95Rule({}, filtered.queryFn);
  assert.equal(filteredResult.firing, false, "the at_capacity row's huge duration must be excluded by the outcome filter");
});

test("sessionStartP95Rule sample floor: 19 ready starts with 5 slow ones do not fire, 20 do", async () => {
  assert.equal(SESSION_START_P95_MIN_SAMPLES, 20);
  const below = await sessionStartP95Rule({}, makeFakeAeQuery([
    ...Array.from({ length: 14 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 5000 })),
    ...Array.from({ length: 5 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 103_900 })),
  ]).queryFn);
  assert.equal(below.firing, false, `below the floor the p95 is not evaluated: ${below.detail}`);
  assert.match(below.detail, /19 ready session\.start/);

  const one = await sessionStartP95Rule({}, makeFakeAeQuery([{ metric: "session.start", outcome: "ready", duration_ms: 103_900 }]).queryFn);
  assert.equal(one.firing, false, "a single slow start");

  const atFloor = await sessionStartP95Rule({}, makeFakeAeQuery([
    ...Array.from({ length: 15 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 5000 })),
    ...Array.from({ length: 5 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 103_900 })),
  ]).queryFn);
  assert.equal(atFloor.firing, true, atFloor.detail);

  const healthy = await sessionStartP95Rule({}, makeFakeAeQuery(Array.from({ length: 40 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 5000 }))).queryFn);
  assert.equal(healthy.firing, false);
});

test("sessionStartP95Rule: a few slow starts in a quiet hour do not fire, however slow they are", async () => {
  const hour = (fast, slow) => makeFakeAeQuery([
    ...Array.from({ length: fast }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 5000 })),
    ...Array.from({ length: slow }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 103_900 })),
  ]).queryFn;
  for (const [fast, slow] of [[18, 2], [16, 4]]) {
    const result = await sessionStartP95Rule({}, hour(fast, slow));
    assert.equal(result.firing, false, result.detail);
    assert.match(result.detail, new RegExp(`${slow} start\\(s\\) above 20s`));
  }
  const enough = await sessionStartP95Rule({}, hour(15, 5));
  assert.equal(enough.firing, true, enough.detail);
  const diluted = await sessionStartP95Rule({}, hour(200, 5));
  assert.equal(diluted.firing, false, "5 slow of 205 is a healthy p95");
});

test("sessionStartP95Rule sample floor: non-ready starts do not count toward the floor", async () => {
  const rows = [
    ...Array.from({ length: 5 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 103_900 })),
    ...Array.from({ length: 50 }, () => ({ metric: "session.start", outcome: "at_capacity", duration_ms: 50 })),
  ];
  const result = await sessionStartP95Rule({}, makeFakeAeQuery(rows).queryFn);
  assert.equal(result.firing, false);
});

test("sessionStartP95Rule sample floor: a firing alert resolves once ready starts drop below the floor", async () => {
  const writer = fakeInboxWriter();
  const slackCalls = [];
  const deps = { inboxWriter: writer, postSlack: async (t) => slackCalls.push(t), aeSink: fakeAeSink(), commonAttrs: COMMON_ATTRS, nowMs: 1000 };

  const firing = await sessionStartP95Rule({}, makeFakeAeQuery([
    ...Array.from({ length: 15 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 5000 })),
    ...Array.from({ length: 5 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 103_900 })),
  ]).queryFn);
  assert.equal(await evaluateAndNotify(firing, deps), "fired");

  const quiet = await sessionStartP95Rule({}, makeFakeAeQuery([
    ...Array.from({ length: 1 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 5000 })),
    ...Array.from({ length: 1 }, () => ({ metric: "session.start", outcome: "ready", duration_ms: 103_900 })),
  ]).queryFn);
  assert.equal(await evaluateAndNotify(quiet, { ...deps, nowMs: 2000 }), "resolved");
  assert.match(slackCalls[1], /resolved/);
});

test("embedErrorRateRule: a demo over 20% error rate with at least 50 views in 7 days fires; under threshold and the views floor do not", async () => {
  const over = makeFakeAeQuery([
    { metric: "error.uncaught", surface: "embed", demo_id: "r-react", count: 30 },
    { metric: "serve.embed", outcome: "2xx", demo_id: "r-react", count: 100 },
  ]);
  const overResult = await embedErrorRateRule({}, over.queryFn);
  assert.equal(overResult.firing, true);
  assert.match(overResult.detail, /r-react/);
  assert.ok(over.calls.some((s) => s.includes(AE_COLUMNS.demo_id)), "SQL must group by demo_id (AE_COLUMNS.demo_id)");
  assert.ok(over.calls.some((s) => s.includes(AE_COLUMNS.surface)), "SQL must filter surface='embed' (AE_COLUMNS.surface)");

  const under = makeFakeAeQuery([
    // Under threshold: 5% error rate on a demo with plenty of views.
    { metric: "error.uncaught", surface: "embed", demo_id: "r-vue", count: 5 },
    { metric: "serve.embed", outcome: "2xx", demo_id: "r-vue", count: 100 },
    // Views floor: 100% error rate but only 49 views (< 50) — excluded.
    { metric: "error.uncaught", surface: "embed", demo_id: "r-tiny", count: 49 },
    { metric: "serve.embed", outcome: "2xx", demo_id: "r-tiny", count: 49 },
  ]);
  const underResult = await embedErrorRateRule({}, under.queryFn);
  assert.equal(underResult.firing, false, underResult.detail);
});

test("embedErrorRateRule: reads a 7-day window, and a demo at exactly 50 views is evaluated", async () => {
  assert.equal(EMBED_ERROR_MIN_VIEWS, 50);
  const DAY = 24 * 3_600_000;
  const week = makeFakeAeQuery([
    { metric: "error.uncaught", surface: "embed", demo_id: "r-slow", count: 20, ageMs: 5 * DAY },
    { metric: "serve.embed", outcome: "2xx", demo_id: "r-slow", count: 60, ageMs: 5 * DAY },
  ]);
  const weekResult = await embedErrorRateRule({}, week.queryFn);
  assert.equal(weekResult.firing, true, `views 5 days ago fall inside the window: ${weekResult.detail}`);
  assert.match(weekResult.detail, /r-slow: 33\.3% \(20\/60 views\)/);
  assert.ok(week.calls.every((sql) => sql.includes("INTERVAL '604800' SECOND")), "7-day window");

  const stale = makeFakeAeQuery([
    { metric: "error.uncaught", surface: "embed", demo_id: "r-old", count: 20, ageMs: 8 * DAY },
    { metric: "serve.embed", outcome: "2xx", demo_id: "r-old", count: 60, ageMs: 8 * DAY },
  ]);
  assert.equal((await embedErrorRateRule({}, stale.queryFn)).firing, false, "8 days ago is outside the window");

  const atFloor = makeFakeAeQuery([
    { metric: "error.uncaught", surface: "embed", demo_id: "r-edge", count: 11 },
    { metric: "serve.embed", outcome: "2xx", demo_id: "r-edge", count: 50 },
  ]);
  assert.equal((await embedErrorRateRule({}, atFloor.queryFn)).firing, true, "11/50 = 22% at the 50-view floor");
});

test("compileErrorDoublingRule: today >= 2x yesterday (floor met) fires; under the doubling ratio and under the floor do not", async () => {
  const TODAY_AGE_MS = 60_000; // within the last 24h
  const YESTERDAY_AGE_MS = 90_000_000; // ~25h ago, within the 24-48h-ago window

  const over = makeFakeAeQuery([
    { metric: "sandpack.compile_error", ht_major: "18", count: 40, ageMs: TODAY_AGE_MS },
    { metric: "sandpack.compile_error", ht_major: "18", count: 15, ageMs: YESTERDAY_AGE_MS },
  ]);
  const overResult = await compileErrorDoublingRule({}, over.queryFn);
  assert.equal(overResult.firing, true, overResult.detail);
  assert.match(overResult.detail, /ht_major 18/);
  assert.ok(over.calls.some((s) => s.includes(AE_COLUMNS.ht_major)), "SQL must group by ht_major (AE_COLUMNS.ht_major)");

  const under = makeFakeAeQuery([
    // Under the doubling ratio: 30 today vs 20 yesterday (< 2x).
    { metric: "sandpack.compile_error", ht_major: "19", count: 30, ageMs: TODAY_AGE_MS },
    { metric: "sandpack.compile_error", ht_major: "19", count: 20, ageMs: YESTERDAY_AGE_MS },
    // Under the floor: 19 today (< 20) even against 0 yesterday — never "doubling".
    { metric: "sandpack.compile_error", ht_major: "20", count: 19, ageMs: TODAY_AGE_MS },
  ]);
  const underResult = await compileErrorDoublingRule({}, under.queryFn);
  assert.equal(underResult.firing, false, underResult.detail);
});

test("compileErrorDoublingRule floor: 6 today vs 0 yesterday does not fire, 20 vs 0 does", async () => {
  assert.equal(COMPILE_ERROR_DOUBLING_FLOOR, 20);
  const small = await compileErrorDoublingRule({}, makeFakeAeQuery([
    { metric: "sandpack.compile_error", ht_major: "18", count: 6, ageMs: 60_000 },
  ]).queryFn);
  assert.equal(small.firing, false, small.detail);

  const atFloor = await compileErrorDoublingRule({}, makeFakeAeQuery([
    { metric: "sandpack.compile_error", ht_major: "18", count: 20, ageMs: 60_000 },
  ]).queryFn);
  assert.equal(atFloor.firing, true, atFloor.detail);
});

test("snapshotBuildFailedRateRule: a framework-wide build break fires; one author's failing saves do not", async () => {
  const systemic = makeFakeAeQuery([
    ...Array.from({ length: 6 }, (_, i) => ({ metric: "snapshot.build", framework: "next.js", outcome: "failed", demo_id: `d-${i}`, count: 2 })),
    { metric: "snapshot.build", framework: "next.js", outcome: "ok", count: 1 },
    { metric: "snapshot.build", framework: "react", outcome: "ok", count: 40 },
  ]);
  const fired = await snapshotBuildFailedRateRule({}, systemic.queryFn);
  assert.equal(fired.firing, true, fired.detail);
  assert.match(fired.detail, /next\.js: 92% failed \(12\/13, 6 demos\)/);
  assert.doesNotMatch(fired.detail, /react/);
  assert.ok(systemic.calls.some((sql) => sql.includes(`${AE_COLUMNS.outcome} = 'failed'`)), "SQL must filter outcome='failed'");
  assert.ok(systemic.calls.every((sql) => sql.includes("INTERVAL '1800' SECOND")), "30-minute window");

  const quiet = makeFakeAeQuery([
    // One author retrying a broken Save, the only javascript builds in the window.
    { metric: "snapshot.build", framework: "javascript", outcome: "failed", count: 6 },
    // A busy framework with ordinary user failures: over the floor, under the ratio.
    { metric: "snapshot.build", framework: "react", outcome: "failed", count: 15 },
    { metric: "snapshot.build", framework: "react", outcome: "ok", count: 85 },
    // A break older than the window.
    { metric: "snapshot.build", framework: "vue", outcome: "failed", count: 20, ageMs: 31 * 60 * 1000 },
  ]);
  const silent = await snapshotBuildFailedRateRule({}, quiet.queryFn);
  assert.equal(silent.firing, false, silent.detail);
});

test("snapshotBuildFailedRateRule: one author retrying one broken demo does not fire, failures across several demos do (DEV-3143)", async () => {
  const oneAuthor = makeFakeAeQuery([
    { metric: "snapshot.build", framework: "react", outcome: "failed", demo_id: "d-one", count: 15 },
  ]);
  const silent = await snapshotBuildFailedRateRule({}, oneAuthor.queryFn);
  assert.equal(silent.firing, false, silent.detail);

  const twoAuthors = makeFakeAeQuery([
    { metric: "snapshot.build", framework: "react", outcome: "failed", demo_id: "d-one", count: 8 },
    { metric: "snapshot.build", framework: "react", outcome: "failed", demo_id: "d-two", count: 8 },
  ]);
  assert.equal((await snapshotBuildFailedRateRule({}, twoAuthors.queryFn)).firing, false, "two demos is still an author or two");

  const several = makeFakeAeQuery([
    { metric: "snapshot.build", framework: "react", outcome: "failed", demo_id: "d-one", count: 4 },
    { metric: "snapshot.build", framework: "react", outcome: "failed", demo_id: "d-two", count: 4 },
    { metric: "snapshot.build", framework: "react", outcome: "failed", demo_id: "d-three", count: 4 },
  ]);
  const fired = await snapshotBuildFailedRateRule({}, several.queryFn);
  assert.equal(fired.firing, true, fired.detail);
  assert.match(fired.detail, /react: 100% failed \(12\/12, 3 demos\)/);
  assert.ok(several.calls.some((sql) => sql.includes(AE_COLUMNS.demo_id)), "SQL must group failures by the demo_id column");
});

test("snapshotBuildFailedRateRule fires once and resolves once through the notify machinery", async () => {
  const writer = fakeInboxWriter();
  const sink = fakeAeSink();
  const slackCalls = [];
  const deps = (nowMs) => ({ inboxWriter: writer, postSlack: async (t) => slackCalls.push(t), aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs });
  const broken = makeFakeAeQuery(
    Array.from({ length: 5 }, (_, i) => ({ metric: "snapshot.build", framework: "next.js", outcome: "failed", demo_id: `d-${i}`, count: 2 })),
  );
  const healthy = makeFakeAeQuery([{ metric: "snapshot.build", framework: "next.js", outcome: "ok", count: 10 }]);

  assert.equal(await evaluateAndNotify(await snapshotBuildFailedRateRule({}, broken.queryFn), deps(1000)), "fired");
  assert.equal(await evaluateAndNotify(await snapshotBuildFailedRateRule({}, broken.queryFn), deps(2000)), undefined);
  assert.equal(await evaluateAndNotify(await snapshotBuildFailedRateRule({}, healthy.queryFn), deps(3000)), "resolved");
  assert.equal(slackCalls.length, 2);
  assert.match(slackCalls[0], /snapshot-build-failed-rate/);
  assert.match(slackCalls[0], /next\.js: 100% failed \(10\/10, 5 demos\)/);
  assert.match(slackCalls[1], /snapshot-build-failed-rate.*resolved|resolved.*snapshot-build-failed-rate/);
});

test("litellmErrorRateRule: chat.answer + theme.ai combined over 5% fires; under does not", async () => {
  const over = makeFakeAeQuery([
    { metric: "chat.answer", outcome: "answered", count: 46 },
    { metric: "chat.answer", outcome: "error", count: 4 },
    { metric: "theme.ai", outcome: "answered", count: 48 },
    { metric: "theme.ai", outcome: "error", count: 2 },
  ]);
  const overResult = await litellmErrorRateRule({}, over.queryFn);
  assert.equal(overResult.firing, true, overResult.detail); // 6/100 = 6%

  const under = makeFakeAeQuery([
    { metric: "chat.answer", outcome: "answered", count: 99 },
    { metric: "chat.answer", outcome: "error", count: 1 },
    { metric: "theme.ai", outcome: "answered", count: 99 },
    { metric: "theme.ai", outcome: "error", count: 1 },
  ]);
  const underResult = await litellmErrorRateRule({}, under.queryFn);
  assert.equal(underResult.firing, false, underResult.detail); // 2/200 = 1%
});

function gatewayRows(chatOk, chatErr, extra = []) {
  return [
    { metric: "chat.answer", outcome: "answered", count: chatOk },
    { metric: "chat.answer", outcome: "error", count: chatErr },
    ...extra,
  ];
}

test("litellmErrorRateRule sample floor: below 20 calls even 100% errors does not fire, at 20 it fires above 5%", async () => {
  assert.equal(LITELLM_MIN_CALLS, 20);
  const single = await litellmErrorRateRule({}, makeFakeAeQuery(gatewayRows(0, 1)).queryFn);
  assert.equal(single.firing, false);
  assert.match(single.detail, /only 1 call\(s\), below the 20 needed/);

  const oneInNineteen = await litellmErrorRateRule({}, makeFakeAeQuery(gatewayRows(18, 1)).queryFn);
  assert.equal(oneInNineteen.firing, false, "1/19 is 5.26% but below the floor");

  const oneAtFloor = await litellmErrorRateRule({}, makeFakeAeQuery(gatewayRows(19, 1)).queryFn);
  assert.equal(oneAtFloor.firing, false, "1/20 is exactly 5%: a single error never fires at the floor");

  const atFloor = await litellmErrorRateRule({}, makeFakeAeQuery(gatewayRows(18, 2)).queryFn);
  assert.equal(atFloor.firing, true, atFloor.detail);
  assert.match(atFloor.detail, /^10\.00% gateway errors over the last hour \(2\/20,/);

  const healthy = await litellmErrorRateRule({}, makeFakeAeQuery(gatewayRows(100, 0)).queryFn);
  assert.equal(healthy.firing, false);
});

test("litellmErrorRateRule sample floor: denied requests do not count toward the floor", async () => {
  const rows = gatewayRows(0, 2, [{ metric: "chat.answer", outcome: "denied", count: 500 }]);
  const result = await litellmErrorRateRule({}, makeFakeAeQuery(rows).queryFn);
  assert.equal(result.firing, false, "2 real calls plus 500 denied is still below the floor");
});

test("litellmErrorRateRule sample floor: a firing alert resolves once calls drop below the floor", async () => {
  const writer = fakeInboxWriter();
  const slackCalls = [];
  const deps = { inboxWriter: writer, postSlack: async (t) => slackCalls.push(t), aeSink: fakeAeSink(), commonAttrs: COMMON_ATTRS, nowMs: 1000 };
  const firing = await litellmErrorRateRule({}, makeFakeAeQuery(gatewayRows(18, 2)).queryFn);
  assert.equal(await evaluateAndNotify(firing, deps), "fired");
  const quiet = await litellmErrorRateRule({}, makeFakeAeQuery(gatewayRows(0, 1)).queryFn);
  assert.equal(await evaluateAndNotify(quiet, { ...deps, nowMs: 2000 }), "resolved");
  assert.match(slackCalls[1], /resolved/);
});

// `denied` (a rate-limit/budget refusal at `index.ts`'s own gate — never
// reaches the LiteLLM gateway) must be excluded from the denominator.
// Including it only ever drags the computed error% down, which can mask a
// real gateway outage behind a burst of unrelated denials.
test("litellmErrorRateRule: a burst of denied requests must not mask a real gateway error rate (minor triage item 10)", async () => {
  // Real gateway traffic: 94 answered + 6 error = 6% error rate — over the
  // 5% threshold. 900 denied requests alongside it, if counted in the
  // denominator, would compute 6/1000 = 0.6% and hide the outage entirely.
  const masked = makeFakeAeQuery([
    { metric: "chat.answer", outcome: "answered", count: 94 },
    { metric: "chat.answer", outcome: "error", count: 6 },
    { metric: "chat.answer", outcome: "denied", count: 900 },
  ]);
  const result = await litellmErrorRateRule({}, masked.queryFn);
  assert.equal(result.firing, true, `a denied burst must not mask a real gateway outage: ${result.detail}`);
  assert.match(result.detail, /6\.00% gateway errors .*\(6\/100,/, "denied must not appear in the reported denominator");
});

test("litellmErrorRateRule: a healthy gateway alongside a denied burst still does not fire", async () => {
  const fake = makeFakeAeQuery([
    { metric: "chat.answer", outcome: "answered", count: 199 },
    { metric: "chat.answer", outcome: "error", count: 1 },
    { metric: "chat.answer", outcome: "denied", count: 500 },
  ]);
  const result = await litellmErrorRateRule({}, fake.queryFn);
  assert.equal(result.firing, false, result.detail);
});

// ---- alert-eval-error, surfaced from inside runAlerts ---------------------

test("alertEvalErrorRule: fires with every failing rule id named, resolves on a clean errors map", () => {
  const clean = alertEvalErrorRule({});
  assert.equal(clean.firing, false);

  const broken = alertEvalErrorRule({ "at-capacity-rate": "boom", "api-5xx-rate": "kaboom" });
  assert.equal(broken.firing, true);
  assert.match(broken.detail, /at-capacity-rate/);
  assert.match(broken.detail, /api-5xx-rate/);
});

test("alertEvalErrorRule's RuleResult holds under the same fire-once/resolve-once machinery as every other rule", async () => {
  const writer = fakeInboxWriter();
  const sink = fakeAeSink();
  const slackCalls = [];
  const postSlack = async (text) => slackCalls.push(text);

  const fired = await evaluateAndNotify(
    alertEvalErrorRule({ "some-rule": "network error" }),
    { inboxWriter: writer, postSlack, aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs: 1000 },
  );
  assert.equal(fired, "fired");
  assert.equal(slackCalls.length, 1);
  assert.match(slackCalls[0], /alert-eval-error/);
  assert.match(slackCalls[0], /some-rule/);

  // Still failing on the next tick -> silent (fire-once).
  const stillFiring = await evaluateAndNotify(
    alertEvalErrorRule({ "some-rule": "network error" }),
    { inboxWriter: writer, postSlack, aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs: 2000 },
  );
  assert.equal(stillFiring, undefined);
  assert.equal(slackCalls.length, 1);

  const resolved = await evaluateAndNotify(
    alertEvalErrorRule({}),
    { inboxWriter: writer, postSlack, aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs: 3000 },
  );
  assert.equal(resolved, "resolved");
  assert.equal(slackCalls.length, 2);
  assert.match(slackCalls[1], /resolved/);
});

test("runAlerts: a real query failure (unreachable local ClickHouse) is surfaced as errors AND fires alert-eval-error", async () => {
  const { env } = makeEnv(InboxWriter, {
    env: {
      O11Y_ENV: "local",
      // Port 1 on loopback refuses immediately — no real network hit, no
      // flakiness, and every AE-query rule's `runAeQuery` call fails fast.
      RUNNER_EVENTS_CLICKHOUSE_URL: "http://127.0.0.1:1",
    },
  });

  const first = await runAlerts(env);
  assert.ok(Object.keys(first.errors).length > 0, "expected at least one rule to fail against an unreachable endpoint");
  assert.ok(
    ["at-capacity-rate", "api-5xx-rate", "session-start-p95"].some((id) => id in first.errors),
    `expected known AE-query rule ids as error keys, got: ${Object.keys(first.errors).join(", ")}`,
  );
  assert.equal(first.transitions["alert-eval-error"], "fired");

  // Same broken config, second tick: errors persist, but the alert must NOT
  // notify a second time (fire-once, held by runAlerts calling the same
  // evaluateAndNotify every other rule uses).
  const second = await runAlerts(env);
  assert.ok(Object.keys(second.errors).length > 0);
  assert.equal(second.transitions["alert-eval-error"], undefined, "must stay silent while still failing");
});

// The fire-once Slack line already names the failing rule id(s)
// (`alertEvalErrorRule`'s own `detail`), but that line is the only place
// it ever went: no `SLACK_WEBHOOK_URL` locally means `slackPoster` is a
// silent no-op (`notify.ts`), so nothing recorded which rule failed once
// that post went nowhere. `runAlerts` must persist the failing rule id(s)
// to `InboxWriter.alertMeta` independent of Slack, and must not erase that
// record on resolve.
test("runAlerts: the failing rule id(s) survive in InboxWriter.alertMeta even with no Slack webhook, and are not erased on resolve", async () => {
  const { env, inboxWriterInstance } = makeEnv(InboxWriter, {
    env: {
      O11Y_ENV: "local", // no SLACK_WEBHOOK_URL at all — the Slack poster is a silent no-op
      API: { fetch: async () => new Response(null, { status: 204 }), o11ySpend: async () => ({ spendUsd: 0, capUsd: 100 }) },
    },
  });
  assert.equal(env.SLACK_WEBHOOK_URL, undefined, "this test only proves something with the Slack poster silenced");

  // Deterministic AE-query outage/recovery, the same `globalThis.fetch`-stub
  // pattern the new-fingerprint test above uses — no real ClickHouse needed.
  const realFetch = globalThis.fetch;
  let healthy = false;
  globalThis.fetch = async () => {
    if (!healthy) throw new Error("simulated Analytics Engine SQL API outage");
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };

  try {
    const firing = await runAlerts(env);
    assert.equal(firing.transitions["alert-eval-error"], "fired");
    const failingIds = Object.keys(firing.errors);
    assert.ok(failingIds.length > 0, "expected at least one AE-query rule to fail against the simulated outage");

    const persistedRaw = await inboxWriterInstance.getAlertMeta(ALERT_EVAL_ERROR_DETAIL_KEY);
    assert.ok(persistedRaw, "the failing rule id(s) must be persisted even though Slack never received anything");
    const persisted = JSON.parse(persistedRaw);
    assert.deepEqual(persisted.failingRules.sort(), failingIds.sort());
    for (const id of failingIds) assert.match(persisted.detail, new RegExp(id));

    // Recover — the persisted detail must survive (a "what was it last
    // time" trail), not be wiped just because the alert cleared.
    healthy = true;
    const resolved = await runAlerts(env);
    assert.equal(resolved.transitions["alert-eval-error"], "resolved");
    const stillPersistedRaw = await inboxWriterInstance.getAlertMeta(ALERT_EVAL_ERROR_DETAIL_KEY);
    assert.equal(stillPersistedRaw, persistedRaw, "resolving must not erase the last-known failing detail");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// `drainsPaused` must be set from every tick's current `firing` value
// (level-triggered), not only on a `fired`/`resolved` transition. If the
// one `setDrainsPaused` RPC on the transition tick failed, the alert's own
// `alert:<rule>` state had already recorded "firing" (that write happens
// inside `evaluateAndNotify`, before `setDrainsPaused` is even called), so
// an edge-triggered write would leave no later tick a fresh transition to
// retry from while the cap stays breached.
test("runAlerts: a failed setDrainsPaused RPC on the firing tick recovers on the very next tick (level-triggered, not edge-triggered)", async () => {
  const overCap = { spendUsd: 100, capUsd: 10 };
  const { env, inboxWriterInstance } = makeEnv(InboxWriter, {
    env: {
      API: { fetch: async () => new Response(null, { status: 204 }), o11ySpend: async () => overCap },
    },
  });

  // Tick 1: the cap rule fires, but the DO's own setDrainsPaused RPC fails
  // (simulating a transient DO/RPC error) — the SAME failure mode a real
  // dropped connection or DO eviction would produce.
  const realSetDrainsPaused = inboxWriterInstance.setDrainsPaused.bind(inboxWriterInstance);
  inboxWriterInstance.setDrainsPaused = async () => {
    throw new Error("simulated DO RPC failure");
  };
  const first = await runAlerts(env);
  assert.equal(first.transitions["o11y-spend-cap"], "fired", "the alert itself must still fire");
  assert.ok("o11y-spend-cap" in first.errors, "the failed RPC must surface as an error, not be swallowed silently");
  assert.equal(await inboxWriterInstance.drainsPaused(), false, "drainsPaused must still read false — the RPC never landed");

  // Tick 2: the RPC works again, the cap is STILL breached (no new
  // transition — the alert state already recorded "firing" on tick 1).
  inboxWriterInstance.setDrainsPaused = realSetDrainsPaused;
  const second = await runAlerts(env);
  assert.equal(second.transitions["o11y-spend-cap"], undefined, "fire-once: no new transition on tick 2, still firing");
  assert.equal(await inboxWriterInstance.drainsPaused(), true, "level-triggered: tick 2 must re-derive and re-apply paused=true from firing, with no transition needed");
});

// `notify.ts#notifyFingerprintEvent`'s own doc comment says new-fingerprint
// is notify-only, not fire/resolve — this drives the real composition
// inside `runAlerts` (not just `newFingerprintRule` in isolation, already
// covered above) to prove that composition holds: one Slack line when a
// genuinely new fingerprint arrives, then silence on the next clean tick —
// no repeat post, no spurious "resolved" line, and no
// `alert:new-fingerprint` state ever written at all (unlike every
// fire/resolve rule, which does write `alert:<rule>` state).
test("runAlerts: a new fingerprint makes NO Slack call and becomes exactly one o11y.new_fingerprint point; a clean tick 2 writes nothing and no alert state", async () => {
  const { env, ae } = makeEnv(InboxWriter, {
    env: {
      SLACK_WEBHOOK_URL: "https://hooks.example.test/webhook",
      // Well under cap, so o11yCapRule stays clean and quiet.
      API: { fetch: async () => new Response(null, { status: 204 }), o11ySpend: async () => ({ spendUsd: 0, capUsd: 100 }) },
    },
  });
  const writer = env.INBOX_WRITER.jurisdiction("eu").get();

  // `runAlerts` reads Date.now() internally, so the seeded first-seen time is relative to real time:
  // inside the rule's one-hour no-cursor lookback and outside CURSOR_GRACE_MS.
  await writer.ingest("worker", Date.now() - 500_000, [{ hash: "h1", fingerprint: "self-resolve-fp" }]);

  const posted = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const href = typeof url === "string" ? url : url.toString();
    if (href.includes("hooks.example.test")) {
      posted.push(JSON.parse(init.body).text);
      return new Response(null, { status: 200 });
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };
  const fingerprintPoints = () => ae.points.filter((p) => p.indexes[0] === "o11y.new_fingerprint");
  const fingerprintSlot = Number(AE_COLUMNS.fingerprint.replace("blob", "")) - 1;
  try {
    const first = await runAlerts(env);
    const firstResult = first.results.find((r) => r.rule === "new-fingerprint");
    assert.equal(firstResult.firing, true, "the rule still detects the fingerprint");
    assert.match(firstResult.detail, /self-resolve-fp/);
    assert.deepEqual(posted, [], "no Slack message may mention a fingerprint");
    assert.equal(fingerprintPoints().length, 1, "exactly one chart point for the one new fingerprint");
    assert.equal(fingerprintPoints()[0].blobs[fingerprintSlot], "self-resolve-fp");
    assert.equal(first.transitions["new-fingerprint"], undefined);

    const second = await runAlerts(env);
    assert.equal(second.results.find((r) => r.rule === "new-fingerprint").firing, false);
    assert.deepEqual(posted, [], "tick 2 still posts nothing");
    assert.equal(fingerprintPoints().length, 1, "tick 2 must not chart the same fingerprint again");
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.equal(await writer.alertState("new-fingerprint"), undefined, "new-fingerprint must never write alert:<rule> state");
});

// embed:2ac0e4fe7b87628d, first seen 06:42:33, was announced at 06:43:33
// and again at 06:57:29, the tick where o11y-spend-cap threw "Network
// connection lost." The cause is the cursor grace lag, not the failing
// rule: the first tick is inside the 120s grace window, so the cursor
// stays put and the next tick reads the fingerprint again. This replays
// that timeline through the real runAlerts and InboxWriter, with Date.now
// pinned per tick because runAlerts reads it internally.
test("runAlerts: a fingerprint charted on a tick where o11y-spend-cap throws is not charted again on the next tick", async () => {
  let spendThrows = true;
  const { env, ae } = makeEnv(InboxWriter, {
    env: {
      SLACK_WEBHOOK_URL: "https://hooks.example.test/webhook",
      API: {
        fetch: async () => new Response(null, { status: 204 }),
        o11ySpend: async () => {
          if (spendThrows) throw new Error("Network connection lost.");
          return { spendUsd: 0, capUsd: 100 };
        },
      },
    },
  });
  const writer = env.INBOX_WRITER.jurisdiction("eu").get();

  const firstSeenMs = Date.now();
  await writer.ingest("browser", firstSeenMs, [{ hash: "f35-h1", fingerprint: "embed:2ac0e4fe7b87628d" }]);

  const posted = [];
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let fakeNow = firstSeenMs + 60_000; // 06:43:33, one minute after first seen
  Date.now = () => fakeNow;
  globalThis.fetch = async (url, init) => {
    const href = typeof url === "string" ? url : url.toString();
    if (href.includes("hooks.example.test")) {
      posted.push(JSON.parse(init.body).text);
      return new Response(null, { status: 200 });
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };
  const fingerprintSlot = Number(AE_COLUMNS.fingerprint.replace("blob", "")) - 1;
  const announcements = () =>
    ae.points.filter((p) => p.indexes[0] === "o11y.new_fingerprint" && p.blobs[fingerprintSlot] === "embed:2ac0e4fe7b87628d");
  try {
    const tick1 = await runAlerts(env);
    assert.match(tick1.errors["o11y-spend-cap"] ?? "", /Network connection lost/, "precondition: spend-cap fails on tick 1");
    assert.equal(announcements().length, 1, "tick 1 charts the new fingerprint");
    assert.deepEqual(posted.filter((t) => /fingerprint|2ac0e4fe7b87628d/.test(t)), [], "and never posts it to Slack");

    // 06:57:29: spend-cap still failing on this tick.
    fakeNow = firstSeenMs + 14 * 60_000 + 56_000;
    const tick2 = await runAlerts(env);
    assert.match(tick2.errors["o11y-spend-cap"] ?? "", /Network connection lost/);
    assert.equal(announcements().length, 1, "tick 2 must not announce the same fingerprint again");

    spendThrows = false;
    fakeNow += 27_000; // 06:57:56
    await runAlerts(env);
    assert.equal(announcements().length, 1, "exactly one announcement over all three ticks");
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
  }
});


// ---- global admission cap (DEV-3095) ---------------------------------------------

const ADMISSION_WINDOW_MS = 10 * 60 * 1000;
// A window-aligned "now" a fixed distance past the epoch of REALISTIC_NOW_MS.
const FLOOD_WINDOW_MS = Math.floor(REALISTIC_NOW_MS / ADMISSION_WINDOW_MS) * ADMISSION_WINDOW_MS;

async function floodWindow(writer, arrivalMs, requests, tag) {
  for (let r = 0; r < requests; r++) {
    const items = Array.from({ length: 200 }, (_, i) => ({ hash: `${tag}-h-${r}-${i}`, fingerprint: `${tag}-fp-${r}-${i}` }));
    await writer.ingest("worker", arrivalMs + r, items);
  }
}

test("admissionOverflowRule: quiet with no overflow", async () => {
  const { env } = makeEnv(InboxWriter);
  const writer = env.INBOX_WRITER.jurisdiction("eu").get();
  const result = await admissionOverflowRule(writer, FLOOD_WINDOW_MS);
  assert.equal(result.firing, false);
});

test("admissionOverflowRule: fires once on a flood, stays quiet on the next firing tick, resolves once after a quiet window", async () => {
  const { env } = makeEnv(InboxWriter);
  const writer = env.INBOX_WRITER.jurisdiction("eu").get();
  const sink = fakeAeSink();
  const slackCalls = [];
  const deps = (nowMs) => ({ inboxWriter: writer, postSlack: async (t) => slackCalls.push(t), aeSink: sink, commonAttrs: COMMON_ATTRS, nowMs });

  await floodWindow(writer, FLOOD_WINDOW_MS + 1000, 3, "flood");

  const tick1 = FLOOD_WINDOW_MS + 5 * 60 * 1000;
  const first = await admissionOverflowRule(writer, tick1);
  assert.equal(first.firing, true);
  assert.match(first.detail, /400 new fingerprint\(s\)/);
  assert.equal(await evaluateAndNotify(first, deps(tick1)), "fired");

  const tick2 = tick1 + ADMISSION_WINDOW_MS; // the flood window is still inside the lookback
  const second = await admissionOverflowRule(writer, tick2);
  assert.equal(second.firing, true);
  assert.equal(await evaluateAndNotify(second, deps(tick2)), undefined, "no second Slack line while still firing");

  const tick3 = tick1 + 3 * ADMISSION_WINDOW_MS;
  const third = await admissionOverflowRule(writer, tick3);
  assert.equal(third.firing, false);
  assert.equal(await evaluateAndNotify(third, deps(tick3)), "resolved");

  assert.equal(slackCalls.length, 2, "exactly one fired and one resolved line");
  assert.ok(sink._points.length >= 2, "and the o11y.alert points the Grafana panel reads");
});

test("flood + newFingerprintRule: a real fingerprint seen before the flood and one after it are both reported, and one tick reads a bounded page", async () => {
  const doStorage = makeDurableObjectStorage();
  const { env } = makeEnv(InboxWriter, { doStorage });
  const writer = env.INBOX_WRITER.jurisdiction("eu").get();

  await writer.ingest("worker", FLOOD_WINDOW_MS + 500, [{ hash: "rb", fingerprint: "real-before-flood" }]);
  await floodWindow(writer, FLOOD_WINDOW_MS + 1000, 30, "flood");
  await writer.ingest("worker", FLOOD_WINDOW_MS + ADMISSION_WINDOW_MS + 1000, [{ hash: "ra", fingerprint: "real-after-flood" }]);

  assert.equal((await doStorage.list({ prefix: "fp:" })).size, 201, "storage holds one window's budget plus the real one after");

  const reported = [];
  let lastDetail = null;
  for (let tick = 0; tick < 4; tick++) {
    const nowMs = FLOOD_WINDOW_MS + 2 * ADMISSION_WINDOW_MS + 5 * 60 * 1000 + tick * ADMISSION_WINDOW_MS;
    const result = await newFingerprintRule(writer, nowMs);
    reported.push(...result.fresh);
    lastDetail = result.detail;
  }
  assert.ok(reported.includes("real-before-flood"));
  assert.ok(reported.includes("real-after-flood"));
  assert.equal(reported.length, 201, "each admitted fingerprint is reported exactly once");
  assert.match(lastDetail, /no new fingerprints/);
});
