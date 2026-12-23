import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DeviceControlPanel from "../DeviceControlPanel";
import { ConfigRiskDialog } from "../GuardedBaseYamlEditor";
import { baseYamlFieldLabel } from "../baseYamlFieldLabels";
import beta45 from "../../../e2e/fixtures/base-beta45.yaml?raw";
import { inspectBaseYaml, patchBaseYaml } from "@/services/baseYaml";
import baseYamlSchema from "@/services/baseYamlSchema.json";
import { configReceiptError, configReceiptMessages } from "@/services/controlResults";
import { TimezoneProvider } from "@/contexts/TimezoneProvider";
import { setTimezonePreference, TIMEZONE_STORAGE_KEY } from "@/utils/timezone";
import {
  createUuidV4,
  deviceControl,
  type ControlEvent,
  type ControlRecord,
} from "@/services/deviceControl";

const access = vi.hoisted(() => ({ role: "SUPER_ADMIN" }));
const baseYaml = (prefix: string) => 'version: 1\nfake_mac_pool:\n  prefix: "'+prefix+'"\n';
const prefixInput = () => screen.findByLabelText("fake_mac_pool.prefix");
vi.mock("@/hooks/usePermission", () => ({
  usePermission: () => ({ isSuperAdmin: access.role==="SUPER_ADMIN", hasAnyRole: (roles: string[]) => roles.includes(access.role) }),
}));
vi.mock("@/services/deviceControl", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/deviceControl")>()),
  deviceControl: {
    readiness: vi.fn(),
    history: vi.fn(),
    submit: vi.fn(),
    events: vi.fn(),
    subscribeEvents: vi.fn(),
  },
}));
vi.mock("../PermissionGate", () => ({
  default: ({
    children,
    requiredRoles,
  }: {
    children: React.ReactNode;
    requiredRoles: string[];
  }) => (requiredRoles.includes(access.role) ? children : null),
}));

