// Version dispatch — the package.json dependency-rewrite logic that used to live
// in the former render-ms service (validate-handsontable-version.js,
// pkg-pr-new.js), so the runner accepts the same `handsontable-version` inputs.
//
// Rule: rewrite every dependency whose package name
// contains "handsontable" EXCEPT `@handsontable/pikaday` to the requested
// version (or a pkg.pr.new URL). This pins core `handsontable` and its framework
// wrapper in lockstep. Majors 15-19 are supported (starters, docs, picker); an
// older one is accepted when the workspace brings its own files.
//
// Upstream `pikaday` — which the docs Pikaday recipe uses on every docs branch
// after DEV-2180 — needs no entry here: its name does not contain "handsontable",
// so it is left alone by the rule above. The fork entry outlives the
// `starter-examples` buckets that still declare it — see NEVER_REWRITE below.

import semver from "semver";
import type { FilesMap, HandsontableVersionRef } from "./types.js";

export const DEFAULT_MAX_MAJOR = 19;
/**
 * Oldest major we provide content for: the version picker lists from here, and
 * starter buckets start here (`MIN_BUCKET_MAJOR` in pipeline/import.mjs).
 * `validateHandsontableVersion` deliberately does not enforce it — a payload, an
 * import or a saved demo carries its own files, so it may run on an older core.
 */
export const DEFAULT_MIN_MAJOR = 15;
const MIN_BARE_NUMERIC_PKG_PR_NEW_REF = 1000;
// Prerelease build published under the npm `next` dist-tag, e.g.
// "0.0.0-next-64139ae-20260219" (commit hash + build date). Its major is
// always 0 under plain semver parsing, so it must bypass the major-range
// comparisons rather than being read as the oldest core.
const NEXT_PRERELEASE_RE = /^0\.0\.0-next-[0-9a-f]+-\d{8}$/i;

/**
 * Dependency never rewritten: an independently versioned Handsontable plugin.
 * Only `1.0.0` was ever published, so pinning it to a bucket's Handsontable
 * version resolves nothing — at import time that surfaces as a hard
 * ERR_PNPM_NO_MATCHING_VERSION out of the lockfile regeneration, not a mis-pin.
 * The exemption covers both callers of isHandsontablePackage: the rewrite
 * itself, and handsontableDependencyRef, which must not read the *core* version
 * off the fork's own version line.
 *
 * Master's examples/javascript dropped the dead dependency in DEV-2733; the
 * frozen prod-examples/* branches (buckets 15-18) still declare it. Removable
 * once no prod-examples branch declares it and
 * `grep -rl "@handsontable/pikaday" apps/authoring/public/starter-examples/`
 * comes back empty — the *starter* buckets, not docs-examples, which went clean
 * with DEV-2182 and is what an earlier version of this comment pointed at.
 */
const NEVER_REWRITE = new Set(["@handsontable/pikaday"]);

export function pkgPrNewDependencyUrl(packageName: string, buildRef: string): string {
  return `https://pkg.pr.new/${packageName}@${buildRef}`;
}

/** True for an npm `next`-dist-tag prerelease build, e.g. "0.0.0-next-<hash>-<date>". */
export function isNextPrereleaseVersion(value: string): boolean {
  return NEXT_PRERELEASE_RE.test(value);
}

/** Matches nightly (`0.0.0-next-<hash>-<date>`) and dotted (`19.0.0-next.1`) prereleases. */
const ANY_NEXT_VERSION_RE = /^\d+\.\d+\.\d+-next[.-]/;

/** An exact published release — no range, no dist-tag, no prerelease. */
const EXACT_RELEASE_RE = /^\d+\.\d+\.\d+$/;

/**
 * The bucket versions worth offering as the authoring app's version-picker
 * fallback: stable releases only, newest first (DEV-2735).
 *
 * Input is `catalog.json`'s `bucketVersions` — every starter bucket's pinned
 * `hotVersion`, which the weekly re-pin keeps current. That makes it a better
 * fallback than the hand-typed list it replaces on two counts: it cannot go
 * stale on its own, and every entry has a bucket behind it, so switching to one
 * cannot land on a version whose `<bucket>/<framework>.json` does not exist.
 *
 * `catalog.json` already holds releases only — the nightly is left out at
 * generation time, so it cannot make a committed file stale daily. The shape
 * filter here is deliberate belt-and-braces: this is the last step before a
 * version reaches the picker, and a range, a dist-tag or a prerelease arriving
 * as a plain choice is worse than a short list.
 *
 * Throws rather than returning an empty list, and says so in the return type so
 * a caller can take `[0]` as the default version without a non-null assertion.
 * An empty fallback is an empty dropdown and a version-less first visit —
 * silent, and the same failure class as the stale pin this exists to prevent.
 */
