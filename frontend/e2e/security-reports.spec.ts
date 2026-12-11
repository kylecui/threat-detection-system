import { expect, test } from '@playwright/test';
import { setAuthState } from './helpers/auth';

const customer = 'fixture-customer';
const reportId = '75801819-b617-4deb-9b7c-75437ac68cf0';
const path = '/api/v1/assessment/reports';

test('report center creates a scoped weekly report and downloads a binary artifact', async ({ page }) => {
  await setAuthState(page, 'SUPER_ADMIN', undefined, 'zh-CN');
  let payload: unknown;
  await page.route(`**${path}**`, async route => {
    const request=route.request();
    const url=new URL(request.url());
    expect(url.searchParams.get('customer_id')).toBe(customer);
    if (request.method()==='POST') {
      payload=request.postDataJSON();
      await route.fulfill({ status:201, json:{ id:reportId } });
    } else if (url.pathname.endsWith('/export')) {
      await route.fulfill({ contentType:'application/pdf', body:Buffer.from('%PDF-1.4\nfixture-report\n%%EOF') });
    } else if (url.pathname.endsWith('/'+reportId)) {
      await route.fulfill({ json:{ document:{ title:'周期安全态势报表', scope:'测试客户', period:'UTC', summary:'结构化摘要', sections:[] } } });
    } else {
      await route.fulfill({ json:[] });
    }
  });
  await page.goto('/investigate/reports?customer='+customer);
  await page.getByRole('button',{name:'生成报表',exact:true}).click();
  await expect(page.getByText('结构化摘要',{exact:true})).toBeVisible();
  expect(payload).toEqual({ kind:'WEEKLY', locale:'zh-CN' });
  const download=page.waitForEvent('download');
  await page.getByRole('button',{name:'PDF',exact:true}).click();
  expect((await download).suggestedFilename()).toBe(`security-report-${reportId}.pdf`);
});

test('scheduled webhook warns about its destination before saving', async ({ page }) => {
  await setAuthState(page,'SUPER_ADMIN',undefined,'zh-CN');
  let saved: unknown;
  await page.route(`**${path}**`, async route => {
    if (route.request().method()==='PUT') {
      saved=route.request().postDataJSON();
      await route.fulfill({status:204});
    } else await route.fulfill({json:[]});
  });
  await page.goto('/investigate/reports?customer='+customer);
  await page.getByRole('button',{name:'配置定时任务'}).first().click();
  await page.getByRole('checkbox',{name:'周报',exact:true}).check();
  await page.getByRole('checkbox',{name:'使用客户现有 Webhook 推送'}).check();
  await expect(page.getByText(/报表摘要和访问链接将发送到/)).toBeVisible();
  expect(saved).toBeUndefined();
  await page.getByRole('button',{name:'确认保存'}).click();
  await expect.poll(()=>saved).toMatchObject({enabled:true,notify:true});
});

test('customer users cannot open or query the triage board', async ({ page }) => {
  await setAuthState(page,'CUSTOMER_USER',{customerId:customer},'zh-CN');
  let queried=false;
  await page.route(`**${path}/triage**`, async route => {
    queried=true;
    await route.fulfill({ status:403 });
  });
  await page.goto('/investigate/triage');
  await expect(page).not.toHaveURL(/\/investigate\/triage/);
  await expect(page.getByRole('heading',{name:'客户风险分诊'})).toHaveCount(0);
  expect(queried).toBe(false);
});
