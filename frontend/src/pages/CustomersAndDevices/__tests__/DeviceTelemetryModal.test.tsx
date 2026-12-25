import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Device } from "@/types";
import customerService from "@/services/customer";
import { formatDateTime } from "@/utils/formatDateTime";
import DeviceTelemetryModal, { LastHeartbeatTime } from "../DeviceTelemetryModal";

vi.mock("react-i18next", async importOriginal => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  const t = (key: string) => key;
  return { ...actual, useTranslation: () => ({ t }) };
});

vi.mock("@/services/customer", () => ({
  default: { getDevice: vi.fn(), getDeviceHeartbeats: vi.fn(), getDeviceEvents: vi.fn() },
}));

const sentAt = "2026-12-21T02:17:45Z";
const receivedAt = "2026-12-21T02:17:46Z";
const device = {
  id: 7,
  devSerial: "SERIAL-1",
  customerId: "customer-a",
  description: "Device",
  isActive: true,
  lastHeartbeatAt: "2026-12-21T01:00:00Z",
  lastHeartbeatSentAt: sentAt,
  lastHeartbeatReceivedAt: receivedAt,
} as Device;

describe("Device heartbeat history", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("shows reception in the list and preserves the compatibility fallback", () => {
    const view = render(<LastHeartbeatTime device={device} />);
    expect(screen.getByText(formatDateTime(receivedAt))).toHaveAttribute("title", expect.stringContaining(formatDateTime(sentAt)));
    view.rerender(<LastHeartbeatTime device={{ ...device, lastHeartbeatReceivedAt: undefined, lastHeartbeatSentAt: undefined }} />);
    expect(screen.getByText(formatDateTime(device.lastHeartbeatAt))).toHaveAttribute("title", "UTC: 2026-12-21 01:00:00Z");
  });

  it("loads heartbeat history first and marks silent modal refreshes as background", async () => {
    vi.useFakeTimers();
    const matchMedia = window.matchMedia;
    vi.stubGlobal("matchMedia", (query: string) => ({
      ...matchMedia(query),
      matches: query.startsWith("(min-width:"),
    }));
    vi.mocked(customerService.getDevice).mockResolvedValue(device);
    vi.mocked(customerService.getDeviceHeartbeats).mockResolvedValue({
      content: [{ id: "v1:7", protocol: "V1", devSerial: device.devSerial, receivedAt }],
      totalElements: 1,
      totalPages: 1,
      number: 0,
      size: 20,
      first: true,
      last: true,
      numberOfElements: 1,
      empty: false,
      pageable: { pageNumber: 0, pageSize: 20, offset: 0, paged: true, unpaged: false },
    });
    vi.mocked(customerService.getDeviceEvents).mockResolvedValue({
      content: [], totalElements: 0, totalPages: 0, number: 0, size: 20,
      first: true, last: true, numberOfElements: 0, empty: true,
      pageable: { pageNumber: 0, pageSize: 20, offset: 0, paged: true, unpaged: false },
    });
    render(<DeviceTelemetryModal customerId="customer-a" device={device} onClose={vi.fn()} />);
    await act(async () => {});
    expect(customerService.getDeviceHeartbeats).toHaveBeenNthCalledWith(1, "customer-a", "SERIAL-1", 0, 20, expect.any(AbortSignal), false);
    expect(customerService.getDeviceEvents).not.toHaveBeenCalled();
    expect(within(screen.getByRole("tabpanel")).getByText("V1")).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(customerService.getDeviceHeartbeats).toHaveBeenNthCalledWith(2, "customer-a", "SERIAL-1", 0, 20, expect.any(AbortSignal), true);
    expect(customerService.getDevice).toHaveBeenLastCalledWith("customer-a", "SERIAL-1", expect.any(AbortSignal), true);

    await act(async () => {
      fireEvent.click(screen.getByRole("tab", { name: "customersDevices.rawAttackEvents" }));
    });
    expect(customerService.getDeviceEvents).toHaveBeenCalledOnce();
    const attackPanel = within(screen.getByRole("tabpanel", { name: "customersDevices.rawAttackEvents" }));
    expect(attackPanel.getAllByRole("columnheader")).toHaveLength(6);
    expect(Number.parseFloat(attackPanel.getByRole("table").style.width)).toBeLessThanOrEqual(912);
  });
});
