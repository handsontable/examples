// `POST /api/session` when the platform will not give the session a container:
// the visitor gets the matching 503 at once, and no file write runs. Each write
// against a missing container costs one full SDK retry budget (about 140 s).

import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

import { ctx, makeEnv } from "./fixtures/worker-harness.mjs";
import { setSandboxFactory } from "./fixtures/cloudflare-sandbox-stub.mjs";

register("./fixtures/worker-hooks.mjs", import.meta.url);

const { default: worker } = await import("../workers/api/src/index.ts");
const { atCapacityMessage, containerStartingMessage } = await import("../workers/api/src/session-lifecycle.ts");

const CAPACITY = "Maximum number of running container instances exceeded. Try again later, or try configuring a higher value for max_instances";
const NO_INSTANCE = "There is no container instance that can be provided to this Durable Object, try again later";

/** Two nested directories, the shape that used to cost three retry budgets. */
const FILES = {
  "package.json": JSON.stringify({ name: "demo" }),
  "src/main.ts": "export {};",
  "src/app/app.component.ts": "export {};",
};

function harness(overrides = {}) {
  const { env } = makeEnv();
  const points = [];
  env.RUNNER_EVENTS = { writeDataPoint: (p) => points.push(p) };
  env.PREVIEW_HOST = "demos.handsontable.com";
  const rpcs = [];
  const record = (name, result) => async () => { rpcs.push(name); return result; };
  const sandbox = {
    admitContainer: record("admitContainer", "ready"),
    setFramework: async () => {},
    mkdir: record("mkdir"),
    writeFile: record("writeFile"),
    deleteFile: record("deleteFile"),
    exec: record("exec", { success: true, stdout: "", stderr: "" }),
    startProcess: record("startProcess"),
    exposePort: record("exposePort", { url: "https://preview.test/session" }),
    destroy: record("destroy"),
  };
  for (const [name, fn] of Object.entries(overrides)) {
    sandbox[name] = fn && (async () => { rpcs.push(name); return fn(); });
  }
  setSandboxFactory(() => sandbox);
  const create = async () => {
    const res = await worker.fetch(new Request("https://demos.handsontable.com/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ framework: "angular", files: FILES, sessionId: "angular-test" }),
    }), env, ctx);
    return { status: res.status, body: await res.json() };
  };
  const outcomes = () => points.filter((p) => p.indexes[0] === "session.start").map((p) => p.blobs[7]);
  return { env, rpcs, create, outcomes };
}

test("a full pool is refused before any file is written", async () => {
  const h = harness({ admitContainer: () => "at_capacity" });
  const { status, body } = await h.create();
  assert.equal(status, 503);
  assert.deepEqual(body, { error: "at_capacity", message: atCapacityMessage });
  assert.deepEqual(h.rpcs, ["admitContainer"]);
  assert.deepEqual(h.outcomes(), ["at_capacity"]);
});

test("a container that did not start in time is refused before any file is written", async () => {
  const h = harness({ admitContainer: () => "container_starting" });
  const { status, body } = await h.create();
  assert.equal(status, 503);
  assert.deepEqual(body, { error: "container_starting", message: containerStartingMessage });
  assert.deepEqual(h.rpcs, ["admitContainer"]);
  assert.deepEqual(h.outcomes(), ["container_starting"]);
});

test("a session closed during the wait answers 410, also before its tombstone is readable", async () => {
  const h = harness({ admitContainer: () => "closed" });
  const { status } = await h.create();
  assert.equal(status, 410);
  assert.deepEqual(h.rpcs, ["admitContainer", "destroy"]);
  assert.equal(await h.env.CACHE.get("session-tombstone:angular-test"), "destroyed");
  assert.deepEqual(h.outcomes(), []);
});

test("a capacity error from the first directory stops the create", async () => {
  const h = harness({ mkdir: () => { throw new Error(CAPACITY); } });
  const { status, body } = await h.create();
  assert.equal(status, 503);
  assert.equal(body.error, "at_capacity");
  assert.deepEqual(h.rpcs, ["admitContainer", "mkdir"], "one directory tried, no second directory and no write");
});

test("losing the instance after admission is a 503, not the platform's words in a 500", async () => {
  const h = harness({ mkdir: () => { throw new Error(NO_INSTANCE); } });
  const { status, body } = await h.create();
  assert.equal(status, 503);
  assert.equal(body.error, "container_starting");
  assert.deepEqual(h.rpcs, ["admitContainer", "mkdir"]);
});

test("an admission call that fails leaves the create to the SDK's own start", async () => {
  for (const admitContainer of [undefined, () => { throw new Error("Durable Object reset"); }]) {
    const h = harness({ admitContainer });
    const { status, body } = await h.create();
    assert.equal(status, 200);
    assert.equal(body.previewUrl, "https://preview.test/session");
    assert.ok(h.rpcs.includes("writeFile"));
  }
});
