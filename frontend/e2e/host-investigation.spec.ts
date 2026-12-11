import { expect, test } from '@playwright/test';
import { setAuthState } from './helpers/auth';

const mac = '00:00:0C:12:34:56';
const asset = {
  mac, ip: '192.0.2.44', vlanId: 7, newUnknown: false, sniffing: true,
  isDecoy: false, assetName: '核心交换区终端', businessTag: '值班',
};
const entity = {
  customerId: 'fixture-customer', mac, identity: { ip: asset.ip, vlanId: 7 },
  assessment: { threatLevel: 'HIGH', threatScore: 80 }, apt: { inferredAttackPhase: 'RECON', decayAccumulatedScore: 9 },
  note: { assetName: asset.assetName, businessTag: asset.businessTag },
  events: [{ eventId: 'fixture-event', eventType: 'sniffer', occurredAt: '2026-12-01T09:30:00Z',
    severity: 'HIGH', actorIp: asset.ip, targetIp: '192.0.2.45', allowlisted: false, detailJson: {},
    mitre: [{ id: 'T1040', tactic: 'TA0007', evidence: 'promiscuous-response' }] }],
  controlDevices: [], background: [], hasMore: false,
};

test.describe('host investigation', () => {
  test('asset MAC opens the scoped storyline and a read-only user sees no write actions', async ({ page }) => {
    await setAuthState(page, 'CUSTOMER_USER', { customerId: 'fixture-customer' }, 'zh-CN');
    await page.route('**/api/v1/assessment/hosts**', async route => {
      const url = new URL(route.request().url());
      expect(url.searchParams.get('customer_id')).toBe('fixture-customer');
      await route.fulfill({ json: url.pathname.endsWith('/hosts') ? { items: [asset], hasMore: false } : entity });
    });
    await page.goto('/investigate/assets');
    await expect(page.getByRole('heading', { name: '内网资产台账' })).toBeVisible();
    await expect(page.getByText('Cisco', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: mac, exact: true }).click();
    await expect(page.getByRole('heading', { name: asset.assetName })).toBeVisible();
    await expect(page.getByText('T1040', { exact: true })).toBeVisible();
    await expect(page.getByText('RECON', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '加白名单' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '设备处置' })).toHaveCount(0);
  });

  test('requires user confirmation and binds the confirmed whitelist to the current MAC', async ({ page }) => {
    await setAuthState(page, 'SUPER_ADMIN', undefined, 'zh-CN');
    let submitted: { mac?: string; confirmed?: boolean } | undefined;
    await page.route('**/api/v1/assessment/hosts/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/allowlist')) {
        submitted = route.request().postDataJSON();
        expect(url.searchParams.get('customer_id')).toBe('fixture-customer');
        await route.fulfill({ status: 201, json: { id: 15 } });
      } else {
        await route.fulfill({ json: entity });
      }
    });
    await page.goto('/investigate/hosts/' + encodeURIComponent(mac) + '?customer=fixture-customer');
    await page.getByRole('button', { name: '加白名单', exact: true }).click();
    await expect(page.getByText(/有效期内，匹配该客户/)).toBeVisible();
    expect(submitted).toBeUndefined();
    await page.getByRole('button', { name: '确认加白', exact: true }).click();
    await expect.poll(() => submitted).toMatchObject({ mac, confirmed: true });
  });

  for (const permitted of [true, false]) {
    test(`device disposition checks the device authorization when ${permitted ? 'granted' : 'denied'}`, async ({ page }) => {
      await setAuthState(page, 'SUPER_ADMIN', undefined, 'zh-CN');
      await page.route('**/api/v1/assessment/hosts/**', route =>
        route.fulfill({ json: { ...entity, controlDevices: ['fixture-serial'] } }));
      let checked = false;
      await page.route('**/api/v1/device-control/fixture-customer/fixture-serial/**', async route => {
        if (new URL(route.request().url()).pathname.endsWith('/readiness')) {
          await route.fulfill({ json: { enabled: true, ready: true } });
        } else if (route.request().method() === 'POST') {
          expect(route.request().postDataJSON()).toMatchObject({ action: 'capabilities', params: {} });
          await route.fulfill({ json: { requestId: 'capability-fixture', action: 'capabilities', phase: 'broker_acked' } });
        } else {
          checked = true;
          await route.fulfill({ json: [{ requestId: 'capability-fixture', action: 'capabilities',
            phase: permitted ? 'completed' : 'rejected',
            result: permitted ? { result: { actions: ['candidates.pull', 'candidates.approve'] } } : { error: 'device_scope_not_authorized' },
          }] });
        }
      });
      await page.goto('/investigate/hosts/' + encodeURIComponent(mac) + '?customer=fixture-customer');
      await expect(page.getByRole('heading', { name: asset.assetName })).toBeVisible();
      await expect.poll(() => checked).toBe(true);
      const disposition = page.getByRole('button', { name: '设备处置', exact: true });
      if (permitted) await expect(disposition).toBeVisible();
      else await expect(disposition).toHaveCount(0);
    });
  }
});
