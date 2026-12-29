import { cbc } from '@noble/ciphers/aes.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { numberToBytesLE } from '@noble/curves/utils.js';
import axios, { type AxiosAdapter, type AxiosInstance } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { AppKeystoreClient } from '../../src/client/app';
import { AttachmentKeystoreClient } from '../../src/client/attachment';
import { CircleKeystoreClient } from '../../src/client/circle';
import { ConversationKeystoreClient } from '../../src/client/conversation';
import { MultisigKeystoreClient } from '../../src/client/multisig';
import { SafeKeystoreClient } from '../../src/client/safe';
import type {
  AppKeystore,
  AppResponse,
  CollectibleTransactionResponse,
  ConversationResponse,
  ExternalTransactionResponse,
  MultisigRequestResponse,
  NetworkChainResponse,
  NetworkPriceResponse,
  NetworkSnapshotResponse,
  SafeAsset,
  SafePendingDepositResponse,
  SafeSnapshot,
  SafeWithdrawalFee,
  SequencerTransactionRequest,
} from '../../src/client/types';
import { base64RawURLDecode } from '../../src/client/utils/base64';
import { edwards25519 as ed, getKeyPair } from '../../src/client/utils/ed25519';
import { getSignMultisigTipBody, getUnlockMultisigTipBody, sharedEd25519Key } from '../../src/client/utils/pin';
import { groupConversationID, sha512Hash } from '../../src/client/utils/uniq';
import keystore from '../keystore';