export function stableBucketVersions(
  bucketVersions: Record<string, string>,
): [string, ...string[]] {
  const releases =
    bucketVersions && typeof bucketVersions === "object" && !Array.isArray(bucketVersions)
      ? Object.values(bucketVersions).filter(
          (v) => typeof v === "string" && EXACT_RELEASE_RE.test(v),
        )
      : [];
  const [newest, ...rest] = [...new Set(releases)].sort(semver.rcompare);
  if (newest === undefined) {
    throw new Error(
      `bucketVersions holds no exact release to fall back on: ${JSON.stringify(bucketVersions)}`,
    );
  }
  return [newest, ...rest];
}

/**
 * Newest `-next` version by npm publish date, from a registry document's
 * `time` map — or null when none exists. The `next` dist-tag is deliberately
 * not consulted: it went stale on 2026-02-19 while nightlies kept publishing,
 * silently pinning docs examples to a five-month-old build. A string or
 * semver-prerelease sort would not do either — the nightly hash sits in the
 * prerelease identifier, so an old build can sort above newer ones. (The
 * docs importer applies the same rule in pipeline/docs-import-config.mjs.)
 */
export function pickLatestNextVersion(time: Record<string, string> | undefined): string | null {
  let newest: { version: string; publishedAt: number } | null = null;
  for (const [version, published] of Object.entries(time ?? {})) {
    if (!ANY_NEXT_VERSION_RE.test(version)) continue; // skips created/modified/stable
    const publishedAt = Date.parse(published);
    if (Number.isNaN(publishedAt)) continue;
    if (!newest || publishedAt > newest.publishedAt) newest = { version, publishedAt };
  }
  return newest?.version ?? null;
}

/** Parse a full https://pkg.pr.new/...@ref URL; bare numeric ids handled in validation. */
export function parsePkgPrNewFromUrl(value: string): string | null {
  try {
    const u = new URL(String(value).trim());
    if (u.protocol !== "https:" || u.hostname !== "pkg.pr.new") return null;
    const p = u.pathname.replace(/^\//, "");
    const at = p.lastIndexOf("@");
    if (at <= 0) return null;
    const ref = p.slice(at + 1);
    return ref === "" ? null : ref;
  } catch {
    return null;
  }
}

function expandPartialNumericSemver(s: string): string | null {
  if (!/^\d+(?:\.\d+)+$/.test(s)) return null;
  const parts = s.split(".");
  if (parts.length > 3 || parts.some((p) => !/^\d+$/.test(p))) return null;
  const nums = parts.map((p) => Number.parseInt(p, 10));
  const major = nums[0] ?? 0;
  const minor = nums[1] ?? 0;
  const patch = nums[2] ?? 0;
  if (![major, minor, patch].every((n) => Number.isFinite(n) && n >= 0)) return null;
  return `${major}.${minor}.${patch}`;
}

export type ValidationResult =
  | { ok: true; value: HandsontableVersionRef }
  | { ok: false; message: string };

/**
 * Validate a `handsontable-version` input: semver (loose, npm-style partials like
 * "17.0"), a bare pkg.pr.new numeric id, or a https://pkg.pr.new/... URL. Enforces
 * major <= maxMajor for real semver. There is no lower bound: see DEFAULT_MIN_MAJOR.
 */
export function validateHandsontableVersion(
  value: unknown,
  maxMajor: number = DEFAULT_MAX_MAJOR,
): ValidationResult {
  if (value === undefined || value === null) {
    return { ok: false, message: "handsontable-version is required" };
  }
  const trimmed = String(value).trim();
  if (trimmed === "") return { ok: false, message: "handsontable-version cannot be empty" };

  const urlRef = parsePkgPrNewFromUrl(trimmed);
  if (urlRef !== null) return { ok: true, value: { ref: urlRef, pkgPrNew: true } };

  if (isNextPrereleaseVersion(trimmed)) return { ok: true, value: { ref: trimmed, pkgPrNew: false } };

  const rangeMsg = (normalized: string) => {
    const major = semver.major(normalized);
    // 1.x was never published, and it is what a slip on 16-19 reads as (`1.8` for `18`).
    if (major === 1) return `handsontable 1.x was never published; got ${normalized}`;
    if (major > maxMajor) return `handsontable-version major must be at most ${maxMajor}; got ${major}`;
    return null;
  };

  if (/^\d+$/.test(trimmed)) {
    const n = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(n) || n < 0) {
      return { ok: false, message: `handsontable-version is not a valid numeric id` };
    }
    if (n > maxMajor) {
      if (n < MIN_BARE_NUMERIC_PKG_PR_NEW_REF) {
        return { ok: false, message: `handsontable-version major must be at most ${maxMajor}` };
      }
      return { ok: true, value: { ref: trimmed, pkgPrNew: true } };
    }
    const coerced = semver.coerce(trimmed);
    const normalized = coerced ? semver.valid(coerced.version, { loose: true }) : null;
    if (!normalized) return { ok: false, message: `handsontable-version could not be interpreted as semver` };
    const err = rangeMsg(normalized);
    return err ? { ok: false, message: err } : { ok: true, value: { ref: normalized, pkgPrNew: false } };
  }

  let normalized = semver.valid(trimmed, { loose: true });
  if (!normalized) {
    const expanded = expandPartialNumericSemver(trimmed);
    if (expanded) normalized = semver.valid(expanded, { loose: true });
  }
  if (!normalized) {
    return { ok: false, message: `handsontable-version must be semver-valid or a pkg.pr.new id/URL` };
  }
  const err = rangeMsg(normalized);
  return err ? { ok: false, message: err } : { ok: true, value: { ref: normalized, pkgPrNew: false } };
}

