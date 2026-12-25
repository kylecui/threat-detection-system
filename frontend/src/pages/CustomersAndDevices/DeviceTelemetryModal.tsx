import { Alert, Button, Descriptions, message, Modal, Space, Steps, Table, Tabs } from "antd";
import type { TableColumnsType } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import DateTimeText from "@/components/DateTimeText";
import TimezoneSwitcher from "@/components/TimezoneSwitcher";
import { useTimezone } from "@/contexts/TimezoneContext";
import NetworkIdentifier from "@/components/NetworkIdentifier";
import SemanticStatusTag, { type SemanticStatusTone } from "@/components/SemanticStatusTag";
import { useResponsiveScrollX } from "@/components/tableScroll";
import { useLatestRead } from "@/hooks/useLatestRead";
import customerService from "@/services/customer";
import type { Device, DeviceAttackEvent, DeviceHeartbeat } from "@/types";
import { formatDateTime, formatUtcTitle, parseUtcDate } from "@/utils/formatDateTime";

const PAGE_SIZE = 20;
const REFRESH_INTERVAL = 15_000;

type HistoryTab = "heartbeats" | "attacks";

export function DeviceStateTag({ state, kind = "heartbeat" }: {
  state?: string;
  kind?: "heartbeat" | "dataActivity" | "pipeline";
}) {
  const { t } = useTranslation();
  let tone: SemanticStatusTone = "neutral";
  if (state === "ONLINE" || state === "ACTIVE" || state === "PROCESSED") tone = "success";
  else if (state === "RECEIVING") tone = "info";
  else if (state === "OFFLINE") tone = "danger";
  else if (state && state !== "DISABLED") tone = "warning";
  return (
    <SemanticStatusTag tone={tone}>
      {state ? t(`customersDevices.${kind}State.${state}`) : t("common.unknown")}
    </SemanticStatusTag>
  );
}

export function LastHeartbeatTime({ device }: { device: Device }) {
  const { t } = useTranslation();
  const { timezone } = useTimezone();
  const sentAt = device.lastHeartbeatSentAt;
  const sendTitle = formatUtcTitle(sentAt);
  return (
    <DateTimeText value={device.lastHeartbeatReceivedAt || device.lastHeartbeatAt}
      extraTitle={sendTitle ? `${t("customersDevices.heartbeatSentAt")} ${formatDateTime(sentAt, timezone)} (${sendTitle})` : undefined} />
  );
}

/**
 * INTERACTION-006: the device data-flow summary follows the viewport instead
 * of always using three desktop columns (antd breakpoints: md >= 768,
 * lg >= 992). Phones get one column, tablets two, desktops keep three.
 */
const DEVICE_FLOW_COLUMNS = { xs: 1, sm: 1, md: 2, lg: 3, xl: 3, xxl: 3 };
/** The description spans two cells whenever at least two columns exist. */
const DEVICE_FLOW_DESCRIPTION_SPAN = { xs: 1, sm: 1, md: 2, lg: 2, xl: 2, xxl: 2 };

function newestTimestamp(
  values: Array<string | undefined>,
): string | undefined {
  return values.reduce<string | undefined>((latest, value) => {
    const timestamp = parseUtcDate(value)?.getTime();
    return timestamp !== undefined && timestamp > (parseUtcDate(latest)?.getTime() ?? -Infinity) ? value : latest;
  }, undefined);
}

/**
 * Keep the status summary consistent with raw events returned by the same dialog.
 * The device-detail endpoint remains authoritative; this lower-bound merge also
 * closes the short race where the event query sees a newly committed row before
 * a previously loaded device-list snapshot is refreshed.
 */
