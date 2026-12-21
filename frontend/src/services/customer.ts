import apiClient from './api';
import type {
  Customer,
  Device,
  DeviceAttackEvent,
  DeviceHeartbeat,
  DeviceBatchOperationResult,
  DeviceQuota,
  NetSegmentWeight,
  NotificationConfig,
  PaginatedResponse,
} from '@/types';

/**
 * 客户管理服务
 *
 * 对接 Customer Management Service: 端口 8084
 */
class CustomerService {
  // ---- 客户 CRUD ----

  /** 获取客户列表 (分页) */
  async getCustomers(params: {
    page?: number;
    size?: number;
    sort?: string;
    tenantId?: number;
  }, signal?: AbortSignal): Promise<PaginatedResponse<Customer>> {
    const response = await apiClient.get<PaginatedResponse<Customer>>(
      '/api/v1/customers',
      { params, signal, timeout: 5_500 }
    );
    return response.data;
  }

  /** Load the active customers that belong to one tenant without inheriting a stale UI scope. */
  async getCustomersByTenant(tenantId: number): Promise<Customer[]> {
    const response = await apiClient.get<Customer[]>(
      `/api/v1/customers/by-tenant/${tenantId}`,
      { skipScope: true },
    );
    return Array.isArray(response.data) ? response.data : [];
  }

  /** 搜索客户 */
  async searchCustomers(keyword: string): Promise<Customer[]> {
    const response = await apiClient.get(
      '/api/v1/customers/search',
      { params: { keyword } }
    );
    const data = response.data;
    return Array.isArray(data) ? data : (data?.content ?? []);
  }

  /** 获取客户详情 */
  async getCustomer(customerId: string): Promise<Customer> {
    const response = await apiClient.get<Customer>(
      `/api/v1/customers/${customerId}`
    );
    return response.data;
  }

  /** 获取客户统计 */
  async getCustomerStats(customerId: string): Promise<Record<string, unknown>> {
    const response = await apiClient.get(
      `/api/v1/customers/${customerId}/stats`
    );
    return response.data;
  }

  /** 检查客户是否存在 */
  async customerExists(customerId: string): Promise<boolean> {
    const response = await apiClient.get<boolean>(
      `/api/v1/customers/${customerId}/exists`
    );
    return response.data;
  }

  /** 创建客户 */
  async createCustomer(data: Partial<Customer> & {
    createAdmin?: boolean;
    adminUsername?: string;
    adminPassword?: string;
  }): Promise<Customer> {
    const response = await apiClient.post<Customer>(
      '/api/v1/customers',
      data,
      { suppressGlobalError: true }
    );
    return response.data;
  }

  /** 更新客户 */
  async updateCustomer(
    customerId: string,
    data: Partial<Customer>
  ): Promise<Customer> {
    const response = await apiClient.put<Customer>(
      `/api/v1/customers/${customerId}`,
      data,
      { suppressGlobalError: true }
    );
    return response.data;
  }

  /** 部分更新客户 */
  async patchCustomer(
    customerId: string,
    data: Partial<Customer>
  ): Promise<Customer> {
    const response = await apiClient.patch<Customer>(
      `/api/v1/customers/${customerId}`,
      data
    );
    return response.data;
  }

  /** 删除客户 (软删除) */
  async deleteCustomer(customerId: string): Promise<void> {
    await apiClient.delete(`/api/v1/customers/${customerId}`, {
      suppressGlobalError: true,
    });
  }

  /** 按状态获取客户 */
  async getCustomersByStatus(
    status: string
  ): Promise<PaginatedResponse<Customer>> {
    const response = await apiClient.get<PaginatedResponse<Customer>>(
      `/api/v1/customers/status/${status}`
    );
    return response.data;
  }

  // ---- 设备管理 ----

  /** 获取客户设备列表 */
  async getDevices(customerId: string, signal?: AbortSignal, background = false): Promise<Device[]> {
    const response = await apiClient.get(
      `/api/v1/customers/${customerId}/devices`,
      { signal, background, timeout: 4_500, maxRetries: 0, suppressGlobalError: true }
    );
    const data = response.data;
    return Array.isArray(data) ? data : (data?.content ?? []);
  }

  /** 获取设备详情 */
  async getDevice(
    customerId: string,
    devSerial: string,
    signal?: AbortSignal,
    background = false,
  ): Promise<Device> {
    const response = await apiClient.get<Device>(
      `/api/v1/customers/${customerId}/devices/${devSerial}`,
      {
        signal,
        background,
        suppressGlobalError: true,
        maxRetries: 1,
      },
    );
    return response.data;
  }