/**
 * The major of the version a picker, a `?v=` deep link or the version pencil
 * actually selected — validated first, so npm-style partials read as their real
 * major.
 *
 * DEV-2571 (Sentry DEMOS-1P): the authoring app used to take the major off the
 * raw string with `/^(\d+)\./`, which has no match in a bare `16` or `16.2`.
 * Both are accepted by `validateHandsontableVersion` (coerced to `16.0.0`) and
 * both reach version state verbatim, so a floor check on the raw string read
 * them as "no major" — and "no major" is the pass-through a theme/API floor
 * grants a prerelease. `?v=16` therefore opened the Style panel on a v16 core.
 *
 * `null` means only what it says: this ref carries no comparable release major.
 * That is the `next` nightlies (a post-18 build parsing as major 0), dotted
 * `-next` prereleases, pkg.pr.new build refs, and anything the validator
 * refuses outright. Callers must not read it as 0.
 *
 * Deliberately built on the module-private `releaseMajor` below rather than
 * re-deriving: that one answers a *different* question (which CSS link a ref
 * wants) and this is the only other place a release major is compared, so a
 * third implementation is a third thing to drift.
 */
export function selectedReleaseMajor(version: string): number | null {
  const validated = validateHandsontableVersion(version);
  if (!validated.ok) return null;
  // A pkg.pr.new ref is a build id, not a version — `releaseMajor` would read
  // a bare `7940` as major 7940 rather than "not a release".
  if (validated.value.pkgPrNew) return null;
  return releaseMajor(validated.value.ref);
}

/** First release of each wrapper that is newer than core. */
const WRAPPER_FIRST_RELEASE: Record<string, string> = {
  "@handsontable/react-wrapper": "15.0.0",
  "@handsontable/angular-wrapper": "16.0.0",
  "@handsontable/vue3": "11.1.0",
};

/**
 * Why `files` cannot run on `version`, or null when nothing rules it out. Lockstep pinning gives a
 * wrapper core's version number, and below its first release that is a package npm does not have.
 */
export function unpublishedWrapperMessage(files: FilesMap, version: HandsontableVersionRef): string | null {
  const core = version.pkgPrNew || isNextPrereleaseVersion(version.ref) ? null : semver.coerce(version.ref);
  if (!core) return null;
  let deps: Record<string, string>;
  try {
    deps = (JSON.parse(files["/package.json"] ?? "{}") as { dependencies?: Record<string, string> }).dependencies ?? {};
  } catch {
    return null;
  }
  for (const [name, first] of Object.entries(WRAPPER_FIRST_RELEASE)) {
    if (name in deps && semver.lt(core, first)) {
      return `This demo uses ${name}, which starts at ${first}, so it cannot run on Handsontable ${version.ref}.`;
    }
  }
  return null;
}

