// Stands in for `@cloudflare/sandbox` when the router runs under plain Node
// (see worker-hooks.mjs). Structural only: `proxyToSandbox()` answering null
// is the "not a preview URL" path every API request takes, and the `Sandbox`
// class exists so index.ts can extend and export it. `getSandbox()` throws on
// purpose — every route under test in mcp-routes.test.mjs must have answered
// (or refused) before any container is involved, and a test that reaches a
// sandbox anyway should fail loudly rather than silently no-op.
//
// `setSandboxFactory` scripts the next `getSandbox()` for a spec that drives
// `runBuild` directly (pipeline/snapshot-build.test.mjs). Unset — the default
// — keeps the loud throw every route spec relies on.

export class Sandbox {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  /** The SDK stops the container here; `idleStops` lets a spec see it was reached. */
  async onActivityExpired() {
    this.idleStops = (this.idleStops ?? 0) + 1;
  }

  async fetch() {
    return new Response("ok");
  }

  async containerFetch() {
    return new Response("ok");
  }

  /** Every SDK command reaches the container through `containerFetch`. */
  async exec() {
    await this.containerFetch("http://localhost:3000/api/execute");
    return { success: true, stdout: "", stderr: "" };
  }

  async setSleepAfter(sleepAfter) {
    this.sleepAfter = sleepAfter;
  }

  renewActivityTimeout() {}

  /** `alarms` lets a spec see that the SDK's own alarm loop still ran. */
  async alarm() {
    this.alarms = (this.alarms ?? 0) + 1;
  }

  /** A spec replaces `startAttempt` to script what the platform answers. */
  async startAndWaitForPorts(options) {
    this.starts = (this.starts ?? 0) + 1;
    await this.startAttempt?.(options);
  }

  async destroy() {
    this.destroys = (this.destroys ?? 0) + 1;
  }
}

let factory = null;

export function setSandboxFactory(fn) {
  factory = fn;
}

export function getSandbox(ns, id) {
  if (factory) return factory(ns, id);
  throw new Error(
    "getSandbox() called in a route test: this request should have been answered before any container was involved",
  );
}

export async function proxyToSandbox() {
  return null;
}
