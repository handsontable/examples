// Shared in-memory bindings for route-level worker specs — extracted from
// pipeline/mcp-routes.test.mjs when demo-routes-version.test.mjs (DEV-2565)
// needed the same fakes for the browser routes. Imports nothing from the
// worker's source tree, so a spec may load it before `module.register()`
// installs the .js→.ts hooks; `node --test` runs each spec file in its own
// process, so state never crosses files.
//
// The fakes cover exactly what the share routes touch: D1 (with a recorded
// write log and a live `demos` map), KV, and R2 (with recorded {key, value}
// puts — the value is the only observable of the server-side version pin, via
// the `demos/<id>/__source.json` snapshot). The build_cache read always hits,
// steering createDemo()/updateDemo() through their cached-artifact branch so
// no route under test ever asks for a container.
//
// D1 also models `api_tokens` (DEV-2583), including the two conditional UPDATEs
// the token store relies on — the idempotent revoke and the hour-coarsened
// `last_used_at`. Those conditions are the behaviour under test, so a fake that
// applied every UPDATE unconditionally would hand back a false pass.

import assert from "node:assert/strict";

/**
 * Rebuild the row a `INSERT OR REPLACE INTO demos (...) VALUES (...)` wrote:
 * zip the column list with the placeholders, `?` consuming a bind and a bare
 * literal (the hardcoded `revoked` 0) standing as itself.
 */
export function parseDemosInsert(sql, binds) {
  const m = /INSERT OR REPLACE INTO demos\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/s.exec(sql);
  if (!m) return null;
  const cols = m[1].split(",").map((s) => s.trim());
  const placeholders = m[2].split(",").map((s) => s.trim());
  let next = 0;
  const row = {};
  cols.forEach((col, i) => {
    row[col] = placeholders[i] === "?" ? binds[next++] : Number(placeholders[i]);
  });
  return row;
}

/**
 * D1 fake: seeded demo rows, a recorded write log, and a build_cache that
 * always hits so createDemo() takes its cached-artifact branch. Unmatched
 * reads answer empty, which the budget code treats as "no spend yet".
 *
 * `buildCacheHit: false` makes the cache miss instead — the steering the async
 * MCP branch keys on (a tier-2 create/rebuild only detaches when no cached
 * artifact exists). The sandbox stub still throws on any container ask, so a
 * spec running with a miss is also proving its route never builds inline.
 */
export function fakeD1(seedRows = [], seedTokens = [], { buildCacheHit = true } = {}) {
  const writes = [];
  // The build_cache keys asked for, in order — the only observable of what a
  // build is keyed on, since the fake answers every lookup alike.
  const cacheLookups = [];
  const demos = new Map(seedRows.map((row) => [row.id, row]));
  const tokens = new Map(seedTokens.map((row) => [row.id, { ...row }]));
  const prepare = (sql) => {
    const bound = (binds) => ({
      async first() {
        if (/FROM api_tokens WHERE id = \?/.test(sql)) {
          const row = tokens.get(binds[0]);
          // A copy, so a caller cannot mutate the store by holding its row —
          // and so a route that forgets to write a change cannot appear to.
          return row ? { ...row } : null;
        }
        if (/FROM demos WHERE id = \?/.test(sql)) {
          // A copy, as D1 returns: a caller holding a row must not see later writes.
          const row = demos.get(binds[0]);
          return row ? { ...row } : null;
        }
        if (/FROM build_cache/.test(sql)) {
          cacheLookups.push(binds[0]);
          return buildCacheHit ? { r2_prefix: "demos/_prior-identical-build/" } : null;
        }
        return null;
      },
      async run() {
        writes.push({ sql, binds });
        const inserted = parseDemosInsert(sql, binds);
        if (inserted) demos.set(inserted.id, inserted);
        applyTokenWrite(tokens, sql, binds);
        return { success: true, meta: { changes: applyPrRefreshWrite(demos, sql, binds) } };
      },
      async all() {
        if (/FROM api_tokens ORDER BY created_at DESC/.test(sql)) {
          const results = [...tokens.values()]
            .map(({ token_hash, ...view }) => view)
            .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
          return { success: true, results };
        }
        return { success: true, results: [] };
      },
    });
    return { bind: (...binds) => bound(binds), ...bound([]) };
  };
  return { db: { prepare }, writes, demos, tokens, cacheLookups };
}

/**
 * Apply the PR-refresh claim (pr-refresh.ts) and its undo to the `demos` map,
 * honouring the claim's WHERE clause and answering `meta.changes` — the claim is
 * only atomic because of that condition, so a fake that always applied it would
 * pass a double-scheduling bug.
 */
