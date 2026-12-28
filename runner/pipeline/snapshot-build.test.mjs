// The snapshot builder's install gate (Sentry DEMOS-31).
//
// `share.ts` declares its own structural `SandboxLike` for `exec()`, in which
// `success` is OPTIONAL (`{ success?: boolean; ...; exitCode?: number }`) —
// looser than the real SDK's `ExecResult`, which requires both `success` and
// `exitCode`. `runBuild`'s install gate only ever tested `install.success ===
// false`, so a result carrying just a nonzero `exitCode` and no `success`
// field sailed past the check twice and let the build run against an empty
// `node_modules`. This drives `runBuild` directly — no route test ever
// reaches it, because the harness's `build_cache` always hits — with a
// scripted sandbox that answers exactly that shape.
//
// Also covers the *other* DEMOS-31 event (the theme-CSS exports-map one, see
// the investigation note on that issue): that event was undiagnosable because
// the report carried no `ht_version` — nothing said which Handsontable build
// the container had installed. This is not a fix (the cause was an upstream
// pkg.pr.new packaging gap that has since closed); it only attaches the
// pinned build ref and framework to `BuildFailure` and to the Sentry tags, so
// a recurrence is one `search_events` facet instead of tarball archaeology.
//
// Run: node --experimental-strip-types --test pipeline/*.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

import { setSandboxFactory } from "./fixtures/cloudflare-sandbox-stub.mjs";

// register() is synchronous by contract (node:module docs) — nothing to
// await. The worker imports below are dynamic, so they evaluate strictly
// after the .js->.ts remap and the sandbox stub are live.
register("./fixtures/worker-hooks.mjs", import.meta.url);

const { runBuild, BuildFailure, buildFailureTags } = await import("../workers/api/src/share.ts");

// Mirrors ht-version-resolve.test.mjs's own `filesWith` — a minimal
// package.json declaring `handsontable` at `dep`.
const filesWith = (dep) => ({ "/package.json": JSON.stringify({ dependencies: { handsontable: dep } }) });

/** A sandbox whose install succeeds and whose build fails with the exact
 *  `buildLog` the theme-CSS event carried (Sentry DEMOS-31, event
 *  724df785…). Tied to the report it came from, not a paraphrase of it. */
function failingBuildSandbox() {
  return {
    mkdir: async () => {},
    writeFile: async () => {},
    readFile: async () => "",
    destroy: async () => {},
    async exec(cmd) {
      if (cmd.includes("pnpm install")) return { success: true, exitCode: 0, stdout: "", stderr: "" };
      return {
        success: false,
        exitCode: 1,
        stdout: "",
        stderr:
          'error during build:\n[commonjs--resolver] Missing "./styles/ht-theme-main.min.css" specifier in "handsontable" package',
      };
    },
  };
}

const ENV = { SANDBOX_BUILDER: {} };

const ENTRY = {
  framework: "react",
  tier: 1,
  installCommand: "pnpm install --frozen-lockfile",
  buildCommand: "tsc -b && vite build",
  outputDir: "dist",
  outputGlob: null,
};

test("an install that reports only a nonzero exit code still fails the build", async () => {
  const execs = [];
  setSandboxFactory(() => ({
    mkdir: async () => {},
    writeFile: async () => {},
    readFile: async () => "",
    destroy: async () => {},
    async exec(cmd) {
      execs.push(cmd);
      // Both installs answer the way the structural SandboxLike permits and
      // the old `=== false` check could not see: an exit code, and no
      // `success` field.
      if (cmd.includes("pnpm install")) {
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            " ERR_PNPM_NO_MATCHING_VERSION  No matching version found for handsontable@13106",
        };
      }
      return { success: true, exitCode: 0, stdout: "", stderr: "" };
    },
  }));
  try {
    const err = await runBuild(ENV, ENTRY, { "/package.json": "{}" }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof BuildFailure, `expected a BuildFailure, got ${err}`);
    // THE discriminating assertion: it failed at the install, not later.
    assert.equal(err.phase, "install");
    assert.equal(err.code, "ERR_PNPM_NO_MATCHING_VERSION");
    assert.ok(
      !execs.some((c) => c.includes("node_modules/.bin")),
      "no build may be attempted after a failed install",
    );
  } finally {
    setSandboxFactory(null);
  }
});

