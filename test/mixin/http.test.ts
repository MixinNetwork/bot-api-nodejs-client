import { createHash } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { ed25519 } from '@noble/curves/ed25519.js';
import { AxiosError, type AxiosRequestConfig, type InternalAxiosRequestConfig } from 'axios';
import { version as uuidVersion } from 'uuid';
import { describe, expect, it, vi } from 'vitest';
import { ResponseError } from '../../src/client/error';
import { http } from '../../src/client/http';
import type { Keystore } from '../../src/client/types';
import { base64RawURLDecode } from '../../src/client/utils/base64';
import { sha256Hash } from '../../src/client/utils/uniq';

const keystore = {
  app_id: '4b79fe76-0d9d-49e6-85fd-0f6be01147da',
  session_id: 'a03a4496-3e59-4abd-bd1e-1ab8a2acb550',
  session_private_key: '01'.repeat(32),
  server_public_key: '02'.repeat(32),
};

type Adapter = NonNullable<AxiosRequestConfig['adapter']>;

const response = (config: InternalAxiosRequestConfig, data: unknown) => ({
  config,
  data,
  headers: {},
  status: 200,
  statusText: 'OK',
});

const expectSignedRequest = (headers: Record<string, unknown>, methodAndUri: string, body: Buffer | string = '') => {
  const id = String(headers['X-Request-Id']);
  expect(uuidVersion(id)).toBe(4);
  const token = String(headers.Authorization);
  expect(token).toMatch(/^Bearer /);
  const [header, payload, signature] = token.slice('Bearer '.length).split('.');
  const key = ed25519.getPublicKey(Buffer.from(keystore.session_private_key, 'hex'));
  expect(ed25519.verify(base64RawURLDecode(signature), Buffer.from(`${header}.${payload}`), key)).toBe(true);
  const sig = createHash('sha256').update(methodAndUri).update(body).digest('hex');
  expect(JSON.parse(base64RawURLDecode(payload).toString())).toMatchObject({ sig, jti: id });
  return id;
};

