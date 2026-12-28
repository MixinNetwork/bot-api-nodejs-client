import axios, { type AxiosInstance } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { AppKeystoreClient } from '../../src/client/app';
import { AttachmentKeystoreClient } from '../../src/client/attachment';
import { CircleKeystoreClient } from '../../src/client/circle';
import { ConversationKeystoreClient } from '../../src/client/conversation';
import { MultisigKeystoreClient } from '../../src/client/multisig';
import { SafeKeystoreClient } from '../../src/client/safe';
import type {
  AppResponse,
  CollectibleTransactionResponse,
  ConversationResponse,
  ExternalTransactionResponse,
  MultisigRequestResponse,
  NetworkChainResponse,
  NetworkPriceResponse,
  NetworkSnapshotResponse,
  SafePendingDepositResponse,
  SafeSnapshot,
  SequencerTransactionRequest,
} from '../../src/client/types';
import { getKeyPair } from '../../src/client/utils/ed25519';
import { groupConversationID } from '../../src/client/utils/uniq';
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
      const result = await client.upload(data, { timeout: 15000, contentType: 'text/plain' });

      expect(result).toEqual({ attachment_id: id, view_url: 'https://view.example.test/object' });
      expect(uploadRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          url: 'https://upload.example.test/object',
          method: 'PUT',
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

  it.each(['not-a-uuid', `${requestID}/extra#details`, `${requestID}%2Fextra%23details`, `${requestID}\n`, null])('rejects an invalid request ID: %s', async invalidID => {
    const post = vi.fn();
    const client = createClient({ post } as unknown as AxiosInstance, { ...keystore, server_public_key: '' });

    for (const action of ['sign', 'unlock', 'cancel'] as const) {
      await expect(client[action]('123456', invalidID as string)).rejects.toThrow('invalid request id');
    }
    expect(post).not.toHaveBeenCalled();
  });

  it.each(['sign', 'unlock', 'cancel'] as const)('sends the requested %s action with the encrypted PIN', async action => {
    const post = vi.fn().mockResolvedValue({});
    const client = createClient({ post } as unknown as AxiosInstance, keystore);

    await client[action]('123456', requestID);

    expect(post).toHaveBeenCalledExactlyOnceWith(`${path}/${requestID}/${action}`, { pin_base64: expect.stringMatching(/^[A-Za-z0-9_-]+$/) });
  });
});