describe('API clients', () => {
  const id = '67a87828-18f5-46a1-b6cc-c72a97a77c43';
  const circleID = '965e5c6e-434c-3fa9-b780-c50f43cd955c';

  it.each([
    '',
    'not-a-uuid',
    '67a8782818f546a1b6ccc72a97a77c43',
    '/exit#',
    '67a87828-18f5-46a1-b6cc-c72a97a77c43/exit#',
    '67a87828-18f5-46a1-b6cc-c72a97a77c43?operation=exit',
    '67a87828-18f5-46a1-b6cc-c72a97a77c43#',
    '67a87828-18f5-46a1-b6cc-c72a97a77c43%2Fexit%23',
    '67a87828-18f5-46a1-b6cc-c72a97a77c43\\exit#',
    '67a87828-18f5-46a1-b6cc-c72a97a77c43\n',
    undefined,
    null,
    123,
  ])('rejects invalid route IDs before calling Axios: %s', async value => {
    const post = vi.fn().mockResolvedValue({});
    const axiosInstance = { post } as unknown as AxiosInstance;
    const conversation = ConversationKeystoreClient(axiosInstance, keystore);
    const app = AppKeystoreClient(axiosInstance, keystore);
    const invalidID = value as string;

    await expect(conversation.joinGroup(invalidID)).rejects.toThrow('invalid code id');
    await expect(conversation.addParticipants(invalidID, [id])).rejects.toThrow('invalid conversation id');
    await expect(conversation.removeParticipants(invalidID, [id])).rejects.toThrow('invalid conversation id');
    await expect(app.favorite(invalidID)).rejects.toThrow('invalid app id');
    await expect(app.unfavorite(invalidID)).rejects.toThrow('invalid app id');
    await expect(app.updateSecret(invalidID)).rejects.toThrow('invalid app id');
    expect(post).not.toHaveBeenCalled();
  });

  it('checks the participant action at runtime', async () => {
    const post = vi.fn();
    const client = ConversationKeystoreClient({ post } as unknown as AxiosInstance, keystore);

    await expect(client.updateParticipants(id, 'unknown' as never, [])).rejects.toThrow('invalid conversation action');
    expect(post).not.toHaveBeenCalled();
  });

  it.each([id, id.toUpperCase()])('joins a group with a valid invitation code: %s', async codeID => {
    const conversation = { conversation_id: 'conversation-id' };
    const post = vi.fn().mockResolvedValue(conversation);
    const client = ConversationKeystoreClient({ post } as unknown as AxiosInstance, keystore);

    await expect(client.joinGroup(codeID)).resolves.toBe(conversation);
    expect(post).toHaveBeenCalledExactlyOnceWith(`/conversations/${codeID}/join`);
  });

  it.each([
    ['addUser', `/users/${id}/circles`, 'ADD'],
    ['removeUser', `/users/${id}/circles`, 'REMOVE'],
    ['addConversation', `/conversations/${id}/circles`, 'ADD'],
    ['removeConversation', `/conversations/${id}/circles`, 'REMOVE'],
  ] as const)('sends the documented circle payload from %s and validates circleID', async (method, path, action) => {
    const post = vi.fn().mockResolvedValue([]);
    const client = CircleKeystoreClient({ post } as unknown as AxiosInstance);

    await expect(client[method](id, 'not-a-uuid')).rejects.toThrow('invalid circle id');
    expect(post).not.toHaveBeenCalled();

    await client[method](id, circleID);

    expect(post).toHaveBeenCalledWith(path, { circle_id: circleID, action });
  });

  it('skips attachment creation when the upload was already canceled', async () => {
    const post = vi.fn();
    const client = AttachmentKeystoreClient({ post } as unknown as AxiosInstance);
    await expect(client.upload(Buffer.from('data'), { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    expect(post).not.toHaveBeenCalled();
  });

  it('does not start the PUT if canceled during attachment creation', async () => {
    const controller = new AbortController();
    const post = vi.fn().mockResolvedValue({ upload_url: 'https://upload.example.test/object' });
    const client = AttachmentKeystoreClient({ post } as unknown as AxiosInstance);
    const createSpy = vi.spyOn(axios, 'create').mockReturnValue(vi.fn() as unknown as AxiosInstance);
    try {
      const upload = client.upload(Buffer.from('data'), { signal: controller.signal });
      controller.abort();
      await expect(upload).rejects.toMatchObject({ code: 'ERR_CANCELED' });
      expect(post).toHaveBeenCalledWith('/attachments', undefined, { signal: controller.signal });
      expect(createSpy).not.toHaveBeenCalled();
    } finally {
      createSpy.mockRestore();
    }
  });

  it('supports Node Buffer upload with maxBodyLength and timeout in AttachmentKeystoreClient.upload', async () => {
    const post = vi.fn().mockResolvedValue({
      attachment_id: id,
      upload_url: 'https://upload.example.test/object',
      view_url: 'https://view.example.test/object',
    });
    const uploadRequest = vi.fn().mockResolvedValue({ status: 200 });
    const createSpy = vi.spyOn(axios, 'create').mockReturnValue(uploadRequest as unknown as AxiosInstance);
    try {
      const client = AttachmentKeystoreClient({ post } as unknown as AxiosInstance);
      const data = Buffer.from('hello attachment');
      const { signal } = new AbortController();
      const options = { timeout: 15000, contentType: 'text/plain', signal };
      const upload = client.upload(data, options);
      options.signal = AbortSignal.abort();
      const result = await upload;

      expect(result).toEqual({ attachment_id: id, view_url: 'https://view.example.test/object' });
      expect(post).toHaveBeenCalledWith('/attachments', undefined, { signal });
      expect(uploadRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'https://upload.example.test/object',
          method: 'PUT',
          signal,
          data,
          timeout: 15000,
          maxContentLength: 2147483648,
          maxBodyLength: 2147483648,
          headers: expect.objectContaining({
            'x-amz-acl': 'public-read',
            'Content-Type': 'text/plain',
          }),
        }),
      );
    } finally {
      createSpy.mockRestore();
    }
  });

  it('uploads only the selected Uint8Array bytes after Axios transforms the request', async () => {
    const post = vi.fn().mockResolvedValue({ attachment_id: id, upload_url: 'https://upload.example.test/object' });
    const adapter = vi.fn<AxiosAdapter>(async config => ({ config, data: null, status: 200, statusText: 'OK', headers: {} }));
    const uploadClient = axios.create({ adapter });
    const createSpy = vi.spyOn(axios, 'create').mockReturnValue(uploadClient);
    try {
      const client = AttachmentKeystoreClient({ post } as unknown as AxiosInstance);
      const bytes = new Uint8Array([10, 20, 30, 40]);
      await client.upload(bytes.subarray(1, 3));
      await client.upload(bytes.subarray(2, 2));
      expect(Buffer.from(adapter.mock.calls[0][0].data)).toEqual(Buffer.from([20, 30]));
      expect(Buffer.from(adapter.mock.calls[1][0].data)).toHaveLength(0);
    } finally {
      createSpy.mockRestore();
    }
  });

  it('streams Web ReadableStream attachments through the Axios fetch adapter', async () => {
    const upload_url = 'https://upload.example.test/object';
    const post = vi.fn().mockResolvedValue({ attachment_id: id, upload_url });
    const fetch = vi.fn(async (input: Request | URL | string) => {
      const request = new Request(input);
      expect(request.method).toBe('PUT');
      expect(request.url).toBe(upload_url);
      expect(request.headers.get('Content-Type')).toBe('image/png');
      expect(Buffer.from(await request.arrayBuffer())).toEqual(Buffer.from([1, 2, 3]));
      return new Response(null, { status: 200 });
    });
    const uploadClient = axios.create({ env: { fetch }, adapter: vi.fn().mockRejectedValue(new Error('unexpected adapter')) });
    const createSpy = vi.spyOn(axios, 'create').mockReturnValue(uploadClient);
    try {
      const client = AttachmentKeystoreClient({ post } as unknown as AxiosInstance);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]));
          controller.enqueue(new Uint8Array([3]));
          controller.close();
        },
      });
      await expect(client.upload(stream, { contentType: 'image/png' })).resolves.toMatchObject({ attachment_id: id });
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      createSpy.mockRestore();
    }
  });

  it('validates receiverID and supports migrating another owned app in AppKeystoreClient.migrate', async () => {
    const post = vi.fn().mockResolvedValue({});
    const client = AppKeystoreClient({ post } as unknown as AxiosInstance, keystore);
    const tipSeed = '04'.repeat(32);
    const targetAppID = 'c8cb0ac7-d456-4341-be66-0b143aa09922';

    await expect(client.migrate(tipSeed, 'not-a-uuid')).rejects.toThrow('invalid receiver id');
    await expect(client.migrate(tipSeed, id, 'not-a-uuid')).rejects.toThrow('invalid app id');
    expect(post).not.toHaveBeenCalled();

    await client.migrate(tipSeed, id, targetAppID);
    expect(post).toHaveBeenCalledExactlyOnceWith(`/apps/${targetAppID}/transfer`, {
      pin_base64: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
      user_id: id,
    });
  });

  it('derives deterministic group conversation ID and passes announcement/random_id in createGroup', async () => {
    const post = vi.fn().mockResolvedValue({});
    const client = ConversationKeystoreClient({ post } as unknown as AxiosInstance, keystore);
    const randomID = '01d21e2c-76f5-4940-8ea0-9b7f21728674';
    const participants = [{ user_id: id }, { user_id: circleID }];

    await client.createGroup('', 'Team Chat', participants, 'Welcome', randomID);

    expect(post).toHaveBeenCalledExactlyOnceWith('/conversations', {
      category: 'GROUP',
      conversation_id: groupConversationID(keystore.app_id, 'Team Chat', [id, circleID], randomID),
      name: 'Team Chat',
      announcement: 'Welcome',
      random_id: randomID,
      participants,
    });
  });

  it('allows parameterless safe.pendingDeposits and 64-byte key safe.register', async () => {
    const get = vi.fn().mockResolvedValue([]);
    const post = vi.fn().mockResolvedValue({ user_id: id });
    const client = SafeKeystoreClient({ get, post } as unknown as AxiosInstance, keystore);

    await client.pendingDeposits();
    expect(get).toHaveBeenCalledExactlyOnceWith('/safe/deposits', { params: undefined });

    const pair = getKeyPair();
    await client.register(id, pair.privateKey.toString('hex'), pair.privateKey);
    expect(post).toHaveBeenCalledExactlyOnceWith(
      '/safe/users',
      expect.objectContaining({
        public_key: pair.publicKey.toString('hex'),
        signature: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
        pin_base64: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
      }),
    );
  });

  it('matches Go Asset and AssetFee for Safe asset queries', async () => {
    const asset: Pick<SafeAsset, 'type' | 'amount' | 'fee' | 'reserve' | 'snapshots_count' | 'capitalization' | 'liquidity' | 'level'> = {
      type: 'asset',
      amount: '1',
      fee: '0.01',
      reserve: '100',
      snapshots_count: 2,
      capitalization: 42.5,
      liquidity: '20',
      level: 1,
    };
    const fee: SafeWithdrawalFee = { type: 'withdrawal_fee', asset_id: id, amount: '0.01' };
    const get = vi.fn().mockResolvedValueOnce(asset).mockResolvedValueOnce([fee]);
    const client = SafeKeystoreClient({ get } as unknown as AxiosInstance, keystore);
    await expect(client.fetchAsset(id)).resolves.toEqual(asset);
    await expect(client.fetchFee(id, 'destination')).resolves.toEqual([fee]);
    expect(get).toHaveBeenLastCalledWith(`/safe/assets/${id}/fees`, { params: { destination: 'destination' } });
  });

  it('aligns response TypeScript interfaces with Mixin API wire schemas', () => {
    const app: Pick<AppResponse, 'redirect_uri' | 'home_uri'> = { redirect_uri: 'https://a.test', home_uri: 'https://b.test' };
    const seqTx: Pick<SequencerTransactionRequest, 'receivers'> = {
      receivers: [{ members: [id], members_hash: 'aa'.repeat(32), threshold: 1, destination: '', tag: '', withdrawal_hash: '' }],
    };
    const multisigReq: Pick<MultisigRequestResponse, 'threshold' | 'senders' | 'memo'> = { threshold: 2, senders: [id], memo: 'hi' };
    const chain: Pick<NetworkChainResponse, 'managed_block_height' | 'deposit_block_height' | 'external_block_height' | 'withdrawal_pending_count' | 'is_synchronized'> = {
      managed_block_height: 10,
      deposit_block_height: 10,
      external_block_height: 10,
      withdrawal_pending_count: 0,
      is_synchronized: true,
    };
    const price: Pick<NetworkPriceResponse, 'price_btc' | 'price_usd'> = { price_btc: '0.01', price_usd: '500' };
    const snap: Pick<NetworkSnapshotResponse, 'amount'> = { amount: '1.5' };
    const extTx: Pick<ExternalTransactionResponse, 'confirmations' | 'threshold'> = { confirmations: 3, threshold: 6 };
    const conv: Pick<ConversationResponse, 'participants' | 'participant_sessions'> = {
      participants: [{ user_id: id, role: 'OWNER', created_at: '2026-01-01T00:00:00Z' }],
      participant_sessions: [{ type: 'participant_session', user_id: id, session_id: circleID, public_key: 'aa'.repeat(32) }],
    };
    const pendingDeposit: SafePendingDepositResponse = {
      deposit_id: id,
      asset_id: id,
      asset_key: 'key',
      chain_id: id,
      kernel_asset_id: 'aa'.repeat(32),
      destination: '0x1',
      tag: '',
      sender: '0x2',
      amount: '1',
      transaction_hash: 'bb'.repeat(32),
      output_index: 0,
      block_hash: 'cc'.repeat(32),
      block_number: 1,
      confirmations: 2,
      threshold: 12,
      state: 'pending',
      extra: '',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    const safeSnap: Pick<SafeSnapshot, 'kernel_asset_id' | 'request_id' | 'level' | 'deposit'> = {
      kernel_asset_id: 'aa'.repeat(32),
      request_id: id,
      level: 0,
      deposit: { deposit_hash: 'bb'.repeat(32), deposit_index: 0, sender: '0x1', destination: '0x2', tag: '' },
    };
    const collectibleTx: Pick<CollectibleTransactionResponse, 'type' | 'signers'> = { type: 'non_fungible_request', signers: [id] };

    expect([app, seqTx, multisigReq, chain, price, snap, extTx, conv, pendingDeposit, safeSnap, collectibleTx]).toHaveLength(11);
  });
});

