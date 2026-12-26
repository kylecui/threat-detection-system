import apiClient from './api';
import { readWithCache } from './readCache';
import { formatZonedIso } from '@/utils/formatDateTime';
import { getTimeZone } from '@/utils/timezone';

import type {
  ThreatAssessment,
  GroupedThreatResponse,
  Statistics,
  Customer,
  PaginatedResponse,
  ThreatQueryFilter,
  ThreatTrendPoint,
  TopAttacker,
  OverviewSnapshot,
  PortDistribution,
} from '@/types';

function formatCsv(headers: string[], rows: unknown[][]): string {
  const escape = (value: unknown) => {
    const text = String(value ?? '');
    return /["\r\n,]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [headers.join(','), ...rows.map(row => row.map(escape).join(','))].join('\n');
}
/**
 * 威胁评估服务
 * 
 * 对接API Gateway: http://localhost:8888
 */
class ThreatService {
  getOverviewSnapshot(
    params: { customerId?: string; tenantId?: number; hours?: number },
    onCached?: (value: OverviewSnapshot) => void,
    signal?: AbortSignal,
  ): Promise<OverviewSnapshot> {
    return readWithCache('overview', params, async requestSignal => {
      const response = await apiClient.get<OverviewSnapshot>(
        '/api/v1/assessment/overview-snapshot',
        {
          params: {
            customer_id: params.customerId,
            tenant_id: params.customerId ? undefined : params.tenantId,
            hours: params.hours ?? 24,
          },
          signal: requestSignal,
          timeout: 10_000,
          suppressGlobalError: true,
        },
      );
      return response.data;
    }, { onCached, signal });
  }

  /**
   * 获取威胁列表 (分页)
   */
  async getThreatList(
    filter: ThreatQueryFilter,
    signal?: AbortSignal,
  ): Promise<PaginatedResponse<ThreatAssessment>> {
    const response = await apiClient.get<PaginatedResponse<ThreatAssessment>>(
      '/api/v1/assessment/assessments',
      { params: filter, signal, timeout: 10_000 }
    );
    return response.data;
  }

  /**
   * 获取分组威胁列表
   */
  async getGroupedThreats(
    filter: ThreatQueryFilter,
    signal?: AbortSignal,
  ): Promise<PaginatedResponse<GroupedThreatResponse>> {
    const response = await apiClient.get<PaginatedResponse<GroupedThreatResponse>>(
      '/api/v1/assessment/grouped',
      { params: filter, signal, timeout: 10_000 }
    );
    return response.data;
  }

  /**
   * 获取威胁详情
   */
  async getThreatDetail(id: number): Promise<ThreatAssessment> {
    const response = await apiClient.get<ThreatAssessment>(
      `/api/v1/assessment/${id}`
    );
    return response.data;
  }

  /**
   * 获取统计数据
   */
  async getStatistics(customerId: string): Promise<Statistics> {
    const response = await apiClient.get<Statistics>(
      '/api/v1/assessment/statistics',
      { params: { customer_id: customerId } }
    );
    return response.data;
  }

  /**
   * 获取威胁趋势数据 (24小时)
   */
  async getThreatTrend(customerId: string, hours: number = 24): Promise<ThreatTrendPoint[]> {
    const response = await apiClient.get<ThreatTrendPoint[]>(
      '/api/v1/assessment/trend',
      {
        params: {
          customer_id: customerId,
          hours,
        },
      }
    );
    return response.data;
  }

  /**
   * 获取端口分布
   */
  async getPortDistribution(customerId: string, hours: number = 24): Promise<PortDistribution[]> {
    const response = await apiClient.get<PortDistribution[]>(
      '/api/v1/assessment/port-distribution',
      {
        params: {
          customer_id: customerId,
          hours,
        },
      }
    );
    return response.data;
  }

  /**
   * 获取Top攻击者 (后端聚合)
   */
  async getTopAttackers(customerId: string, limit: number = 10, hours: number = 24): Promise<TopAttacker[]> {
    const response = await apiClient.get<TopAttacker[]>(
      '/api/v1/assessment/top-attackers',
      { params: { customer_id: customerId, limit, hours } }
    );
    return response.data;
  }

  async getCustomersByTenant(tenantId: number): Promise<Customer[]> {
    const response = await apiClient.get<Customer[]>(
      `/api/v1/customers/by-tenant/${tenantId}`
    );
    return response.data;
  }

  async getTenantStatistics(customerIds: string[]): Promise<Statistics> {
    const response = await apiClient.get<Statistics>(
      '/api/v1/assessment/statistics/tenant',
      { params: { customer_ids: customerIds.join(',') } }
    );
    return response.data;
  }

  async getTenantThreatList(
    customerIds: string[],
    params: { page: number; size: number }
  ): Promise<PaginatedResponse<ThreatAssessment>> {
    const response = await apiClient.get<PaginatedResponse<ThreatAssessment>>(
      '/api/v1/assessment/assessments/tenant',
      { params: { customer_ids: customerIds.join(','), ...params } }
    );
    return response.data;
  }

  async getTenantTrend(customerIds: string[], hours: number = 24): Promise<ThreatTrendPoint[]> {
    const response = await apiClient.get<ThreatTrendPoint[]>(
      '/api/v1/assessment/trend/tenant',
      { params: { customer_ids: customerIds.join(','), hours } }
    );
    return response.data;
  }

  async getTenantPortDistribution(customerIds: string[], hours: number = 24): Promise<PortDistribution[]> {
    const response = await apiClient.get<PortDistribution[]>(
      '/api/v1/assessment/port-distribution/tenant',
      { params: { customer_ids: customerIds.join(','), hours } }
    );
    return response.data;
  }

  /**
   * 删除威胁记录 (管理员功能)
   */
  async deleteThreat(id: number): Promise<void> {
    await apiClient.delete(`/api/v1/assessment/${id}`);
  }

  /**
   * 批量删除威胁记录
   */
  async batchDeleteThreats(ids: number[]): Promise<void> {
    await apiClient.post('/api/v1/assessment/batch-delete', { ids });
  }

  /**
   * 导出当前页威胁数据为CSV字符串
   */
  exportThreatsToCsv(threats: ThreatAssessment[], timezone = getTimeZone()): string {
    const headers = [
      'id',
      'customerId',
      'assessmentTime',
      'attackMac',
      'attackIp',
      'threatLevel',
      'threatScore',
      'attackCount',
      'uniqueIps',
      'uniquePorts',
      'uniqueDevices',
      'portList',
      'portRiskScore',
      'detectionTier',
      'createdAt',
      'mitigationRecommendations',
    ];

    const rows = threats.map((item) => [
      item.id,
      item.customerId,
      formatZonedIso(item.assessmentTime, timezone) ?? item.assessmentTime,
      item.attackMac,
      item.attackIp ?? '',
      item.threatLevel,
      item.threatScore,
      item.attackCount,
      item.uniqueIps,
      item.uniquePorts,
      item.uniqueDevices,
      item.portList ?? '',
      item.portRiskScore ?? '',
      item.detectionTier ?? '',
      formatZonedIso(item.createdAt, timezone) ?? item.createdAt,
      item.mitigationRecommendations?.join('; ') ?? '',
    ]);

    return formatCsv(headers, rows);
  }

  exportGroupedThreatsToCsv(groups: GroupedThreatResponse[], timezone = getTimeZone()): string {
    return formatCsv([
      'customerId', 'attackMac', 'maxThreatLevel', 'maxThreatScore',
      'assessmentCount', 'latestAssessmentTime', 'totalAttackCount', 'tierCount',
    ], groups.map(group => [
      group.customerId, group.attackMac, group.maxThreatLevel, group.maxThreatScore, group.assessmentCount,
      formatZonedIso(group.latestAssessmentTime, timezone) ?? group.latestAssessmentTime,
      group.totalAttackCount, group.tierCount,
    ]));
  }

  exportGroupedThreatsToJson(groups: GroupedThreatResponse[], timezone = getTimeZone()): string {
    return JSON.stringify(groups.map(group => ({
      ...group,
      latestAssessmentTime: formatZonedIso(group.latestAssessmentTime, timezone) ?? group.latestAssessmentTime,
    })), null, 2);
  }

  /**
   * 导出当前页威胁数据为JSON字符串
   */
  exportThreatsToJson(threats: ThreatAssessment[], timezone = getTimeZone()): string {
    return JSON.stringify(threats.map(item => ({
      ...item,
      assessmentTime: formatZonedIso(item.assessmentTime, timezone) ?? item.assessmentTime,
      createdAt: formatZonedIso(item.createdAt, timezone) ?? item.createdAt,
    })), null, 2);
  }
}

export default new ThreatService();
