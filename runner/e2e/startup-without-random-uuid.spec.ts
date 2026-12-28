import { expect, test } from "@playwright/test";
import { PRODUCTION_HOST } from "../apps/authoring/src/reportingGate.js";
import { stubShell } from "./helpers.js";

// The visitor id is minted only on the production host with `navigator.webdriver`
// off, so the built app is served under that host name. That also opens the real
// reporting gates: the resolver rule keeps any request no route caught offline.
test.use({ launchOptions: { args: ["--host-resolver-rules=MAP * ~NOTFOUND"] } });

// Lazy chunks can still be in flight when the test ends, and `route.fetch` then throws.
test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));

test("the app starts in a browser without crypto.randomUUID", async ({ page, baseURL }) => {
  const origin = `https://${PRODUCTION_HOST}`;
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() !== "GET") return route.fulfill({ status: 204 });
    // `vite preview` would proxy these to whatever worker runs locally.
    if (/^\/(api|telemetry)\//.test(url.pathname)) return route.fulfill({ status: 404, json: {} });
    return route.fulfill({ response: await route.fetch({ url: new URL(url.pathname, baseURL).href }) });
  });
  await stubShell(page);
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "webdriver", { get: () => false });
    delete (Crypto.prototype as Partial<Crypto>).randomUUID;
  });

  await page.goto(`${origin}/`);

  await expect(page.locator('section[aria-label="Preview"]')).toBeVisible();
  // Null when the reporting gate stayed closed, which would skip the mint under test.
  expect(await page.evaluate(() => sessionStorage.getItem("hot_sid"))).toMatch(/^s_[0-9a-f]{20}$/);
  expect(pageErrors).toEqual([]);
});
