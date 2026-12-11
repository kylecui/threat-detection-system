import api from './api';

export interface HostNote {
  kind: 'MAC' | 'IP';
  value: string;
  name: string;
  tag?: string;
  owner?: string;
}
export interface NoteDisplay {
  assetName?: string;
  businessTag?: string;
  ownerName?: string;
}
export interface HostAsset extends NoteDisplay {
  mac?: string;
  ip?: string;
  vlanId?: number;
  deviceId?: string;
  isDecoy?: boolean;
  firstSeen?: string;
  lastSeen?: string;
  sniffing: boolean;
  newUnknown: boolean;
}
interface Technique {
  id: string;
  tactic: string;
  evidence: string;
}
export interface HostEvent {
  eventId: string;
  eventType: string;
  devSerial?: string;
  occurredAt: string;
  actorIp?: string;
  targetIp?: string;
  targetPort?: number;
  severity: string;
  allowlisted: boolean;
  mitre: Technique[];
  detailJson: Record<string, unknown>;
}
export interface HostEntity {
  customerId: string;
  mac: string;
  identity: { ip?: string; vlanId?: number; devSerial?: string; isDecoy?: boolean; lastSeen?: string };
  assessment: { threatLevel?: string; threatScore?: number; mitre?: Technique[] } & Record<string, unknown>;
  apt: { inferredAttackPhase?: string; decayAccumulatedScore?: number; phaseConfidence?: number; totalAttackCount?: number; lastUpdated?: string };
  note: NoteDisplay;
  events: HostEvent[];
  hasMore: boolean;
  background: { segment: string; protocol: string; packetsPerSecond: number; routine: boolean }[];
  controlDevices: string[];
}

const prefix = '/api/v1/assessment/hosts';
const customerParams = (customer: string) => ({ customer_id: customer });

export const hosts = {
  async entity(customer: string, mac: string, before?: string, beforeId?: string, signal?: AbortSignal) {
    return (await api.get<HostEntity>(prefix + '/' + encodeURIComponent(mac), {
      params: { ...customerParams(customer), before, before_id: beforeId },
      skipScope: true, suppressGlobalError: true, signal,
    })).data;
  },
  async inventory(customer: string, filter: string, search: string, offset: number, signal?: AbortSignal) {
    return (await api.get<{ items: HostAsset[]; hasMore: boolean }>(prefix, {
      params: { ...customerParams(customer), filter, search, offset },
      skipScope: true, suppressGlobalError: true, signal,
    })).data;
  },
  async note(customer: string, mac: string, ip?: string, signal?: AbortSignal) {
    return (await api.get<NoteDisplay>(prefix + '/notes', {
      params: { ...customerParams(customer), mac, ip },
      skipScope: true, suppressGlobalError: true, signal,
    })).data;
  },
  async saveNotes(customer: string, notes: HostNote[]) {
    return (await api.post<{ saved: number }>(prefix + '/notes', notes, {
      params: customerParams(customer), skipScope: true, suppressGlobalError: true,
    })).data;
  },
  async allowlist(customer: string, rule: { mac?: string; ip?: string; port?: number; minutes: number; confirmed: true }) {
    return (await api.post<{ id: number }>(prefix + '/allowlist', rule, {
      params: customerParams(customer), skipScope: true, suppressGlobalError: true,
    })).data;
  },
};

export function hostEntityPath(mac: string, customer?: string) {
  const query = customer ? '?' + new URLSearchParams({ customer }) : '';
  return '/investigate/hosts/' + encodeURIComponent(mac) + query;
}
