import apiClient from './api';
import type {
  Alert,
  GroupedAlertResponse,
  AlertQueryFilter,
  AlertAnalytics,
  NotificationAnalytics,
  EscalationAnalytics,
  PaginatedResponse,
} from '@/types';

/**
 * 告警管理服务
 *
 * 对接 Alert Management Service: 端口 8082
 */
class AlertService {
  /** 获取告警列表 (分页) */
  async getAlerts(filter: AlertQueryFilter, signal?: AbortSignal): Promise<PaginatedResponse<Alert>> {
    const response = await apiClient.get<PaginatedResponse<Alert>>(
      '/api/v1/alerts',
      { params: filter, signal, timeout: 5_500 }
    );
    return response.data;
  }

  /** 获取指定 MAC 的一页告警。 */
  getAlertsForMac(attackMac: string, customerId: string | undefined, page: number, signal: AbortSignal) {
    return this.getAlerts({ attackMac, customerId, page, size: 20, sortBy: 'created_at', sortDir: 'DESC' }, signal);
  }

  /** 获取分组告警列表 */
  async getGroupedAlerts(filter: AlertQueryFilter, signal?: AbortSignal): Promise<PaginatedResponse<GroupedAlertResponse>> {
    const response = await apiClient.get<PaginatedResponse<GroupedAlertResponse>>(
      '/api/v1/alerts/grouped',
      { params: filter, signal, timeout: 5_500 }
    );
    return response.data;
  }

  /** 获取告警详情 */
  async getAlert(id: number): Promise<Alert> {
    const response = await apiClient.get<Alert>(`/api/v1/alerts/${id}`);
    return response.data;
  }

  /** 更新告警状态 */
  async updateStatus(id: number, status: string): Promise<Alert> {
    const response = await apiClient.put<Alert>(
      `/api/v1/alerts/${id}/status`,
      null,
      { params: { status } }
    );
    return response.data;
  }

  /** 解决告警 */
  async resolve(
    id: number,
    data: { resolution: string; resolvedBy: string }
  ): Promise<Alert> {
    const response = await apiClient.post<Alert>(
      `/api/v1/alerts/${id}/resolve`,
      data,
      { suppressGlobalError: true }
    );
    return response.data;
  }

  /** 分配告警 */
  async assign(id: number, assignedTo: string): Promise<Alert> {
    const response = await apiClient.post<Alert>(
      `/api/v1/alerts/${id}/assign`,
      { assignedTo },
      { suppressGlobalError: true }
    );
    return response.data;
  }

  /** 升级告警 */
  async escalate(id: number, reason: string): Promise<Alert> {
    const response = await apiClient.post<Alert>(
      `/api/v1/alerts/${id}/escalate`,
      { reason },
      { suppressGlobalError: true }
    );
    return response.data;
  }

  /** 取消升级 */
  async cancelEscalation(id: number): Promise<Alert> {
    const response = await apiClient.post<Alert>(
      `/api/v1/alerts/${id}/cancel-escalation`,
      undefined,
      { suppressGlobalError: true }
    );
    return response.data;
  }

  /** 归档告警 */
  async archive(params: {
    beforeDate?: string;
    status?: string;
  }): Promise<{ archivedCount: number }> {
    const response = await apiClient.post<{ archivedCount: number }>(
      '/api/v1/alerts/archive',
      null,
      { params }
    );
    return response.data;
  }

  /** 获取告警分析 */
  async getAnalytics(signal?: AbortSignal): Promise<AlertAnalytics> {
    const response = await apiClient.get<AlertAnalytics>(
      '/api/v1/alerts/analytics',
      { signal, timeout: 3_000, maxRetries: 0, suppressGlobalError: true }
    );
    return response.data;
  }

  /** 获取通知分析 */
  async getNotificationAnalytics(): Promise<NotificationAnalytics> {
    const response = await apiClient.get<NotificationAnalytics>(
      '/api/v1/alerts/notifications/analytics'
    );
    return response.data;
  }

  /** 获取升级分析 */
  async getEscalationAnalytics(): Promise<EscalationAnalytics> {
    const response = await apiClient.get<EscalationAnalytics>(
      '/api/v1/alerts/escalations/analytics'
    );
    return response.data;
  }

  /** 发送邮件通知 */
  async sendEmailNotification(data: {
    alertId: number;
    recipients: string[];
  }): Promise<void> {
    await apiClient.post('/api/v1/alerts/notify/email', data);
  }
}

export default new AlertService();