test("the frozen-install retry still happens on a plain success: false, so the new check cannot be narrowed back", async () => {
  const execs = [];
  setSandboxFactory(() => ({
    mkdir: async () => {},
    writeFile: async () => {},
    readFile: async () => "",
    destroy: async () => {},
    async exec(cmd) {
      execs.push(cmd);
      if (cmd.includes("pnpm install") && !cmd.includes("--no-frozen-lockfile")) {
        return { success: false, exitCode: 1, stdout: "", stderr: "ERR_PNPM_OUTDATED_LOCKFILE" };
      }
      if (cmd.includes("pnpm install")) {
        return { success: true, exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd.includes("node_modules/.bin")) {
        return { success: true, exitCode: 0, stdout: "", stderr: "" };
      }
      return { success: true, exitCode: 0, stdout: "" };
    },
  }));
  try {
    // No files listed for the build's "find" step, so this throws a plain
    // Error("build produced no files ...") after the retry succeeds — proof
    // that the retry ran and the build was attempted, not that runBuild
    // fully succeeds end to end.
    const err = await runBuild(ENV, ENTRY, { "/package.json": "{}" }).then(
      () => null,
      (e) => e,
    );
    assert.ok(
      execs.some((c) => c.includes("--no-frozen-lockfile")),
      "the non-frozen retry must still run on a plain success: false",
    );
    assert.ok(!(err instanceof BuildFailure), "the retry succeeded, so this must not be an install BuildFailure");
  } finally {
    setSandboxFactory(null);
  }
});

test("a build failure names the Handsontable build the container installed", async () => {
  setSandboxFactory(failingBuildSandbox);
  try {
    const err = await runBuild(ENV, ENTRY, filesWith("https://pkg.pr.new/handsontable@13106")).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof BuildFailure, `expected a BuildFailure, got ${err}`);
    // Discriminating: today undefined !== "13106" and undefined !== "react",
    // because BuildFailure carries neither field yet.
    assert.equal(err.htRef, "13106");
    assert.equal(err.framework, "react");
    // Pins the exact object that reaches Sentry — the two field assertions
    // above do not. Today this line cannot even run: buildFailureTags does
    // not exist, so the destructure above yields undefined and this throws
    // TypeError before the assertion is reached.
    assert.deepEqual(buildFailureTags(err), {
      context: "snapshot-build",
      build_phase: "build",
      ht_version: "13106",
      framework: "react",
    });
    // The existing contract (DEV-2570) is unharmed by the new fields.
    assert.equal(err.phase, "build");
    assert.ok(!err.message.includes("\n"));
  } finally {
    setSandboxFactory(null);
  }
});

test("a range-pinned manifest omits the version tag rather than inventing one", async () => {
  setSandboxFactory(failingBuildSandbox);
  try {
    const err = await runBuild(ENV, ENTRY, filesWith("^18.0.0")).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof BuildFailure, `expected a BuildFailure, got ${err}`);
    assert.equal(err.htRef, null);
    // The discriminating part: no `ht_version` key at all — not a stringified
    // "null" (a naive `String(err.htRef)`) and not an `undefined` value (a
    // naive `err.htRef ?? undefined`). deepEqual distinguishes an absent key
    // from a present-but-undefined one, which is exactly the trap this test
    // exists to catch.
    assert.deepEqual(buildFailureTags(err), {
      context: "snapshot-build",
      build_phase: "build",
      framework: "react",
    });
  } finally {
    setSandboxFactory(null);
  }
});

test("an install failure carries the same build context", async () => {
  setSandboxFactory(() => ({
    mkdir: async () => {},
    writeFile: async () => {},
    readFile: async () => "",
    destroy: async () => {},
    async exec(cmd) {
      if (cmd.includes("pnpm install")) {
        return {
          success: false,
          exitCode: 1,
          stdout: "",
          stderr:
            " ERR_PNPM_NO_MATCHING_VERSION  No matching version found for handsontable@13106",
        };
      }
      return { success: true, exitCode: 0, stdout: "", stderr: "" };
    },
  }));
  try {
    const err = await runBuild(ENV, ENTRY, filesWith("https://pkg.pr.new/handsontable@13106")).then(
      () => null,
      (e) => e,
    );
    assert.ok(err instanceof BuildFailure, `expected a BuildFailure, got ${err}`);
    // Proves the context is attached at both throw sites, not only the build
    // one the theme-CSS event happened to hit.
    assert.equal(err.phase, "install");
    assert.equal(err.htRef, "13106");
  } finally {
    setSandboxFactory(null);
  }
});

