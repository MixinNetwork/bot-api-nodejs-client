import axios from 'axios';
import type { AxiosInstance, AxiosResponse } from 'axios';
import axiosRetry from 'axios-retry';
import { v4 as uuid } from 'uuid';
import isRetryAllowed from 'is-retry-allowed';
import type { Keystore } from './types/keystore';
import type { RequestConfig } from './types/client';
import { ResponseError } from './error';
import { signAccessToken } from './utils/auth';
import { validatePath } from './utils/path';
import { DEFAULT_USER_AGENT } from './utils/user-agent';

const API_ORIGIN = 'https://api.mixin.one';
// Browsers forbid scripts from setting User-Agent, so only send the default outside them.
const isBrowser = typeof window !== 'undefined' && typeof window.document !== 'undefined';

interface ApiErrorPayload {
  code: number;
  description?: string;
  status?: number;
  extra?: object;
}

const isApiErrorPayload = (value: unknown): value is ApiErrorPayload => Boolean(value) && typeof value === 'object' && typeof (value as { code?: unknown }).code === 'number';

const getRequestId = (res: AxiosResponse): string | undefined => {
  const headers = res.config?.headers;
  if (!headers) return undefined;
  const value = typeof headers.get === 'function' ? headers.get('X-Request-Id') : (headers as Record<string, unknown>)['X-Request-Id'];
  return value != null ? String(value) : undefined;
};

const toResponseError = (error: ApiErrorPayload, res: AxiosResponse) =>
  new ResponseError(error.code, error.description ?? '', error.status ?? res.status, error.extra, getRequestId(res), error);

export function http(keystore?: Keystore, config?: RequestConfig): AxiosInstance {
  const timeout = config?.timeout ?? 10000;
  const hasHeaderUserAgent = Object.keys(config?.headers ?? {}).some(key => key.toLowerCase() === 'user-agent');
  const retries = config?.retry ?? 5;

  const ins = axios.create({
    baseURL: API_ORIGIN,
    timeout,
    ...config,
    headers: {
      ...(!isBrowser && !hasHeaderUserAgent ? { 'User-Agent': DEFAULT_USER_AGENT } : {}),
      ...(config?.headers ?? {}),
      ...(config?.userAgent !== undefined ? { 'User-Agent': config.userAgent } : {}),
    },
  });

  ins.interceptors.request.use(config => {
    // Check before URL normalization, both before and after query parameters are added.
    validatePath(axios.getUri({ ...config, params: null }));
    const uri = axios.getUri(config);
    validatePath(uri);
    // Require an absolute URL so browser transports cannot resolve it against the page's origin.
    const { origin, pathname, search } = new URL(uri);
    if (origin !== API_ORIGIN) throw new Error(`Invalid API origin: requests must target ${API_ORIGIN}`);
    const url = pathname + search;
    // The Node adapter appends params after URL parsing, which can leave apostrophes unescaped.
    // Send the normalized URI directly so the adapter and retries cannot serialize params again.
    if (config.params != null) {
      config.baseURL = '';
      config.url = origin + url;
      config.params = null;
    }

    const { headers, data } = config;
    headers.setContentType('application/json', true);
    // Strings are already serialized, including the body reused by axios-retry.
    if (data !== undefined && typeof data !== 'string') config.data = JSON.stringify(data);

    // Send the exact text signed here, without a second Axios transformation.
    config.transformRequest = [];
    const requestID = uuid();
    headers.set('X-Request-Id', requestID, true);
    if (keystore !== undefined) {
      const token = signAccessToken(config.method, url, config.data ?? '', requestID, keystore);
      if (!token) throw new Error('Invalid keystore: unable to sign API request');
      headers.set('Authorization', `Bearer ${token}`, true);
    } else {
      headers.delete('Authorization');
    }
    return config;
  });

  ins.interceptors.response.use(async (res: AxiosResponse) => {
    if (!res.data || typeof res.data !== 'object') {
      throw new Error('Invalid API response: expected JSON object');
    }
    const { data, error } = res.data;
    if (error) {
      throw toResponseError(error, res);
    }
    return data;
  });

  axiosRetry(ins, {
    retries,
    shouldResetTimeout: true,
    retryDelay: () => 500,
    retryCondition: error => {
      if (axios.isCancel(error) || error.code === 'ERR_CANCELED' || error.code === 'ECONNABORTED') {
        return false;
      }
      if (error.config?.method?.toLowerCase() !== 'get') {
        return false;
      }
      if (error.response) {
        return error.response.status >= 500 && error.response.status <= 599;
      }
      return Boolean(error.code) && isRetryAllowed(error);
    },
  });

  ins.interceptors.response.use(undefined, async (e: any) => {
    let err = e;
    if (axios.isAxiosError(e) && e.response && e.response.data && typeof e.response.data === 'object') {
      const apiError = (e.response.data as { error?: unknown }).error;
      if (isApiErrorPayload(apiError)) {
        err = toResponseError(apiError, e.response);
      }
    }
    await config?.responseCallback?.(err);
    await config?.errorMap?.(err);
    return Promise.reject(err);
  });

  return ins;
}
