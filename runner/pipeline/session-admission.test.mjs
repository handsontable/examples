// The live-preview Durable Object asks the platform for a container before any
// file is written, so a full pool is refused in seconds instead of after the
// SDK's own retry budget, and a session closed during the wait boots nothing.

import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

import { makeEnv } from "./fixtures/worker-harness.mjs";

register("./fixtures/worker-hooks.mjs", import.meta.url);

const { Sandbox } = await import("../workers/api/src/index.ts");

const CAPACITY = "Maximum number of running container instances exceeded. Try again later, or try configuring a higher value for max_instances";
const NO_INSTANCE = "There is no container instance that can be provided to this Durable Object, try again later";

function admission(t, startAttempt) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const stored = new Map();
  const object = new Sandbox({
    storage: { get: async (k) => stored.get(k), put: async (k, v) => { stored.set(k, v); } },
    waitUntil: () => {},
  }, makeEnv().env);
  object.startAttempt = startAttempt;
  const startedAt = Date.now();
  let outcome = null;
  let endedAt = null;
  const done = object.admitContainer().then((value) => { outcome = value; endedAt = Date.now(); });
  /** Advance the clock one second at a time, letting the loop react in between. */
  const advance = async (seconds) => {
    for (let i = 0; i < seconds; i += 1) {
      for (let j = 0; j < 5; j += 1) await new Promise((resolve) => setImmediate(resolve));
      if (outcome !== null) return;
      t.mock.timers.tick(1000);
    }
    for (let j = 0; j < 5; j += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  return { object, done, advance, outcome: () => outcome, elapsedMs: () => endedAt - startedAt };
}

/** A start that hangs until its caller aborts it, like a container that never answers. */
const hangs = ({ cancellationOptions }) =>
  new Promise((_, reject) => {
    cancellationOptions.abort.addEventListener("abort", () => reject(new Error("Container request aborted.")));
  });

test("a pool that stays full is refused after 10 s, and the slot request is dropped", async (t) => {
  const h = admission(t, async () => { throw new Error(CAPACITY); });
  await h.advance(30);
  assert.equal(h.outcome(), "at_capacity");
  assert.equal(h.elapsedMs(), 10_000);
  assert.equal(h.object.starts, 5, "asked at 0, 2, 4, 6 and 8 s; an attempt at the limit could only be thrown away");
  assert.equal(h.object.destroys, 1, "a late instance must not hold a slot for a refused session");
});

test("a slot that frees during the wait is taken", async (t) => {
  let attempts = 0;
  const h = admission(t, async () => { if (++attempts < 3) throw new Error(CAPACITY); });
  await h.advance(30);
  assert.equal(h.outcome(), "ready");
  assert.equal(h.object.destroys ?? 0, 0);
});

test("a slot won late in the wait still gets time to boot", async (t) => {
  let attempts = 0;
  const h = admission(t, async () => {
    if (++attempts < 5) throw new Error(CAPACITY);
    await new Promise((resolve) => setTimeout(resolve, 7000));
  });
  await h.advance(30);
  assert.equal(h.outcome(), "ready");
  assert.equal(h.elapsedMs(), 15_000, "won at 8 s, booted for 7 s");
  assert.equal(h.object.destroys ?? 0, 0);
});

test("a full pool that hangs instead of refusing is cut at 20 s", async (t) => {
  let attempts = 0;
  const h = admission(t, async (options) => {
    if (++attempts === 1) throw new Error(CAPACITY);
    await hangs(options);
  });
  await h.advance(30);
  assert.equal(h.outcome(), "at_capacity");
  assert.equal(h.elapsedMs(), 20_000);
});

test("a container that never starts is refused after 60 s", async (t) => {
  const h = admission(t, hangs);
  await h.advance(90);
  assert.equal(h.outcome(), "container_starting");
  assert.equal(h.elapsedMs(), 60_000);
});

test("a start that ignores its abort signal cannot stretch the wait", async (t) => {
  const h = admission(t, () => new Promise(() => {}));
  await h.advance(90);
  assert.equal(h.outcome(), "container_starting");
  assert.equal(h.elapsedMs(), 60_000);
});

test("no instance to give is waited out for 60 s, not read as a full pool", async (t) => {
  const h = admission(t, async () => { throw new Error(NO_INSTANCE); });
  await h.advance(90);
  assert.equal(h.outcome(), "container_starting");
});

test("closing the session stops the wait and no start follows", async (t) => {
  for (const start of [hangs, async () => { throw new Error(CAPACITY); }]) {
    const h = admission(t, start);
    await h.advance(3);
    await h.object.destroy();
    await h.done;
    assert.equal(h.outcome(), "closed");
    const starts = h.object.starts;
    t.mock.timers.tick(60_000);
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.object.starts, starts);
    t.mock.timers.reset();
  }
});

test("a session closed before the create reached it never starts a container", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const object = new Sandbox({ storage: { get: async () => undefined, put: async () => {} }, waitUntil: () => {} }, makeEnv().env);
  await object.destroy();
  assert.equal(await object.admitContainer(), "closed");
  assert.equal(object.starts ?? 0, 0);
});

test("a start that can never succeed is thrown at once", async () => {
  const object = new Sandbox({ storage: { get: async () => undefined, put: async () => {} }, waitUntil: () => {} }, makeEnv().env);
  object.startAttempt = async () => { throw new Error("The container ran out of memory"); };
  await assert.rejects(object.admitContainer(), /ran out of memory/);
  assert.equal(object.starts, 1);
});