describe("device control execution feedback", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.removeItem(TIMEZONE_STORAGE_KEY);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    access.role = "SUPER_ADMIN";
    vi.mocked(deviceControl.events).mockResolvedValue({
      items: [],
      nextCursor: "0",
      hasMore: false,
    });
    vi.mocked(deviceControl.subscribeEvents).mockResolvedValue();
    vi.mocked(deviceControl.readiness).mockResolvedValue({
      enabled: true,
      ready: true,
    });
    vi.mocked(deviceControl.submit).mockResolvedValue({
      requestId: "request",
      action: "capabilities",
      phase: "broker_acked",
    });
  });

  const capabilities = (...actions: string[]): ControlRecord => ({
    requestId: "cap-v11",
    action: "capabilities",
    phase: "completed",
    result: { result: { actions } },
  });
  const baseToken = "a".repeat(64);
  const configState = (
    action = "config.read",
    etag = 5,
    token = baseToken,
    text = baseYaml("aa:bb:cc"),
  ): ControlRecord => ({
    requestId: action,
    action,
    phase: "completed",
    result: {
      result: {
        etag: String(etag),
        baseToken: token,
        observed: { id: etag, yamlText: text },
        applied: { id: etag, yamlText: text },
      },
    },
  });
  const uuid4 =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const stubHttpCrypto = () => {
    const getRandomValues = vi.fn(
      globalThis.crypto.getRandomValues.bind(globalThis.crypto),
    );
    vi.stubGlobal("crypto", { randomUUID: undefined, getRandomValues });
    return getRandomValues;
  };
  const showChannel = async () => {
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    fireEvent.click(await screen.findByText("命令与通道"));
  };
  const modalByTitle = async (label: string) =>
    (await screen.findByText(label,{selector:".ant-modal-title"})).closest<HTMLElement>("[role=dialog]")!;

  const openChannelForm = async (label: string) => {
    const button = (
      await screen.findByText(label, { selector: "button span" })
    ).closest("button")!;
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    return modalByTitle(label);
  };
  const confirmButton = async (label: string) =>
    (await screen.findByText(label, { selector: "button span" })).closest(
      "button",
    )!;
  const openActions = async () => {
    fireEvent.click(await screen.findByRole("button", { name: /更多操作/ }));
    return within(await screen.findByRole("menu"));
  };

  it("submits capabilities with a Web Crypto UUID when HTTP has no randomUUID", async () => {
    const getRandomValues = stubHttpCrypto();
    vi.mocked(deviceControl.history).mockResolvedValue([]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    const menu = await openActions();
    const item = menu.getByRole("menuitem", { name: "读取授权能力" });
    expect(item).not.toHaveAttribute("aria-disabled", "true");
    await act(async () => fireEvent.click(item));
    expect(getRandomValues).toHaveBeenCalledWith(expect.any(Uint8Array));
    expect(deviceControl.submit).toHaveBeenCalledWith(
      "customer-a",
      "SERIAL-A",
      "capabilities",
      {},
      expect.stringMatching(uuid4),
    );
    expect(screen.getByRole("button", { name: /刷新设备/ })).toBeEnabled();
  });

  it("clears busy and allows another click after synchronous UUID generation failure", async () => {
    const getRandomValues = stubHttpCrypto();
    getRandomValues.mockImplementationOnce(() => {
      throw new Error("test RNG failure");
    });
    vi.mocked(deviceControl.history).mockResolvedValue([]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    let menu = await openActions();
    await act(async () => fireEvent.click(menu.getByRole("menuitem", { name: "读取授权能力" })));
    expect(screen.getByText(/本次请求未确认/)).toBeInTheDocument();
    expect(deviceControl.submit).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /刷新设备/ })).toBeEnabled();

    menu = await openActions();
    await act(async () => fireEvent.click(menu.getByRole("menuitem", { name: "读取授权能力" })));
    expect(deviceControl.submit).toHaveBeenCalledWith(
      "customer-a",
      "SERIAL-A",
      "capabilities",
      {},
      expect.stringMatching(uuid4),
    );
    expect(screen.getByRole("button", { name: /刷新设备/ })).toBeEnabled();
  });

  it("still formats a UUID v4 without either Web Crypto generator", () => {
    vi.stubGlobal("crypto", undefined);
    expect(createUuidV4()).toMatch(uuid4);
  });

  it("blocks containment approval commands before submit", async () => {
    vi.mocked(deviceControl.history).mockResolvedValue([
      capabilities("cmd.send"),
    ]);
    await showChannel();
    const dialog = await openChannelForm("发送命令");
    fireEvent.change(within(dialog).getByLabelText("命令"), {
      target: { value: " CONTAINMENT_APPROVE " },
    });
    fireEvent.click(
      within(dialog).getByText(/继\s*续/, { selector: "button span" }),
    );
    expect(
      within(dialog).getByText("隔离审批请使用「人工审批」。"),
    ).toBeInTheDocument();
    expect(deviceControl.submit).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText("命令"), {
      target: { value: " CONTAINMENT_CANDIDATES " },
    });
    fireEvent.click(
      within(dialog).getByText(/继\s*续/, { selector: "button span" }),
    );
    expect(
      within(dialog).getByText("候选查询请使用「从设备拉取候选」。"),
    ).toBeInTheDocument();
    expect(deviceControl.submit).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText("命令"), {
      target: { value: " diag " },
    });
    fireEvent.change(within(dialog).getByLabelText("动作参数 JSON"), {
      target: { value: '{"detail":true}' },
    });
    fireEvent.click(
      within(dialog).getByText(/继\s*续/, { selector: "button span" }),
    );
    expect(deviceControl.submit).toHaveBeenCalledWith(
      "customer-a",
      "SERIAL-A",
      "cmd.send",
      { cmd: "diag", params: { detail: true } },
      expect.any(String),
    );
  });

  it("requires review confirmation and keeps repair hidden from customer admin", async () => {
    access.role = "CUSTOMER_ADMIN";
    vi.mocked(deviceControl.history).mockResolvedValue([
      capabilities("channel.reconcile.review", "channel.repair"),
      configState(),
    ]);
    await showChannel();
    expect(screen.queryByText("修复通道", { selector: "button span" })).toBeNull();
    const dialog = await openChannelForm("复核对账");
    const input =
      within(dialog).getByLabelText<HTMLTextAreaElement>("动作参数 JSON");
    const params = JSON.parse(input.value);
    expect(params).toEqual({
      operation_id: expect.stringMatching(uuid4),
      expected_base_token: baseToken,
    });
    const override = "b".repeat(64);
    fireEvent.change(input, {
      target: {
        value: JSON.stringify({
          ...params,
          expected_base_token: override,
          human_confirmed: false,
        }),
      },
    });
    fireEvent.click(
      within(dialog).getByText(/继\s*续/, { selector: "button span" }),
    );
    expect(deviceControl.submit).not.toHaveBeenCalled();
    fireEvent.click(await confirmButton("确认复核对账"));
    expect(deviceControl.submit).toHaveBeenCalledWith(
      "customer-a",
      "SERIAL-A",
      "channel.reconcile.review",
      { ...params, expected_base_token: override, human_confirmed: true },
      expect.any(String),
    );
  });

  it("prefills a repair UUID on HTTP and warns a tenant admin before submitting", async () => {
    stubHttpCrypto();
    access.role = "TENANT_ADMIN";
    const metadata = "c".repeat(64);
    vi.mocked(deviceControl.history).mockResolvedValue([
      capabilities("channel.repair"),
      {
        requestId: "diag",
        action: "channel.diagnostics",
        phase: "completed",
        result: { result: { metadataSha256: metadata } },
      },
    ]);
    await showChannel();
    const dialog = await openChannelForm("修复通道");
    const params = JSON.parse(
      within(dialog).getByLabelText<HTMLTextAreaElement>("动作参数 JSON").value,
    );
    expect(params).toEqual({
      operation_id: expect.stringMatching(uuid4),
      expected_metadata_sha256: metadata,
    });
    fireEvent.click(
      within(dialog).getByText(/继\s*续/, { selector: "button span" }),
    );
    expect(await screen.findByText(/期间可能断开连接/)).toBeInTheDocument();
    expect(deviceControl.submit).not.toHaveBeenCalled();
    fireEvent.click(await confirmButton("确认修复通道"));
    expect(deviceControl.submit).toHaveBeenCalledWith(
      "customer-a",
      "SERIAL-A",
      "channel.repair",
      params,
      expect.any(String),
    );
  });

  it("confirms irreversible policy deletion", async () => {
    vi.mocked(deviceControl.history).mockResolvedValue([
      capabilities("policy.delete"),
      {
        requestId: "policy",
        action: "policy.list",
        phase: "completed",
        result: { result: { items: [{ id: 17, name: "设备策略 A" }] } },
      },
    ]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    fireEvent.click(await screen.findByText("设备策略"));
    expect(await screen.findByText("设备策略 A")).toBeInTheDocument();
    const dialog = await openChannelForm("删除策略");
    fireEvent.click(
      within(dialog).getByText(/继\s*续/, { selector: "button span" }),
    );
    expect(
      await screen.findByText(/删除后无法从工作台恢复/),
    ).toBeInTheDocument();
    expect(deviceControl.submit).not.toHaveBeenCalled();
    fireEvent.click(await confirmButton("确认删除策略"));
    expect(deviceControl.submit).toHaveBeenCalledWith(
      "customer-a",
      "SERIAL-A",
      "policy.delete",
      { policy_id: 17 },
      expect.any(String),
    );
  });

  it("restricts task buttons to eligible phases and shows rollback as its own phase", async () => {
    vi.mocked(deviceControl.history).mockResolvedValue([
      capabilities("task.retry", "task.cancel"),
      {
        requestId: "p",
        action: "config.push",
        phase: "accepted",
        result: { taskId: "running" },
      },
      {
        requestId: "r",
        action: "config.push",
        phase: "device_applied",
        result: { taskId: "rolled", currentEffect: "rolled_back" },
      },
      {
        requestId: "w",
        action: "config.push",
        phase: "device_rejected",
        result: {
          taskId: "waiting",
          result: { status: "device_pending_confirm" },
        },
      },
    ]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    expect(await screen.findByText("已回滚")).toBeInTheDocument();
    const rolledBackRow = screen.getByText("已回滚").closest("tr")!;
    expect(within(rolledBackRow).getByText("设备执行成功")).toBeInTheDocument();
    expect(screen.getByText("设备待确认")).toBeInTheDocument();
    expect(
      screen.queryByText("复核重推", { selector: "button span" }),
    ).toBeNull();
    expect(await confirmButton("重试任务")).toBeDisabled();
    expect(deviceControl.submit).not.toHaveBeenCalled();
  });

  it("uses the current base token for ordinary retry and confirms configuration re-pushes", async () => {
    const task = (
      taskId: string,
      phase: string,
      details: Record<string, unknown> = {},
      action = "config.push",
    ): ControlRecord => ({
      requestId: taskId,
      action,
      phase,
      result: { taskId, result: { revisionId: 5, ...details } },
    });
    vi.mocked(deviceControl.history).mockResolvedValue([
      capabilities("task.retry"),
      configState(),
      task("running", "accepted"),
      task("pending", "device_rejected", { status: "device_pending_confirm" }),
      task(
        "manual",
        "accepted",
        { error: "control_reconciliation_required" },
        "task.retry",
      ),
      task("rejected", "device_rejected"),
      task("late", "timed_out"),
      task("command", "timed_out", {}, "cmd.send"),
    ]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    const retry = await confirmButton("重试任务");
    fireEvent.click(retry);
    const retryDialog = within(await modalByTitle("确认重试配置？"));
    fireEvent.click(retryDialog.getByText(/^确\s*认$/,{selector:"button span"}));
    expect(deviceControl.submit).toHaveBeenCalledWith(
      "customer-a",
      "SERIAL-A",
      "task.retry",
      { task_id: "running", expected_base_token: baseToken },
      expect.any(String),
    );
    const reviewButtons = screen.getAllByText("复核重推", {
      selector: "button span",
    });
    expect(reviewButtons).toHaveLength(4);
    const pendingRow = screen.getByText("设备待确认").closest("tr")!;
    const review = within(pendingRow).getByText("复核重推").closest("button")!;
    await waitFor(() => expect(review).toBeEnabled());
    fireEvent.click(review);
    const reviewDialog=within(await modalByTitle("确认复核重推？"));
    expect(deviceControl.submit).toHaveBeenCalledTimes(1);
    fireEvent.click(reviewDialog.getByText(/^确\s*认$/,{selector:"button span"}));
    expect(deviceControl.submit).toHaveBeenLastCalledWith(
      "customer-a",
      "SERIAL-A",
      "task.retry",
      { task_id: "pending", expected_base_token: baseToken },
      expect.any(String),
    );
  });

  it("refreshes configuration after reconcile start and review while preserving an unsaved edit baseline", async () => {
    const cap = capabilities(
      "channel.reconcile.start",
      "channel.reconcile.review",
      "config.draft",
      "task.retry",
    );
    vi.mocked(deviceControl.history).mockResolvedValue([cap]);
    await showChannel();
    await screen.findByText("控制连接已就绪");
    expect(await confirmButton("发起对账")).toBeDisabled();

    const refresh = () => fireEvent.click(screen.getByText("刷新设备"));
    vi.mocked(deviceControl.history).mockResolvedValue([configState(), cap]);
    refresh();
    const editor = await prefixInput();
    await waitFor(() => expect(editor).toHaveValue("aa:bb:cc"));

    const dialog = await openChannelForm("发起对账");
    expect(
      JSON.parse(
        within(dialog).getByLabelText<HTMLTextAreaElement>("动作参数 JSON")
          .value,
      ),
    ).toEqual({ expected_base_token: baseToken });
    const started = configState(
      "channel.reconcile.start",
      6,
      "b".repeat(64),
      baseYaml("aa:bb:dd"),
    );
    vi.mocked(deviceControl.history).mockResolvedValue([
      started,
      configState(),
      cap,
    ]);
    await act(async () =>
      fireEvent.click(
        within(dialog).getByText(/继\s*续/, { selector: "button span" }),
      ),
    );
    expect(deviceControl.submit).toHaveBeenCalledWith(
      "customer-a",
      "SERIAL-A",
      "channel.reconcile.start",
      { expected_base_token: baseToken },
      expect.any(String),
    );
    await waitFor(() => expect(editor).toHaveValue("aa:bb:dd"));
    expect(screen.getByText("当前显示设备生效配置")).toBeInTheDocument();

    fireEvent.change(editor, { target: { value: "aa:bb:ee" } });
    const reviewed = configState(
      "channel.reconcile.review",
      7,
      "c".repeat(64),
      baseYaml("aa:bb:ff"),
    );
    vi.mocked(deviceControl.history).mockResolvedValue([
      reviewed,
      started,
      configState(),
      cap,
    ]);
    await act(async () => refresh());
    const reviewDialog = await openChannelForm("复核对账");
    expect(
      JSON.parse(
        within(reviewDialog).getByLabelText<HTMLTextAreaElement>(
          "动作参数 JSON",
        ).value,
      ),
    ).toMatchObject({ expected_base_token: "c".repeat(64) });
    expect(editor).toHaveValue("aa:bb:ee");
    expect(screen.getByText("有未保存的配置修改")).toBeInTheDocument();
    fireEvent.click(
      within(reviewDialog).getByText(/取\s*消/, { selector: "button span" }),
    );
    fireEvent.click(await confirmButton("仅暂存"));
    expect(deviceControl.submit).toHaveBeenLastCalledWith(
      "customer-a",
      "SERIAL-A",
      "config.draft",
      {
        yaml_text: baseYaml("aa:bb:ee"),
        expected_revision: 6,
        expected_base_token: "b".repeat(64),
      },
      expect.any(String),
    );
  });

  it("drains event notifications and refreshes control state without replacing dirty YAML", async () => {
    let notify!: () => void;
    vi.mocked(deviceControl.subscribeEvents).mockImplementation(
      async (_customer, _device, listener) => {
        notify = listener;
      },
    );
    const read = (requestId: string, text: string): ControlRecord => ({
      requestId,
      action: "config.read",
      phase: "completed",
      result: {
        result: {
          etag: "5",
          baseToken: "a".repeat(64),
          observed: { id: 5, yamlText: text },
        },
      },
    });
    const cap = capabilities("config.read", "lock.read", "violation.list");
    vi.mocked(deviceControl.history).mockResolvedValue([
      cap,
      read("old", baseYaml("aa:bb:cc")),
    ]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    const editor = await prefixInput();
    await waitFor(() => expect(editor).toHaveValue("aa:bb:cc"));
    fireEvent.change(editor, { target: { value: "aa:bb:dd" } });
    await waitFor(() =>
      expect(deviceControl.subscribeEvents).toHaveBeenCalled(),
    );
    const event = (
      eventType: ControlEvent["eventType"],
      n: number,
      data = {},
    ): ControlEvent => ({
      eventType,
      cursor: String(n),
      eventId: `e-${n}`,
      data,
      controllerId: "a",
      platformId: "b",
      deviceId: "d",
      devSerial: "SERIAL-A",
      occurredAt: "2026-11-26T10:00:00Z",
    });
    vi.mocked(deviceControl.events).mockResolvedValueOnce({
      nextCursor: "5",
      hasMore: false,
      items: [
        event("device.presence", 1, { online: true }),
        event("config.reported", 2),
        event("lock.changed", 3),
        event("task.terminal", 4),
        event("violation.created", 5),
      ],
    });
    vi.mocked(deviceControl.history).mockResolvedValue([
      read("new", baseYaml("aa:bb:ee")),
      cap,
    ]);
    await act(async () => notify());
    expect(await screen.findByText("设备在线")).toBeInTheDocument();
    expect(screen.getByText("收到新的设备违规")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        vi.mocked(deviceControl.submit).mock.calls.map((call) => call[2]),
      ).toEqual(["config.read", "lock.read", "violation.list"]),
    );
    expect(vi.mocked(deviceControl.submit).mock.calls.every(call => call[6] === true)).toBe(true);
    expect(editor).toHaveValue("aa:bb:dd");
  });

  it("never presents Broker acceptance as device success", async () => {
    vi.mocked(deviceControl.history).mockResolvedValue([
      { requestId: "pending", action: "config.push", phase: "accepted" },
    ]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    expect(
      await screen.findByText("任务已受理，等待设备回执"),
    ).toBeInTheDocument();
    expect(screen.queryByText("设备执行成功")).not.toBeInTheDocument();
    expect(deviceControl.history).toHaveBeenCalledWith(
      "customer-a",
      "SERIAL-A",
      expect.any(AbortSignal),
      false,
    );
  });

  it("preserves unsaved YAML when changing time zone and refreshing the same durable report", async () => {
    vi.mocked(deviceControl.history).mockResolvedValue([
      {
        requestId: "read-1",
        action: "config.read",
        phase: "completed",
        result: {
          result: {
            etag: "5",
            baseToken: "a".repeat(64),
            observed: { id: 5, yamlText: baseYaml("aa:bb:cc") },
          },
        },
      },
      {
        requestId: "status-1",
        action: "device.status",
        phase: "completed",
        result: { result: {
          online: true, deviceId: "sensor-abcd", lastSeen: "2026-12-21T07:00:00Z", configVersion: 6,
        } },
      },
    ]);
    localStorage.setItem(TIMEZONE_STORAGE_KEY, "UTC");
    render(<TimezoneProvider>
      <DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />
    </TimezoneProvider>);
    const editor = await prefixInput();
    await waitFor(() => expect(editor).toHaveValue("aa:bb:cc"));
    for (const label of ["控制面在线", "设备标识", "控制面最后通信", "配置版本"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(screen.getByText("在线")).toBeInTheDocument();
    expect(screen.getByText("sensor-abcd")).toBeInTheDocument();
    expect(screen.getByText("2026-12-21 07:00:00")).toHaveAttribute("datetime", "2026-12-21T07:00:00.000Z");
    fireEvent.change(editor, { target: { value: "aa:bb:ee" } });
    act(() => { setTimezonePreference("Asia/Shanghai"); });
    expect(screen.getByText("2026-12-21 15:00:00")).toBeInTheDocument();
    expect(await prefixInput()).toBe(editor);
    expect(editor).toHaveValue("aa:bb:ee");
    fireEvent.click(screen.getByText("刷新设备"));
    await waitFor(() => expect(deviceControl.history).toHaveBeenCalledTimes(2));
    expect(editor).toHaveValue("aa:bb:ee");
  });

  it("requires reading the registered action capabilities before writes", async () => {
    vi.mocked(deviceControl.history).mockResolvedValue([]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    await screen.findByText("控制连接已就绪");
    expect(screen.getByText("检查配置").closest("button")).toBeDisabled();
    expect(screen.getByText("仅暂存").closest("button")).toBeDisabled();
    expect(screen.getByText("保存并下发").closest("button")).toBeDisabled();
  });

  it.each(["firmware", "firmwareVersion"])("shows %s as the firmware version and groups device actions", async (key) => {
    vi.mocked(deviceControl.history).mockResolvedValue([
      capabilities("config.read", "device.status"),
      { requestId: "status", action: "device.status", phase: "completed", result: { result: { [key]: "1.3.0-beta.47" } } },
    ]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    expect(await screen.findByText("固件版本")).toBeVisible();
    expect(screen.getByText("1.3.0-beta.47")).toBeVisible();
    const menu = await openActions();
    expect(menu.getAllByRole("menuitem").map(item => item.textContent)).toEqual([
      "同步设备配置", "同步设备状态", "读取授权能力", "读取锁状态",
    ]);
    expect(menu.getByRole("menuitem", { name: "读取锁状态" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(menu.getByRole("menuitem", { name: "同步设备配置" }));
    expect(deviceControl.submit).toHaveBeenCalledWith("customer-a", "SERIAL-A", "config.read", {}, expect.any(String));
  });

  it("waits for the confirmed draft request to complete before pushing its revision", async () => {
    const records = [configState(), capabilities("config.validate", "config.draft", "config.push")];
    const changed = baseYaml("aa:bb:dd");
    const accepted = { action: "config.draft", requestId: "new-draft", phase: "broker_acked" };
    const completed = { ...accepted, phase: "completed", result: { result: { id: 8, baseToken, yamlText: changed } } };
    vi.mocked(deviceControl.history).mockResolvedValue(records);
    vi.mocked(deviceControl.submit)
      .mockResolvedValueOnce(accepted)
      .mockResolvedValueOnce({ requestId: "push", action: "config.push", phase: "broker_acked" });
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    const editor = await prefixInput();
    expect(await confirmButton("检查配置")).toBeEnabled();
    fireEvent.change(editor, { target: { value: "aa:bb:dd" } });
    const saveAndPush = await confirmButton("保存并下发");
    fireEvent.click(saveAndPush);
    const dialog = await modalByTitle("保存并下发配置？");
    expect(deviceControl.submit).not.toHaveBeenCalled();
    vi.mocked(deviceControl.history).mockResolvedValue([
      accepted, { ...completed, requestId: "other-draft" }, ...records,
    ]);
    fireEvent.click(within(dialog).getByText(/^确\s*认$/, { selector: "button span" }));
    await waitFor(() => expect(deviceControl.history).toHaveBeenCalledTimes(2));
    expect(deviceControl.submit).toHaveBeenCalledExactlyOnceWith(
      "customer-a", "SERIAL-A", "config.draft",
      { yaml_text: changed, expected_revision: 5, expected_base_token: baseToken }, expect.any(String),
    );
    expect(saveAndPush).toBeDisabled();
    vi.mocked(deviceControl.history).mockResolvedValue([completed, ...records]);
    await waitFor(() => expect(deviceControl.submit).toHaveBeenLastCalledWith(
      "customer-a", "SERIAL-A", "config.push", { revision_id: 8 }, expect.any(String),
    ), { timeout: 3000 });
    expect(deviceControl.submit).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("正在编辑已暂存修改")).toBeVisible();
  });

  it.each([
    ["rejected", "暂存配置失败"],
    ["timed_out", "暂存配置超时"],
    ["completed", "暂存结果无法读取"],
    ["request-error", "暂存配置请求未确认"],
  ])("stops save-and-push when the draft result is %s", async (phase, message) => {
    const records = [configState(), capabilities("config.draft", "config.push")];
    const accepted = { requestId: "draft", action: "config.draft", phase: "broker_acked" };
    vi.mocked(deviceControl.history).mockResolvedValue(records);
    if (phase === "request-error") vi.mocked(deviceControl.submit).mockRejectedValueOnce(new Error());
    else vi.mocked(deviceControl.submit).mockResolvedValueOnce(accepted);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    const editor = await prefixInput();
    fireEvent.change(editor, { target: { value: "aa:bb:dd" } });
    fireEvent.click(await confirmButton("保存并下发"));
    vi.mocked(deviceControl.history).mockResolvedValue([{ ...accepted, phase }, ...records]);
    const dialog = await modalByTitle("保存并下发配置？");
    fireEvent.click(within(dialog).getByText(/^确\s*认$/, { selector: "button span" }));
    expect(await screen.findByText(new RegExp(message))).toBeVisible();
    expect(vi.mocked(deviceControl.submit).mock.calls.map(call => call[2])).toEqual(["config.draft"]);
    expect(editor).toHaveValue("aa:bb:dd");
  });

  it("opens on the device report and only checks the stale draft after switching to it", async () => {
    const state = configState("config.read", 5, baseToken, beta45);
    const staleDraft = patchBaseYaml(beta45, ["threats", "steering", "disposals"], []);
    state.result!.result!.observed.id = 6;
    state.result!.result!.applied = { id: 4, yamlText: staleDraft };
    state.result!.result!.draft = { id: 5, yamlText: staleDraft };
    vi.mocked(deviceControl.history).mockResolvedValue([state, capabilities("config.draft", "config.push")]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);

    expect(await screen.findByText("当前显示设备生效配置")).toBeInTheDocument();
    expect(await confirmButton("已暂存修改")).toBeEnabled();
    expect(screen.queryByText("已确认配置", { selector: "button span" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("历史与恢复"));
    expect(await confirmButton("已确认配置")).toBeEnabled();
    expect(screen.queryByText("配置预检未通过")).not.toBeInTheDocument();
    expect(screen.getByText("仅暂存").closest("button")).toBeEnabled();
    expect(screen.getByText("保存并下发").closest("button")).toBeEnabled();

    fireEvent.click(screen.getByText("已暂存修改", { selector: "button span" }));
    expect(await screen.findByText("配置预检未通过")).toBeInTheDocument();
    expect(screen.getByText(/^threats\.steering\.disposals ·/)).toBeInTheDocument();
    expect(screen.getByText("正在编辑已暂存修改")).toBeInTheDocument();
    expect(screen.getByText("仅暂存").closest("button")).toBeDisabled();
    expect(screen.getByText("保存并下发").closest("button")).toBeDisabled();

    fireEvent.click(screen.getByText("当前生效配置", { selector: "button span" }));
    expect(screen.queryByText("配置预检未通过")).not.toBeInTheDocument();
    expect(screen.getByText("仅暂存").closest("button")).toBeEnabled();
  });

  it("only warns for the latest terminal result for each action", async () => {
    const configRead = configState();
    const diagnostics: ControlRecord = {
      requestId: "diagnostics", action: "channel.diagnostics", phase: "completed", result: { result: {} },
    };
    const status: ControlRecord = {
      requestId: "status", action: "device.status", phase: "completed", result: { result: { online: true } },
    };
    const marker: ControlRecord = {
      requestId: "old-read", action: "config.read", phase: "completed", resultDecodeError: "result_decode_error",
    };
    const brokenDiagnostics = { ...diagnostics, requestId: "old-diagnostics", result: {} };
    const brokenStatus = { ...status, requestId: "old-status", result: {} };
    const pendingStatus = { ...status, requestId: "pending-status", phase: "accepted", result: undefined };
    const healthyHistory = [pendingStatus, status, diagnostics, configRead, brokenStatus, brokenDiagnostics, marker];
    vi.mocked(deviceControl.history).mockResolvedValue(healthyHistory);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    await screen.findByText("控制面在线");
    const warning = "结果读取异常，可查询原任务。编辑内容已保留。";
    expect(screen.queryByText(warning)).not.toBeInTheDocument();

    vi.mocked(deviceControl.history).mockResolvedValue([pendingStatus, brokenStatus, status, diagnostics, configRead]);
    fireEvent.click(screen.getByText("刷新设备"));
    expect(await screen.findByText(warning)).toBeInTheDocument();
  });

  it("groups five dynamic fields under each interface and VLAN with Chinese labels", async () => {
    vi.mocked(deviceControl.history).mockResolvedValue([configState("config.read", 6, baseToken, beta45)]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    await screen.findByText("按物理网口与 VLAN 动态哨兵");

    const first = screen.getByLabelText("enp2s0 · monitor · 192.168.2.0/24");
    const second = screen.getByLabelText("enp3s0 · monitor");
    const vlan = within(second).getByLabelText("VLAN 3 · VLAN · 192.168.120.0/24");
    expect(within(second).getByLabelText("VLAN 4 · VLAN4 · dhcp")).toBeInTheDocument();
    for (const [section, path] of [
      [first, "system.interfaces.0.dynamic"],
      [second, "system.interfaces.1.dynamic"],
      [vlan, "system.interfaces.1.vlans.0"],
    ] as const) {
      for (const [field, label] of [
        ["auto_discover", "自动发现"], ["max_entries", "哨兵上限"], ["ttl_hours", "有效时长（小时）"],
        ["max_ratio", "子网占比（%）"], ["warmup_mode", "预热模式"],
      ]) {
        const input = within(section).getByLabelText(`${path}.${field}`, { exact: true, selector: "button,input" });
        const fieldWrapper = input.closest(".tds-base-yaml__field");
        expect(fieldWrapper).toHaveAttribute("title", `${path}.${field}`);
        expect(fieldWrapper).toHaveTextContent(label);
      }
    }
    expect(baseYamlSchema.fields
      .filter(({ path }) => !/\p{Script=Han}/u.test(baseYamlFieldLabel(path) ?? ""))
      .map(({ path }) => path)).toEqual([]);
  });

  it("does not consume a broken result and accepts its repaired same request ID", async () => {
    vi.mocked(deviceControl.history).mockResolvedValue([
      {
        requestId: "cap-1",
        action: "capabilities",
        phase: "completed",
        resultDecodeError: "result_decode_error",
      },
    ]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    expect(
      await screen.findByText("结果读取异常，可查询原任务。编辑内容已保留。"),
    ).toBeInTheDocument();
    vi.mocked(deviceControl.history).mockResolvedValue([
      {
        requestId: "cap-1",
        action: "capabilities",
        phase: "completed",
        result: { result: { actions: ["device.status"] } },
      },
    ]);
    fireEvent.click(screen.getByText("刷新设备"));
    expect(await screen.findByText("控制连接已就绪")).toBeInTheDocument();
    const menu = await openActions();
    await waitFor(() =>
      expect(menu.getByRole("menuitem", { name: "同步设备状态" })).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(
      screen.queryByText("结果读取异常，可查询原任务。编辑内容已保留。"),
    ).not.toBeInTheDocument();
  });

  it("preserves edits made while an earlier draft save is pending", async () => {
    const initial = [
      {
        requestId: "cap",
        action: "capabilities",
        phase: "completed",
        result: { result: { actions: ["config.draft", "config.push"] } },
      },
      {
        requestId: "read",
        action: "config.read",
        phase: "completed",
        result: {
          result: {
            etag: "5",
            baseToken: "a".repeat(64),
            draft: { id: 5, yamlText: baseYaml("aa:bb:cc") },
            observed: { id: 4, yamlText: baseYaml("aa:bb:cc") },
          },
        },
      },
    ];
    vi.mocked(deviceControl.history).mockResolvedValue(initial);
    let finish!: (value: any) => void;
    vi.mocked(deviceControl.submit).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    const editor = await prefixInput();
    await waitFor(() => expect(editor).toHaveValue("aa:bb:cc"));
    fireEvent.change(editor, { target: { value: "aa:bb:dd" } });
    fireEvent.click(screen.getByText("仅暂存"));
    await waitFor(() =>
      expect(deviceControl.submit).toHaveBeenCalledWith(
        "customer-a",
        "SERIAL-A",
        "config.draft",
        {
          yaml_text: baseYaml("aa:bb:dd"),
          expected_revision: 5,
          expected_base_token: "a".repeat(64),
        },
        expect.any(String),
      ),
    );
    fireEvent.change(editor, { target: { value: "aa:bb:ee" } });
    vi.mocked(deviceControl.history).mockResolvedValue([
      {
        requestId: "saved",
        action: "config.draft",
        phase: "completed",
        result: {
          result: {
            id: 6,
            baseToken: "a".repeat(64),
            yamlText: baseYaml("aa:bb:dd"),
          },
        },
      },
      ...initial,
    ]);
    finish({
      requestId: "saved",
      action: "config.draft",
      phase: "broker_acked",
    });
    await waitFor(() => expect(screen.getByText("保存并下发").closest("button")).toBeEnabled());
    expect(screen.getByText("有未保存的配置修改")).toBeInTheDocument();
    expect(editor).toHaveValue("aa:bb:ee");
    fireEvent.click(await confirmButton("已暂存修改"));
    expect(editor).toHaveValue("aa:bb:dd");
  });

  it("ignores a late read from a different device context", async () => {
    let finishA!: (value: any) => void;
    vi.mocked(deviceControl.history).mockImplementation((customer) =>
      customer === "customer-a"
        ? new Promise((resolve) => {
            finishA = resolve;
          })
        : Promise.resolve([
            {
              requestId: "read-b",
              action: "config.read",
              phase: "completed",
              result: {
                result: {
                  etag: "9",
                  baseToken: "b".repeat(64),
                  observed: { id: 9, yamlText: baseYaml("aa:bb:22") },
                },
              },
            },
          ]),
    );
    const view = render(
      <DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />,
    );
    view.rerender(
      <DeviceControlPanel customerId="customer-b" devSerial="SERIAL-B" />,
    );
    const editor = await prefixInput();
    await waitFor(() => expect(editor).toHaveValue("aa:bb:22"));
    finishA([
      {
        requestId: "read-a",
        action: "config.read",
        phase: "completed",
        result: {
          result: {
            etag: "1",
            baseToken: "a".repeat(64),
            observed: { id: 1, yamlText: baseYaml("aa:bb:11") },
          },
        },
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(editor).toHaveValue("aa:bb:22");
  });
  it.each(["CUSTOMER_USER", "CUSTOMER_ADMIN", "TENANT_ADMIN", "SUPER_ADMIN"])("keeps YAML read-only and gates L1 for %s", async (role) => {
    access.role = role;
    vi.mocked(deviceControl.history).mockResolvedValue([
      capabilities("config.draft"),
      configState("config.read", 5, baseToken, beta45),
    ]);
    const { container } = render(
      <DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />,
    );
    // Count rendered tab controls without asking jsdom to calculate their visibility.
    const tabList = within(await within(container).findByRole("tablist", { hidden: true }));
    const tabSelector = { selector: '[role="tab"]' };
    const superAdmin = role === "SUPER_ADMIN";
    expect(tabList.getAllByRole("tab", { hidden: true })).toHaveLength(superAdmin ? 6 : 4);
    expect(tabList.getByText("哨兵与防护名单", tabSelector)).toBeInTheDocument();
    expect(screen.queryByLabelText("完整YAML配置")).toBeNull();
    fireEvent.click(tabList.getByText("主动防御与策略", tabSelector));
    for (const path of ["containment.audit_enabled", "containment.audit_immutable"]) {
      const audit = screen.getByLabelText(path);
      if (superAdmin) expect(audit).toBeEnabled();
      else expect(audit).toBeDisabled();
    }
    expect(screen.getByText("旁路模式下 drop 策略仅暂存记录，不执行内联丢包。")).toBeInTheDocument();
    if (superAdmin) {
      fireEvent.click(tabList.getByText("eBPF 模块与系统基线", tabSelector));
      fireEvent.click(screen.getByText("L1 系统 / 网口 / 通道高危区"));
      const value = screen.getByLabelText("mqtt_sub.keepalive_sec");
      expect(value).toBeDisabled();
      fireEvent.click(screen.getByLabelText("解锁 L1 单机高危编辑", { selector: '[role="switch"]' }));
      expect(value).toBeEnabled();
    } else {
      expect(tabList.queryByText("发现与网络作用域", tabSelector)).toBeNull();
      expect(tabList.queryByText("eBPF 模块与系统基线", tabSelector)).toBeNull();
      expect(screen.queryByLabelText("arp_spoof.enabled")).toBeNull();
      expect(screen.queryByLabelText("block.max_concurrent")).toBeNull();
    }
    expect(screen.getByText("参数配置")).toBeInTheDocument();
    fireEvent.click(screen.getByText("变更预览"));
    expect(screen.getByText("无配置差异")).toBeVisible();
    expect(screen.queryByLabelText("脱敏只读配置")).toBeNull();
    fireEvent.click(screen.getByText("查看脱敏配置原文（只读）"));
    const preview = screen.getByLabelText("脱敏只读配置");
    expect(preview).toHaveTextContent("••••••••");
    expect(preview).not.toHaveTextContent("synthetic-broker-password");
  });

  it.each(["CUSTOMER_ADMIN", "SUPER_ADMIN"])("shows the permitted system log levels for %s", async (role) => {
    access.role = role;
    vi.mocked(deviceControl.history).mockResolvedValue([configState("config.read", 5, baseToken, beta45)]);
    const { container } = render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A" />);
    const tab = await within(container).findByText(role === "SUPER_ADMIN" ? "日志、采集与存储" : "日志与存储", { selector: '[role="tab"]' });
    fireEvent.click(tab);
    const input = screen.getByLabelText("system.log_level", { selector: "input" });
    fireEvent.mouseDown(input.closest(".ant-select-selector")!);
    const popup = document.querySelector(".ant-select-dropdown")!;
    const options = [...popup.querySelectorAll(".ant-select-item-option-content")].map(item => item.textContent);
    expect(options).toEqual(role === "SUPER_ADMIN" ? ["trace", "debug", "info", "warn", "error"] : ["info", "warn", "error"]);
  });

  it("requires high-risk acknowledgement before saving and keeps it separate from YAML", async () => {
    access.role="CUSTOMER_ADMIN";
    const unsafe=patchBaseYaml(beta45,["containment","auto_block","enabled"],true);
    const read=configState("config.read",5,baseToken,beta45);
    read.result!.result!.draft={id:5,yamlText:unsafe};
    vi.mocked(deviceControl.history).mockResolvedValue([capabilities("config.draft"),read]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A"/>);
    fireEvent.click(await confirmButton("已暂存修改"));
    const save=await confirmButton("仅暂存");
    await waitFor(()=>expect(save).toBeEnabled());
    fireEvent.click(save);
    const dialog=await screen.findByRole("dialog",{name:"暂存高危配置？"});
    expect(within(dialog).getByText("L2 主动防御风险")).toBeInTheDocument();
    expect(deviceControl.submit).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button",{name:"确认高危修改"}));
    await waitFor(()=>expect(deviceControl.submit).toHaveBeenCalledWith("customer-a","SERIAL-A","config.draft",
      {yaml_text:unsafe,expected_revision:5,expected_base_token:baseToken},expect.any(String),undefined,false,{riskAck:true}));
  });

  it("checks the target suffix and knowledge checkbox for a super-admin L1 change", async () => {
    const changed=patchBaseYaml(beta45,["mqtt_sub","keepalive_sec"],47);
    const read=configState("config.read",5,baseToken,beta45);
    read.result!.result!.draft={id:5,yamlText:changed};
    vi.mocked(deviceControl.history).mockResolvedValue([capabilities("config.push"),read]);
    render(<DeviceControlPanel customerId="customer-a" devSerial="SERIAL-A"/>);
    fireEvent.click(await confirmButton("已暂存修改"));
    const button=await confirmButton("保存并下发");
    await waitFor(()=>expect(button).toBeEnabled());
    fireEvent.click(button);
    const dialog=await screen.findByRole("dialog",{name:"下发已暂存修改？"});
    const confirm=within(dialog).getByRole("button",{name:"确认断联级修改"});
    expect(confirm).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("checkbox"));
    const suffix=/^ {2}device_id:\s*['"]?([a-z0-9]+)/im.exec(beta45)![1].slice(-4).toUpperCase();
    fireEvent.change(within(dialog).getByLabelText("设备 ID 后 4 位"),{target:{value:suffix}});
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(deviceControl.submit).toHaveBeenCalledWith("customer-a","SERIAL-A","config.push",{revision_id:5},
      expect.any(String),undefined,false,{l1Confirm:suffix});
  });

  it("requires fresh acknowledgement and the device suffix for each L1 confirmation", async () => {
    const changed = patchBaseYaml(beta45, ["mqtt_sub", "keepalive_sec"], 47);
    const report = inspectBaseYaml(beta45, changed, {}, {});
    const close = vi.fn();
    const save = vi.fn().mockResolvedValue(undefined);
    const push = vi.fn().mockResolvedValue(undefined);
    const draft = { title: "暂存高危配置？", report, suffix: "47e2", submit: save };
    const view = render(<ConfigRiskDialog job={draft} close={close} current />);

    const first = within(await modalByTitle(draft.title));
    const ackLabel = "我知晓设备可能断联并已确认恢复方式";
    const confirmLabel = "确认断联级修改";
    const confirmSelector = { selector: "button span" };
    fireEvent.click(first.getByLabelText(ackLabel));
    fireEvent.change(first.getByLabelText("设备 ID 后 4 位"), { target: { value: "47E2" } });
    fireEvent.click(first.getByText(confirmLabel, confirmSelector));
    expect(save).toHaveBeenCalledWith({ l1Confirm: "47E2" });

    const next = { ...draft, title: "下发已暂存修改？", submit: push };
    view.rerender(<ConfigRiskDialog job={next} close={close} current />);

    const second = within(await modalByTitle(next.title));
    const ack = second.getByLabelText(ackLabel);
    const suffix = second.getByLabelText("设备 ID 后 4 位");
    const confirm = second.getByText(confirmLabel, confirmSelector).closest("button")!;
    expect(ack).not.toBeChecked();
    expect(suffix).toHaveValue("");
    expect(confirm).toBeDisabled();
    fireEvent.change(suffix, { target: { value: "47E2" } });
    expect(confirm).toBeDisabled();
    fireEvent.click(ack);
    fireEvent.change(suffix, { target: { value: "47E" } });
    expect(confirm).toBeDisabled();
    fireEvent.change(suffix, { target: { value: "47E3" } });
    fireEvent.click(confirm);
    expect(push).not.toHaveBeenCalled();
    fireEvent.change(suffix, { target: { value: "47E2" } });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(push).toHaveBeenCalledExactlyOnceWith({ l1Confirm: "47E2" });

    const shortId = { ...next, suffix: "7e2" };
    view.rerender(<ConfigRiskDialog job={shortId} close={close} current />);
    fireEvent.click(ack);
    fireEvent.change(suffix, { target: { value: "7E2" } });
    expect(confirm).toBeDisabled();
  });

  it("uses the same localized error message for device and task snapshot receipts", () => {
    for (const [code,message] of Object.entries(configReceiptMessages)) {
      expect(message).toMatch(/[\u4e00-\u9fa5]/);
      expect(configReceiptError({action:"config.push",phase:"device_rejected",requestId:"a",result:{error:code}})).toEqual({code,message});
      expect(configReceiptError({action:"task.get",phase:"completed",requestId:"b",result:{result:{task:{error:code}}}})).toEqual({code,message});
    }
  });

});
