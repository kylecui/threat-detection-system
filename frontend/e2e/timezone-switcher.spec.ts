import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { setAuthState } from './helpers/auth';
import { gotoReady } from './helpers/ready';

test.use({ timezoneId: 'Asia/Tokyo' });

const header = (page: Page) => page.locator('.tds-header__actions');

async function selectZone(page: Page, zone: string, scope = header(page)) {
  await scope.getByRole('button', { name: /^Time zone:/ }).click();
  const menu = page.getByRole('dialog', { name: 'Time zone', exact: true });
  if (zone === 'auto') await menu.getByRole('button', { name: /^Follow browser/ }).click();
  else if (zone === 'custom') {
    const input = menu.getByRole('textbox', { name: 'Custom IANA time zone' });
    await input.fill('Europe/Berlin');
    await input.press('Enter');
  } else {
    const option = menu.getByRole('button', { name: new RegExp(`^${zone}\\s`) });
    await option.click();
  }
  await expect(menu).toBeHidden();
}

test('updates both heartbeat clocks in place and preserves the modal and selected tab', async ({ page }) => {
  await setAuthState(page, 'SUPER_ADMIN');
  await gotoReady(page, '/admin/customers');
  await page.locator('.tds-content').getByRole('tab', { name: 'Device Management' }).click();
  const row = page.getByRole('row').filter({ hasText: 'E2E-DEVICE-0001' });
  const receive = row.locator('time[datetime="2026-12-21T02:17:46.000Z"]');
  await expect(receive).toHaveText('2026-12-21 11:17:46');
  await selectZone(page, 'UTC');
  await expect(receive).toHaveText('2026-12-21 02:17:46');
  await row.getByRole('button', { name: 'Heartbeat History' }).click();
  const modal = page.getByRole('dialog', { name: /Device Data Status/ });
  const tab = modal.getByRole('tab', { name: 'Heartbeat History' });
  const cell = modal.getByRole('tabpanel').locator('time[datetime="2026-12-21T02:17:45.000Z"]');
  await expect(cell).toHaveText('2026-12-21 02:17:45');
  await cell.hover();
  await expect(cell).toHaveAttribute('title', /UTC: 2026-12-21 02:17:45Z\n2026-12-21T10:17:45\+08:00/);
  await modal.evaluate(node => node.setAttribute('data-e2e-instance', 'original'));
  for (const [zone, expected] of [
    ['Asia/Shanghai', '2026-12-21 10:17:45'],
    ['America/New_York', '2026-12-20 21:17:45'],
    ['custom', '2026-12-21 03:17:45'],
  ]) {
    await selectZone(page, zone, modal);
    await expect(cell).toHaveText(expected);
    await expect(modal).toHaveAttribute('data-e2e-instance', 'original');
    await expect(tab).toHaveAttribute('aria-selected', 'true');
  }
  await modal.getByRole('button', { name: 'Close', exact: true }).last().click();
  await selectZone(page, 'auto');
  await expect(receive).toHaveText('2026-12-21 11:17:46');
});

test('redraws the rendered trend axis from the existing snapshot', async ({ page }) => {
  await setAuthState(page, 'SUPER_ADMIN');
  await page.addInitScript(() => {
    const texts: string[] = [];
    Reflect.set(window, '__timezoneAxisTexts', texts);
    const draw = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth?) {
      if (/^\d{2}:\d{2}$/.test(text)) texts.push(text);
      if (maxWidth === undefined) draw.call(this, text, x, y);
      else draw.call(this, text, x, y, maxWidth);
    };
  });
  let snapshots = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/overview-snapshot')) snapshots += 1;
  });
  await gotoReady(page, '/overview');
  const chart = page.getByRole('img', { name: 'Threat trend line chart' });
  await expect(chart.locator('canvas')).toBeVisible({ timeout: 15_000 });
  const axis = () => page.evaluate(() => Reflect.get(window, '__timezoneAxisTexts') as string[]);
  await expect.poll(axis).toContain('09:00');
  const prior = snapshots;
  await chart.evaluate(node => node.setAttribute('data-e2e-instance', 'original'));
  await page.evaluate(() => (Reflect.get(window, '__timezoneAxisTexts') as string[]).splice(0));
  await selectZone(page, 'UTC');
  await expect.poll(axis).toContain('00:00');
  await expect(chart).toHaveAttribute('data-e2e-instance', 'original');
  expect(snapshots).toBe(prior);
});

test('recalculates a selected spring DST day and exports timestamps with the selected offset', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-03-08T12:00:00Z'));
  await setAuthState(page, 'SUPER_ADMIN');
  await gotoReady(page, '/investigate/threats');
  await page.locator('.ant-segmented-item').filter({ hasText: 'Detail View' }).click();
  await selectZone(page, 'UTC');

  const startsAt = (start: string, end: string) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname.endsWith('/assessment/assessments')
      && url.searchParams.get('start_time') === start
      && url.searchParams.get('end_time') === end && response.ok();
  });
  await page.getByPlaceholder('Start Date').click();
  const day = page.locator('.ant-picker-dropdown:visible td[title="2026-03-08"]').first();
  await day.click();
  const utcRequest = startsAt('2026-03-08T00:00:00.000Z', '2026-03-08T23:59:59.999Z');
  await day.click();
  await utcRequest;
  const localRequest = startsAt('2026-03-08T05:00:00.000Z', '2026-03-09T03:59:59.999Z');
  await selectZone(page, 'America/New_York');
  await localRequest;
  await expect(page.getByPlaceholder('Start Date')).toHaveValue('2026-03-08');
  await expect(page.getByPlaceholder('End Date')).toHaveValue('2026-03-08');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export JSON' }).click();
  const file = await (await download).path();
  const values: Array<{ assessmentTime: string }> = JSON.parse(await readFile(file!, 'utf8'));
  expect(values[0].assessmentTime).toMatch(/T\d{2}:\d{2}:\d{2}\.\d{3}-05:00$/);
  const csv = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  expect(await readFile((await (await csv).path())!, 'utf8')).toContain(values[0].assessmentTime);
});

test('keeps the preference through reload and a new sign-in', async ({ page }) => {
  const user = await setAuthState(page, 'SUPER_ADMIN');
  await gotoReady(page, '/overview');
  await selectZone(page, 'custom');
  await page.reload();
  await expect(header(page).getByRole('button', { name: 'Time zone: Europe/Berlin' })).toBeVisible();
  await page.getByRole('button', { name: 'User', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Logout' }).click();
  await expect(page).toHaveURL(/\/login/);
  expect(await page.evaluate(() => localStorage.getItem('tds-timezone'))).toBe('Europe/Berlin');
  await page.route('**/api/v1/auth/login', route => route.fulfill({
    json: { user, token: 'mock-token-second-sign-in', refreshToken: 'mock-refresh-second-sign-in' },
  }));
  await page.getByLabel('Username').fill('super-admin');
  await page.getByLabel('Password', { exact: true }).fill('fixture-password');
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(header(page).getByRole('button', { name: 'Time zone: Europe/Berlin' })).toBeVisible();
});