  /** Paginated raw attack events received from one bound device. */
  async getDeviceEvents(
    customerId: string,
    devSerial: string,
    page = 0,
    size = 20,
    signal?: AbortSignal,
    background = false,
  ): Promise<PaginatedResponse<DeviceAttackEvent>> {
    const response = await apiClient.get<PaginatedResponse<DeviceAttackEvent>>(
      `/api/v1/customers/${customerId}/devices/${devSerial}/events`,
      {
        params: { page, size },
        signal,
        background,
        suppressGlobalError: true,
        maxRetries: 1,
      },
    );
    return response.data;
  }

  async getDeviceHeartbeats(
    customerId: string,
    devSerial: string,
    page = 0,
    size = 20,
    signal?: AbortSignal,
    background = false,
  ): Promise<PaginatedResponse<DeviceHeartbeat>> {
    const response = await apiClient.get<PaginatedResponse<DeviceHeartbeat>>(
      `/api/v1/customers/${encodeURIComponent(customerId)}/devices/${encodeURIComponent(devSerial)}/heartbeats`,
      { params: { page, size }, signal, background, suppressGlobalError: true, maxRetries: 1 },
    );
    return response.data;
  }

  /** 批量添加设备 */
  async addDevices(
    customerId: string,
    devices: Partial<Device>[]
  ): Promise<DeviceBatchOperationResult> {
    const response = await apiClient.post<DeviceBatchOperationResult>(
      `/api/v1/customers/${customerId}/devices/batch`,
      { devices },
      { suppressGlobalError: true }
    );
    return response.data;
  }

  /** 更新设备 */
  async updateDevice(
    customerId: string,
    devSerial: string,
    data: Partial<Device>
  ): Promise<Device> {
    const response = await apiClient.put<Device>(
      `/api/v1/customers/${customerId}/devices/${devSerial}`,
      data,
      { suppressGlobalError: true }
    );
    return response.data;
  }

  /** 删除设备 */
  async deleteDevice(
    customerId: string,
    devSerial: string
  ): Promise<void> {
    await apiClient.delete(
      `/api/v1/customers/${customerId}/devices/${devSerial}`,
      { suppressGlobalError: true }
    );
  }

  /** 同步设备 */
  async syncDevices(customerId: string): Promise<void> {
    await apiClient.post(
      `/api/v1/customers/${customerId}/devices/sync`,
      undefined,
      { suppressGlobalError: true }
    );
  }

  /** 获取设备配额 */
  async getDeviceQuota(customerId: string, signal?: AbortSignal, background = false): Promise<DeviceQuota> {
    const response = await apiClient.get(
      `/api/v1/customers/${customerId}/devices/quota`,
      { signal, background, timeout: 3_500, maxRetries: 0, suppressGlobalError: true }
    );
    const raw = response.data as Record<string, unknown>;
    // Backend returns availableDevices (after snake→camel transform); frontend type uses remainingQuota
    if ('availableDevices' in raw && !('remainingQuota' in raw)) {
      raw.remainingQuota = raw.availableDevices;
    }
    // protectedHostCount comes through snake→camel transform automatically
    return raw as unknown as DeviceQuota;
  }

  // ---- 通知配置 ----

  /** 获取通知配置 */
  async getNotificationConfig(
    customerId: string
  ): Promise<NotificationConfig> {
    const response = await apiClient.get<NotificationConfig>(
      `/api/v1/customers/${customerId}/notification-config`
    );
    return response.data;
  }

  /** 更新通知配置 */
  async updateNotificationConfig(
    customerId: string,
    config: Partial<NotificationConfig>
  ): Promise<NotificationConfig> {
    const response = await apiClient.put<NotificationConfig>(
      `/api/v1/customers/${customerId}/notification-config`,
      config
    );
    return response.data;
  }

  // ---- 网段权重 ----

  /** 获取网段权重列表 */
  async getNetWeights(customerId: string): Promise<NetSegmentWeight[]> {
    const response = await apiClient.get<NetSegmentWeight[]>(
      `/api/v1/customers/${customerId}/net-weights`
    );
    return response.data;
  }

  /** 更新网段权重 */
  async updateNetWeight(
    customerId: string,
    weightId: number,
    data: Partial<NetSegmentWeight>
  ): Promise<NetSegmentWeight> {
    const response = await apiClient.put<NetSegmentWeight>(
      `/api/v1/customers/${customerId}/net-weights/${weightId}`,
      data
    );
    return response.data;
  }

  /** 删除网段权重 */
  async deleteNetWeight(
    customerId: string,
    weightId: number
  ): Promise<void> {
    await apiClient.delete(
      `/api/v1/customers/${customerId}/net-weights/${weightId}`
    );
  }
}

export default new CustomerService();
