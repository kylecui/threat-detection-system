import axios, { AxiosInstance, AxiosError, InternalAxiosRequestConfig } from 'axios';
import { message } from 'antd';
import i18n from '@/i18n';
import { clearReadCache } from './readCache';
import {
  API_BASE_URL,
  ensureActiveSession,
  expireCurrentSession,
  getLastActivityAt,
  getSessionCredentials,
  isAuthenticationFailure,
  isIdleSessionFailure,
  noteServerTouch,
  refreshAccessToken,
} from '@/services/session';

const REQUEST_TIMEOUT_MS = 12_000;
const RETRY_DELAY_MS = 350;
const EARLY_FAILURE_MS = 1_000;

declare module 'axios' {
  export interface AxiosRequestConfig {
    suppressGlobalError?: boolean;
    maxRetries?: number;
    skipScope?: boolean;
    background?: boolean;
  }
}

type RetryConfig = InternalAxiosRequestConfig & {
  _readStartedAt?: number;
  _retried?: boolean;
  _authRetried?: boolean;
  _authSentAt?: number;
  _authSession?: Pick<ReturnType<typeof getSessionCredentials>, 'id' | 'token'>;
};

function isSessionEndpoint(url = ''): boolean {
  return /\/auth\/(login|refresh|logout|bootstrap(?:\/status)?)\/?$/.test(url.split(/[?#]/, 1)[0]);
}

function snakeToCamel(str: string): string {
  return str.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
}

function convertKeys(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    return obj.map(convertKeys);
  }
  if (obj !== null && typeof obj === 'object' && !(obj instanceof Date)) {
    return Object.entries(obj as Record<string, unknown>).reduce(
      (acc, [key, value]) => {
        acc[snakeToCamel(key)] = convertKeys(value);
        return acc;
      },
      {} as Record<string, unknown>,
    );
  }
  return obj;
}

const apiClient: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: REQUEST_TIMEOUT_MS,
  headers: {
    'Content-Type': 'application/json',
  },
});

const recentApiErrors = new Map<string, number>();
function notifyApiError(key: string, content: string) {
  const now = Date.now();
  const previous = recentApiErrors.get(key) ?? 0;
  if (now - previous < 2000) return;
  recentApiErrors.set(key, now);
  message.error(content);
  if (recentApiErrors.size > 100) {
    for (const [entryKey, timestamp] of recentApiErrors) {
      if (now - timestamp > 10000) recentApiErrors.delete(entryKey);
    }
  }
}

/**
 * 从 localStorage 获取当前 customerId。
 * 优先级: 统一作用域键 → 固定客户账号 → 兼容旧键。
 * 平台/租户管理员在选择“全部客户”时不再回退到历史 customer_id。
 */
export function getCustomerId(): string | undefined {
  const scoped = localStorage.getItem('scope_customer_id');
  if (scoped) return scoped === '__all__' ? undefined : scoped;
  try {
    const user = JSON.parse(localStorage.getItem('user') || '');
    const roles: string[] = Array.isArray(user?.roles) ? user.roles : [];
    if (roles.includes('SUPER_ADMIN') || roles.includes('TENANT_ADMIN')) {
      return undefined;
    }
  } catch { /* ignore parse errors */ }
  const stored = localStorage.getItem('customer_id');
  if (stored) return stored;
  try {
    const user = JSON.parse(localStorage.getItem('user') || '');
    if (user?.customerId) return user.customerId;
  } catch { /* ignore parse errors */ }
  return undefined;
}

/**
 * 请求拦截器
 */
apiClient.interceptors.request.use(
  (config: RetryConfig) => {
    if (config.method?.toUpperCase() === 'GET') {
      config._readStartedAt ??= Date.now();
    }
    const url = config.url || '';
    if (!isSessionEndpoint(url)) {
      const { id, token } = getSessionCredentials();
      const current = { id, token };
      if (config._authSession && (config._authSession.id !== current.id || (config._authSession.token && !token))) {
        throw new axios.CanceledError();
      }
      if (config._authRetried && !current.token) throw new axios.CanceledError();
      if (current.token && !ensureActiveSession()) throw new axios.CanceledError();
      config._authSession = current;
      config._authSentAt = Date.now();
      if (current.token) config.headers.set('Authorization', `Bearer ${current.token}`);
      if (config.background || (config.method?.toUpperCase() === 'GET' && Date.now() - getLastActivityAt() > 60_000)) {
        config.headers.set('X-TDS-Background', '1');
      }
      // Retry the already prepared request, including its original customer scope.
      if (config._authRetried) return config;
    }
    const skipScopeUrls = [
      '/api/v1/auth/',
      '/api/v1/system-config',
      '/api/v1/tenants',
      '/api/v1/users',
      '/tenant',
      '/api/v1/tire-plugins',
      '/api/v1/llm-providers',
      '/api/v1/config-assignments',
      '/api/v1/user-config',
      '/api/v1/system/health',
    ];
    const shouldInjectScope = !config.skipScope
      && !skipScopeUrls.some((prefix) => url.includes(prefix));

    if (shouldInjectScope) {
      const customerId = getCustomerId();
      if (customerId) {
        if (config.params) {
          config.params.customer_id = customerId;
        } else {
          config.params = { customer_id: customerId };
        }
      }
    }

    const tenantId = localStorage.getItem('scope_tenant_id') || localStorage.getItem('tenant_id');
    const scopeCustomerId = getCustomerId();
    if (!config.skipScope && tenantId && config.headers) {
      config.headers['X-Tenant-Id'] = tenantId;
    }
    if (!config.skipScope && scopeCustomerId && config.headers) {
      config.headers['X-Customer-Id'] = scopeCustomerId;
    }

    return config;
  },
  (error: AxiosError) => {
    console.error('[API Request Error]', error);
    return Promise.reject(error);
  }
);

