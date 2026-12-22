import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setAuthState } from "./helpers/auth";
import { gotoReady } from "./helpers/ready";

const baseToken = "a".repeat(64);
const serial = "E2E-DEVICE-0001";
const capabilities = {
  requestId: "capabilities", action: "capabilities", phase: "completed",
  result: { result: { actions: ["config.read", "config.validate", "config.draft", "config.push"] } },
};
type Submitted = { action: string; params: Record<string, unknown>; headers: Record<string, string> };
async function openEditor(page: Page, role: "SUPER_ADMIN" | "CUSTOMER_ADMIN") {
  await setAuthState(page, role, { customerId: "e2e-customer" }, "zh-CN");
  const baseline = await readFile(resolve(__dirname, "fixtures/base-beta45.yaml"), "utf8");
  const requests: Submitted[] = [];
  await page.route("**/api/v1/device-control/**", async route => {
    const request=route.request();
    const path=new URL(request.url()).pathname;
    if (path.endsWith("/readiness")) return route.fulfill({json:{enabled:true,ready:true}});
    if (path.endsWith("/events/stream")) return route.fulfill({status:204});
    if (path.endsWith("/events")) return route.fulfill({json:{items:[],nextCursor:"0",hasMore:false}});
    if (request.method()==="POST") {
      const body=request.postDataJSON();
      requests.push({ action:body.action,params:body.params,headers:request.headers() });
      const rev=requests.length+5;
      return route.fulfill({json:{requestId:"draft-"+rev,action:body.action,phase:"broker_acked"}});
    }
    const state = {requestId:"observed",action:"config.read",phase:"completed",result:{result:{
      observed:{id:3,yamlText:baseline},etag:"5",baseToken,
    }}};
    const completed = requests.flatMap((operation,index)=>operation.action==="config.draft"? [{
      requestId:"draft-"+(index+6),action:"config.draft",phase:"completed",
      result:{result:{id:index+6,baseToken,yamlText:operation.params.yaml_text}},
    }]:[]);
    return route.fulfill({json:[...completed.reverse(),state,capabilities]});
  });
  await gotoReady(page,"/operate/device-control");
  const device=page.getByRole("row").filter({hasText:serial});
  await device.getByRole("button",{name:"设备控制",exact:true}).click();
  const drawer=page.getByRole("dialog").filter({hasText:"设备控制 · "+serial});
  await expect(drawer.getByRole("tab",{name:"哨兵与防护名单"})).toBeVisible();
  return {drawer,requests,baseline};
}

test("beta.45 structured editor preserves credentials, previews masking, blocks invalid values and confirms L2", async ({page}) => {
  const {drawer,requests}=await openEditor(page,"CUSTOMER_ADMIN");
  await expect(drawer.getByRole("tab")).toHaveCount(6);
  await expect(drawer.getByLabel("完整YAML配置")).toHaveCount(0);
  await drawer.getByRole("tab",{name:"eBPF 模块与系统基线"}).click();
  await drawer.getByText("L1 系统 / 网口 / 通道高危区").click();
  await expect(drawer.getByRole("switch",{name:"解锁 L1 单机高危编辑"})).toHaveCount(0);
  await expect(drawer.getByLabel("mqtt_sub.keepalive_sec",{exact:true})).toBeDisabled();
  await drawer.getByRole("tab",{name:"哨兵与防护名单"}).click();
  const field=drawer.getByLabel("fake_mac_pool.prefix",{exact:true});
  await field.fill("invalid");
  await expect(drawer.getByRole("button",{name:"保存草稿",exact:true})).toBeDisabled();
  await expect(drawer.getByText("配置预检未通过")).toBeVisible();
  await field.fill("02:34:56");
  await drawer.getByText("只读 YAML 与变更 Diff",{exact:true}).click();
  const preview=drawer.getByLabel("脱敏只读 YAML");
  await expect(preview).toContainText("••••••••");
  await expect(preview).not.toContainText("synthetic-broker-password");
  await expect(drawer.getByText(/→ 02:34:56/)).toBeVisible();
  await drawer.getByRole("button",{name:"保存草稿",exact:true}).click();
  await expect.poll(()=>requests.length).toBe(1);
  expect(requests[0].params.yaml_text).toContain("synthetic-broker-password");
  expect(requests[0].headers["x-tds-config-risk-ack"]).toBeUndefined();
  await expect(drawer.getByText(/草稿版本：6/)).toBeVisible();
  await drawer.getByText("可视化表单",{exact:true}).click();
  await drawer.getByRole("tab",{name:"主动防御与策略"}).click();
  await drawer.getByRole("switch",{name:"containment.auto_block.enabled",exact:true}).click();
  await drawer.getByRole("button",{name:"保存草稿",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"保存高危配置草稿？"});
  await expect(dialog.getByText("L2 主动防御风险")).toBeVisible();
  await expect(dialog.getByRole("button",{name:"确认高危修改"})).toHaveClass(/ant-btn-dangerous/);
  expect(requests).toHaveLength(1);
  await dialog.getByRole("button",{name:"确认高危修改"}).click();
  await expect.poll(()=>requests.length).toBe(2);
  expect(requests[1].headers["x-tds-config-risk-ack"]).toBe("true");
  expect(requests[1].params).not.toHaveProperty("riskAck");
});

test("super-admin unlocks L1 for one device and confirms with the device ID suffix", async ({page}) => {
  const {drawer,requests,baseline}=await openEditor(page,"SUPER_ADMIN");
  await drawer.getByRole("tab",{name:"eBPF 模块与系统基线"}).click();
  await drawer.getByText("L1 系统 / 网口 / 通道高危区").click();
  const interval=drawer.getByLabel("mqtt_sub.keepalive_sec",{exact:true});
  await expect(interval).toBeDisabled();
  await drawer.getByRole("switch",{name:"解锁 L1 单机高危编辑"}).click();
  await interval.fill("47");
  await interval.press("Tab");
  await drawer.getByRole("button",{name:"保存草稿",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"保存高危配置草稿？"});
  const submit=dialog.getByRole("button",{name:"确认断联级修改"});
  await expect(submit).toBeDisabled();
  await dialog.getByRole("checkbox").check();
  await dialog.getByLabel("设备 ID 后 4 位").fill("0000");
  await expect(submit).toBeDisabled();
  const suffix=/^ {2}device_id:\s*['"]?([a-z0-9]+)/im.exec(baseline)![1].slice(-4).toUpperCase();
  await dialog.getByLabel("设备 ID 后 4 位").fill(suffix);
  await submit.click();
  await expect.poll(()=>requests.length).toBe(1);
  expect(requests[0].headers["x-tds-config-l1-confirm"]).toBe(suffix);
  expect(requests[0].params.yaml_text).toContain("keepalive_sec: 47");
  expect(requests[0].params).not.toHaveProperty("l1Confirm");
});

