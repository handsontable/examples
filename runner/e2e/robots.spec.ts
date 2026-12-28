import { expect, test } from "@playwright/test";

// Workers Assets and `vite preview` both answer a missing file with the app's HTML and a 200.
test("robots.txt is a real robots file that keeps crawlers out of demo artifacts", async ({ request }) => {
  const res = await request.get("/robots.txt");
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toContain("text/plain");
  const lines = (await res.text()).split("\n").map((l) => l.trim());
  expect(lines).toContain("User-agent: *");
  for (const path of ["/api/", "/d/", "/embed/"]) expect(lines).toContain(`Disallow: ${path}`);
});
