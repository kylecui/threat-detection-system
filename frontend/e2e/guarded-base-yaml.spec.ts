import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { patchBaseYaml } from "../src/services/baseYaml";
import { setAuthState } from "./helpers/auth";
import { gotoReady } from "./helpers/ready";

const baseToken = "a".repeat(64);
const serial = "E2E-DEVICE-0001";
const capabilities = {
  requestId: "capabilities", action: "capabilities", phase: "completed",
  result: { result: { actions: ["config.read", "config.validate", "config.draft", "config.push"] } },
};
type Submitted = { action: string; params: Record<string, unknown>; headers: Record<string, string> };
async function openEditor(page: Page, role: "SUPER_ADMIN" | "CUSTOMER_ADMIN", withStaleDraft = false) {
  await setAuthState(page, role, { customerId: "e2e-customer" }, "zh-CN");
  const baseline = await readFile(resolve(__dirname, "fixtures/base-beta45.yaml"), "utf8");
  const draft = withStaleDraft ? {
    id: 5, yamlText: patchBaseYaml(baseline, ["threats", "steering", "disposals"], []),
  } : undefined;
  const diagnostics = {
    requestId: "diagnostics", action: "channel.diagnostics", phase: "completed", result: { result: {} },
  };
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
      observed:{id:6,yamlText:baseline},draft,etag:"5",baseToken,
    }}};
    const completed = requests.flatMap((operation,index)=>operation.action==="config.draft"? [{
      requestId:"draft-"+(index+6),action:"config.draft",phase:"completed",
      result:{result:{id:index+6,baseToken,yamlText:operation.params.yaml_text}},
    }]:[]);
    const history = withStaleDraft ? [
      diagnostics, state, capabilities,
      { requestId: "old-read", action: "config.read", phase: "completed", result_decode_error: "result_decode_error" },
      { requestId: "old-diagnostics", action: "channel.diagnostics", phase: "completed", result: {} },
    ] : [state, capabilities];
    return route.fulfill({json:[...completed.reverse(),...history]});
  });
  await gotoReady(page,"/operate/device-control");
  const device=page.getByRole("row").filter({hasText:serial});
  await device.getByRole("button",{name:"设备控制",exact:true}).click();
  const drawer=page.getByRole("dialog").filter({hasText:"设备控制 · "+serial});
  await expect(drawer.getByRole("tab",{name:"哨兵与防护名单"})).toBeVisible();
  return {drawer,requests,baseline};
}

test("opens on the live report and keeps an older draft available without historical result warnings", async ({ page }) => {
  const { drawer, requests } = await openEditor(page, "CUSTOMER_ADMIN", true);
  const preflight = drawer.getByText("配置预检未通过");
  const warning = drawer.getByText("结果读取异常，可查询原任务。编辑内容已保留。");
  await expect(drawer.getByText("当前显示设备生效配置")).toBeVisible();
  await expect(drawer.getByRole("button", { name: "刷新设备" })).toBeEnabled();
  await drawer.getByRole("button", { name: "更多操作" }).click();
  await expect(page.getByRole("menuitem", { name: "同步设备配置" })).toBeEnabled();
  await expect(page.getByRole("menuitem", { name: "同步设备状态" })).toBeDisabled();
  await page.getByRole("menuitem", { name: "同步设备配置" }).click();
  await expect.poll(() => requests.map(request => request.action)).toEqual(["config.read"]);
  await expect(preflight).toHaveCount(0);
  await expect(warning).toHaveCount(0);
  await expect(drawer.getByRole("button", { name: "检查配置", exact: true })).toBeEnabled();
  await expect(drawer.getByRole("button", { name: "仅暂存", exact: true })).toBeEnabled();
  await expect(drawer.getByRole("button", { name: "保存并下发", exact: true })).toBeEnabled();

  await drawer.getByRole("button", { name: "已暂存修改", exact: true }).click();
  await expect(drawer.getByText("正在编辑已暂存修改")).toBeVisible();
  await expect(preflight).toBeVisible();
  await expect(drawer.getByRole("button", { name: "保存并下发", exact: true })).toBeDisabled();
  await expect(drawer.getByText(/^threats\.steering\.disposals ·/)).toBeVisible();
  await drawer.getByRole("button", { name: "当前生效配置", exact: true }).click();
  await expect(preflight).toHaveCount(0);
  await expect(warning).toHaveCount(0);
});

