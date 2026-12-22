import api from "./api";
import {
  ensureActiveSession,
  expireCurrentSession,
  getSessionCredentials,
  isAuthenticationFailure,
  isIdleSessionFailure,
  refreshAccessToken,
} from "./session";
import type { AppRole } from "@/contexts/AuthContext";

export const controlWriters: AppRole[] = [
  "SUPER_ADMIN",
  "TENANT_ADMIN",
  "CUSTOMER_ADMIN",
];

export type ConfigRiskConfirmation = { riskAck?: true; l1Confirm?: string };

export function createUuidV4(): string {
  const crypto = globalThis.crypto;
  const nativeUuid = crypto?.randomUUID?.();
  if (nativeUuid !== undefined) return nativeUuid.toLowerCase();

  const bytes = new Uint8Array(16);
  if (typeof crypto?.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    // Last resort for request and operation identifiers only.
    for (let index = 0; index < bytes.length; index++) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface ControlRecord {
  requestId: string;
  action: string;
  phase: string;
  createdAt?: string;
  resultVersion?: number;
  resultDecodeError?: string;
  result?: {
    result?: Record<string, any>;
    taskId?: string;
    phase?: string;
    action?: string;
    resultVersion?: number;
    currentEffect?: string;
    error?: string;
    devicePendingConfirm?: boolean;
    controlReconciliationRequired?: boolean;
  };
}

export interface ControlEvent {
  eventId: string;
  eventType:
    | "device.presence"
    | "config.reported"
    | "lock.changed"
    | "task.terminal"
    | "violation.created";
  controllerId: string;
  platformId: string;
  deviceId: string;
  devSerial: string;
  occurredAt: string;
  data: Record<string, unknown>;
  cursor: string;
}

export interface ControlEventPage {
  items: ControlEvent[];
  nextCursor: string;
  hasMore: boolean;
}

async function streamAuthDetails(response: Response): Promise<unknown> {
  if ((response.status === 401 || response.status === 403)
      && response.headers.get("Content-Type")?.includes("application/json")) {
    return response.json().catch(() => undefined);
  }
  return undefined;
}

const path = (customer: string, serial: string) =>
  `/api/v1/device-control/${encodeURIComponent(customer)}/${encodeURIComponent(serial)}`;

export const deviceControl = {
  readiness: async (customer: string, serial: string, signal?: AbortSignal, background = false) =>
    (
      await api.get<{ enabled: boolean; ready: boolean }>(
        `${path(customer, serial)}/readiness`,
        { signal, background, suppressGlobalError: true },
      )
    ).data,
  history: async (customer: string, serial: string, signal?: AbortSignal, background = false) =>
    (
      await api.get<ControlRecord[]>(`${path(customer, serial)}/requests`, {
        signal,
        background,
        suppressGlobalError: true,
      })
    ).data,
  events: async (
    customer: string,
    serial: string,
    after?: string,
    signal?: AbortSignal,
    background = false,
  ) =>
    (
      await api.get<ControlEventPage>(`${path(customer, serial)}/events`, {
        params: { limit: 50, after },
        signal,
        background,
        skipScope: true,
        suppressGlobalError: true,
      })
    ).data,
  subscribeEvents: async (
    customer: string,
    serial: string,
    onNotification: () => void,
    signal: AbortSignal,
  ) => {
    const credentials = getSessionCredentials();
    if (!credentials.token || signal.aborted || !ensureActiveSession()) return false;
    const url = api.getUri({ url: `${path(customer, serial)}/events/stream` });
    const connect = (token: string) =>
      fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "text/event-stream",
          "X-TDS-Background": "1",
        },
        signal,
        cache: "no-store",
      });
    let response = await connect(credentials.token);
    const authDetails = await streamAuthDetails(response);
    if (isAuthenticationFailure(response.status, authDetails)) {
      if (!response.bodyUsed) await response.body?.cancel();
      if (signal.aborted) return false;
      if (isIdleSessionFailure(authDetails)) {
        expireCurrentSession(credentials, "idle_timeout");
        return false;
      }
      const refreshed = await refreshAccessToken(credentials);
      if (!refreshed || signal.aborted || !ensureActiveSession()) return false;
      response = await connect(refreshed);
      const retriedDetails = await streamAuthDetails(response);
      if (isAuthenticationFailure(response.status, retriedDetails) && isIdleSessionFailure(retriedDetails)) {
        if (!signal.aborted) expireCurrentSession({ id: credentials.id, token: refreshed }, "idle_timeout");
        return false;
      }
    }
    if (
      !response.ok ||
      !response.body ||
      !response.headers.get("Content-Type")?.startsWith("text/event-stream")
    ) {
      if (!response.bodyUsed) await response.body?.cancel();
      throw new Error("Event stream unavailable");
    }
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let buffer = "";
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += value;
        let separator = /\r?\n\r?\n/.exec(buffer);
        while (separator) {
          const frame = buffer.slice(0, separator.index);
          buffer = buffer.slice(separator.index + separator[0].length);
          if (/^event:\s*control-event\s*$/m.test(frame)) onNotification();
          separator = /\r?\n\r?\n/.exec(buffer);
        }
        if (buffer.length > 8192)
          throw new Error("Invalid control event frame");
      }
    } finally {
      try {
        await reader.cancel();
      } finally {
        reader.releaseLock();
      }
    }
  },
  submit: async (
    customer: string,
    serial: string,
    action: string,
    params: Record<string, unknown>,
    idempotencyKey: string,
    signal?: AbortSignal,
    background = false,
    confirmation?: ConfigRiskConfirmation,
  ) =>
    (
      await api.post<ControlRecord>(`${path(customer, serial)}/requests`, {
        action,
        params,
        idempotencyKey,
      }, signal || background || confirmation ? {
        signal, background, suppressGlobalError: true,
        headers: {
          ...(confirmation?.riskAck ? { "X-TDS-Config-Risk-Ack": "true" } : {}),
          ...(confirmation?.l1Confirm ? { "X-TDS-Config-L1-Confirm": confirmation.l1Confirm } : {}),
        },
      } : undefined)
    ).data,
};
