import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
  type AxiosInstance,
} from 'axios';
import { beforeEach, describe, expect, test, vi } from 'vitest';

type RequestFulfilled = (config: InternalAxiosRequestConfig) => InternalAxiosRequestConfig | Promise<InternalAxiosRequestConfig>;
type RequestRejected = (error: AxiosError) => Promise<never>;
type ResponseFulfilled = (response: AxiosResponse) => AxiosResponse | Promise<AxiosResponse>;
type ResponseRejected = (error: AxiosError) => Promise<AxiosResponse>;

const hoisted = vi.hoisted(() => {
  let requestFulfilled: RequestFulfilled | undefined;
  let requestRejected: RequestRejected | undefined;
  let responseFulfilled: ResponseFulfilled | undefined;
  let responseRejected: ResponseRejected | undefined;

  const createMock = vi.fn();
  const messageErrorMock = vi.fn();
  const postMock = vi.fn();
  const requestMock = vi.fn(async (config: InternalAxiosRequestConfig) => ({
    status: 200, config: await requestFulfilled!(config),
  }));

  const mockInstance = {
    request: requestMock,
    interceptors: {
      request: {
        use: vi.fn((onFulfilled: RequestFulfilled, onRejected?: RequestRejected) => {
          requestFulfilled = onFulfilled;
          requestRejected = onRejected;
          return 0;
        }),
      },
      response: {
        use: vi.fn((onFulfilled: ResponseFulfilled, onRejected?: ResponseRejected) => {
          responseFulfilled = onFulfilled;
          responseRejected = onRejected;
          return 0;
        }),
      },
    },
  } as unknown as AxiosInstance;

  createMock.mockReturnValue(mockInstance);

  return {
    createMock,
    messageErrorMock,
    postMock,
    requestMock,
    getRequestFulfilled: () => requestFulfilled,
    getRequestRejected: () => requestRejected,
    getResponseFulfilled: () => responseFulfilled,
    getResponseRejected: () => responseRejected,
  };
});

vi.mock('axios', async () => {
  const actual = await vi.importActual<typeof import('axios')>('axios');
  return {
    ...actual,
    default: {
      ...actual.default,
      create: hoisted.createMock,
      post: hoisted.postMock,
    },
    create: hoisted.createMock,
  };
});

vi.mock('antd', () => ({
  message: {
    error: hoisted.messageErrorMock,
  },
}));

import apiClient, { getCustomerId } from '@/services/api';
import i18n from '@/i18n';
import { getLastServerTouchAt, resetSessionRedirectGuardForTests, storeLoginSession } from '@/services/session';

const user = { id: 1, username: 'user', roles: ['CUSTOMER_USER'] as Array<'CUSTOMER_USER'> };
const renewal = { token: 'new-access', refreshToken: 'new-refresh', user };

function buildConfig(url: string): InternalAxiosRequestConfig {
  return {
    url,
    method: 'get',
    headers: new AxiosHeaders(),
  } as InternalAxiosRequestConfig;
}

function denied(config: InternalAxiosRequestConfig, status = 401, data: unknown = {}): AxiosError {
  return new AxiosError('Unauthenticated', String(status), config, {}, {
    status, statusText: 'Unauthenticated', headers: {}, config, data,
  });
}

