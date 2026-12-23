import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ControlJsonPreview from "./ControlJsonPreview";
import {
  Alert,
  Button,
  Collapse,
  Descriptions,
  Dropdown,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from "antd";
import { DownOutlined, ReloadOutlined } from "@ant-design/icons";
import DateTimeText from "./DateTimeText";
import {
  controlWriters,
  createUuidV4,
  deviceControl,
  type ControlEvent,
  type ControlRecord,
  type ConfigRiskConfirmation,
} from "@/services/deviceControl";
import PermissionGate from "./PermissionGate";
import {
  controlPhases,
  configReceiptError,
  controlResult,
  isConfigStateAction,
} from "@/services/controlResults";
import DeviceControlOperations from "./DeviceControlOperations";
import GuardedBaseYamlEditor, { ConfigRiskDialog } from "./GuardedBaseYamlEditor";
import { at, inspectBaseYaml, isProLicense, maskControlResult, parseBaseYaml, type GuardReport } from "@/services/baseYaml";
import { usePermission } from "@/hooks/usePermission";

type ConfigDocument = {
  id: number;
  yamlText: string;
  sha256?: string;
  status?: string;
  configVersion?: number;
};
const pending = new Set([
  "queued",
  "broker_acked",
  "accepted",
  "publish_unknown",
  "device_pending_confirm",
]);
const phaseLabels: Record<string, string> = {
  queued: "请求已保存",
  broker_acked: "Broker已接收，等待执行",
  accepted: "任务已受理，等待设备回执",
  completed: "查询或草稿操作完成",
  device_applied: "设备执行成功",
  device_rejected: "设备拒绝",
  rejected: "请求被拒绝",
  timed_out: "设备回执超时",
  cancelled: "任务已取消",
  publish_unknown: "发送结果未知，请查询",
  execution_unknown: "执行结果未知，需核对",
  sent_unconfirmed: "锁状态已发送，设备未确认",
  device_pending_confirm: "设备待确认",
  control_reconciliation_required: "需人工对账",
  rolled_back: "已回滚",
};
const statusLabels: Record<string, string> = {
  online: "控制面在线",
  deviceId: "设备标识",
  lastSeen: "控制面最后通信",
  configVersion: "配置版本",
  firmware: "固件版本",
  firmwareVersion: "固件版本",
};
const unconfirmed = "本次请求未确认。编辑内容已保留，再次提交相同操作将使用同一幂等键。";
const activeTaskPhases = new Set([
  "accepted",
  "broker_acked",
  "publish_failed",
]);
const reviewTaskPhases = new Set([
  "device_pending_confirm",
  "control_reconciliation_required",
  "device_rejected",
  "timed_out",
]);

/** Same Ant Design controls as the existing device drawer. No browser MQTT credentials. */
export default function DeviceControlPanel({
  customerId,
  devSerial,
  hostMac,
}: {
  customerId: string;
  devSerial: string;
  hostMac?: string;
}) {
  const [modal, modalHolder] = Modal.useModal();
  const { isSuperAdmin, hasAnyRole } = usePermission();
  const configWriter = hasAnyRole(controlWriters);
  const [records, setRecords] = useState<ControlRecord[]>([]);
  const [ready, setReady] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [operationError, setOperationError] = useState<string>();
  const [yaml, setYaml] = useState("");
  const [config, setConfig] = useState<Record<string, any>>({});
  const [revision, setRevision] = useState<number>();
  const [editBase, setEditBase] = useState({ etag: 0, token: "" });
  const [baseToken, setBaseToken] = useState("");
  const [dirty, setDirty] = useState(false);
  const [resultError, setResultError] = useState(false);
  const [presence, setPresence] = useState<ControlEvent>();
  const [newViolation, setNewViolation] = useState(false);
  const [eventReads, setEventReads] = useState<string[]>([]);
  const [riskDialog, setRiskDialog] = useState<{
    title: string; report: GuardReport; suffix: string; epoch: number; seq: number;
    config: Record<string, any>; diagnosticsKey: string; submit: (ack: ConfigRiskConfirmation) => Promise<void>;
  }>();
  const scopeKey = `${customerId}\0${devSerial}`;
  const scope = useRef(scopeKey);
  const contextEpoch = useRef(0);
  if (scope.current !== scopeKey) {
    contextEpoch.current += 1;
    scope.current = scopeKey;
  }
  const pageEpoch = contextEpoch.current;
  const mounted = useRef(true);
  const editSeq = useRef(0);
  const dirtyRef = useRef(false);
  const busyRef = useRef(false);
  const loadSeq = useRef(0);
  const snapshots = useRef(
    new Map<
      string,
      { scope: string; seq: number; text: string; action: string }
    >(),
  );
  const replaceText = (value: string, unsaved = true) => {
    editSeq.current += 1;
    dirtyRef.current = unsaved;
    setDirty(unsaved);
    setYaml(value);
  };
  const [reason, setReason] = useState("");
  const [candidate, setCandidate] = useState<number | null>(null);
  const [batch, setBatch] = useState<string>();
  const [actions, setActions] = useState<string[]>([]);
  const applied = useRef(new Set<string>());
  const retry = useRef<{ fingerprint: string; key: string }>();

  const load = useCallback(
    async (signal?: AbortSignal, background = false) => {
      const requestScope = scopeKey;
      const requestEpoch = contextEpoch.current;
      const requestSeq = ++loadSeq.current;
      try {
        const [status, history] = await Promise.all([
          deviceControl.readiness(customerId, devSerial, signal, background),
          deviceControl.history(customerId, devSerial, signal, background),
        ]);
        if (
          signal?.aborted ||
          !mounted.current ||
          scope.current !== requestScope ||
          contextEpoch.current !== requestEpoch
        )
          return;
        if (requestSeq !== loadSeq.current) return history;
        setReady(status.ready);
        setEnabled(status.enabled);
        setRecords(history);
        setStale(false);
        // History is newest first. In-flight requests do not supersede a terminal result.
        const terminalActions = new Set<string>();
        const decodeFailed = history.some((row) => {
          if (pending.has(row.phase) || terminalActions.has(row.action)) return false;
          terminalActions.add(row.action);
          return !!row.resultDecodeError ||
            (["completed", "device_applied"].includes(row.phase) && !controlResult(row));
        });
        for (const row of [...history].reverse()) {
          const versionKey = `${row.requestId}:${row.resultVersion ?? row.result?.resultVersion ?? 0}`;
          if (applied.current.has(versionKey) || row.phase !== "completed")
            continue;
          const result = controlResult(row);
          if (!result) continue;
          const snapshot = snapshots.current.get(row.requestId);
          if (
            ["config.draft", "config.restore"].includes(row.action) &&
            !snapshot
          )
            continue;
          if (row.action === "capabilities") setActions(result.actions);
          if (isConfigStateAction(row.action)) {
            setConfig(result);
            setBaseToken(result.baseToken);
            // A server refresh must not silently rebase an unsaved YAML edit.
            if (!dirtyRef.current) {
              setEditBase({
                etag: Number(result.etag),
                token: result.baseToken,
              });
              const live = result.observed || result.applied;
              const doc = live || result.draft;
              setYaml(doc?.yamlText || "");
              setRevision(live ? undefined : result.draft?.id);
            }
          }
          if (
            (row.action === "config.draft" ||
              row.action === "config.restore") &&
            snapshot?.scope === requestScope && snapshot.action === row.action
          ) {
            const yamlText = typeof result.yamlText === "string" ? result.yamlText : snapshot.text;
            setConfig(current => ({
              ...current, draft: { ...result, yamlText }, etag: result.id, baseToken: result.baseToken,
            }));
            setEditBase({ etag: result.id, token: result.baseToken });
            setBaseToken(result.baseToken);
            if (snapshot.seq === editSeq.current) {
              setRevision(result.id);
              setYaml(yamlText);
              dirtyRef.current = false;
              setDirty(false);
            }
          }
          applied.current.add(versionKey);
        }
        setResultError(decodeFailed);
        return history;
      } catch {
        if (
          !signal?.aborted &&
          mounted.current &&
          scope.current === requestScope &&
          contextEpoch.current === requestEpoch &&
          requestSeq === loadSeq.current
        )
          setStale(true);
      }
    },
    [customerId, devSerial, scopeKey],
  );

  useEffect(() => {
    mounted.current = true;
    applied.current.clear();
    snapshots.current.clear();
    retry.current = undefined;
    editSeq.current = 0;
    dirtyRef.current = false;
    setDirty(false);
    setYaml("");
    setRevision(undefined);
    setEditBase({ etag: 0, token: "" });
    setBaseToken("");
    setActions([]);
    setConfig({});
    setRecords([]);
    busyRef.current = false;
    setBusy(false);
    setReady(false);
    setEnabled(false);
    setStale(false);
    setPresence(undefined);
    setNewViolation(false);
    setEventReads([]);
    setResultError(false);
    setOperationError(undefined);
    setRiskDialog(undefined);
    const abort = new AbortController();
    void load(abort.signal);
    const timer = window.setInterval(() => {
      void load(abort.signal, true);
    }, 3000);
    return () => {
      mounted.current = false;
      loadSeq.current += 1;
      abort.abort();
      window.clearInterval(timer);
    };
  }, [load]);

  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let cursor: string | undefined;
    let pulling = false;
    let notified = false;
    let reconnect: number | undefined;
    const refreshEvents = async () => {
      if (pulling) {
        notified = true;
        return;
      }
      pulling = true;
      try {
        // First load seeds the cursor and the last known presence. Event-triggered
        // refreshes only run for later events.
        for (
          let page = 0;
          page < 5 && !abort.signal.aborted && scope.current === scopeKey;
          page += 1
        ) {
          const batch = await deviceControl.events(
            customerId,
            devSerial,
            cursor,
            abort.signal,
            true,
          );
          if (abort.signal.aborted || scope.current !== scopeKey) return;
          const initial = cursor === undefined;
          cursor = batch.nextCursor;
          const types = new Set(batch.items.map((event) => event.eventType));
          const latestPresence = (
            initial ? batch.items : [...batch.items].reverse()
          ).find((event) => event.eventType === "device.presence");
          if (latestPresence) setPresence(latestPresence);
          if (!initial) {
            if (types.has("task.terminal")) void load(abort.signal, true);
            if (types.has("violation.created")) setNewViolation(true);
            const reads = [
              ...(types.has("config.reported") ? ["config.read"] : []),
              ...(types.has("lock.changed") ? ["lock.read"] : []),
              ...(types.has("violation.created") ? ["violation.list"] : []),
            ];
            if (reads.length)
              setEventReads((current) => [...new Set([...current, ...reads])]);
          }
          if (!batch.hasMore) break;
        }
      } catch {
        // The next poll or notification resumes from the last consumed cursor.
      } finally {
        pulling = false;
        if (notified && !abort.signal.aborted) {
          notified = false;
          void refreshEvents();
        }
      }
    };
    const connect = async () => {
      try {
        const retryable = await deviceControl.subscribeEvents(
          customerId,
          devSerial,
          refreshEvents,
          abort.signal,
        );
        if (retryable === false) return;
      } catch {
        /* Cursor polling also works when streaming is unavailable. */
      }
      if (!abort.signal.aborted)
        reconnect = window.setTimeout(() => void connect(), 10000);
    };
    void refreshEvents();
    void connect();
    const timer = window.setInterval(() => void refreshEvents(), 5000);
    return () => {
      abort.abort();
      window.clearInterval(timer);
      window.clearTimeout(reconnect);
    };
  }, [enabled, customerId, devSerial, scopeKey, load]);

  const run = useCallback(
    async (action: string, params: Record<string, unknown> = {}, background = false,
      confirmation?: ConfigRiskConfirmation, pushAfterDraft = false) => {
      if (
        busyRef.current ||
        !mounted.current ||
        scope.current !== scopeKey ||
        contextEpoch.current !== pageEpoch
      )
        return;
      const requestScope = scopeKey;
      const requestEpoch = contextEpoch.current;
      const current = () => mounted.current && scope.current === requestScope && contextEpoch.current === requestEpoch;
      const submitted = {
        scope: requestScope,
        seq: editSeq.current,
        text: yaml,
        action,
      };
      const submit = async (nextAction: string, nextParams: Record<string, unknown>) => {
        const fingerprint = JSON.stringify({ action: nextAction, params: nextParams });
        if (retry.current?.fingerprint !== fingerprint)
          retry.current = { fingerprint, key: createUuidV4() };
        const requestOptions: [AbortSignal?, boolean?, ConfigRiskConfirmation?] =
          confirmation?.riskAck || confirmation?.l1Confirm ? [undefined, background, confirmation] :
            background ? [undefined, true] : [];
        const accepted = await deviceControl.submit(
          customerId,
          devSerial,
          nextAction,
          nextParams,
          retry.current.key,
          ...requestOptions,
        );
        if (current()) {
          if (nextAction === action) snapshots.current.set(accepted.requestId, submitted);
          retry.current = undefined;
        }
        return accepted;
      };
      let failure = pushAfterDraft ? "暂存配置请求未确认，已停止下发。编辑内容已保留。" : unconfirmed;
      try {
        busyRef.current = true;
        setBusy(true);
        setOperationError(undefined);
        const accepted = await submit(action, params);
        if (!current()) return;
        if (pushAfterDraft) {
          const timeout = AbortSignal.timeout(120_000);
          let draft = accepted;
          do {
            const history = await load(timeout, true);
            if (!current()) return;
            draft = history?.find(row => row.requestId === accepted.requestId && row.action === action) ?? draft;
            if (!pending.has(draft.phase) || timeout.aborted) break;
            await new Promise(resolve => window.setTimeout(resolve, 1000));
          } while (!timeout.aborted && current());
          if (!current()) return;
          const result = draft.phase === "completed" ? controlResult(draft) : undefined;
          if (!result) {
            setOperationError(timeout.aborted || draft.phase === "timed_out"
              ? "暂存配置超时，已停止下发。"
              : draft.phase === "completed" ? "暂存结果无法读取，已停止下发。"
                : `暂存配置失败（${phaseLabels[draft.phase] ?? draft.phase}），已停止下发。`);
            return;
          }
          failure = "配置已暂存，下发请求未确认。再次提交相同操作将使用同一幂等键。";
          await submit("config.push", { revision_id: result.id });
          if (!current()) return;
        }
        await load(undefined, background);
      } catch {
        if (current()) setOperationError(failure);
      } finally {
        if (current()) {
          busyRef.current = false;
          setBusy(false);
        }
      }
    },
    [customerId, devSerial, load, pageEpoch, scopeKey, yaml],
  );

  useEffect(() => {
    if (!ready || stale || busy || !actions.length || !eventReads.length)
      return;
    const next = eventReads.find((action) => actions.includes(action));
    if (next) {
      if (busyRef.current) return;
      setEventReads((items) => items.filter((action) => action !== next));
      // A fresh read can update observed state. The load handler preserves a dirty draft.
      void run(next, {}, true);
    } else {
      setEventReads([]);
    }
  }, [actions, busy, eventReads, ready, run, stale]);
  const confirmAction = (options: Parameters<typeof modal.confirm>[0]) => {
    const confirmationEpoch = contextEpoch.current;
    const confirmationEdit = editSeq.current;
    return modal.confirm({
      ...options,
      onOk: () => {
        if (!mounted.current || contextEpoch.current !== confirmationEpoch)
          return;
        if (editSeq.current !== confirmationEdit) {
          setOperationError(unconfirmed);
          return;
        }
        return options.onOk?.();
      },
    });
  };
  const allowed = (action: string) =>
    ready && !stale && !busy && actions.includes(action);
  const batches = records.filter(
    (row) =>
      row.action === "candidates.pull" &&
      row.phase === "device_applied" &&
      !!controlResult(row),
  );
  const selectedBatch = batches.find((row) => row.result?.taskId === batch);
  const allCandidates: Array<Record<string, any>> =
    selectedBatch?.result?.result?.result?.candidates || [];
  const canonicalMac = (value: unknown) => typeof value === "string"
    ? value.replace(/-/g, ":").toUpperCase()
    : "";
  const candidates = hostMac ? allCandidates.filter(item =>
    canonicalMac(item.mac ?? item.attackMac ?? item.targetMac ?? item.srcMac) === canonicalMac(hostMac))
    : allCandidates;
  const selectedCandidate = candidates.find(
    (item) => (item.id ?? item.candidateId) === candidate,
  );
  const latest = (action: string) => {
    const row = records.find(
      (row) =>
        row.action === action &&
        row.phase === "completed" &&
        !!controlResult(row),
    );
    return row ? controlResult(row) : undefined;
  };
  const history = latest("config.history")?.items as
    | ConfigDocument[]
    | undefined;
  const diagnostics = latest("channel.diagnostics");
  const diagnosticsKey = JSON.stringify(diagnostics ?? {});
  const observed = config.observed?.yamlText ?? "";
  const comparisonBase = config.observed?.yamlText ?? config.applied?.yamlText ?? "";
  const deviceStatus = latest("device.status");
  const pro = isProLicense(deviceStatus, config, diagnostics);
  const report = useMemo(() => inspectBaseYaml(comparisonBase, yaml, config, diagnostics ?? {}, isSuperAdmin),
    [comparisonBase, yaml, config, diagnostics, isSuperAdmin]);
  const invalid = report.errors.length > 0 || report.l1 && !isSuperAdmin;
  const draftParams = { yaml_text: yaml, expected_revision: editBase.etag, expected_base_token: editBase.token };
  const canSaveDraft = allowed("config.draft") && !!yaml && !!editBase.token && !invalid;
  const needsDraft = dirty || revision == null;
  const selectBaseline = (document: ConfigDocument, draft = false) => {
    replaceText(document.yamlText, !draft && document !== (config.observed || config.applied));
    setEditBase({ etag: Number(config.etag), token: config.baseToken });
    setRevision(draft ? document.id : undefined);
  };
  const guardRun = (action: string, params: Record<string, unknown>, candidate: string, title: string,
    confirm = false, pushAfterDraft = false) => {
    const analysis = candidate === yaml ? report : inspectBaseYaml(comparisonBase, candidate, config, diagnostics ?? {}, isSuperAdmin);
    if (analysis.errors.length || analysis.l1 && !isSuperAdmin || pro &&
        (pushAfterDraft || ["config.push","task.retry"].includes(action) || analysis.changes.some(change => change.path.startsWith("threats.steering")))) {
      setOperationError(unconfirmed);
      return;
    }
    if (!(analysis.l1 || analysis.l2 || confirm)) {
      void run(action, params);
      return;
    }
    const deviceId = at(parseBaseYaml(observed,true).data, "system.device_id");
    setRiskDialog({
      title, report: analysis, suffix: String(deviceId || devSerial).slice(-4),
      epoch: pageEpoch, seq: editSeq.current, config, diagnosticsKey,
      submit: (ack) => run(action, params, false, ack, pushAfterDraft),
    });
  };
  const retryDoc = (row: ControlRecord) => {
    const id = controlResult(row)?.revisionId;
    if (!Number.isSafeInteger(id)) return undefined;
    return [config.draft,config.applied,config.desired,...history??[]]
      .find((document?: ConfigDocument) => document?.id===id);
  };

  return (
    <Space direction="vertical" size="middle" style={{ width: "100%" }}>
      {modalHolder}
      {riskDialog && <ConfigRiskDialog key={riskDialog.epoch + ":" + riskDialog.seq}
        job={riskDialog} close={() => setRiskDialog(undefined)}
        current={riskDialog.epoch===pageEpoch && riskDialog.seq===editSeq.current && riskDialog.config===config
          && riskDialog.diagnosticsKey===diagnosticsKey && !busy && !stale && ready}/>}
      {typeof presence?.data.online === "boolean" && (
        <Tag color={presence.data.online ? "green" : "default"}>
          {presence.data.online ? "设备在线" : "设备离线"}
        </Tag>
      )}
      {newViolation && (
        <Alert
          showIcon
          closable
          type="warning"
          message="收到新的设备违规"
          onClose={() => setNewViolation(false)}
        />
      )}
      {resultError && (
        <Alert
          type="warning"
          showIcon
          message="结果读取异常，可查询原任务。编辑内容已保留。"
        />
      )}
      {operationError && (
        <Alert
          type="error"
          showIcon
          message={operationError}
        />
      )}
      <Alert
        type={ready && !stale ? "info" : "warning"}
        showIcon
        message={
          stale
            ? "连接状态已过期，显示最后一次结果"
            : ready
              ? "控制连接已就绪"
              : enabled
                ? "控制连接尚未就绪，请检查服务端诊断"
                : "尚未启用生产控制连接"
        }
        description="发布和受理均不表示设备已生效。请以设备回执结果为准。"
      />
      <Space wrap>
        <Button
          icon={<ReloadOutlined />}
          onClick={() => void load()}
          disabled={busy}
        >
          刷新设备
        </Button>
        <Dropdown trigger={["click"]} menu={{
          items: [
            { key: "config.read", label: "同步设备配置", disabled: !allowed("config.read") },
            { key: "device.status", label: "同步设备状态", disabled: !allowed("device.status") },
            { key: "capabilities", label: "读取授权能力", disabled: !ready || busy },
            { key: "lock.read", label: "读取锁状态", disabled: !allowed("lock.read") },
          ],
          onClick: ({ key }) => void run(key),
        }}>
          <Button>更多操作 <DownOutlined /></Button>
        </Dropdown>
      </Space>
      {deviceStatus && (
        <Descriptions
          size="small"
          column={2}
          items={Object.entries(deviceStatus).map(
            ([key, value]) => ({
              key,
              label: statusLabels[key] ?? key,
              children: key === "lastSeen" ? <DateTimeText value={value} /> :
                key === "online" && typeof value === "boolean" ?
                  <Tag color={value ? "green" : "default"}>{value ? "在线" : "离线"}</Tag> :
                  String(value ?? "—"),
            }),
          )}
        />
      )}
      <Typography.Text type={dirty ? "warning" : "secondary"}>
        {revision != null ? "正在编辑已暂存修改" : dirty ? "有未保存的配置修改" : "当前显示设备生效配置"}
      </Typography.Text>
      <Space wrap>
        <Button disabled={!config.observed} onClick={() => selectBaseline(config.observed)}>当前生效配置</Button>
        {config.draft && <Button onClick={() => selectBaseline(config.draft, true)}>已暂存修改</Button>}
      </Space>
      <GuardedBaseYamlEditor key={"yaml-editor:"+scopeKey} text={yaml} report={report} readonly={!configWriter}
        superAdmin={isSuperAdmin} pro={pro} onEdit={replaceText} disabled={!observed || stale || !ready} />
      <PermissionGate
        requiredRoles={["SUPER_ADMIN", "TENANT_ADMIN", "CUSTOMER_ADMIN"]}
      >
        <Space wrap>
          <Button
            disabled={!allowed("config.validate") || !yaml || invalid}
            onClick={() => guardRun("config.validate", { yaml_text: yaml }, yaml, "校验高危配置？")}
          >
            检查配置
          </Button>
          <Button
            disabled={!canSaveDraft}
            onClick={() => guardRun("config.draft", draftParams, yaml, "暂存高危配置？")}
          >
            仅暂存
          </Button>
          <Button
            type="primary"
            disabled={!allowed("config.push") || !yaml || invalid || pro || (needsDraft && !canSaveDraft)}
            onClick={() =>
              needsDraft
                ? guardRun("config.draft", draftParams, yaml, "保存并下发配置？", true, true)
                : guardRun("config.push", { revision_id: revision }, yaml, "下发已暂存修改？", true)
            }
          >
            保存并下发
          </Button>
        </Space>
      </PermissionGate>
      <Collapse
        items={[
          {
            key: "history",
            label: "历史与恢复",
            children: (
              <Space direction="vertical" style={{ width: "100%" }}>
                {(config.desired || config.applied) && <Space wrap>
                  {config.desired && <Button onClick={() => selectBaseline(config.desired)}>目标配置</Button>}
                  {config.applied && <Button onClick={() => selectBaseline(config.applied)}>已确认配置</Button>}
                </Space>}
                <Button
                  disabled={!allowed("config.history")}
                  onClick={() => void run("config.history", { limit: 50 })}
                >
                  读取历史
                </Button>
                <Table
                  size="small"
                  rowKey="id"
                  dataSource={history || []}
                  pagination={{ pageSize: 5 }}
                  scroll={{ x: 580 }}
                  columns={[
                    { title: "修订", dataIndex: "id" },
                    { title: "版本", dataIndex: "configVersion" },
                    { title: "状态", dataIndex: "status" },
                    {
                      title: "操作",
                      render: (_, doc: ConfigDocument) => (
                        <Space>
                          <Button
                            size="small"
                            onClick={() => replaceText(doc.yamlText)}
                          >
                            查看
                          </Button>
                          <PermissionGate
                            requiredRoles={[
                              "SUPER_ADMIN",
                              "TENANT_ADMIN",
                              "CUSTOMER_ADMIN",
                            ]}
                          >
                            <Button
                              size="small"
                              disabled={!allowed("config.restore") || !observed}
                              onClick={() =>
                                    guardRun("config.restore", {
                                      revision_id: doc.id,
                                      expected_revision: editBase.etag,
                                      expected_base_token: editBase.token,
                                    }, doc.yamlText, `从历史 #${doc.id} 创建新草稿？`, true)
                              }
                            >
                              恢复成草稿
                            </Button>
                          </PermissionGate>
                        </Space>
                      ),
                    },
                  ]}
                />
              </Space>
            ),
          },
          {
            key: "lock",
            label: "配置锁",
            children: (
              <Space direction="vertical" style={{ width: "100%" }}>
                <ControlJsonPreview value={latest("lock.read") || {}} />
                <Input
                  aria-label="锁变更原因"
                  placeholder="填写变更原因"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  maxLength={256}
                />
                <PermissionGate
                  requiredRoles={[
                    "SUPER_ADMIN",
                    "TENANT_ADMIN",
                    "CUSTOMER_ADMIN",
                  ]}
                >
                  <Space>
                    <Button
                      disabled={!allowed("lock.set") || !reason.trim()}
                      onClick={() =>
                        void run("lock.set", { reason, sections: ["base"] })
                      }
                    >
                      锁定配置
                    </Button>
                    <Button
                      disabled={!allowed("lock.clear") || !reason.trim()}
                      onClick={() => void run("lock.clear", { reason })}
                    >
                      解除锁定
                    </Button>
                  </Space>
                </PermissionGate>
              </Space>
            ),
          },
          {
            key: "candidates",
            label: "候选处置与人工审批",
            children: (
              <Space direction="vertical" style={{ width: "100%" }}>
                <Button
                  disabled={!allowed("candidates.pull")}
                  onClick={() => void run("candidates.pull")}
                >
                  从设备拉取候选
                </Button>
                <Typography.Text type="secondary">
                  先在下方任务结果确认候选，审批只接受5分钟内成功返回的同设备批次。
                </Typography.Text>
                <Form layout="vertical">
                  <Form.Item label="成功候选批次">
                    <Select
                      value={batch}
                      onChange={(value) => {
                        setBatch(value);
                        setCandidate(null);
                      }}
                      style={{ width: "100%" }}
                      options={batches.map((row) => ({
                        value: row.result?.taskId,
                        label: row.result?.taskId || row.requestId,
                      }))}
                    />
                  </Form.Item>
                  <Form.Item label="待审批候选">
                    <Select
                      value={candidate}
                      onChange={setCandidate}
                      options={candidates
                        .filter(
                          (item) =>
                            item.status === "pending" && !item.mergedInto,
                        )
                        .map((item) => ({
                          value: item.id ?? item.candidateId,
                          label: `#${item.id ?? item.candidateId} · ${item.ip || item.targetIp || item.mac || item.attackMac || "请展开任务核对目标"} · ${item.suggestedMode || "arp_quarantine_host"}`,
                        }))}
                    />
                  </Form.Item>
                </Form>
                <PermissionGate
                  requiredRoles={[
                    "SUPER_ADMIN",
                    "TENANT_ADMIN",
                    "CUSTOMER_ADMIN",
                  ]}
                >
                  <Button
                    danger
                    disabled={
                      !allowed("candidates.approve") ||
                      !batch ||
                      !selectedCandidate
                    }
                    onClick={() =>
                      confirmAction({
                        getContainer: false,
                        title: `人工确认审批候选 #${candidate}？`,
                        content: (
                          <div>
                            <p>
                              设备 {devSerial}{" "}
                              将收到隔离处置命令，可能中断目标网络访问。候选批次{" "}
                              {batch}。
                            </p>
                            <ControlJsonPreview value={selectedCandidate} />
                          </div>
                        ),
                        okText: "确认审批",
                        onOk: () =>
                          run("candidates.approve", {
                            candidate_id: candidate,
                            candidate_batch_id: batch,
                            human_confirmed: true,
                            mode:
                              selectedCandidate?.suggestedMode ||
                              "arp_quarantine_host",
                          }),
                      })
                    }
                  >
                    人工审批
                  </Button>
                </PermissionGate>
              </Space>
            ),
          },
        ]}
      />
      <DeviceControlOperations
        key={scopeKey}
        allowed={allowed}
        run={run}
        confirmAction={confirmAction}
        latest={latest}
        baseToken={baseToken}
      />
      <Table
        size="small"
        rowKey="requestId"
        dataSource={records}
        pagination={{ pageSize: 8 }}
        scroll={{ x: 640 }}
        columns={[
          { title: "动作", dataIndex: "action" },
          {
            title: "执行阶段",
            dataIndex: "phase",
            render: (_, row) => {
              return (
                <Space wrap>
                  {controlPhases(row).map((phase) => (
                    <Tag
                      key={phase}
                      color={
                        phase === "device_applied"
                          ? "green"
                          : phase === "rejected" || phase === "device_rejected"
                            ? "red"
                            : phase === "device_pending_confirm" ||
                                phase === "control_reconciliation_required" ||
                                phase === "rolled_back"
                              ? "orange"
                              : pending.has(phase)
                                ? "blue"
                                : "default"
                      }
                    >
                      {phaseLabels[phase] || phase}
                    </Tag>
                  ))}
                </Space>
              );
            },
          },
          {
            title: "操作",
            render: (_, row: ControlRecord) => {
              const phases = controlPhases(row);
              const taskId = row.result?.taskId;
              const receipt = configReceiptError(row);
              const taskDocument = retryDoc(row);
              const configTask =
                row.action === "config.push" || row.action === "task.retry";
              const needsReview = phases.some((phase) =>
                reviewTaskPhases.has(phase),
              );
              const rolledBack = phases.includes("rolled_back");
              const active = activeTaskPhases.has(row.phase);
              const retryParams = baseToken
                ? { task_id: taskId, expected_base_token: baseToken }
                : { task_id: taskId };
              return (
                <Space wrap>
                  <Button
                    size="small"
                    disabled={!allowed("task.get")}
                    onClick={() =>
                      void run("task.get", { request_id: row.requestId })
                    }
                  >
                    查询真实结果
                  </Button>
                  {receipt && <Typography.Text type="danger" title={receipt.code}>{receipt.message}</Typography.Text>}
                  {taskId && (
                    <PermissionGate requiredRoles={controlWriters}>
                      <Space wrap>
                        {configTask &&
                          active &&
                          !needsReview &&
                          !rolledBack && (
                            <Button
                              size="small"
                              disabled={!allowed("task.retry") || !taskDocument || pro}
                              onClick={() =>
                                taskDocument && guardRun("task.retry",retryParams,taskDocument.yamlText,"确认重试配置？",true)
                              }
                            >
                              重试任务
                            </Button>
                          )}
                        {configTask &&
                          needsReview &&
                          !rolledBack &&
                          baseToken && (
                            <Button
                              size="small"
                              disabled={!allowed("task.retry") || !taskDocument || pro}
                              onClick={() =>
                                taskDocument && guardRun("task.retry",retryParams,taskDocument.yamlText,"确认复核重推？",true)
                              }
                            >
                              复核重推
                            </Button>
                          )}
                        {!rolledBack &&
                          !phases.includes("control_reconciliation_required") &&
                          ((active && !needsReview) ||
                            phases.includes("device_pending_confirm")) && (
                            <Button
                              size="small"
                              disabled={!allowed("task.cancel")}
                              onClick={() =>
                                confirmAction({
                                  title: "取消任务？",
                                  content:
                                    "取消后将停止继续投递，设备上已执行的变更仍需核对。",
                                  okText: "取消任务",
                                  cancelText: "返回",
                                  onOk: () =>
                                    run("task.cancel", { task_id: taskId }),
                                })
                              }
                            >
                              取消任务
                            </Button>
                          )}
                      </Space>
                    </PermissionGate>
                  )}
                </Space>
              );
            },
          },
        ]}
        expandable={{
          expandedRowRender: (row) => (
            <ControlJsonPreview value={maskControlResult(row.result || {})} style={{ maxHeight: 320, overflow: "auto" }} />
          ),
        }}
      />
    </Space>
  );
}