function applyPrRefreshWrite(demos, sql, binds) {
  if (/UPDATE demos SET build_status='building', build_error=NULL, ht_attempt_sha=\?/.test(sql)) {
    // Each condition applies only while the SQL still says it.
    const [sha, now, id, staleBefore, notSha, version] = binds;
    const row = demos.get(id);
    const staleClause = /build_status!='building' OR updated_at<\?/.test(sql);
    const busy = row?.build_status === "building" && !(staleClause && row.updated_at < staleBefore);
    const retry = /COALESCE\(ht_attempt_sha,''\)!=\?/.test(sql) && (row?.ht_attempt_sha ?? "") === notSha;
    const moved = /AND ht_version=\?/.test(sql) && row?.ht_version !== version;
    if (!row || busy || retry || moved) return 0;
    Object.assign(row, { build_status: "building", build_error: null, ht_attempt_sha: sha, updated_at: now });
    return 1;
  }
  if (/UPDATE demos SET build_status=\?, ht_attempt_sha=\?, updated_at=\? WHERE id=\?/.test(sql)) {
    const [status, sha, updatedAt, id] = binds;
    const row = demos.get(id);
    if (!row) return 0;
    Object.assign(row, { build_status: status, ht_attempt_sha: sha, updated_at: updatedAt });
    return 1;
  }
  return undefined;
}

/**
 * Apply an `api_tokens` write, honouring the WHERE clause.
 *
 * The conditions are the point: the revoke is idempotent because of
 * `revoked_at IS NULL`, and `last_used_at` is bounded to one write per clock
 * hour because of `last_used_at < ?`. A fake that ignored them would make both
 * properties untestable while looking like it had tested them.
 */
function applyTokenWrite(tokens, sql, binds) {
  if (/INSERT INTO api_tokens/.test(sql)) {
    const [id, name, token_hash, created_by, created_at] = binds;
    tokens.set(id, {
      id,
      name,
      token_hash,
      created_by,
      created_at,
      last_used_at: null,
      revoked_at: null,
      revoked_by: null,
    });
    return;
  }
  if (/UPDATE api_tokens SET revoked_at/.test(sql)) {
    const [now, revokedBy, id] = binds;
    const row = tokens.get(id);
    if (row && row.revoked_at === null) {
      row.revoked_at = now;
      row.revoked_by = revokedBy;
    }
    return;
  }
  if (/UPDATE api_tokens SET last_used_at/.test(sql)) {
    const [now, id, threshold] = binds;
    const row = tokens.get(id);
    if (row && (row.last_used_at === null || row.last_used_at < threshold)) {
      row.last_used_at = now;
    }
  }
}

/**
 * KV fake — a Map, ignoring TTL options (nothing under test outlives one).
 *
 * `list()` answers the real shape — `{ keys: [{ name, metadata }], list_complete,
 * cursor }` — because `adminSessions()` reads all three fields, and a fake that
 * returned only the names would make its paging branch untestable. Metadata is
 * carried on `put(key, value, { metadata })`, the way the meter writes it.
 */
export function fakeKV() {
  const store = new Map();
  const meta = new Map();
  return {
    async get(key, type) {
      const value = store.get(key);
      if (value === undefined) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    async put(key, value, options) {
      store.set(key, String(value));
      if (options?.metadata !== undefined) meta.set(key, options.metadata);
    },
    async delete(key) {
      store.delete(key);
      meta.delete(key);
    },
    async list({ prefix = "", limit = 1000, cursor } = {}) {
      // KV lists in UTF-8 key order and pages with an opaque cursor; the cursor
      // here is the index it stands for, which is opaque enough for a fake.
      const all = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + limit);
      const end = start + page.length;
      const complete = end >= all.length;
      return {
        keys: page.map((name) => ({ name, metadata: meta.get(name) })),
        list_complete: complete,
        ...(complete ? {} : { cursor: String(end) }),
      };
    },
  };
}

/**
 * R2 fake recording every put as {key, value}. The value matters: the version
 * pin's only artifact-side observable is the `__source.json` snapshot body —
 * built output never exists here (the build-cache branch copies an empty
 * listing), so asserting on put *keys* alone could not tell a pinned file map
 * from the raw submitted one.
 */