describe('api service', () => {
  beforeEach(async () => {
    localStorage.clear();
    resetSessionRedirectGuardForTests();
    await i18n.changeLanguage('zh-CN');
    hoisted.messageErrorMock.mockReset();
    hoisted.postMock.mockReset();
    hoisted.requestMock.mockClear();
    vi.restoreAllMocks();
  });

  test('creates axios instance with expected base config', () => {
    expect(apiClient).toBeDefined();
    expect(hoisted.createMock).toHaveBeenCalledWith({
      baseURL: '/api',
      timeout: 12000,
      headers: {
        'Content-Type': 'application/json',
      },
    });
  });

  test('injects auth token, scope headers, and customer_id param', async () => {
    localStorage.setItem('token', 'jwt-token');
    localStorage.setItem('customer_id', 'cust-abc');
    localStorage.setItem('scope_tenant_id', '888');
    localStorage.setItem('scope_customer_id', 'cust-scope');

    const handler = hoisted.getRequestFulfilled();
    expect(handler).toBeDefined();

    const config = buildConfig('/api/v1/alerts');
    const output = await handler!(config);

    expect(output.headers.Authorization).toBe('Bearer jwt-token');
    expect(output.headers['X-Tenant-Id']).toBe('888');
    expect(output.headers['X-Customer-Id']).toBe('cust-scope');
    expect(output.params).toEqual({ customer_id: 'cust-scope' });
  });

  test('does not inject customer scope params for skipped URLs', async () => {
    localStorage.setItem('customer_id', 'cust-should-not-inject');

    const handler = hoisted.getRequestFulfilled();
    expect(handler).toBeDefined();

    const config = buildConfig('/api/v1/auth/login');
    const output = await handler!(config);

    expect(output.params).toBeUndefined();
  });

  test('getCustomerId falls back to user payload when scope and legacy keys are absent', () => {
    localStorage.setItem('user', JSON.stringify({ customerId: 'customer-from-user' }));
    expect(getCustomerId()).toBe('customer-from-user');
  });

  test('does not retry a gateway timeout or report a cancelled read', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const config = await hoisted.getRequestFulfilled()!(buildConfig('/api/v1/alerts/grouped'));
    config.suppressGlobalError = true;
    now.mockReturnValue(15_000);
    const unavailable = new AxiosError('Unavailable', '503', config, {}, {
      status: 503, statusText: 'Unavailable', headers: {}, data: {}, config,
    });
    await expect(hoisted.getResponseRejected()!(unavailable)).rejects.toBe(unavailable);

    config.suppressGlobalError = false;
    const controller = new AbortController();
    config.signal = controller.signal;
    controller.abort();
    const cancelled = new AxiosError('Cancelled', AxiosError.ERR_CANCELED, config);
    await expect(hoisted.getResponseRejected()!(cancelled)).rejects.toBe(cancelled);
    expect(hoisted.messageErrorMock).not.toHaveBeenCalled();
  });

  test('administrator all-customer scope never falls back to a stale legacy customer', () => {
    localStorage.setItem('customer_id', 'stale-customer');
    localStorage.setItem('user', JSON.stringify({ roles: ['TENANT_ADMIN'] }));
    expect(getCustomerId()).toBeUndefined();
  });

  test('skipScope omits both tenant and customer scope headers', async () => {
    localStorage.setItem('scope_tenant_id', '5');
    localStorage.setItem('scope_customer_id', 'cust-5');
    const config = buildConfig('/api/v1/tenants');
    config.skipScope = true;
    const output = await hoisted.getRequestFulfilled()!(config);
    expect(output.headers['X-Tenant-Id']).toBeUndefined();
    expect(output.headers['X-Customer-Id']).toBeUndefined();
    expect(output.params).toBeUndefined();
  });

  test('response success handler converts snake_case keys recursively', async () => {
    const successHandler = hoisted.getResponseFulfilled();
    expect(successHandler).toBeDefined();

    const response: AxiosResponse = {
      data: {
        top_level_key: 1,
        nested_object: {
          child_key: 'x',
        },
        list_items: [{ list_value: 2 }],
      },
      status: 200,
      statusText: 'OK',
      headers: {},
      config: buildConfig('/api/v1/alerts'),
    };

    const transformed = await successHandler!(response);

    expect(transformed.data).toEqual({
      topLevelKey: 1,
      nestedObject: {
        childKey: 'x',
      },
      listItems: [{ listValue: 2 }],
    });
  });

  test('error response handler handles 401 by clearing token and redirecting', async () => {
    localStorage.setItem('token', 'token-before-401');

    const errorHandler = hoisted.getResponseRejected();
    expect(errorHandler).toBeDefined();

    const config = await hoisted.getRequestFulfilled()!(buildConfig('/api/v1/alerts'));
    const response: AxiosResponse = {
      status: 401,
      statusText: 'Unauthorized',
      headers: {},
      config,
      data: { message: 'Unauthorized' },
    };
    const error = new AxiosError('Unauthorized', '401', config, {}, response);

    await expect(errorHandler!(error)).rejects.toBe(error);
    expect(hoisted.messageErrorMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('token')).toBeNull();
  });

  test('suppressed requests still terminate an expired session and clear scope state', async () => {
    for (const key of [
      'token', 'refreshToken', 'user', 'customer_id', 'tenant_id',
      'scope_tenant_id', 'scope_customer_id',
    ]) {
      localStorage.setItem(key, 'value');
    }
    hoisted.postMock.mockRejectedValue({ response: { status: 401 } });
    const config = await hoisted.getRequestFulfilled()!(buildConfig('/api/v1/tenants/search'));
    config.suppressGlobalError = true;
    const response: AxiosResponse = {
      status: 401,
      statusText: 'Unauthorized',
      headers: {},
      config,
      data: { code: 'TOKEN_EXPIRED', message: 'Token has expired' },
    };
    const error = new AxiosError('Unauthorized', '401', config, {}, response);

    await expect(hoisted.getResponseRejected()!(error)).rejects.toBe(error);

    expect(localStorage.getItem('token')).toBeNull();
    expect(localStorage.getItem('refreshToken')).toBeNull();
    expect(localStorage.getItem('scope_tenant_id')).toBeNull();
    expect(localStorage.getItem('scope_customer_id')).toBeNull();
    expect(hoisted.messageErrorMock).not.toHaveBeenCalled();
    expect(hoisted.postMock).toHaveBeenCalledOnce();
  });

  test('concurrent 401s and a later expired 403 share one renewal and replay with the new token', async () => {
    storeLoginSession('old-access', 'old-refresh', user);
    localStorage.setItem('scope_customer_id', 'original-scope');
    const [first, second, late] = await Promise.all(['/api/v1/alerts', '/api/v1/events', '/api/v1/devices']
      .map(url => hoisted.getRequestFulfilled()!(buildConfig(url))));
    hoisted.postMock.mockResolvedValue({ data: renewal });
    localStorage.setItem('scope_customer_id', 'other-scope');

    const results = await Promise.all([first, second].map(config => hoisted.getResponseRejected()!(denied(config))));
    results.push(await hoisted.getResponseRejected()!(denied(late, 403, { code: 'TOKEN_EXPIRED' })));

    expect(hoisted.postMock).toHaveBeenCalledOnce();
    expect(hoisted.requestMock).toHaveBeenCalledTimes(3);
    for (const result of results) {
      expect(result.config.headers.Authorization).toBe('Bearer new-access');
      expect(result.config.headers['X-Customer-Id']).toBe('original-scope');
      expect(result.config.params).toEqual({ customer_id: 'original-scope' });
    }
    expect(hoisted.messageErrorMock).not.toHaveBeenCalled();
  });

  test('terminates when the replay still returns 401 without attempting a second refresh', async () => {
    storeLoginSession('old-access', 'old-refresh', user);
    hoisted.postMock.mockResolvedValue({ data: renewal });
    const config = await hoisted.getRequestFulfilled()!(buildConfig('/api/v1/alerts'));
    hoisted.requestMock.mockImplementationOnce(async (retry) => {
      const sent = await hoisted.getRequestFulfilled()!(retry);
      return hoisted.getResponseRejected()!(denied(sent));
    });

    await expect(hoisted.getResponseRejected()!(denied(config))).rejects.toMatchObject({ code: '401' });

    expect(hoisted.postMock).toHaveBeenCalledOnce();
    expect(hoisted.requestMock).toHaveBeenCalledOnce();
    expect(localStorage.getItem('token')).toBeNull();
  });

  test.each(['/api/v1/auth/login', '/api/v1/auth/refresh'])('excludes %s from refresh and replay', async (url) => {
    storeLoginSession('old-access', 'old-refresh', user);
    const config = await hoisted.getRequestFulfilled()!(buildConfig(url));
    config.suppressGlobalError = true;
    expect(config.headers.Authorization).toBeUndefined();

    await expect(hoisted.getResponseRejected()!(denied(config))).rejects.toMatchObject({ code: '401' });

    expect(hoisted.postMock).not.toHaveBeenCalled();
    expect(hoisted.requestMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('token')).toBe('old-access');
  });

  test('does not replay a late 401 using the credentials from a subsequent login', async () => {
    storeLoginSession('old-access', 'old-refresh', user);
    const config = await hoisted.getRequestFulfilled()!(buildConfig('/api/v1/alerts'));
    storeLoginSession('relogin-access', 'relogin-refresh', user);

    await expect(hoisted.getResponseRejected()!(denied(config))).rejects.toMatchObject({ code: '401' });

    expect(hoisted.postMock).not.toHaveBeenCalled();
    expect(hoisted.requestMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('token')).toBe('relogin-access');
  });

  test('does not replay a request aborted while waiting for a shared renewal', async () => {
    storeLoginSession('old-access', 'old-refresh', user);
    const controller = new AbortController();
    const config = await hoisted.getRequestFulfilled()!(buildConfig('/api/v1/alerts'));
    config.signal = controller.signal;
    hoisted.postMock.mockResolvedValue({ data: renewal });

    const pending = hoisted.getResponseRejected()!(denied(config));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'ERR_CANCELED' });

    expect(hoisted.requestMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('token')).toBe('new-access');
  });

  test('marks explicit and unattended polling without recording server activity', async () => {
    storeLoginSession('old-access', 'old-refresh', user);
    const sent = getLastServerTouchAt();
    localStorage.setItem('tds_last_activity_at', String(Date.now() - 60_001));
    const unattended = await hoisted.getRequestFulfilled()!(buildConfig('/api/v1/alerts'));
    expect(unattended.headers.get('X-TDS-Background')).toBe('1');
    localStorage.setItem('tds_last_activity_at', String(Date.now()));
    const explicit = await hoisted.getRequestFulfilled()!({ ...buildConfig('/api/v1/events'), background: true });
    expect(explicit.headers.get('X-TDS-Background')).toBe('1');
    for (const config of [unattended, explicit]) {
      await hoisted.getResponseFulfilled()!({ config, status: 200, statusText: 'OK', data: {}, headers: {} });
    }
    expect(getLastServerTouchAt()).toBe(sent);
  });

  test('cancels expired reads before sending and handles server idle without a refresh', async () => {
    storeLoginSession('old-access', 'old-refresh', user, { idleTimeoutSeconds: 60 });
    const config = await hoisted.getRequestFulfilled()!(buildConfig('/api/v1/alerts'));
    await expect(hoisted.getResponseRejected()!(denied(config, 401, { code: 'SESSION_IDLE_EXPIRED' })))
      .rejects.toMatchObject({ code: '401' });
    expect(localStorage.getItem('token')).toBeNull();
    expect(hoisted.postMock).not.toHaveBeenCalled();

    storeLoginSession('old-access', 'old-refresh', user, { idleTimeoutSeconds: 60 });
    localStorage.setItem('tds_last_activity_at', String(Date.now() - 60_001));
    expect(() => hoisted.getRequestFulfilled()!(buildConfig('/api/v1/alerts'))).toThrow();
    expect(localStorage.getItem('token')).toBeNull();
    expect(hoisted.postMock).not.toHaveBeenCalled();
  });

  test('ordinary 403 permission errors do not terminate the session', async () => {
    localStorage.setItem('token', 'valid-token');
    const config = buildConfig('/api/v1/users');
    const response: AxiosResponse = {
      status: 403,
      statusText: 'Forbidden',
      headers: {},
      config,
      data: { code: 'ACCESS_DENIED', message: 'Insufficient role' },
    };
    const error = new AxiosError('Forbidden', '403', config, {}, response);

    await expect(hoisted.getResponseRejected()!(error)).rejects.toBe(error);

    expect(localStorage.getItem('token')).toBe('valid-token');
    expect(hoisted.messageErrorMock).toHaveBeenCalledWith('没有权限访问该资源');
  });
});