function reconcileDeviceTelemetry(
  device: Device,
  events: DeviceAttackEvent[],
): Device {
  if (events.length === 0) return device;

  const eventAttackAt = newestTimestamp(
    events.map((event) => event.eventTimestamp || event.receivedAt),
  );
  const eventIngestedAt = newestTimestamp(
    events.map((event) => event.receivedAt || event.eventTimestamp),
  );
  const lastAttackAt = newestTimestamp([device.lastAttackAt, eventAttackAt]);
  const lastIngestedAt = newestTimestamp([
    device.lastIngestedAt,
    eventIngestedAt,
  ]);
  const now = Date.now();
  const dayAgo = now - 86_400_000;
  const recentEventsOnPage = events.filter((event) => {
    const timestamp = event.receivedAt || event.eventTimestamp;
    return (parseUtcDate(timestamp)?.getTime() ?? -Infinity) > dayAgo;
  }).length;

  let pipelineState = device.pipelineState;
  const attackTime = parseUtcDate(lastAttackAt)?.getTime();
  if (device.isActive !== false && attackTime !== undefined) {
    if ((parseUtcDate(device.lastThreatAt)?.getTime() ?? -Infinity) >= attackTime) {
      pipelineState = "PROCESSED";
    } else if (attackTime < now - 600_000) {
      pipelineState = "PROCESSING_DELAY";
    } else {
      pipelineState = "RECEIVING";
    }
  }
  const dataActiveWindowSeconds = device.heartbeatDelayedAfterSeconds || 2100;
  const hasRecentData = Math.trunc((now - (parseUtcDate(lastIngestedAt)?.getTime() ?? -Infinity)) / 1000)
    <= dataActiveWindowSeconds;

  return {
    ...device,
    lastAttackAt,
    lastIngestedAt,
    attackEvents24h: Math.max(device.attackEvents24h ?? 0, recentEventsOnPage),
    dataActivityState:
      device.isActive === false
        ? "DISABLED"
        : hasRecentData
          ? "ACTIVE"
          : device.dataActivityState,
    pipelineState,
  };
}