export function fakeR2(seed = {}) {
  const puts = [];
  // Seeded objects make the read paths reachable (a stored `__source.json`, DEV-2741).
  // A put lands here too, so a route that repairs what it read can be asserted on the
  // second read. With no seed, `get` answers null exactly as it always did.
  const store = new Map(Object.entries(seed));
  return {
    puts,
    store,
    async put(key, value) {
      puts.push({ key, value });
      store.set(key, String(value));
    },
    async get(key) {
      const value = store.get(key);
      if (value === undefined) return null;
      // `size` mirrors a real R2Object's byte length — `share.ts#serveDemoAsset`
      // reads it for the `serve.d`/`serve.embed` AE point's `bytes` column on a
      // non-HTML asset, where the body is streamed rather than re-encoded.
      return { body: value, size: Buffer.byteLength(String(value), "utf8"), async text() { return value; } };
    },
    async head(key) {
      const value = store.get(key);
      return value === undefined ? null : { key, size: Buffer.byteLength(String(value), "utf8") };
    },
    async delete(key) {
      store.delete(key);
    },
    async list() {
      return { objects: [] };
    },
  };
}

/**
 * BUILD_JOBS namespace fake: records every job the routes hand to
 * `scheduleSnapshotBuild()` (which POSTs the job to the demo's stub) and answers
 * 202 the way BuildJobBase.fetch does. The alarm itself is exercised directly in
 * the specs — `runSnapshotJob` / `BuildJobBase.alarm` with these same env fakes —
 * so nothing here needs to run one.
 */
export function fakeBuildJobs() {
  const scheduled = [];
  const namespace = {
    idFromName: (name) => name,
    get: () => ({
      async fetch(_url, init) {
        scheduled.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ scheduled: true }), { status: 202 });
      },
    }),
  };
  return { namespace, scheduled };
}

export const SECRET = "test-secret";
export const AUTHOR = "dev@handsontable.com";

/**
 * A worker env wired to fresh fakes. Extra keys (e.g. DEV_AUTH_EMAIL) can be
 * layered by the caller; none are set here so the broker path stays the one
 * under test on the browser routes.
 */
export function makeEnv(seedRows = [], seedTokens = [], seedArtifacts = {}, opts = {}) {
  const { db, writes, demos, tokens, cacheLookups } = fakeD1(seedRows, seedTokens, opts);
  const artifacts = fakeR2(seedArtifacts);
  const buildJobs = fakeBuildJobs();
  const env = {
    Sandbox: {},
    SANDBOX_BUILDER: {},
    BUILD_JOBS: buildJobs.namespace,
    DB: db,
    CACHE: fakeKV(),
    ARTIFACTS: artifacts,
    MCP_SHARED_SECRET: SECRET,
    LOGIN_BROKER_URL: "https://login.invalid",
    EMBED_ALLOWED_ANCESTORS: "https://handsontable.com",
    ERROR_REPORTING_DSN: "",
    CF_VERSION_METADATA: { id: "test", tag: "test" },
    // Not the production host, so the Sentry gate in index.ts stays inert.
    PREVIEW_HOST: "localhost:8787",
  };
  return { env, writes, demos, artifacts, tokens, cacheLookups, scheduled: buildJobs.scheduled };
}

export const ctx = {
  waitUntil(promise) {
    Promise.resolve(promise).catch(() => {});
  },
  passThroughOnException() {},
};

/**
 * A stored demo row as D1 would return it (see DemoRow in share.ts).
 */
export const demoRow = (overrides = {}) => ({
  id: "abc123",
  title: "A demo",
  description: "words",
  framework: "react",
  tier: 1,
  ht_version: "latest",
  files_hash: "hash",
  r2_prefix: "demos/abc123/",
  forked_from: "mcp:react",
  visibility: "unlisted",
  revoked: 0,
  created_by: AUTHOR,
  created_at: "2026-08-17T00:00:00.000Z",
  updated_at: "2026-08-17T00:00:00.000Z",
  revoked_at: null,
  build_status: "ready",
  build_error: null,
  ...overrides,
});

/**
 * Seed the KV version catalog (ht-version.ts CATALOG_KEY) so a dist-tag
 * resolves without touching npm. "16.2.0" is deliberately not any real
 * `latest`: an assertion on it can only pass through this seeded document,
 * never by a live registry fetch answering the same thing. The guard at
 * fetchVersionCatalog requires a truthy `.latest` and the validator caps
 * majors at 15–19; this document satisfies both.
 */
export async function seedCatalog(env, latest = "16.2.0") {
  await env.CACHE.put("versions", JSON.stringify({ latest, next: null, versions: [latest] }));
  return latest;
}

/**
 * The parsed `demos/<id>/__source.json` snapshot a route stored — the single
 * observable of the server-side pin (share.ts writes it on both create and
 * update). Fails loudly when the route stored none.
 */
export function sourceSnapshot(artifacts, id) {
  const put = artifacts.puts.find((p) => p.key === `demos/${id}/__source.json`);
  assert.ok(put, `expected an R2 put of demos/${id}/__source.json`);
  return JSON.parse(put.value);
}