// DEV-2741. The other blank-demo shape, and the one the emptiness check above cannot
// see: `vite build` reads the entry document, and a document that loads no module gives
// it nothing to bundle. It exits 0, `dist/` holds the HTML, and the artifact is stored
// as a successful build — which is how `/d/6n1lu5k2s3/` came to be 2.5 KB of markup with
// no script in it.

const VITE_ENTRY = {
  framework: "javascript",
  tier: 1,
  installCommand: "pnpm install --frozen-lockfile",
  buildCommand: "vite build",
  outputDir: "dist",
  outputGlob: null,
  entry: "/index.js",
  htmlEntry: "/index.html",
};

/** A sandbox whose install and build both succeed and whose `dist/` holds `emitted`. */
function buildEmitting(emitted) {
  return () => ({
    mkdir: async () => {},
    writeFile: async () => {},
    readFile: async () => "",
    destroy: async () => {},
    async exec(cmd) {
      if (cmd.includes("find . -type f")) {
        return { success: true, exitCode: 0, stdout: emitted.map((r) => `./${r}`).join("\n") };
      }
      return { success: true, exitCode: 0, stdout: "", stderr: "" };
    },
  });
}

test("a vite build that emits HTML and no JavaScript is a failed build, not a stored artifact", async () => {
  setSandboxFactory(buildEmitting(["index.html"]));
  try {
    const err = await runBuild(ENV, VITE_ENTRY, { "/package.json": "{}" }).then(() => null, (e) => e);
    assert.ok(err, "a bundle-less build must not resolve");
    assert.match(err.message, /no JavaScript/);
    // Names the file the author has to fix, not just the symptom.
    assert.match(err.message, /\/index\.html/);
  } finally {
    setSandboxFactory(null);
  }
});

test("a vite build that emits a bundle is accepted", async () => {
  setSandboxFactory(buildEmitting(["index.html", "assets/index-a1b2c3.js"]));
  try {
    const out = await runBuild(ENV, VITE_ENTRY, { "/package.json": "{}" });
    assert.deepEqual(Object.keys(out).sort(), ["assets/index-a1b2c3.js", "index.html"]);
  } finally {
    setSandboxFactory(null);
  }
});

test("a bundle named .mjs or .cjs is JavaScript", async () => {
  // `endsWith(".js")` is false for both, and a demo is free to ship a vite.config that
  // renames the entry chunk — `validateMcpFiles` has no opinion about that file.
  for (const emitted of ["assets/index-a1b2c3.mjs", "assets/index-a1b2c3.cjs"]) {
    setSandboxFactory(buildEmitting(["index.html", emitted]));
    try {
      const out = await runBuild(ENV, VITE_ENTRY, { "/package.json": "{}" });
      assert.deepEqual(Object.keys(out).sort(), [emitted, "index.html"].sort(), emitted);
    } finally {
      setSandboxFactory(null);
    }
  }
});

test("a CDN- or inline-script demo emits no bundle by design and is not rejected", async () => {
  // `validateHtmlEntry` lets these through on purpose — it cannot tell a CDN demo from
  // a mistake — so failing them here would reject on Save, after a billed container
  // boot, a preview that already runs (found by Bugbot on PR #301).
  for (const html of [
    '<div id="grid"></div><script src="https://cdn.example/handsontable.js"></script>',
    '<div id="grid"></div><script>boot()</script>',
  ]) {
    setSandboxFactory(buildEmitting(["index.html"]));
    try {
      const out = await runBuild(ENV, VITE_ENTRY, { "/package.json": "{}", "/index.html": html });
      assert.deepEqual(Object.keys(out), ["index.html"], html);
    } finally {
      setSandboxFactory(null);
    }
  }
});

test("a document that does name a local module is still held to emitting one", async () => {
  // The exemption is "nothing to bundle", not "no bundle" — a document pointing at a
  // file in the map and a dist with no JavaScript in it is the defect, not a CDN demo.
  setSandboxFactory(buildEmitting(["index.html"]));
  try {
    const err = await runBuild(ENV, VITE_ENTRY, {
      "/package.json": "{}",
      "/index.js": "export {};",
      "/index.html": '<div id="grid"></div><script type="module" src="/index.js"></script>',
    }).then(() => null, (e) => e);
    assert.ok(err, "a bundle-less build of a real module must not resolve");
    assert.match(err.message, /no JavaScript/);
  } finally {
    setSandboxFactory(null);
  }
});