test("gives super admins six tabs and scopes dynamic fields to their physical interface and VLAN", async ({ page }) => {
  const { drawer } = await openEditor(page, "SUPER_ADMIN");
  await expect(drawer.getByRole("tab")).toHaveCount(6);
  const first = drawer.getByRole("region", { name: "enp2s0 · monitor · 192.168.2.0/24", exact: true });
  const second = drawer.getByRole("region", { name: "enp3s0 · monitor", exact: true });
  const vlan3 = second.getByRole("region", { name: "VLAN 3 · VLAN · 192.168.120.0/24", exact: true });
  const vlan4 = second.getByRole("region", { name: "VLAN 4 · VLAN4 · dhcp", exact: true });
  await expect(first.getByRole("heading")).toHaveText("enp2s0 · monitor · 192.168.2.0/24");
  await expect(vlan3.getByRole("heading")).toHaveText("VLAN 3 · VLAN · 192.168.120.0/24");
  await expect(vlan4.getByRole("heading")).toHaveText("VLAN 4 · VLAN4 · dhcp");
  await expect(first.getByRole("region")).toHaveCount(0);
  await expect(first.getByRole("switch", { name: "system.interfaces.0.dynamic.auto_discover" })).toBeChecked();
  await expect(vlan4.getByRole("switch", { name: "system.interfaces.1.vlans.1.auto_discover" })).not.toBeChecked();
  const vlanMax = "system.interfaces.1.vlans.0.max_entries";
  await expect(vlan3.locator(`div[title="${vlanMax}"]`)).toHaveText("哨兵上限");
  await vlan3.getByLabel(vlanMax, { exact: true }).fill("1234");
  await expect(vlan3.getByLabel(vlanMax, { exact: true })).toHaveValue("1234");
  await expect(vlan4.getByLabel("system.interfaces.1.vlans.1.max_entries")).toHaveValue("16384");

  const sections = [
    ["哨兵与防护名单", "全局动态哨兵", "按物理网口与 VLAN 动态哨兵", "静态哨兵", "防护名单", "伪 MAC 地址池"],
    ["蜜罐与定向引导", "引导全局参数", "蜜罐后端（内置只读 + 外置可编辑）", "定向引导规则"],
    ["主动防御与策略", "隔离总控与审计", "自动阻断", "旁路与子网隔离", "自动策略 (policy_auto)", "手工策略 (policies)", "阻断与 ARP 主动防御"],
    ["日志、采集与存储", "系统与运行日志", "Syslog 外发", "MQTT 数据外发", "HTTPS 与平台上传", "采集与去重", "归档与日志接入"],
    ["发现与网络作用域", "设备发现", "网络作用域与异常检测"],
    ["eBPF 模块与系统基线", "ARP 蜜罐", "ICMP 蜜罐", "背景流量处理", "观测处理", "取证捕获", "连接跟踪 (conntrack)", "PCAP 抓包"],
  ];
  for (const [tab, ...titles] of sections) {
    await drawer.getByRole("tab", { name: tab, exact: true }).click();
    const panel = drawer.getByRole("tabpanel", { name: tab });
    for (const title of titles) await expect(panel.getByRole("heading", { name: title })).toBeVisible();
    const labels = await panel.locator(".tds-base-yaml__field > span:first-child").allTextContents();
    expect(labels.length).toBeGreaterThan(0);
    expect(labels.filter(label => !/\p{Script=Han}/u.test(label))).toEqual([]);
  }
  await drawer.getByText("L1 系统 / 网口 / 通道高危区").click();
  for (const title of ["系统与模式", "物理网口与 VLAN 网络配置", "MQTT 通道调优",
    "服务载体 (svc_carrier)", "管理面与 API", "eBPF 模块开关"]) {
    await expect(drawer.getByRole("heading", { name: title, exact: true })).toBeVisible();
  }

  await drawer.getByRole("tab", { name: "哨兵与防护名单" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  const grid = first.locator(".tds-base-yaml__grid");
  await expect(grid).toHaveCSS("grid-template-columns", /^\d+(\.\d+)?px$/);
  const bounds = await first.evaluate(card => ({
    right: card.getBoundingClientRect().right,
    overflow: card.scrollWidth - card.clientWidth,
  }));
  expect(bounds.right).toBeLessThanOrEqual(390);
  expect(bounds.overflow).toBeLessThanOrEqual(1);
});

test("customer admins see four business tabs and can open and change Ant Design selects", async ({ page }) => {
  const { drawer } = await openEditor(page, "CUSTOMER_ADMIN");
  await expect(drawer.getByRole("tab")).toHaveText(["哨兵与防护名单", "蜜罐与定向引导", "主动防御与策略", "日志与存储"]);
  await expect(drawer.getByLabel("fake_mac_pool.prefix", { exact: true })).toHaveCount(0);
  const physical = drawer.getByRole("region", { name: "enp2s0", exact: true });
  await expect(physical.locator(".tds-base-yaml__field")).toHaveCount(5);
  const warmup = physical.locator('.tds-base-yaml__field[title="system.interfaces.0.dynamic.warmup_mode"] .ant-select');
  await expect(warmup.locator(".ant-select-selection-item")).toHaveText("burst");
  await warmup.click();
  const popup = page.locator(".ant-select-dropdown:visible");
  await expect(popup).toBeVisible();
  await popup.locator(".ant-select-item-option-content").filter({ hasText: /^normal$/ }).click();
  await expect(warmup.locator(".ant-select-selection-item")).toHaveText("normal");
  await expect(drawer.getByText("有未保存的配置修改")).toBeVisible();

  await drawer.getByRole("tab", { name: "蜜罐与定向引导" }).click();
  await expect(drawer.getByRole("switch", { name: "threats.steering.static_guard_yield" })).toBeEnabled();
  await expect(drawer.getByLabel("threats.steering.decoy_reply_src_mac")).toHaveCount(0);
  await drawer.getByRole("tab", { name: "主动防御与策略" }).click();
  await expect(drawer.getByLabel("arp_spoof.enabled", { exact: true })).toHaveCount(0);
  await expect(drawer.getByLabel("block.max_concurrent", { exact: true })).toHaveCount(0);
  await expect(drawer.getByRole("switch", { name: "containment.audit_enabled" })).toBeDisabled();
  await expect(drawer.getByRole("switch", { name: "containment.audit_immutable" })).toBeDisabled();
  await expect(drawer.getByText("旁路模式下 drop 策略仅暂存记录，不执行内联丢包。")).toBeVisible();
  const modes = drawer.locator('.tds-base-yaml__field[title="containment.allowed_modes"] .ant-select');
  await modes.getByRole("combobox").click();
  await expect(popup).toBeVisible();
  await popup.locator(".ant-select-item-option-content").filter({ hasText: /^inline$/ }).click();
  await expect(modes.locator(".ant-select-selection-item-content")).toHaveText(["bypass", "switch", "inline"]);
  await drawer.getByRole("tab", { name: "日志与存储" }).click();
  await expect(drawer.getByRole("heading", { name: "HTTPS 外发" })).toBeVisible();
  await expect(drawer.getByRole("heading", { name: "存储与归档" })).toBeVisible();
  const logLevel = drawer.locator('.tds-base-yaml__field[title="system.log_level"] .ant-select');
  await logLevel.click();
  await expect(popup.locator(".ant-select-item-option-content")).toHaveText(["info", "warn", "error"]);
  await popup.locator(".ant-select-item-option-content").filter({ hasText: /^warn$/ }).click();
  await expect(logLevel.locator(".ant-select-selection-item")).toHaveText("warn");
});

test("structured editor preserves credentials, masks the preview, and blocks invalid values", async ({page}) => {
  const {drawer,requests}=await openEditor(page,"SUPER_ADMIN");
  await expect(drawer.getByLabel("完整YAML配置")).toHaveCount(0);
  const field=drawer.getByLabel("fake_mac_pool.prefix",{exact:true});
  await field.fill("invalid");
  await expect(drawer.getByRole("button",{name:"仅暂存",exact:true})).toBeDisabled();
  await expect(drawer.getByText("配置预检未通过")).toBeVisible();
  await field.fill("02:34:56");
  await drawer.getByText("变更预览",{exact:true}).click();
  const preview=drawer.getByLabel("脱敏只读配置");
  await expect(drawer.getByText(/→ 02:34:56/)).toBeVisible();
  await expect(preview).toBeHidden();
  await drawer.getByText("查看脱敏配置原文（只读）").click();
  await expect(preview).toContainText("••••••••");
  await expect(preview).not.toContainText("synthetic-broker-password");
  await drawer.getByRole("button",{name:"仅暂存",exact:true}).click();
  await expect.poll(()=>requests.length).toBe(1);
  expect(requests[0].params.yaml_text).toContain("synthetic-broker-password");
  expect(requests[0].headers["x-tds-config-risk-ack"]).toBeUndefined();
  await expect(drawer.getByText("正在编辑已暂存修改")).toBeVisible();
  await drawer.getByText("参数配置",{exact:true}).click();
  await expect(field).toHaveValue("02:34:56");
});

test("one confirmation saves and pushes a customer draft with L2 acknowledgement", async ({ page }) => {
  const { drawer, requests } = await openEditor(page, "CUSTOMER_ADMIN");
  await drawer.getByRole("tab",{name:"主动防御与策略"}).click();
  await drawer.getByRole("switch",{name:"containment.auto_block.enabled",exact:true}).click();
  await drawer.getByRole("button",{name:"保存并下发",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"保存并下发配置？"});
  await expect(dialog.getByText("L2 主动防御风险")).toBeVisible();
  await expect(dialog.getByRole("button",{name:"确认高危修改"})).toHaveClass(/ant-btn-dangerous/);
  expect(requests).toHaveLength(0);
  await dialog.getByRole("button",{name:"确认高危修改"}).click();
  await expect.poll(()=>requests.length).toBe(2);
  expect(requests.map(request => request.action)).toEqual(["config.draft", "config.push"]);
  expect(requests[1].params).toEqual({ revision_id: 6 });
  for (const request of requests) {
    expect(request.headers["x-tds-config-risk-ack"]).toBe("true");
    expect(request.params).not.toHaveProperty("riskAck");
  }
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
  await drawer.getByRole("tab",{name:"主动防御与策略"}).click();
  await drawer.getByRole("switch",{name:"containment.auto_block.enabled",exact:true}).click();
  await drawer.getByRole("button",{name:"保存并下发",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"保存并下发配置？"});
  const submit=dialog.getByRole("button",{name:"确认断联级修改"});
  await expect(submit).toBeDisabled();
  await dialog.getByRole("checkbox").check();
  await dialog.getByLabel("设备 ID 后 4 位").fill("0000");
  await expect(submit).toBeDisabled();
  const suffix=/^ {2}device_id:\s*['"]?([a-z0-9]+)/im.exec(baseline)![1].slice(-4).toUpperCase();
  await dialog.getByLabel("设备 ID 后 4 位").fill(suffix);
  await submit.click();
  await expect.poll(()=>requests.length).toBe(2);
  expect(requests.map(request => request.action)).toEqual(["config.draft", "config.push"]);
  expect(requests[0].params.yaml_text).toContain("keepalive_sec: 47");
  expect(requests[1].params).toEqual({ revision_id: 6 });
  for (const request of requests) {
    expect(request.headers["x-tds-config-l1-confirm"]).toBe(suffix);
    expect(request.headers["x-tds-config-risk-ack"]).toBe("true");
    expect(request.params).not.toHaveProperty("l1Confirm");
  }
});

