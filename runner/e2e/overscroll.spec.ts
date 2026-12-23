import { test, expect } from "@playwright/test";
import { abortSandpackHosts } from "./helpers";

// A touchpad swipe that reaches the edge of a demo's grid chains out of the preview
// iframe to the app's document, where the browser takes it as its Back gesture.
// Playwright cannot perform that gesture, so this asserts the property that stops it
// in Chrome and Firefox (desktop Safari may ignore it, WebKit bug 240183),
// on the element the browser reads it from (the root, not `body`). The vertical axis
// must stay untouched.

test("the app document contains horizontal overscroll only", async ({ page }) => {
  await abortSandpackHosts(page);
  await page.goto("/?example=react");
  await expect(page.locator("iframe[title='Demo preview']")).toBeVisible();

  const overscroll = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return { x: style.overscrollBehaviorX, y: style.overscrollBehaviorY };
  });

  expect(overscroll).toEqual({ x: "none", y: "auto" });
});
