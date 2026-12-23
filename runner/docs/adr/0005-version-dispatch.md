# ADR-0005: Handsontable version dispatch (lockstep, majors 15–19)

**Status:** Accepted

## Context
Demos must render at any chosen Handsontable version. The old `render-ms`
rewrote every dependency whose name contains `handsontable` (except
`@handsontable/pikaday`) to the requested version.

## Decision
Port that logic to `applyHandsontableVersion(files, version)`: pin core
`handsontable` and its framework wrapper in lockstep; never touch
`@handsontable/pikaday` (upstream `pikaday`, which docs examples migrate to,
falls outside the rule anyway). Accept semver (incl. npm partials), a bare pkg.pr.new id,
or a `pkg.pr.new` URL. Cap major at `HANDSONTABLE_MAX_MAJOR` (default 19).
Supported range: majors 15–19.

**Amendment: 15 is a content floor, not a version gate.** The validator accepts
any older major, so a payload, an import or a saved demo runs on the core its
own `package.json` names. Starters and docs examples stay at 15 and up because
no bucket exists below it, and `/api/versions` lists from 15. The ceiling stays:
it is what tells a major from a pkg.pr.new id. Limits below 15:

- A wrapper younger than core has no release to pin: `react-wrapper` starts at
  15.0.0, `angular-wrapper` at 16.0.0, `vue3` at 11.1.0. The editor and the API
  refuse such a version (`unpublishedWrapperMessage`).
- Lockstep pinning assumes the wrapper shares core's version number. The
  `@handsontable/react`, `angular` and `vue` wrappers do from 8.4.0; an older
  wrapper demo is pinned to a version that may not exist.
- A framework's own `minCoreMajor` (`config/frameworks.json`) still applies.

## Consequences
- Amended by ADR-0036: this ADR defines what a version *is*; the API — not only
  the browser — is what applies it, and a missing one is derived from the
  payload rather than defaulted to a dist-tag.
- Same accepted inputs as the old deep links.
- Non-default versions in Tier 2 require a container `npm install` delta.