/** True if `name` is a Handsontable package that should be version-pinned. */
export function isHandsontablePackage(name: string): boolean {
  return name.includes("handsontable") && !NEVER_REWRITE.has(name);
}

/**
 * The ref a file map already asks for, or null when its package.json does not
 * name one — a range (`^18.0.0`), a dist-tag, an unparseable file, or no
 * Handsontable dependency at all.
 *
 * DEV-2565: this is what lets the API derive a version from the payload instead
 * of defaulting to the `latest` sentinel. An agent that pins a PR build in
 * package.json and says nothing about `htVersion` is asking for that build, so
 * resolving the missing version against npm would silently rebuild its demo
 * against a different core. Deriving keeps the caller's intent.
 */
export function handsontableDependencyRef(files: FilesMap, pkgPath = "/package.json"): string | null {
  const raw = files[pkgPath];
  if (raw === undefined) return null;

  let deps: Record<string, string> | undefined;
  try {
    deps = (JSON.parse(raw) as { dependencies?: Record<string, string> }).dependencies;
  } catch {
    return null;
  }
  if (!deps) return null;

  // Core first; a wrapper-only workspace (no `handsontable` entry) still pins in
  // lockstep, so any rewritable Handsontable dep answers the same question.
  const value = deps["handsontable"]
    ?? Object.entries(deps).find(([name]) => isHandsontablePackage(name))?.[1];
  if (typeof value !== "string" || value.trim() === "") return null;

  const urlRef = parsePkgPrNewFromUrl(value);
  if (urlRef !== null) return urlRef;

  // Only a value that names one build counts. Ranges and dist-tags say "whatever
  // npm has", so they carry no ref to preserve — and neither does a *partial*
  // version, which npm reads as a range too: "18" is any 18.x, so deriving
  // 18.0.0 from it would pin the demo below what npm would have installed.
  // `validateHandsontableVersion` coerces partials, so the shape is checked here
  // rather than delegated to it.
  const trimmed = value.trim();

  if (/^\d+$/.test(trimmed)) {
    // A bare integer is either a pkg.pr.new id or a major-only range; the
    // validator's own threshold is what tells them apart, and only the id names a
    // build. This is the hand-typed PR number from DEMOS-1X.
    const numeric = validateHandsontableVersion(trimmed);
    return numeric.ok && numeric.value.pkgPrNew ? numeric.value.ref : null;
  }

  if (!/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(trimmed)) return null;
  const validated = validateHandsontableVersion(trimmed);
  return validated.ok ? validated.value.ref : null;
}

/**
 * Pin a whole file map to `version`: the Handsontable dependencies plus the
 * legacy stylesheet shim. The one implementation shared by the editor
 * (apps/authoring) and the API worker (DEV-2565) — before the worker pinned,
 * `share.ts`'s `files // already version-injected` was a promise only the
 * browser kept, so an agent-supplied package.json installed exactly as written.
 *
 * Idempotent: the rewrite never reads the incoming dependency value, so a map
 * that is already pinned to `version` is a fixed point.
 */
export function pinHandsontableFiles(files: FilesMap, version: HandsontableVersionRef): FilesMap {
  if (files["/package.json"] === undefined) return files;
  try {
    return applyHandsontableCss(applyHandsontableVersion(files, version), version);
  } catch {
    // Only an unparseable package.json reaches here. Leaving it alone hands the
    // failure to the install, which names the file and the syntax error.
    return files;
  }
}

/**
 * Return a new FilesMap with package.json's Handsontable deps pinned to `version`.
 * Pure: does not mutate the input. Throws if package.json is missing/unparseable.
 */
export function applyHandsontableVersion(
  files: FilesMap,
  version: HandsontableVersionRef,
  pkgPath = "/package.json",
): FilesMap {
  const raw = files[pkgPath];
  if (raw === undefined) throw new Error(`applyHandsontableVersion: ${pkgPath} not found`);

  let pkg: { dependencies?: Record<string, string>; [k: string]: unknown };
  try {
    pkg = JSON.parse(raw);
  } catch (e) {
    throw new Error(`applyHandsontableVersion: ${pkgPath} is not valid JSON: ${(e as Error).message}`);
  }

  const rewrite = (deps: Record<string, string> | undefined) => {
    if (!deps) return deps;
    return Object.fromEntries(
      Object.entries(deps).map(([name, range]) =>
        isHandsontablePackage(name)
          ? [name, version.pkgPrNew ? pkgPrNewDependencyUrl(name, version.ref) : version.ref]
          : [name, range],
      ),
    );
  };

  const next = {
    ...pkg,
    dependencies: rewrite(pkg.dependencies),
  };

  return { ...files, [pkgPath]: JSON.stringify(next, null, 2) + "\n" };
}

