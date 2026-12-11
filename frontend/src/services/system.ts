import apiClient from './api';
import type { PipelineHealthResponse } from '@/types';

class SystemService {
  async getHealth(signal?: AbortSignal): Promise<PipelineHealthResponse> {
    const response = await apiClient.get<PipelineHealthResponse>(
      '/api/v1/system/health',
      { signal, timeout: 4_500, maxRetries: 0, suppressGlobalError: true },
    );
    return response.data;
  }
}

export default new SystemService();