/**
 * 响应拦截器
 */
apiClient.interceptors.response.use(
  (response) => {
    const config = response.config as RetryConfig;
    const background = config.headers.get('X-TDS-Background');
    if (config._authSession && background !== '1' && background !== 'true') {
      noteServerTouch(config._authSession, config._authSentAt);
    }
    if (/^(post|put|patch|delete)$/i.test(config.method ?? '') && !config.url?.endsWith('/auth/keepalive')) {
      clearReadCache();
    }
    if (response.data && typeof response.data === 'object' && response.config.responseType !== 'blob'
        && response.config.responseType !== 'arraybuffer') {
      response.data = convertKeys(response.data);
    }
    return response;
  },
  async (error: AxiosError) => {
    const retryConfig = error.config as RetryConfig | undefined;
    if (axios.isCancel(error) || retryConfig?.signal?.aborted) return Promise.reject(error);

    const status = error.response?.status;
    if (retryConfig?._readStartedAt !== undefined && !retryConfig._retried && !retryConfig._authRetried
        && (retryConfig.maxRetries ?? 1) > 0) {
      const startedAt = retryConfig._readStartedAt;
      const elapsed = Date.now() - startedAt;
      const deadline = startedAt + (retryConfig.timeout || REQUEST_TIMEOUT_MS);
      const transient = error.code === AxiosError.ERR_NETWORK || status === 502
        || (status === 503 && !error.response?.headers?.['retry-after']);
      if (transient && elapsed < EARLY_FAILURE_MS && deadline - Date.now() > RETRY_DELAY_MS) {
        retryConfig._retried = true;
        return new Promise<void>(resolve => window.setTimeout(resolve, RETRY_DELAY_MS)).then(() => {
          if (retryConfig.signal?.aborted) throw new axios.CanceledError();
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw error;
          return apiClient.request({ ...retryConfig, timeout: remaining });
        });
      }
    }

    const requestSession = retryConfig?._authSession;
    if (retryConfig && requestSession?.token && !isSessionEndpoint(retryConfig.url)
        && isAuthenticationFailure(status, error.response?.data)) {
      if (isIdleSessionFailure(error.response?.data)) {
        expireCurrentSession(requestSession, 'idle_timeout');
        throw error;
      }
      if (retryConfig._authRetried) {
        expireCurrentSession(requestSession);
        throw error;
      }
      const token = await refreshAccessToken(requestSession);
      if (retryConfig.signal?.aborted) throw new axios.CanceledError();
      if (!token) throw error;
      return apiClient.request({ ...retryConfig, _authRetried: true } as RetryConfig);
    }

    if (retryConfig?.suppressGlobalError) {
      return Promise.reject(error);
    }

    const t = i18n.t.bind(i18n);
    const errorKey = `${status ?? 'network'}:${retryConfig?.method ?? 'GET'}:${retryConfig?.url ?? 'unknown'}`;
    if (error.response) {
      const { status, data } = error.response;
      
      switch (status) {
        case 400:
          notifyApiError(errorKey, String(t('apiErrors.badRequest', { message: (data as any)?.message || t('apiErrors.defaultBadRequest') })));
          break;
        case 401:
          notifyApiError(errorKey, String(t('apiErrors.unauthorized')));
          break;
        case 403:
          notifyApiError(errorKey, String(t('apiErrors.forbidden')));
          break;
        case 404:
          notifyApiError(errorKey, String(t('apiErrors.notFound')));
          break;
        case 500:
          notifyApiError(errorKey, String(t('apiErrors.serverError', { message: (data as any)?.message || t('apiErrors.defaultServerError') })));
          break;
        case 503:
          notifyApiError(errorKey, String(t('apiErrors.serviceUnavailable')));
          break;
        default:
          notifyApiError(errorKey, String(t('apiErrors.requestFailed', { status })));
      }
    } else if (error.request) {
      notifyApiError(errorKey, String(t('apiErrors.networkError')));
    } else {
      notifyApiError(errorKey, String(t('apiErrors.configError', { message: error.message })));
    }

    return Promise.reject(error);
  }
);

export default apiClient;