describe('HTTP client', () => {
  it.each([
    {
      name: 'session',
      credentials: keystore,
      url: '/resource name?order=desc#ignored',
      params: { q: "O'Reilly & Co" },
      data: { hello: '测试', optional: undefined },
      expectedPath: '/api/resource%20name?order=desc&q=O%27Reilly+%26+Co',
      expectedBody: '{"hello":"测试"}',
    },
    {
      name: 'OAuth',
      credentials: { app_id: keystore.app_id, session_private_key: keystore.session_private_key, authorization_id: keystore.session_id, scope: 'PROFILE:READ' },
      url: '/me?source=oauth',
      data: '  {"full_name":"OAuth"}  ',
      expectedPath: '/api/me?source=oauth',
      expectedBody: '  {"full_name":"OAuth"}  ',
    },
  ])('signs the exact $name request sent by the Node HTTP adapter', async ({ credentials, url, params, data, expectedPath, expectedBody }) => {
    const chunks: Buffer[] = [];
    const request = vi.fn((_options: { method: string; path: string; headers: Record<string, string> }, respond: (res: Readable) => void) => {
      const req = new PassThrough();
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => respond(Object.assign(Readable.from([Buffer.from('{"data":true}')]), { statusCode: 200, headers: {} })));
      return Object.assign(req, { setTimeout: () => req });
    });
    const client = http(credentials, { baseURL: 'https://api.mixin.one/api', retry: 0, proxy: false });
    await client.post(url, data, { params, adapter: 'http', transport: { request } });

    const { method, path, headers } = request.mock.calls[0][0];
    const body = Buffer.concat(chunks);
    expect(method).toBe('POST');
    expect(path).toBe(expectedPath);
    expect(body.toString()).toBe(expectedBody);
    expect(headers['Content-Type']).toBe('application/json');
    expectSignedRequest(headers, method + path, body);
  });

  it('serializes the query and body once and signs the same bytes with a fresh request ID on retry', async () => {
    const toJSON = vi.fn(() => ({ value: 'only once' }));
    const serialize = vi.fn(() => "q=O'Reilly");
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => response(config, { data: true }));
    adapter.mockImplementationOnce(async config => {
      throw new AxiosError('connection reset', 'ECONNRESET', config);
    });
    const client = http(keystore, { retry: 1, adapter } as Parameters<typeof http>[1]);
    await client.request({
      method: 'GET',
      url: '/resource',
      data: { toJSON },
      headers: { 'Content-Type': false },
      params: { q: "O'Reilly" },
      paramsSerializer: { serialize },
    });

    expect(toJSON).toHaveBeenCalledOnce();
    expect(adapter).toHaveBeenCalledTimes(2);
    const ids = adapter.mock.calls.map(([config]) => {
      expect(client.getUri(config)).toBe('https://api.mixin.one/resource?q=O%27Reilly');
      expect(config.headers.getContentType()).toBe('application/json');
      expect(config.data).toBe('{"value":"only once"}');
      return expectSignedRequest(config.headers, 'GET/resource?q=O%27Reilly', config.data);
    });
    expect(serialize).toHaveBeenCalledOnce();
    expect(ids[0]).not.toBe(ids[1]);
  });

  it.each([
    null as unknown as Keystore,
    {} as Keystore,
    { ...keystore, session_private_key: '01' },
    { ...keystore, session_private_key: '01'.repeat(64) },
    { ...keystore, session_id: 'invalid' },
  ])('rejects invalid credentials before sending a request', async credentials => {
    const adapter = vi.fn();
    const errorMap = vi.fn();
    const client = http(credentials, { retry: 0, errorMap, adapter } as Parameters<typeof http>[1]);

    await expect(client.get('/network')).rejects.toThrow('Invalid keystore');
    expect(adapter).not.toHaveBeenCalled();
    expect(errorMap).toHaveBeenCalledOnce();
  });

  it('sends unsigned requests without Authorization when keystore is omitted', async () => {
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => response(config, { data: { ok: true } }));
    const client = http(undefined, { headers: { Authorization: 'Bearer external' }, retry: 0, adapter } as Parameters<typeof http>[1]);

    await expect(client.post('/oauth/token', { client_id: keystore.app_id, code: 'abc' })).resolves.toEqual({ ok: true });
    expect(adapter).toHaveBeenCalledOnce();
    const sent = adapter.mock.calls[0][0];
    expect(sent.headers.get('Authorization')).toBeUndefined();
    expect(uuidVersion(String(sent.headers.get('X-Request-Id')))).toBe(4);
    expect(sent.headers.getContentType()).toBe('application/json');
    expect(sent.data).toBe(JSON.stringify({ client_id: keystore.app_id, code: 'abc' }));
  });

  it('always signs requests with the supplied keystore', async () => {
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => response(config, { data: true }));
    const client = http(keystore, { retry: 0, adapter } as Parameters<typeof http>[1]);

    await expect(client.get('/network', { headers: { authorization: false } })).resolves.toBe(true);
    expect(adapter.mock.calls[0][0].headers.get('Authorization')).toMatch(/^Bearer ey/);
  });

  it.each([
    { url: '/search/../me' },
    { url: '/search/..' },
    { url: '/search/%2e%2e/me' },
    { url: '/search/.%2E/me' },
    { url: '/search/%2e./me' },
    { url: '/search/..\\me' },
    { url: '/search\\..\\me' },
    { url: '/search/.\t./me' },
    { url: '/search/.\n./me' },
    { url: '/search/.\r./me' },
    { url: '/search/.. ' },
    { url: '/search/..\u0000' },
    { url: '/search/..\u001f' },
    { url: '/search/./me' },
    { url: '/search/%2e/me' },
    { url: 'https://api.mixin.one/search/../me' },
    { url: '/search/%2E%2E?kind=ALL' },
    { url: '/search/.. ', params: { kind: 'ALL' } },
    { url: '/search/..\u0000', params: { kind: 'ALL' } },
    { url: '/search/%2e%2e ', params: { kind: 'ALL' } },
    { url: '/me', baseURL: 'https://api.mixin.one/search/%2e%2e' },
  ])('rejects dot path segments before signing or sending: %j', async config => {
    const adapter = vi.fn();
    const errorMap = vi.fn();
    const client = http({} as Keystore, { retry: 0, errorMap, adapter } as Parameters<typeof http>[1]);

    await expect(client.request(config)).rejects.toThrow('Invalid API path: dot segments are not allowed');
    expect(adapter).not.toHaveBeenCalled();
    expect(errorMap).toHaveBeenCalledOnce();
  });

  it.each(['https://api.mixin.one/search/..', 'https://api.mixin.one/search/%2e%2e'])('rejects dot segments in the configured baseURL: %s', async baseURL => {
    const adapter = vi.fn();
    const client = http(keystore, { baseURL, retry: 0, adapter } as Parameters<typeof http>[1]);

    await expect(client.get('/me')).rejects.toThrow('Invalid API path');
    expect(adapter).not.toHaveBeenCalled();
  });

  it.each([
    '/search/foo..bar',
    '/search/...',
    '/search/..%2Fme',
    '/search/%252e%252e/me',
    '/search/..\u00a0',
    '/search/.. ?kind=ALL',
    '/search/bitcoin?q=../me',
    '/search/bitcoin?q=..\\me',
    '/search/bitcoin#/../me',
  ])('preserves ordinary paths and dot sequences in query strings or fragments: %s', async url => {
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => response(config, { data: true }));
    const client = http(keystore, { retry: 0, adapter } as Parameters<typeof http>[1]);

    await expect(client.get(url)).resolves.toBe(true);
    expect(adapter).toHaveBeenCalledOnce();
    expect(adapter.mock.calls[0][0].headers.get('Authorization')).toMatch(/^Bearer ey/);
  });

  it.each(['/resource/a%2Fb?name=hello%20world', 'https://api.mixin.one/api/resource/a%2Fb?name=hello%20world', 'HTTPS://API.MIXIN.ONE:443/api/resource/a%2Fb?name=hello%20world'])(
    'signs the full request URI and transmitted body for %s',
    async url => {
      const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => response(config, { data: true }));
      const client = http(keystore, {
        baseURL: 'https://api.mixin.one/api',
        headers: { authorization: 'Bearer external' },
        retry: 0,
        adapter,
      } as Parameters<typeof http>[1]);
      await client.post(url, { text: '<hello>' }, { params: { order: 'DESC' } });

      const config = adapter.mock.calls[0][0];
      const token = config.headers.get('Authorization') as string;
      const claims = JSON.parse(base64RawURLDecode(token.split('.')[1]).toString());
      expect(claims).toMatchObject({
        uid: keystore.app_id,
        sid: keystore.session_id,
        jti: config.headers['X-Request-Id'],
        sig: sha256Hash(Buffer.from(`POST/api/resource/a%2Fb?name=hello%20world&order=DESC${config.data}`)).toString('hex'),
      });
    },
  );

  it.each([
    'https://example.test/me',
    'https://api.mixin.one.example.test/me',
    'https://api.mixin.one@evil.test/me',
    'https://api.mixin.one:8443/me',
    'http://api.mixin.one/me',
    'https://api.mixin.one./me',
  ])('rejects an untrusted absolute URL before sending: %s', async url => {
    const adapter = vi.fn();
    const errorMap = vi.fn();
    const client = http(keystore, { retry: 0, errorMap, adapter } as Parameters<typeof http>[1]);

    await expect(client.get(url)).rejects.toThrow('Invalid API origin');
    expect(adapter).not.toHaveBeenCalled();
    expect(errorMap).toHaveBeenCalledOnce();
  });

  it.each(['https://example.test', 'http://api.mixin.one', 'https://api.mixin.one:8443'])('rejects an untrusted configured baseURL before sending: %s', async baseURL => {
    const adapter = vi.fn();
    const client = http(keystore, { baseURL, retry: 0, adapter } as Parameters<typeof http>[1]);

    await expect(client.get('/me')).rejects.toThrow('Invalid API origin');
    expect(adapter).not.toHaveBeenCalled();
  });

  it.each([{ url: '/me', baseURL: '' }, { url: '/me', baseURL: '/api' }, { url: '/me', baseURL: '//api.mixin.one' }, { url: '//api.mixin.one/me' }, { url: '//example.test/me' }])(
    'rejects a URL that a browser could resolve against its own origin or protocol: %j',
    async config => {
      const adapter = vi.fn();
      const client = http(keystore, { retry: 0, adapter } as Parameters<typeof http>[1]);

      await expect(client.request(config)).rejects.toThrow();
      expect(adapter).not.toHaveBeenCalled();
    },
  );

  it('adds request metadata, unwraps data, and honors retry: 0', async () => {
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => response(config, { data: { ok: true } }));
    const client = http(keystore, {
      baseURL: 'https://api.mixin.one',
      headers: { 'X-Client': 'test', Authorization: 'Bearer external' },
      retry: 0,
      timeout: 0,
      adapter: adapter as Adapter,
    } as Parameters<typeof http>[1] & { adapter: Adapter });

    await expect(client.get('/me')).resolves.toEqual({ ok: true });

    const config = adapter.mock.calls[0][0] as InternalAxiosRequestConfig & {
      'axios-retry': { retries: number };
    };
    expect(config.headers['X-Client']).toBe('test');
    expect(config.headers.getContentType()).toBe('application/json');
    expect(config.data).toBeUndefined();
    expectSignedRequest(config.headers, 'GET/me');
    expect(config.timeout).toBe(0);
    expect(config['axios-retry'].retries).toBe(0);
  });

  it('turns an API error envelope into ResponseError and invokes error hooks', async () => {
    const apiError = { code: 20119, description: 'PIN is incorrect', status: 400, extra: { attempts: 1 } };
    const responseCallback = vi.fn();
    const errorMap = vi.fn();
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => response(config, { error: apiError }));
    const client = http(keystore, {
      retry: 0,
      responseCallback,
      errorMap,
      adapter: adapter as Adapter,
    } as Parameters<typeof http>[1] & { adapter: Adapter });

    const request = client.post('/resource', { value: 1 }, { headers: { 'x-request-id': 'caller-id' } });

    await expect(request).rejects.toMatchObject(apiError);
    expect(responseCallback).toHaveBeenCalledOnce();
    expect(errorMap).toHaveBeenCalledOnce();
    expect(responseCallback.mock.calls[0][0]).toBeInstanceOf(ResponseError);
    const requestID = adapter.mock.calls[0][0].headers.get('X-Request-Id');
    expect(requestID).toMatch(/^[0-9a-f-]{36}$/);
    expect(responseCallback.mock.calls[0][0].requestId).toBe(requestID);
  });

  it('passes transport errors through both error hooks', async () => {
    const transportError = new AxiosError('connection failed', 'ECONNABORTED');
    const responseCallback = vi.fn();
    const errorMap = vi.fn();
    const adapter = vi.fn(async () => {
      throw transportError;
    });
    const client = http(keystore, {
      retry: 0,
      responseCallback,
      errorMap,
      adapter: adapter as Adapter,
    } as Parameters<typeof http>[1] & { adapter: Adapter });

    await expect(client.get('/resource')).rejects.toBe(transportError);
    expect(responseCallback).toHaveBeenCalledWith(transportError);
    expect(errorMap).toHaveBeenCalledWith(transportError);
  });

  it('never retries in-flight cancelled requests (ERR_CANCELED) or timeouts (ECONNABORTED)', async () => {
    for (const code of ['ERR_CANCELED', 'ECONNABORTED'] as const) {
      const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
        throw new AxiosError(`failed with ${code}`, code, config);
      });
      const responseCallback = vi.fn();
      const client = http(keystore, { retry: 2, responseCallback, adapter } as Parameters<typeof http>[1]);

      await expect(client.get('/resource')).rejects.toMatchObject({ code });
      expect(adapter).toHaveBeenCalledOnce();
      expect(responseCallback).toHaveBeenCalledOnce();
    }
  });

  it('only retries GET requests (never POST/PUT/DELETE) and never retries HTTP 429', async () => {
    for (const method of ['post', 'put', 'delete'] as const) {
      const networkAdapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
        throw new AxiosError('connection reset', 'ECONNRESET', config);
      });
      const client = http(keystore, { retry: 2, adapter: networkAdapter } as Parameters<typeof http>[1]);
      await expect(client.request({ method, url: '/resource', data: { amount: '1' } })).rejects.toMatchObject({ code: 'ECONNRESET' });
      expect(networkAdapter).toHaveBeenCalledOnce();
    }

    const serverAdapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
      throw new AxiosError('server error', 'ERR_BAD_RESPONSE', config, undefined, {
        config,
        data: { error: { code: 500, description: 'Internal Server Error', status: 500 } },
        headers: {},
        status: 500,
        statusText: 'Internal Server Error',
      });
    });
    const postServerClient = http(keystore, { retry: 2, adapter: serverAdapter } as Parameters<typeof http>[1]);
    await expect(postServerClient.post('/resource', { amount: '1' })).rejects.toBeInstanceOf(ResponseError);
    expect(serverAdapter).toHaveBeenCalledOnce();

    const rateLimitAdapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
      throw new AxiosError('too many requests', 'ERR_BAD_REQUEST', config, undefined, {
        config,
        data: { error: { code: 429, description: 'Too Many Requests', status: 429 } },
        headers: {},
        status: 429,
        statusText: 'Too Many Requests',
      });
    });
    const rateLimitClient = http(keystore, { retry: 2, adapter: rateLimitAdapter } as Parameters<typeof http>[1]);
    await expect(rateLimitClient.get('/resource')).rejects.toBeInstanceOf(ResponseError);
    expect(rateLimitAdapter).toHaveBeenCalledOnce();
  });

  it('skips error hooks when a retry succeeds and invokes them when retries are exhausted', async () => {
    const responseCallback = vi.fn();
    const errorMap = vi.fn();
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => response(config, { data: { ok: true } }));
    adapter.mockImplementationOnce(async config => {
      throw new AxiosError('connection reset', 'ECONNRESET', config);
    });
    const client = http(keystore, { retry: 1, responseCallback, errorMap, adapter } as Parameters<typeof http>[1]);

    await expect(client.get('/resource')).resolves.toEqual({ ok: true });
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(responseCallback).not.toHaveBeenCalled();
    expect(errorMap).not.toHaveBeenCalled();

    const failingAdapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
      throw new AxiosError('connection reset', 'ECONNRESET', config);
    });
    const failingClient = http(keystore, { retry: 1, responseCallback, errorMap, adapter: failingAdapter } as Parameters<typeof http>[1]);

    await expect(failingClient.get('/resource')).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(failingAdapter).toHaveBeenCalledTimes(2);
    expect(responseCallback).toHaveBeenCalled();
    expect(errorMap).toHaveBeenCalled();
  });

  it('unwraps Mixin error envelopes on non-2xx responses into ResponseError while keeping non-JSON HTTP errors as AxiosError', async () => {
    for (const badBody of [null, undefined, '<html>502 Bad Gateway</html>']) {
      const badAdapter = vi.fn(async (config: InternalAxiosRequestConfig) => response(config, badBody));
      const badClient = http(keystore, { retry: 0, adapter: badAdapter } as Parameters<typeof http>[1]);
      await expect(badClient.get('/resource')).rejects.toThrow('Invalid API response: expected JSON object');
    }

    // 4xx with Mixin JSON error envelope unwraps into ResponseError and passes it to hooks.
    const apiError = { code: 401, description: 'Unauthorized', extra: { reason: 'expired' } };
    const httpErrAdapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
      throw new AxiosError('Request failed with status code 401', 'ERR_BAD_REQUEST', config, undefined, {
        config,
        data: { error: apiError },
        headers: {},
        status: 401,
        statusText: 'Unauthorized',
      });
    });
    const responseCallback = vi.fn();
    const errorMap = vi.fn();
    const httpErrClient = http(keystore, { retry: 0, responseCallback, errorMap, adapter: httpErrAdapter } as Parameters<typeof http>[1]);
    await expect(httpErrClient.get('/me')).rejects.toMatchObject({
      name: 'ResponseError',
      code: 401,
      description: 'Unauthorized',
      status: 401,
      extra: { reason: 'expired' },
      originalError: apiError,
    });
    expect(responseCallback.mock.calls[0][0]).toBeInstanceOf(ResponseError);
    expect(errorMap.mock.calls[0][0]).toBeInstanceOf(ResponseError);
    expect(responseCallback.mock.calls[0][0].requestId).toBe(httpErrAdapter.mock.calls[0][0].headers.get('X-Request-Id'));

    // GET 5xx with Mixin JSON error still retries before unwrapping into ResponseError.
    const retry500Adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
      throw new AxiosError('server error', 'ERR_BAD_RESPONSE', config, undefined, {
        config,
        data: { error: { code: 500, description: 'Internal Server Error', status: 500 } },
        headers: {},
        status: 500,
        statusText: 'Internal Server Error',
      });
    });
    const retry500Client = http(keystore, { retry: 1, adapter: retry500Adapter } as Parameters<typeof http>[1]);
    await expect(retry500Client.get('/resource')).rejects.toBeInstanceOf(ResponseError);
    expect(retry500Adapter).toHaveBeenCalledTimes(2);

    // Non-2xx gateway HTML without Mixin error payload remains an AxiosError.
    const gatewayAdapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
      throw new AxiosError('Request failed with status code 502', 'ERR_BAD_RESPONSE', config, undefined, {
        config,
        data: '<html>502 Bad Gateway</html>',
        headers: {},
        status: 502,
        statusText: 'Bad Gateway',
      });
    });
    const gatewayClient = http(keystore, { retry: 0, adapter: gatewayAdapter } as Parameters<typeof http>[1]);
    await expect(gatewayClient.get('/resource')).rejects.toBeInstanceOf(AxiosError);
  });
});
