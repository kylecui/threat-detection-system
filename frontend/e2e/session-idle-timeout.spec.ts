import { expect, test, type Page } from "@playwright/test";
import { setAuthState } from "./helpers/auth";
import { gotoReady, waitForAppReady } from "./helpers/ready";

const idleMs = 60_000;

function idleNotice(page: Page) {
  return page.locator(".ant-notification-topRight .ant-notification-notice-warning")
    .filter({ hasText: "Signed out due to inactivity. Please sign in again." });
}

async function startSession(page: Page) {
  await page.clock.install();
  await setAuthState(page, "SUPER_ADMIN", undefined, "en-US", idleMs);
  const calls = { refresh: 0, logout: 0, keepalive: 0, protected: 0 };
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/refresh")) {
      calls.refresh++;
      await route.fulfill({ status: 401, json: { code: "SESSION_EXPIRED" } });
      return;
    }
    if (path.endsWith("/auth/logout")) calls.logout++;
    else if (path.endsWith("/auth/keepalive")) calls.keepalive++;
    else if (!path.includes("/auth/") && route.request().headers().authorization) calls.protected++;
    await route.fallback();
  });
  await gotoReady(page, "/overview");
  return calls;
}

test("signs out once after inactivity and does not repeat the notice on reload", async ({ page }) => {
  const calls = await startSession(page);

  await page.clock.fastForward(idleMs + 1);
  await expect(page).toHaveURL(/\/login$/);
  await expect(idleNotice(page)).toHaveCount(1);
  await expect(page.locator("form .ant-alert-warning")).toHaveCount(0);
  await expect.poll(() => calls.logout).toBe(1);
  expect(calls.refresh).toBe(0);

  await page.clock.fastForward(5_000);
  await expect(idleNotice(page)).toHaveCount(0);
  await page.reload();
  await waitForAppReady(page);
  await expect(idleNotice(page)).toHaveCount(0);
  expect(calls.logout).toBe(1);
});

test("an already idle session is rejected on reload before any protected read or refresh", async ({ page }) => {
  const calls = await startSession(page);
  const now = await page.evaluate(() => {
    const now = Date.now();
    const jwt = btoa(JSON.stringify({ iat: Math.floor(now / 1000), exp: Math.floor((now + 30_000) / 1000) }));
    localStorage.setItem("token", `header.${jwt}.signature`);
    return now;
  });
  const priorProtected = calls.protected;
  await page.clock.setSystemTime(now + idleMs + 10);
  await page.reload();

  await expect(page).toHaveURL(/\/login$/);
  await expect(idleNotice(page)).toHaveCount(1);
  await expect.poll(() => calls.logout).toBe(1);
  expect(calls.refresh).toBe(0);
  expect(calls.protected).toBe(priorProtected);
  expect(await page.evaluate(() => localStorage.getItem("token"))).toBeNull();
});

test("trusted user input pushes back the idle deadline and sends keepalive", async ({ page }) => {
  const calls = await startSession(page);
  await page.clock.fastForward(35_000);
  await page.keyboard.press("Shift");
  await page.clock.fastForward(30_000);
  await expect(page).toHaveURL(/\/overview$/);
  await expect.poll(() => calls.keepalive).toBeGreaterThan(0);
  expect(calls.logout).toBe(0);

  await page.clock.fastForward(35_000);
  await expect(page).toHaveURL(/\/login$/);
  await expect(idleNotice(page)).toHaveCount(1);
  expect(calls.refresh).toBe(0);
});