describe.each([{ path: '/multisigs/requests', createClient: MultisigKeystoreClient }])('$path', ({ path, createClient }) => {
  const requestID = '67a87828-18f5-46a1-b6cc-c72a97a77c43';
  const tipSeed = '04'.repeat(32);
  const tipPub = Buffer.from(ed25519.getPublicKey(Buffer.from(tipSeed, 'hex')));

  const decryptPinBytes = (pinBase64: string, ks: AppKeystore) => {
    const raw = base64RawURLDecode(pinBase64);
    const plain = Buffer.from(cbc(sharedEd25519Key(ks), raw.subarray(0, 16)).decrypt(raw.subarray(16)));
    return plain.subarray(0, plain.byteLength - 16);
  };

  it.each(['not-a-uuid', `${requestID}/extra#details`, `${requestID}%2Fextra%23details`, `${requestID}\n`, null])('rejects an invalid request ID: %s', async invalidID => {
    const post = vi.fn();
    const client = createClient({ post } as unknown as AxiosInstance, { ...keystore, server_public_key: '' });

    await expect(client.sign(tipSeed, invalidID as string)).rejects.toThrow('invalid request id');
    await expect(client.unlock(tipSeed, invalidID as string)).rejects.toThrow('invalid request id');
    await expect(client.cancel(invalidID as string)).rejects.toThrow('invalid request id');
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ['sign', getSignMultisigTipBody],
    ['unlock', getUnlockMultisigTipBody],
  ] as const)('signs the TIP body and sends encrypted pin_base64 for %s (seed and canonical spend keys)', async (action, getBody) => {
    const post = vi.fn().mockResolvedValue({});
    const client = createClient({ post } as unknown as AxiosInstance, keystore);

    await client[action](tipSeed, requestID);

    expect(post).toHaveBeenCalledExactlyOnceWith(`${path}/${requestID}/${action}`, { pin_base64: expect.stringMatching(/^[A-Za-z0-9_-]+$/) });
    const sigBytes = decryptPinBytes(post.mock.calls[0][1].pin_base64, keystore);
    expect(ed25519.verify(sigBytes, getBody(requestID), tipPub)).toBe(true);

    // Rejects invalid / raw 6-digit PINs rather than encrypting raw input.
    await expect(client[action]('123456', requestID)).rejects.toThrow('invalid tip pin');

    // Also supports canonical spend private keys when is_spend_private_sum is true.
    const canonical = Buffer.from(numberToBytesLE(ed.setBytesWithClamping(sha512Hash(Buffer.from(tipSeed, 'hex')).subarray(0, 32)), 32)).toString('hex');
    const sumKeystore: AppKeystore = { ...keystore, is_spend_private_sum: true };
    const sumPost = vi.fn().mockResolvedValue({});
    const sumClient = createClient({ post: sumPost } as unknown as AxiosInstance, sumKeystore);

    await sumClient[action](canonical, requestID);
    const sumSigBytes = decryptPinBytes(sumPost.mock.calls[0][1].pin_base64, sumKeystore);
    expect(ed25519.verify(sumSigBytes, getBody(requestID), tipPub)).toBe(true);
  });

  it('cancels a multisig request without requiring a PIN or request body', async () => {
    const post = vi.fn().mockResolvedValue({});
    const client = createClient({ post } as unknown as AxiosInstance, { ...keystore, server_public_key: '' });

    await client.cancel(requestID);

    expect(post).toHaveBeenCalledExactlyOnceWith(`${path}/${requestID}/cancel`);
  });

  it('validates members and integer threshold bounds in multisig.outputs', async () => {
    const get = vi.fn().mockResolvedValue([]);
    const client = createClient({ get } as unknown as AxiosInstance, keystore);
    const manyMembers = Array.from({ length: 65 }, () => requestID);

    await expect(client.outputs({ members: [], threshold: 1 })).rejects.toThrow('Invalid threshold or members');
    for (const threshold of [-1, 0, 1.5, NaN, Infinity, 2]) {
      await expect(client.outputs({ members: [requestID], threshold })).rejects.toThrow('Invalid threshold or members');
    }
    await expect(client.outputs({ members: manyMembers, threshold: 1 })).rejects.toThrow('Invalid threshold or members');
    await expect(client.outputs({ members: manyMembers, threshold: 65 })).rejects.toThrow('Invalid threshold or members');
    expect(get).not.toHaveBeenCalled();

    await client.outputs({ members: [requestID], threshold: 1 });
    expect(get).toHaveBeenCalledOnce();
  });
});