export default function DeviceTelemetryModal({
  customerId, device, onClose, onDeviceChange,
}: {
  customerId: string;
  device: Device;
  onClose: () => void;
  onDeviceChange?: (device: Device) => void;
}) {
  const { t } = useTranslation();
  const { devSerial } = device;
  const snapshot = useRef(device);
  const inProgress = useRef(false);
  const { start, cancel } = useLatestRead();
  const [currentDevice, setCurrentDevice] = useState(device);
  const [tab, setTab] = useState<HistoryTab>("heartbeats");
  const [pages, setPages] = useState({ heartbeats: 1, attacks: 1 });
  const [totals, setTotals] = useState({ heartbeats: 0, attacks: 0 });
  const [heartbeats, setHeartbeats] = useState<DeviceHeartbeat[]>([]);
  const [attacks, setAttacks] = useState<DeviceAttackEvent[]>([]);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (selected: HistoryTab, page: number, background = false) => {
    if (background && inProgress.current) return;
    const signal = start();
    inProgress.current = true;
    if (!background) setLoading(true);
    const detail = customerService.getDevice(customerId, devSerial, signal, background);
    const history = selected === "heartbeats"
      ? customerService.getDeviceHeartbeats(customerId, devSerial, page - 1, PAGE_SIZE, signal, background)
          .then(result => {
            if (!signal.aborted) {
              setHeartbeats(result.content);
              setTotals(previous => ({ ...previous, heartbeats: result.totalElements }));
            }
            return undefined;
          })
      : customerService.getDeviceEvents(customerId, devSerial, page - 1, PAGE_SIZE, signal, background)
          .then(result => {
            if (!signal.aborted) {
              setAttacks(result.content);
              setTotals(previous => ({ ...previous, attacks: result.totalElements }));
            }
            return result.content;
          });
    const [deviceResult, historyResult] = await Promise.allSettled([detail, history]);
    if (signal.aborted) return;
    const fresh = deviceResult.status === "fulfilled" ? deviceResult.value : snapshot.current;
    const reconciled = historyResult.status === "fulfilled" && historyResult.value
      ? reconcileDeviceTelemetry(fresh, historyResult.value)
      : fresh;
    snapshot.current = reconciled;
    setCurrentDevice(reconciled);
    onDeviceChange?.(reconciled);
    if (historyResult.status === "rejected" && !background) {
      message.error(t(selected === "heartbeats"
        ? "customersDevices.loadHeartbeatsFailed" : "customersDevices.loadDeviceEventsFailed"));
    }
    inProgress.current = false;
    setLoading(false);
  }, [customerId, devSerial, onDeviceChange, start, t]);

  useEffect(() => {
    void load("heartbeats", 1);
    return cancel;
  }, [cancel, load]);

  const activePage = pages[tab];
  useEffect(() => {
    if (activePage !== 1) return;
    const timer = window.setInterval(() => { void load(tab, 1, true); }, REFRESH_INTERVAL);
    return () => window.clearInterval(timer);
  }, [activePage, load, tab]);

  const changePage = (selected: HistoryTab, page: number) => {
    setPages(previous => ({ ...previous, [selected]: page }));
    void load(selected, page);
  };
  const pagination = (selected: HistoryTab) => ({
    current: pages[selected],
    pageSize: PAGE_SIZE,
    total: totals[selected],
    showSizeChanger: false,
    onChange: (page: number) => changePage(selected, page),
  });

  const deviceEventColumns: TableColumnsType<DeviceAttackEvent> = [
    {
      title: t("common.time"),
      dataIndex: "eventTimestamp",
      width: 168,
      ellipsis: true,
      render: (value?: string) => <DateTimeText value={value} />,
    },
    {
      title: "MAC",
      dataIndex: "attackMac",
      width: 172,
      render: (value?: string) => (
        <NetworkIdentifier value={value} kind="mac" />
      ),
    },
    {
      title: t("customersDevices.sourceIp"),
      dataIndex: "attackIp",
      width: 134,
      ellipsis: true,
      render: (value?: string) => (
        <NetworkIdentifier value={value} kind="ip" />
      ),
    },
    {
      title: t("customersDevices.targetIp"),
      dataIndex: "responseIp",
      width: 134,
      ellipsis: true,
      render: (value?: string) => (
        <NetworkIdentifier value={value} kind="ip" />
      ),
    },
    {
      title: t("customersDevices.targetPort"),
      dataIndex: "responsePort",
      width: 84,
      align: "center",
      render: (value?: number) => (
        <NetworkIdentifier value={value} kind="port" />
      ),
    },
    {
      title: t("customersDevices.receivedAt"),
      dataIndex: "receivedAt",
      width: 168,
      ellipsis: true,
      responsive: ["lg"],
      render: (value?: string) => <DateTimeText value={value} />,
    },
  ];

  const heartbeatColumns: TableColumnsType<DeviceHeartbeat> = [
    {
      title: t("customersDevices.heartbeatSentAt"),
      dataIndex: "sentAt",
      width: 180,
      render: (value, row) => <DateTimeText value={value} extraTitle={row.rawTime || undefined} />,
    },
    {
      title: t("customersDevices.heartbeatReceivedAt"),
      dataIndex: "receivedAt",
      width: 180,
      render: (value) => <DateTimeText value={value} />,
    },
    { title: t("customersDevices.heartbeatProtocol"), dataIndex: "protocol", width: 110 },
    { title: t("customersDevices.heartbeatSentries"), dataIndex: "sentryCount", width: 124,
      render: (value) => value ?? "-" },
    { title: t("customersDevices.heartbeatHosts"), dataIndex: "realHostCount", width: 124,
      render: (value) => value ?? "-" },
  ];
  const heartbeatScrollX = useResponsiveScrollX(heartbeatColumns);
  const attackScrollX = useResponsiveScrollX(deviceEventColumns);

  return (
    <Modal
      title={t("customersDevices.dataFlowTitle", { serial: devSerial })}
      open
      onCancel={onClose}
      footer={<Space><TimezoneSwitcher withinOverlay /><Button onClick={onClose}>{t("common.close")}</Button></Space>}
      width={960}
      zIndex={1300}
    >
      <Alert
        showIcon
        type={
          currentDevice.pipelineState === "PROCESSING_DELAY" ||
          ["DELAYED", "OFFLINE"].includes(
            currentDevice.heartbeatState ||
              currentDevice.connectionState ||
              "",
          )
            ? "warning"
            : "info"
        }
        message={t("customersDevices.activeIsBindingOnly")}
        style={{ marginBottom: 16 }}
      />
      <Descriptions
        className="tds-detail-descriptions tds-device-flow-descriptions"
        bordered
        size="small"
        column={DEVICE_FLOW_COLUMNS}
        style={{ marginBottom: 16 }}
      >
        <Descriptions.Item
          label={t("common.description")}
          span={DEVICE_FLOW_DESCRIPTION_SPAN}
        >
          {currentDevice.description || "-"}
        </Descriptions.Item>
        <Descriptions.Item label={t("customersDevices.discoveredHosts")}>
          {currentDevice.realHostCount ?? "-"}
        </Descriptions.Item>
        <Descriptions.Item label={t("customersDevices.bindingStatus")}>
          <SemanticStatusTag
            tone={
              currentDevice.isActive !== false ? "success" : "neutral"
            }
          >
            {currentDevice.isActive !== false
              ? t("customersDevices.active")
              : t("customersDevices.inactive")}
          </SemanticStatusTag>
        </Descriptions.Item>
        <Descriptions.Item label={t("customersDevices.heartbeatStatus")}>
          <DeviceStateTag state={currentDevice.heartbeatState || currentDevice.connectionState} />
        </Descriptions.Item>
        <Descriptions.Item
          label={t("customersDevices.dataActivityStatus")}
        >
          <DeviceStateTag state={currentDevice.dataActivityState} kind="dataActivity" />
        </Descriptions.Item>
        <Descriptions.Item label={t("customersDevices.pipelineStatus")}>
          <DeviceStateTag state={currentDevice.pipelineState} kind="pipeline" />
        </Descriptions.Item>
        <Descriptions.Item label={t("customersDevices.lastHeartbeatSentAt")}>
          <DateTimeText value={currentDevice.lastHeartbeatSentAt} />
        </Descriptions.Item>
        <Descriptions.Item label={t("customersDevices.lastHeartbeatReceivedAt")}>
          <DateTimeText value={currentDevice.lastHeartbeatReceivedAt || currentDevice.lastHeartbeatAt} />
        </Descriptions.Item>
        <Descriptions.Item label={t("customersDevices.lastAttackAt")}>
          <DateTimeText value={currentDevice.lastAttackAt} />
        </Descriptions.Item>
        <Descriptions.Item label={t("customersDevices.attackEvents24h")}>
          {currentDevice.attackEvents24h ?? 0}
        </Descriptions.Item>
        <Descriptions.Item label={t("common.createdAt")}>
          <DateTimeText value={currentDevice.createdAt} precision="minute" />
        </Descriptions.Item>
        <Descriptions.Item
          label={t("customersDevices.lastThreatAt")}
          span="filled"
        >
          <DateTimeText value={currentDevice.lastThreatAt} />
        </Descriptions.Item>
        <Descriptions.Item
          label={t("customersDevices.heartbeatPolicy")}
          span="filled"
        >
          {t("customersDevices.heartbeatPolicySummary", {
            interval: Math.round(
              (currentDevice.expectedHeartbeatIntervalSeconds || 1800) /
                60,
            ),
            delayed: Math.round(
              (currentDevice.heartbeatDelayedAfterSeconds || 2100) / 60,
            ),
            offline: Math.round(
              (currentDevice.heartbeatOfflineAfterSeconds || 3900) / 60,
            ),
          })}
        </Descriptions.Item>
      </Descriptions>
      <Steps
        size="small"
        current={
          currentDevice.lastThreatAt
            ? 3
            : currentDevice.lastAttackAt
              ? 2
              : currentDevice.lastHeartbeatAt
                ? 1
                : 0
        }
        items={[
          { title: t("customersDevices.flowBound") },
          { title: t("customersDevices.flowHeartbeat") },
          { title: t("customersDevices.flowRawEvent") },
          { title: t("customersDevices.flowAssessment") },
        ]}
        style={{ marginBottom: 20 }}
      />
      <Tabs
        activeKey={tab}
        destroyOnHidden
        onChange={(key) => {
          const selected = key === "attacks" ? "attacks" : "heartbeats";
          setTab(selected);
          void load(selected, pages[selected]);
        }}
        tabBarExtraContent={<Button size="small" onClick={() => void load(tab, activePage)}>
          {t("common.refresh")}
        </Button>}
        items={[
          {
            key: "heartbeats",
            label: t("customersDevices.heartbeatHistory"),
            children: (
              <Table<DeviceHeartbeat>
                className="tds-governance-table"
                rowKey="id"
                size="small"
                loading={loading}
                dataSource={heartbeats}
                tableLayout="fixed"
                columns={heartbeatColumns}
                pagination={pagination("heartbeats")}
                scroll={{ x: heartbeatScrollX }}
              />
            ),
          },
          {
            key: "attacks",
            label: t("customersDevices.rawAttackEvents"),
            children: (
              <Table<DeviceAttackEvent>
                className="tds-governance-table"
                rowKey="id"
                size="small"
                loading={loading}
                dataSource={attacks}
                tableLayout="fixed"
                columns={deviceEventColumns}
                pagination={pagination("attacks")}
                scroll={{ x: attackScrollX }}
              />
            ),
          },
        ]}
      />
    </Modal>
  );
}
