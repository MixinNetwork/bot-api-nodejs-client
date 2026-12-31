import axios, { type AxiosInstance, type AxiosRequestConfig, type InternalAxiosRequestConfig } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import type { AppKeystore, Keystore, RequestConfig } from '../../src/client/types';
import { buildClient } from '../../src/client/utils/client';
import { CodeClient } from '../../src/client/code';
import { ExternalClient } from '../../src/client/external';
import { MixinApi } from '../../src/client/mixin-client';
import { NetworkClient } from '../../src/client/network';
import { OAuthClient } from '../../src/client/oauth';
import { PaymentClient } from '../../src/client/payment';
import { base64RawURLDecode } from '../../src/client/utils/base64';
import { sha256Hash } from '../../src/client/utils/uniq';
import { version } from '../../package.json';

type Adapter = NonNullable<AxiosRequestConfig['adapter']>;

const keystore: AppKeystore = {
  app_id: '4b79fe76-0d9d-49e6-85fd-0f6be01147da',
  session_id: 'a03a4496-3e59-4abd-bd1e-1ab8a2acb550',
  session_private_key: '01'.repeat(32),
  server_public_key: '02'.repeat(32),
};

describe('client builders', () => {
  it('does not dispatch a cancelled request', async () => {
    const adapter = vi.fn();
    const requestConfig = { adapter, retry: 1 };
    const client = MixinApi({ keystore, requestConfig });
    const source = axios.CancelToken.source();
    source.cancel();

    await expect(client.httpRequest({ method: 'GET', url: '/blocked', cancelToken: source.token })).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    expect(adapter).not.toHaveBeenCalled();
  });

  describe.each([
    ['MixinApi', MixinApi],
    ['NetworkClient', NetworkClient],
  ] as const)('%s User-Agent', (_name, createClient) => {
    it.each([
      { userAgent: 'my-app/1.0', expected: 'my-app/1.0' },
      { userAgent: undefined, expected: 'header-agent/1.0' },
    ])('honors userAgent=$userAgent and preserves other headers', async ({ userAgent, expected }) => {
      const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({ config, data: { data: true }, headers: {}, status: 200, statusText: 'OK' }));
      const client = createClient({
        keystore,
        requestConfig: {
          userAgent,
          retry: 0,
          headers: { 'user-agent': 'header-agent/1.0', 'X-Client': 'test' },
          adapter,
        } as RequestConfig,
      });

      await expect(client.httpRequest({ method: 'GET', url: '/network' })).resolves.toBe(true);
      const headers = adapter.mock.calls[0][0].headers;
      expect(headers.get('User-Agent')).toBe(expected);
      expect(headers.get('X-Client')).toBe('test');

      await client.httpRequest({ method: 'GET', url: '/network', headers: { 'User-Agent': 'request-agent/1.0' } });
      expect(adapter.mock.calls[1][0].headers.get('User-Agent')).toBe('request-agent/1.0');
    });

    it('sends mixin-node-sdk/<version> by default', async () => {
      const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({ config, data: { data: true }, headers: {}, status: 200, statusText: 'OK' }));
      const client = createClient({ keystore, requestConfig: { retry: 0, adapter } as RequestConfig });

      await client.httpRequest({ method: 'GET', url: '/network' });
      expect(adapter.mock.calls[0][0].headers.get('User-Agent')).toBe(`mixin-node-sdk/${version}`);
    });
  });

  it('preserves custom client instances and their prototype methods', () => {
    class DomainClient {
      request() {
        return 'domain';
      }
    }

    const domain = new DomainClient();
    const Client = buildClient(() => domain);
    const client = Client({ keystore });

    expect(client).toBe(domain);
    expect(client.request()).toBe('domain');
    expect(client.httpRequest).toBeTypeOf('function');
  });

  it('exposes httpRequest and the dedicated payment method without request aliases', async () => {
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({ config, data: { data: config.url }, headers: {}, status: 200, statusText: 'OK' }));
    const config = { keystore, requestConfig: { retry: 0, adapter } };
    const api = MixinApi(config);
    const payment = PaymentClient(config);

    for (const client of [api, api.payment, payment]) {
      expect(client).not.toHaveProperty('request');
    }
    for (const client of [api, payment]) {
      await expect(client.httpRequest<string>({ method: 'GET', url: '/network' })).resolves.toBe('/network');
    }

    const params = { asset_id: keystore.app_id };
    await expect(payment.payment(params)).resolves.toBe('/payments');
    expect(adapter.mock.calls.map(([request]) => request.method)).toEqual(['get', 'get', 'post']);
  });

  it('combines domain methods with the generic request method', async () => {
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({
      config,
      data: { data: config.url },
      headers: {},
      status: 200,
      statusText: 'OK',
    }));
    const DomainClient = (axios: AxiosInstance, credentials: Keystore) => ({
      fetch: () => axios.get<unknown, string>('/domain'),
      credentials,
    });
    const Client = buildClient(DomainClient);
    const client = Client({
      keystore,
      requestConfig: { retry: 0, adapter: adapter as Adapter } as Parameters<typeof Client>[0]['requestConfig'] & { adapter: Adapter },
    });

    await expect(client.fetch()).resolves.toBe('/domain');
    const request = { url: '/signed?part=two', method: 'POST', headers: { authorization: 'stale' }, data: 'payload' };
    await expect(client.httpRequest<string>(request)).resolves.toBe('/signed?part=two');
    await client.httpRequest(request);
    expect(request.headers.authorization).toBe('stale');
    expect(client.credentials).toBe(keystore);
    const [, [first], [second]] = adapter.mock.calls;
    expect([first.data, second.data]).toEqual(['payload', 'payload']);
    expect(first.headers.get('X-Request-Id')).not.toBe(second.headers.get('X-Request-Id'));
    for (const [config] of adapter.mock.calls) {
      expect(config.headers.get('Authorization')).toMatch(/^Bearer ey/);
    }
  });

  it.each([keystore, { app_id: keystore.app_id, authorization_id: keystore.session_id, session_private_key: keystore.session_private_key, scope: 'PROFILE:READ' }])(
    'authorizes public endpoints, OAuth exchange, and generic requests through MixinApi',
    async credentials => {
      const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({ config, data: { data: true }, headers: {}, status: 200, statusText: 'OK' }));
      const client = MixinApi({ keystore: credentials, requestConfig: { retry: 0, adapter } as RequestConfig });

      await client.network.chains();
      await client.network.topAssets();
      await client.external.exchangeRates();
      await client.code.fetch(keystore.app_id);
      await client.safe.fetchInscriptionItem('ab'.repeat(32));
      await client.oauth.getToken({ client_id: keystore.app_id, code: 'code', client_secret: 'secret' });
      await client.httpRequest({ method: 'POST', url: '/custom', data: { value: 1 } });

      expect(adapter).toHaveBeenCalledTimes(7);
      for (const [config] of adapter.mock.calls) {
        const token = config.headers.get('Authorization') as string;
        const claims = JSON.parse(base64RawURLDecode(token.split('.')[1]).toString());
        const uri = new URL(axios.getUri(config));
        expect(claims).toMatchObject({
          ...('session_id' in credentials ? { uid: credentials.app_id, sid: credentials.session_id } : { iss: credentials.app_id, aid: credentials.authorization_id }),
          jti: config.headers['X-Request-Id'],
          sig: sha256Hash(Buffer.from(`${config.method!.toUpperCase()}${uri.pathname}${uri.search}${config.data ?? ''}`)).toString('hex'),
        });
      }
    },
  );

  it('exchanges an OAuth code with only pre-login signing credentials', async () => {
    const credentials = { app_id: keystore.app_id, session_private_key: keystore.session_private_key };
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({
      config,
      data: { data: { scope: 'PROFILE:READ', authorization_id: keystore.session_id } },
      headers: {},
      status: 200,
      statusText: 'OK',
    }));
    const client = MixinApi({ keystore: credentials, requestConfig: { retry: 0, adapter } as RequestConfig });

    await expect(client.oauth.getToken({ client_id: credentials.app_id, code: 'code', ed25519: 'public-key' })).resolves.toMatchObject({
      scope: 'PROFILE:READ',
      authorization_id: keystore.session_id,
    });
    const config = adapter.mock.calls[0][0];
    const token = config.headers.get('Authorization') as string;
    expect(JSON.parse(base64RawURLDecode(token.split('.')[1]).toString())).toMatchObject({
      uid: credentials.app_id,
      sid: '',
      sig: sha256Hash(Buffer.from(`POST/oauth/token${config.data}`)).toString('hex'),
    });
  });

  it('supports unsigned public requests and PKCE OAuth token exchange on public standalone clients without a keystore', async () => {
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({
      config,
      data: { data: { scope: 'PROFILE:READ', authorization_id: keystore.session_id } },
      headers: {},
      status: 200,
      statusText: 'OK',
    }));
    const requestConfig = { retry: 0, adapter } as RequestConfig;

    const oauthClient = OAuthClient({ requestConfig });
    const networkClient = NetworkClient({ requestConfig });
    const codeClient = CodeClient({ requestConfig });
    const externalClient = ExternalClient({ requestConfig });

    await oauthClient.getToken({ client_id: keystore.app_id, code: 'code', code_verifier: 'verifier', ed25519: 'pubkey' });
    await networkClient.chains();
    await codeClient.fetch(keystore.app_id);
    await externalClient.exchangeRates();
    await externalClient.httpRequest({ method: 'GET', url: '/external/tip/node' });

    expect(adapter).toHaveBeenCalledTimes(5);
    for (const [config] of adapter.mock.calls) {
      expect(config.headers.get('Authorization')).toBeUndefined();
      expect(config.headers.get('X-Request-Id')).toMatch(/^[0-9a-f-]{36}$/);
    }

    // Parameterless construction compiles and works for public standalone clients.
    expect(OAuthClient().getToken).toBeTypeOf('function');
    expect(NetworkClient().chains).toBeTypeOf('function');
    expect(CodeClient().fetch).toBeTypeOf('function');
    expect(ExternalClient().exchangeRates).toBeTypeOf('function');
  });

  it.each([{ url: 'https://example.test/me' }, { url: '/me', baseURL: 'https://example.test' }])(
    'rejects cross-origin requests through the public generic request method: %j',
    async config => {
      const adapter = vi.fn();
      const client = MixinApi({ keystore, requestConfig: { retry: 0, adapter } as RequestConfig });

      await expect(client.httpRequest(config)).rejects.toThrow('Invalid API origin');
      expect(adapter).not.toHaveBeenCalled();
    },
  );

  it.each(['../me', '../safe/assets', '%2e%2e/me', '..\\me', '..'])('rejects traversal through user search before sending: %s', async keyword => {
    const adapter = vi.fn();
    const client = MixinApi({ keystore, requestConfig: { retry: 0, adapter } as RequestConfig });

    await expect(client.user.search(keyword)).rejects.toThrow('Invalid API path');
    expect(adapter).not.toHaveBeenCalled();
  });

  it.each(['.', '..', '../a/b?limit=1#fragment', '../../../me', '%2e%2e/%2e%2e/%2e%2e/safe/assets', '../../../me/.. ', '../../../me/..\u0000'])(
    'rejects traversal through asset search before sending: %s',
    async keyword => {
      const adapter = vi.fn();
      const client = MixinApi({ keystore, requestConfig: { retry: 0, adapter } as RequestConfig });

      await expect(client.network.searchAssets(keyword)).rejects.toThrow('Invalid API path');
      expect(adapter).not.toHaveBeenCalled();
    },
  );

  it('rejects malformed identifiers before signing or sending', async () => {
    const adapter = vi.fn();
    const client = MixinApi({ keystore: {} as Keystore, requestConfig: { retry: 0, adapter } as RequestConfig });
    const invalidID = `${keystore.app_id}/extra`;

    await expect(client.app.favorite(invalidID)).rejects.toThrow('invalid app id');
    await expect(client.conversation.setAdmin(invalidID, [])).rejects.toThrow('invalid conversation id');
    await expect(client.circle.delete(invalidID)).rejects.toThrow('invalid circle id');
    await expect(client.address.delete('', invalidID)).rejects.toThrow('invalid address id');
    await expect(client.address.fetchListOfChain(`${keystore.app_id}&extra=1`)).rejects.toThrow('invalid chain id');
    await expect(client.multisig.signSafeMultisigs(invalidID, '')).rejects.toThrow('invalid request id');
    await expect(client.multisig.unlockSafeMultisigs(invalidID)).rejects.toThrow('invalid request id');
    await expect(client.multisig.fetchSafeMultisigs(`${'ab'.repeat(32)}?`)).rejects.toThrow('invalid request id');
    await expect(client.utxo.fetchSafeOutput(invalidID)).rejects.toThrow('invalid output id');
    await expect(client.utxo.fetchTransaction(`${'ab'.repeat(32)}/extra`)).rejects.toThrow('invalid transaction id');
    await expect(client.safe.fetchAsset(`${'ab'.repeat(31)}`)).rejects.toThrow('invalid asset id');
    await expect(client.safe.fetchFee(`${'ab'.repeat(32)}#`, 'dest')).rejects.toThrow('invalid asset id');
    await expect(client.network.fetchAsset('not-an-asset-id')).rejects.toThrow('invalid asset id');
    await expect(client.safe.fetchInscriptionItems('ab'.repeat(32) + '?')).rejects.toThrow('invalid hash');
    expect(adapter).not.toHaveBeenCalled();
  });

  it('accepts both UUID and 64-char hex hashes on dual-format routes', async () => {
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({ config, data: { data: true }, headers: {}, status: 200, statusText: 'OK' }));
    const client = MixinApi({ keystore, requestConfig: { retry: 0, adapter } as RequestConfig });
    const id = keystore.app_id;
    const hash = 'a99c2e0e2b1da4d648755ef19bd95139acbbe6564cfb06dec7cd34931ca72cdc';

    for (const param of [id, hash]) {
      await client.multisig.fetchSafeMultisigs(param);
      await client.multisig.signSafeMultisigs(param, 'raw');
      await client.multisig.unlockSafeMultisigs(param);
      await client.utxo.fetchTransaction(param);
      await client.safe.fetchAsset(param);
      await client.safe.fetchFee(param, 'dest');
      await client.network.fetchAsset(param);
    }

    expect(adapter.mock.calls.map(([config]) => new URL(axios.getUri(config)).pathname)).toEqual([
      `/safe/multisigs/${id}`,
      `/safe/multisigs/${id}/sign`,
      `/safe/multisigs/${id}/unlock`,
      `/safe/transactions/${id}`,
      `/safe/assets/${id}`,
      `/safe/assets/${id}/fees`,
      `/network/assets/${id}`,
      `/safe/multisigs/${hash}`,
      `/safe/multisigs/${hash}/sign`,
      `/safe/multisigs/${hash}/unlock`,
      `/safe/transactions/${hash}`,
      `/safe/assets/${hash}`,
      `/safe/assets/${hash}/fees`,
      `/network/assets/${hash}`,
    ]);
  });

  it('escapes asset search names as a single path segment and preserves the default kind', async () => {
    const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({ config, data: { data: true }, headers: {}, status: 200, statusText: 'OK' }));
    const client = MixinApi({ keystore, requestConfig: { retry: 0, adapter } as RequestConfig });

    await expect(client.user.search('7000100')).resolves.toBe(true);
    await expect(client.network.searchAssets('foo..bar')).resolves.toBe(true);
    await client.network.searchAssets('USD Coin-1_2.3');
    await client.network.searchAssets('a/b?limit=1#fragment');
    await client.network.searchAssets('%2e%2e%2ftop');
    expect(adapter.mock.calls.map(([config]) => axios.getUri(config))).toEqual([
      'https://api.mixin.one/search/7000100',
      'https://api.mixin.one/network/assets/search/foo..bar?kind=ALL',
      'https://api.mixin.one/network/assets/search/USD%20Coin-1_2.3?kind=ALL',
      'https://api.mixin.one/network/assets/search/a%2Fb%3Flimit%3D1%23fragment?kind=ALL',
      'https://api.mixin.one/network/assets/search/%252e%252e%252ftop?kind=ALL',
    ]);
    for (const [config] of adapter.mock.calls) expect(config.headers.get('Authorization')).toMatch(/^Bearer ey/);
  });

  it('rejects a missing domain client', () => {
    const Client = buildClient(undefined as never);

    expect(() => Client({ keystore })).toThrow('keystore client is required');
  });
});
