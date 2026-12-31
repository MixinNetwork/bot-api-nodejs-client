import type { AxiosRequestConfig, InternalAxiosRequestConfig } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { MixinApi } from '../../src/client/mixin-client';
import { base64RawURLDecode } from '../../src/client/utils/base64';
import { sha256Hash } from '../../src/client/utils/uniq';
import keystore from '../keystore';

type Adapter = NonNullable<AxiosRequestConfig['adapter']>;
type Client = ReturnType<typeof MixinApi>;

const chainID = '43d61dcd-e413-450d-80b8-101d5e903357';
const snapshotID = '67a87828-18f5-46a1-b6cc-c72a97a77c43';
const outputID = 'd1e9ec7e-199d-4578-91a0-a69d9a7ba048';

const createClient = () => {
  const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({ config, data: { data: [] }, headers: {}, status: 200, statusText: 'OK' }));
  const client = MixinApi({ keystore, requestConfig: { retry: 0, adapter } as Parameters<typeof MixinApi>[0]['requestConfig'] & { adapter: Adapter } });
  return { client, adapter };
};

describe('Authorization header on API client requests', () => {
  it.each([
    { name: 'network.chains', call: (c: Client) => c.network.chains(), uri: '/network/chains' },
    { name: 'network.fetchChain', call: (c: Client) => c.network.fetchChain(chainID), uri: `/network/chains/${chainID}` },
    { name: 'address.fetchListOfChain', call: (c: Client) => c.address.fetchListOfChain(chainID), uri: `/safe/addresses?chain=${chainID}` },
    { name: 'user.search', call: (c: Client) => c.user.search('+123 456'), uri: '/search/%2B123%20456' },
    { name: 'network.searchAssets', call: (c: Client) => c.network.searchAssets('a/b?#%'), uri: '/network/assets/search/a%2Fb%3F%23%25?kind=ALL' },
    {
      name: 'safe.fetchSafeSnapshots',
      call: (c: Client) => c.safe.fetchSafeSnapshots({ asset: chainID, limit: 10 }),
      uri: `/safe/snapshots?asset=${chainID}&limit=10`,
    },
    { name: 'safe.fetchSafeSnapshot', call: (c: Client) => c.safe.fetchSafeSnapshot(snapshotID), uri: `/safe/snapshots/${snapshotID}` },
    { name: 'utxo.fetchSafeOutput', call: (c: Client) => c.utxo.fetchSafeOutput(outputID), uri: `/safe/outputs/${outputID}` },
  ])('$name sends a signed Bearer token for GET $uri', async ({ call, uri }) => {
    const { client, adapter } = createClient();

    await call(client);

    expect(adapter).toHaveBeenCalledOnce();
    const config = adapter.mock.calls[0][0];
    const authorization = config.headers.get('Authorization') as string;
    expect(authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);

    const claims = JSON.parse(base64RawURLDecode(authorization.slice('Bearer '.length).split('.')[1]).toString());
    expect(claims).toMatchObject({
      uid: keystore.app_id,
      sid: keystore.session_id,
      jti: config.headers['X-Request-Id'],
      sig: sha256Hash(Buffer.from(`GET${uri}`)).toString('hex'),
    });
    expect(claims.exp - claims.iat).toBe(300);
  });

  it('signs the requested app and participant actions with the original UUIDs', async () => {
    const { client, adapter } = createClient();
    const id = keystore.app_id.toUpperCase();
    const memberID = '67a87828-18f5-46a1-b6cc-c72a97a77c43';
    await client.app.favorite(id);
    await client.conversation.addParticipants(id, [memberID]);

    const paths = [`/apps/${id}/favorite`, `/conversations/${id}/participants/ADD`];
    expect(adapter.mock.calls.map(([config]) => config.url)).toEqual(paths);
    for (const [config] of adapter.mock.calls) {
      const token = config.headers.get('Authorization') as string;
      const claims = JSON.parse(base64RawURLDecode(token.split('.')[1]).toString());
      expect(claims.sig).toBe(sha256Hash(Buffer.from(`POST${config.url}${config.data ?? ''}`)).toString('hex'));
    }
  });

  it('signs every request independently', async () => {
    const { client, adapter } = createClient();

    await client.network.chains();
    await client.safe.fetchSafeSnapshots({});
    await client.network.chains();

    expect(adapter).toHaveBeenCalledTimes(3);
    const ids = adapter.mock.calls.map(([config]) => {
      expect(config.headers.get('Authorization')).toMatch(/^Bearer ey/);
      return config.headers['X-Request-Id'];
    });
    expect(new Set(ids).size).toBe(3);
  });
});
