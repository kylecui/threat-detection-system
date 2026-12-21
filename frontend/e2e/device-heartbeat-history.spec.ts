import { expect, test } from "@playwright/test";
import type { DeviceHeartbeat } from "../src/types";
import { setAuthState } from "./helpers/auth";
import { DEVICE_HEARTBEATS, page as fixturePage } from "./helpers/apiFixtures";
import { gotoReady } from "./helpers/ready";

test.use({ timezoneId: "UTC" });

test("shows both heartbeat clocks, pages through records, and marks silent reads", async ({ page }) => {
  await page.clock.install();
  await setAuthState(page, "SUPER_ADMIN");
  await page.route(/\/devices\/[^/?]+\/heartbeats(?:\?|$)/, async route => {
    const pageIndex = Number(new URL(route.request().url()).searchParams.get("page"));
    const entries: DeviceHeartbeat[] = pageIndex === 0 ? DEVICE_HEARTBEATS : [{
      ...DEVICE_HEARTBEATS[0], id: "v2:5", sentAt: "2026-12-21T02:12:02Z",
    }];
    await route.fulfill({ json: { ...fixturePage(entries), number: pageIndex, totalElements: 21, totalPages: 2 } });
  });
  await gotoReady(page, "/admin/customers");
  await page.locator(".tds-content").getByRole("tab", { name: "Device Management" }).click();
  const device = page.getByRole("row").filter({ hasText: "E2E-DEVICE-0001" });
  await expect(device.getByText(/02:17:46/)).toBeVisible();

  await device.getByRole("button", { name: "Heartbeat History" }).click();
  const dialog = page.getByRole("dialog");
  const history = dialog.getByRole("tabpanel", { name: "Heartbeat History" });
  await expect(dialog.getByRole("tab", { name: "Heartbeat History" })).toHaveAttribute("aria-selected", "true");
  await expect(history.getByRole("columnheader", { name: "Heartbeat Sent Time" })).toBeVisible();
  await expect(history.getByRole("columnheader", { name: "Heartbeat Received Time" })).toBeVisible();
  await expect(history.getByRole("cell", { name: /02:17:45/ }).locator("time[title]")).toHaveAttribute(
    "title", `UTC: 2026-12-21 02:17:45Z\n${DEVICE_HEARTBEATS[0].rawTime}`,
  );
  await expect(history.getByRole("cell", { name: /02:17:46/ })).toBeVisible();
  await expect(history.getByRole("row").filter({ has: page.getByRole("cell", { name: "V1", exact: true }) })
    .getByRole("cell").first()).toHaveText("-");

  const poll = page.waitForRequest(request => request.url().includes("/heartbeats")
    && request.headers()["x-tds-background"] === "1");
  await page.clock.fastForward(15_050);
  await poll;

  const secondPage = page.waitForRequest(request => request.url().includes("/heartbeats")
    && new URL(request.url()).searchParams.get("page") === "1");
  await history.locator(".ant-pagination-item-2 a").click();
  expect((await secondPage).headers()["x-tds-background"]).toBeUndefined();
  await expect(history.getByRole("cell", { name: /02:12:02/ })).toBeVisible();
  await dialog.getByRole("tab", { name: "Raw Attack Events" }).click();
  await expect(dialog.getByRole("cell").filter({ hasText: "203.0.113.10" })).toBeVisible();
});
