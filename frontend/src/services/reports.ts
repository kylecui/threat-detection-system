import api from './api';
import type { AppRole } from '@/contexts/AuthContext';

const base = '/api/v1/assessment/reports';
export const reportWriters: AppRole[] = ['SUPER_ADMIN', 'TENANT_ADMIN', 'CUSTOMER_ADMIN'];
export type Cadence = 'WEEKLY' | 'MONTHLY';
export type ReportKind = Cadence | 'CUSTOM' | 'HOST';
export type ReportLocale = 'zh-CN' | 'en-US';

export interface ReportRow {
  id: string;
  kind: ReportKind;
  hostMac?: string;
  rangeStart: string;
  rangeEnd: string;
  createdAt: string;
  deliveryState: string;
  narrated: boolean;
}
export interface ReportView {
  narrative?: string;
  document: {
    title: string;
    scope: string;
    period: string;
    summary: string;
    sections: Array<{ name: string; columns: string[]; rows: string[][] }>;
  };
}
export interface ReportSchedule {
  cadence: Cadence;
  enabled: boolean;
  notify: boolean;
  locale: ReportLocale;
  nextRunAt: string;
}
export interface TriageRow {
  customerId: string;
  name: string;
  openHigh: number;
  activeHosts: number;
  sniffers: number;
  highApt: number;
  online: number;
  total: number;
  lastAttack?: string;
}

const scoped = (customer: string, signal?: AbortSignal) => ({
  skipScope: true, params: { customer_id: customer }, signal, suppressGlobalError: true,
});

export const reports = {
  history: async (customer: string, offset: number, signal?: AbortSignal) =>
    (await api.get<ReportRow[]>(base, { ...scoped(customer, signal), params: { customer_id: customer, offset } })).data,
  generate: async (customer: string, body: { kind: ReportKind; locale: ReportLocale; mac?: string; start?: string; end?: string }) =>
    (await api.post<{ id: string }>(base, body, { ...scoped(customer), timeout: 20_000 })).data,
  view: async (customer: string, id: string, signal?: AbortSignal) =>
    (await api.get<ReportView>(`${base}/${encodeURIComponent(id)}`, scoped(customer, signal))).data,
  download: async (customer: string, id: string, format: 'html' | 'pdf') => {
    const response = await api.get<Blob>(`${base}/${encodeURIComponent(id)}/export`,
      { ...scoped(customer), params: { customer_id: customer, format }, responseType: 'blob', timeout: 20_000 });
    const url = URL.createObjectURL(response.data);
    const link = document.createElement('a');
    link.href = url;
    link.download = `security-report-${id}.${format}`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  schedules: async (customer: string, signal?: AbortSignal) =>
    (await api.get<ReportSchedule[]>(`${base}/schedules`, scoped(customer, signal))).data,
  changeSchedule: (customer: string, cadence: Cadence, body: Pick<ReportSchedule, 'enabled' | 'notify' | 'locale'>) =>
    api.put(`${base}/schedules/${cadence}`, body, scoped(customer)),
  triage: async (tenant: number, signal?: AbortSignal) =>
    (await api.get<TriageRow[]>(`${base}/triage`, { skipScope: true, params: { tenant_id: tenant }, signal, suppressGlobalError: true })).data,
};
