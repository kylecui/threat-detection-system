import type { ControlRecord } from "./deviceControl";

export const configReceiptMessages: Record<string, string> = {
  pending_confirmation: "设备正在确认本地网络变更。等待设备确认或回滚并重新上报后，再读取配置。",
  version_conflict: "设备配置版本已变化。读取最新设备报告后重新核对变更。",
  invalid_device_id: "设备身份与上报配置不一致。核对设备档案和设备序列码。",
  invalid_topic_identity: "设备主题或账户身份不一致。核对设备档案和配置平台映射。",
  denied_config_key: "配置改到了只读键。请保留设备报告中的原始值。",
  install_time_keys_lost: "缺少安装期配置键。重新拉取设备报告后编辑。",
  jurisdiction_blocked: "该配置由设备本地管辖。请撤销这些变更或现场处理。",
  file_schema_unsupported: "设备配置格式版本不受支持。请读取版本为 1 的设备报告。",
  cloud_config_management_not_licensed: "Pro 许可不支持云端下发。请核对 Enterprise 或 Ultimate 许可。",
  honeypot_steering_not_licensed: "当前许可不支持蜜罐引导。请移除引导变更或核对许可。",
  yaml_invalid: "设备拒绝了 YAML。核对字段范围和设备配置日志。",
  persist_failed: "设备保存配置失败。检查存储状态并重新读取配置。",
  runtime_apply_failed: "设备运行配置未能生效。查看设备日志并核对回滚状态。",
  rollback_failed: "设备回滚失败。停止重推，现场恢复设备后再对账。",
  sections_lost: "配置缺少设备原有顶层节。重新读取完整设备报告。",
  payload_too_large: "配置文件超过设备大小上限。检查文件体积后重新校验。",
  invalid_envelope: "设备未通过控制信封校验。请检查控制通道。",
  invalid_uuid: "设备拒绝了消息标识。请检查控制通道。",
  invalid_timestamp: "设备拒绝了消息时间。核对两端时钟后再试。",
  insecure_transport_blocked: "设备拒绝非 TLS 配置传输。请检查控制通道证书与连接。",
};

export function configReceiptError(row: ControlRecord) {
  const detail = row.result?.result;
  const values = [row.result?.error, detail?.error, detail?.result?.error, detail?.task?.error,
    detail?.errorCode, detail?.result?.errorCode, detail?.followup?.receipt?.errorCode];
  const code = values.find(value => typeof value === "string" && Object.prototype.hasOwnProperty.call(configReceiptMessages,value));
  return code ? { code, message: configReceiptMessages[code] } : undefined;
}
const object = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function isConfigStateAction(action: string): boolean {
  return [
    "config.read",
    "channel.reconcile.start",
    "channel.reconcile.review",
  ].includes(action);
}

export function controlResult(
  row: ControlRecord,
): Record<string, any> | undefined {
  if (row.resultDecodeError || !object(row.result)) return undefined;
  const value: unknown = row.result.result;
  if (
    Array.isArray(value) &&
    ["policy.list", "violation.list"].includes(row.action)
  ) {
    return { items: value.filter(object) };
  }
  if (!object(value)) {
    return row.action === "policy.delete" &&
      row.phase === "completed" &&
      value == null
      ? {}
      : undefined;
  }
  const result = value;
  if (
    row.action === "capabilities" &&
    (!Array.isArray(result.actions) ||
      !result.actions.every((a: unknown) => typeof a === "string"))
  )
    return undefined;
  if (isConfigStateAction(row.action) && row.phase === "completed") {
    if (
      !/^\d+$/.test(String(result.etag)) ||
      !/^[0-9a-f]{64}$/.test(result.baseToken || "")
    )
      return undefined;
    for (const key of ["observed", "desired", "applied", "draft"]) {
      const doc = result[key];
      if (doc != null && (!object(doc) || typeof doc.yamlText !== "string"))
        return undefined;
    }
  }
  if (
    ["config.draft", "config.restore"].includes(row.action) &&
    (!Number.isSafeInteger(result.id) ||
      result.id <= 0 ||
      !/^[0-9a-f]{64}$/.test(result.baseToken || ""))
  )
    return undefined;
  if (
    row.action === "config.history" &&
    (!Array.isArray(result.items) ||
      !result.items.every(
        (doc: unknown) =>
          object(doc) &&
          Number.isSafeInteger(doc.id) &&
          typeof doc.yamlText === "string",
      ))
  )
    return undefined;
  if (row.action === "candidates.pull" && row.phase === "device_applied") {
    if (
      typeof row.result.taskId !== "string" ||
      !row.result.taskId ||
      !object(result.result) ||
      !Array.isArray(result.result.candidates) ||
      !result.result.candidates.every(
        (candidate: unknown) =>
          object(candidate) &&
          Number.isSafeInteger(candidate.id ?? candidate.candidateId),
      )
    )
      return undefined;
  }
  return result;
}

export function controlPhases(row: ControlRecord): string[] {
  const details = controlResult(row);
  const phases = new Set([row.phase]);
  if (
    row.result?.currentEffect === "rolled_back" ||
    details?.currentEffect === "rolled_back" ||
    details?.followup?.status === "rolled_back"
  )
    phases.add("rolled_back");
  if (
    row.result?.controlReconciliationRequired === true ||
    details?.controlReconciliationRequired === true ||
    details?.error === "control_reconciliation_required" ||
    row.result?.error === "control_reconciliation_required"
  )
    phases.add("control_reconciliation_required");
  if (
    row.result?.devicePendingConfirm === true ||
    details?.devicePendingConfirm === true ||
    details?.status === "device_pending_confirm" ||
    details?.deviceStatus === "pending_confirm" ||
    details?.error === "pending_confirmation"
  )
    phases.add("device_pending_confirm");
  return [...phases];
}