test("the gate reads the build command, not only the tier", async () => {
  // Every tier-1 row in today's catalog runs `vite build`, so the tier check alone
  // explains the case below and the buildCommand half would go unexercised. This entry
  // is tier 1 with a builder that injects its own bundle — the Angular shape.
  setSandboxFactory(buildEmitting(["index.html"]));
  try {
    const out = await runBuild(
      ENV,
      { ...VITE_ENTRY, buildCommand: "ng build", htmlEntry: "/src/index.html" },
      { "/package.json": "{}" },
    );
    assert.deepEqual(Object.keys(out), ["index.html"]);
  } finally {
    setSandboxFactory(null);
  }
});

test("the no-JavaScript check does not touch a framework whose output shape it was never verified against", async () => {
  // Next/Nuxt/Astro/Angular each emit differently (`out/`, `.output/public`,
  // `dist/*/browser`, plus patchTurbopackRuntime); a false rejection here would break
  // saving for a framework this check was never about.
  const nextEntry = {
    framework: "next.js",
    tier: 2,
    installCommand: "pnpm install --frozen-lockfile",
    buildCommand: "next build",
    outputDir: "out",
    outputGlob: null,
    entry: "/app/page.tsx",
    htmlEntry: null,
  };
  setSandboxFactory(buildEmitting(["index.html"]));
  try {
    const out = await runBuild(ENV, nextEntry, { "/package.json": "{}" });
    assert.deepEqual(Object.keys(out), ["index.html"]);
  } finally {
    setSandboxFactory(null);
  }
});

// Next 16.2 and 16.5 compile the runtime's base path differently, and a runtime that
// keeps the root-absolute prefix leaves the served demo blank with no console error.
test("a Turbopack runtime is stored with the relative base path the served HTML uses", async () => {
  const runtimes = {
    "16.2": ['globalThis.TURBOPACK;let t="/_next/",r=1;', 'globalThis.TURBOPACK;let t="_next/",r=1;'],
    "16.5": [
      'globalThis.TURBOPACK;let O="string"==typeof TURBOPACK_CHUNK_BASE_PATH?TURBOPACK_CHUNK_BASE_PATH:"/_next/",E=1;',
      'globalThis.TURBOPACK;let O="string"==typeof TURBOPACK_CHUNK_BASE_PATH?TURBOPACK_CHUNK_BASE_PATH:"_next/",E=1;',
    ],
    "a chunk that only searches for the path": [
      'globalThis.TURBOPACK;e.indexOf("/_next/");', 'globalThis.TURBOPACK;e.indexOf("/_next/");',
    ],
  };
  const entry = { ...VITE_ENTRY, framework: "next.js", tier: 2, buildCommand: "next build", outputDir: "out", htmlEntry: null };
  for (const [name, [built, stored]] of Object.entries(runtimes)) {
    setSandboxFactory(() => ({ ...buildEmitting(["_next/static/chunks/turbopack-a.js"])(), readFile: async () => built }));
    try {
      const out = await runBuild(ENV, entry, { "/package.json": "{}" });
      assert.equal(out["_next/static/chunks/turbopack-a.js"], stored, name);
    } finally {
      setSandboxFactory(null);
    }
  }
});

// Vite writes `/assets/x.png` into scripts and stylesheets, which the served HTML's
// rewrite never sees; under `/d/:id/` those requests leave the demo.
test("a Vite demo is built with a relative base, another framework's command is left alone", async () => {
  const commandFor = async (entry) => {
    const cmds = [];
    setSandboxFactory(() => {
      const sbx = buildEmitting(["index.html", "assets/index-a.js"])();
      return { ...sbx, exec: async (cmd) => { cmds.push(cmd); return sbx.exec(cmd); } };
    });
    try {
      await runBuild(ENV, entry, { "/package.json": "{}" });
    } finally {
      setSandboxFactory(null);
    }
    return cmds.find((cmd) => cmd.includes(" build"));
  };
  assert.match(await commandFor(VITE_ENTRY), /&& vite build --base=\.\/"$/);
  assert.match(
    await commandFor({ ...VITE_ENTRY, framework: "astro", tier: 2, buildCommand: "astro build", htmlEntry: null }),
    /&& astro build"$/,
  );
});
