// A session the server ended because its container went idle answers the
// keepalive with 410 `session_slept`. The preview frame is dead by then, so the
// visitor must get the error card (with "Restart preview") instead of a silent,
// frozen demo. A plain 410 (the session was closed elsewhere) stays silent.
// Same harness shape as `monitor-stderr-relay.test.mjs`.

import test from "node:test";
import assert from "node:assert/strict";
import { ContainerRuntime } from "../packages/runtime/dist/container.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

const ENTRY = {
  framework: "angular",
  displayName: "Angular",
  tier: 2,
  engine: "container",
  sandpackTemplate: null,
  sandpackEnvironment: null,
  container: "angular",
  htWrappers: [],
  entry: "/src/app/app.component.ts",
  htmlEntry: null,
  devCommand: "dev",
  buildCommand: "build",
  outputDir: "dist",
  outputGlob: null,
  staticExport: true,
  spaMode: false,
  port: 4200,
  installCommand: "install",
  htCoreRange: null,
  minCoreMajor: null,
  fileCount: 2,
  assets: [],
  skipped: [],
  files: {},
};

const PREVIEW_URL = "https://4200-angular-abc.preview.test/";
const KEEPALIVE_MS = 5;

const okResponse = () => ({
  ok: true,
  status: 200,
  json: () => Promise.resolve({ ready: true, log: "" }),
  text: () => Promise.resolve(JSON.stringify({ ready: true, log: "" })),
  clone() {
    return this;
  },
});

const goneResponse = (body) => ({
  ok: false,
  status: 410,
  json: () => Promise.resolve(body),
  text: () => Promise.resolve(JSON.stringify(body)),
  clone() {
    return this;
  },
});

/** A pointed runtime whose keepalive runs on the test's fake `setInterval`, so a tick
 *  happens when `answerWith` advances the clock, not when the machine gets to it.
 *  `answerWith` switches what the status route returns. */
async function pointedRuntime(t) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const fetchBefore = globalThis.fetch;
  const windowBefore = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };

  let next = okResponse;
  const fetches = [];
  globalThis.fetch = (url) => {
    fetches.push(url);
    return Promise.resolve(next());
  };

  const iframe = { src: "", addEventListener() {}, removeEventListener() {} };
  const runtime = new ContainerRuntime(ENTRY, { iframe, apiBase: "https://api.test", renderGraceMs: 1, keepaliveMs: KEEPALIVE_MS });
  const restore = () => {
    try {
      runtime.dispose();
    } finally {
      globalThis.fetch = fetchBefore;
      globalThis.window = windowBefore;
    }
  };
  const errors = [];
  runtime.onError((err) => errors.push(err));

  try {
    runtime.sessionId = "s1";
    runtime.port = 4200;
    runtime.previewUrl = PREVIEW_URL;
    runtime.poll();
    await settle();
    await settle();
    assert.equal(iframe.src, PREVIEW_URL, "the port answered, so the frame is pointed and the keepalive starts");
  } catch (err) {
    restore();
    throw err;
  }

  const pings = () => fetches.filter((url) => url.includes("/status?port=")).length;

  /** Fire one keepalive tick answered with `make()` and wait until it was consumed. */
  const answerWith = async (make) => {
    next = make;
    const before = pings();
    t.mock.timers.tick(KEEPALIVE_MS);
    // The interval callback calls `fetch` synchronously, so the tick is visible at once.
    if (pings() === before) throw new Error("the keepalive never ticked");
    for (let i = 0; i < 5; i += 1) await settle();
  };

  const setNext = (make) => { next = make; };

  return { runtime, iframe, errors, answerWith, setNext, pings, restore };
}

test("a keepalive 410 session_slept surfaces the server's sentence and stops pinging", async (t) => {
  const h = await pointedRuntime(t);
  try {
    const message = "This demo was paused after a few minutes without activity. Restart the preview to continue.";
    await h.answerWith(() => goneResponse({ error: "session_slept", message }));

    assert.equal(h.errors.length, 1, "one error for the card");
    assert.equal(h.errors[0].message, message);
    assert.equal(h.errors[0].status, 410);
    assert.equal(h.iframe.src, "about:blank", "the dead preview is cleared, as for a budget close");

    const pingsAfter410 = h.pings();
    t.mock.timers.tick(KEEPALIVE_MS * 3);
    assert.equal(h.pings(), pingsAfter410, "a slept session is not pinged again");
  } finally {
    h.restore();
  }
});

test("a plain keepalive 410 (closed elsewhere) stays silent", async (t) => {
  const h = await pointedRuntime(t);
  try {
    await h.answerWith(() => goneResponse({ error: "session closed" }));
    assert.equal(h.errors.length, 0);
    assert.equal(h.iframe.src, PREVIEW_URL);
  } finally {
    h.restore();
  }
});

/** A `document` whose visibility the test switches. */
function fakeDocument(t) {
  const listeners = new Set();
  const before = globalThis.document;
  const doc = {
    visibilityState: "visible",
    addEventListener: (type, fn) => { if (type === "visibilitychange") listeners.add(fn); },
    removeEventListener: (type, fn) => { if (type === "visibilitychange") listeners.delete(fn); },
  };
  globalThis.document = doc;
  t.after(() => { globalThis.document = before; });
  const show = (state) => {
    doc.visibilityState = state;
    for (const fn of [...listeners]) fn();
  };
  return Object.assign(show, { listeners });
}

test("coming back to the tab pings at once, so a slept demo says so without a minute's wait", async (t) => {
  const show = fakeDocument(t);
  const h = await pointedRuntime(t);
  try {
    const before = h.pings();
    show("hidden");
    assert.equal(h.pings(), before, "hiding the tab is not activity");
    h.setNext(() => goneResponse({ error: "session_slept", message: "Paused. Restart the preview." }));
    show("visible");
    assert.equal(h.pings(), before + 1);
    for (let i = 0; i < 5; i += 1) await settle();
    assert.equal(h.errors.length, 1);

    show("hidden");
    show("visible");
    assert.equal(h.pings(), before + 1, "an ended session is not pinged again");
  } finally {
    h.restore();
  }
});

test("a tick and a tab coming back can overlap, and the end is reported once", async (t) => {
  const show = fakeDocument(t);
  const h = await pointedRuntime(t);
  try {
    h.setNext(() => goneResponse({ error: "session_slept", message: "Paused. Restart the preview." }));
    const before = h.pings();
    show("visible");
    t.mock.timers.tick(KEEPALIVE_MS);
    assert.equal(h.pings(), before + 2, "both requests are in flight");
    for (let i = 0; i < 5; i += 1) await settle();
    assert.equal(h.errors.length, 1);
  } finally {
    h.restore();
  }
});

test("a disposed runtime does not ping when the tab comes back", async (t) => {
  const show = fakeDocument(t);
  const h = await pointedRuntime(t);
  try {
    assert.equal(show.listeners.size, 1);
    h.runtime.dispose();
    assert.equal(show.listeners.size, 0, "the page must not keep a disposed runtime alive");
    const before = h.pings();
    show("visible");
    assert.equal(h.pings(), before);
  } finally {
    h.restore();
  }
});