/**
 * Major of a concrete Handsontable release, or null when the ref is not one.
 *
 * `-next` builds are the reason this exists: `0.0.0-next-<hash>-<date>` parses
 * as major 0 under plain semver while actually being a post-18 nightly, so any
 * `major <= N` comparison silently classifies the newest core as the oldest.
 * Null means "not a release we can compare" — callers must not treat it as 0.
 *
 * Answers a narrower question than `selectedReleaseMajor` above and is not
 * interchangeable with it: this one takes an already-validated ref, and it reads
 * every `-next` build as null because a nightly wants the >=17 CSS treatment
 * whatever its printed major says. It used to claim to mirror an App-side helper
 * that disagreed with it on both `"16"` and `"19.0.0-next.1"` (DEV-2571).
 */
function releaseMajor(ref: string): number | null {
  const trimmed = ref.trim();
  if (ANY_NEXT_VERSION_RE.test(trimmed)) {
    // Nightlies of 12 to 14 (`14.6.2-next-<hash>-<date>`) are the old core their name says.
    const printed = semver.parse(trimmed)?.major ?? 0;
    return printed > 0 && printed < DEFAULT_MIN_MAJOR ? printed : null;
  }
  const expanded = /^\d+$/.test(trimmed) ? `${trimmed}.0.0` : expandPartialNumericSemver(trimmed);
  const normalized = semver.valid(trimmed, { loose: true })
    ?? (expanded ? semver.valid(expanded, { loose: true }) : null);
  return normalized ? semver.major(normalized) : null;
}

/** The whole `<link>` tag, with its indentation and trailing newline when it owns a line. */
const LEGACY_CSS_LINK_RE = /[ \t]*<link\b[^>]*handsontable\.full\.min\.css[^>]*>[ \t]*\r?\n?/gi;
/** Just the version segment of that URL, for the <=16 rewrite path. */
const LEGACY_CSS_VERSION_RE = /(unpkg\.com\/handsontable@)[^/]+(\/dist\/handsontable\.full\.min\.css)/g;
/** Last major that published `dist/handsontable.full.min.css`; 17.0 removed it. */
const LEGACY_CSS_MAX_MAJOR = 16;

/**
 * Migration shim for artifacts generated before DEV-2207 — nothing emits a
 * Handsontable stylesheet any more, so this is dead weight on fresh artifacts
 * and only fires on saved demos, whose files are replayed verbatim from R2.
 *
 * Those artifacts baked `unpkg.com/handsontable@<v>/dist/handsontable.full.min.css`
 * into their HTML. That path was removed at 17.0.0, and from 17.0.0 core injects
 * its own core stylesheet and applies `mainTheme` when `theme` is undefined, so
 * the link is both dead and unnecessary there — drop it. At <=16 there is no
 * auto-injection and no `ht-theme-*` class for the modern class-scoped
 * stylesheets to attach to, and the legacy file is still published, so it stays
 * as the only thing that styles the grid: rewrite its version segment instead.
 *
 * Pure: does not mutate the input. pkg.pr.new builds are not on unpkg at all.
 */
export function applyHandsontableCss(
  files: FilesMap,
  version: HandsontableVersionRef,
): FilesMap {
  if (version.pkgPrNew) return files;

  const htmlPath = files["/index.html"] !== undefined
    ? "/index.html"
    : files["/src/index.html"] !== undefined
      ? "/src/index.html"
      : null;
  if (!htmlPath) return files;

  const raw = files[htmlPath];
  if (raw === undefined) return files;

  const major = releaseMajor(version.ref);
  // `major === null` (a -next nightly) takes the removal path: those builds are
  // post-18, never legacy-CSS-era. Falling through to the rewrite would re-pin
  // the dead URL onto the newest core.
  const next = major !== null && major <= LEGACY_CSS_MAX_MAJOR
    ? raw.replace(
      LEGACY_CSS_VERSION_RE,
      (_, prefix: string, suffix: string) => `${prefix}${version.ref}${suffix}`,
    )
    : raw.replace(LEGACY_CSS_LINK_RE, "");

  return next === raw ? files : { ...files, [htmlPath]: next };
}
