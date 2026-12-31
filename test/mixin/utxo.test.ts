import type { AxiosInstance } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import type { GhostKey, SafeTransactionRecipient, SafeUtxoOutput } from '../../src/client/types';
import { UtxoKeystoreClient } from '../../src/client/utxo';
import { integerToBytes } from '../../src/client/utils/encoder';
import { blake3Hash, hashMembers, uniqueConversationID, uniqueObjectID } from '../../src/client/utils/uniq';

const firstID = 'd1e9ec7e-199d-4578-91a0-a69d9a7ba048';
const secondID = '965e5c6e-434c-3fa9-b780-c50f43cd955c';

describe('UTXO client', () => {
  it('hashes output members without mutating the request', async () => {
    const get = vi.fn().mockResolvedValue([]);
    const client = UtxoKeystoreClient({ get } as unknown as AxiosInstance);
    const members = [firstID, secondID];
    const original = [...members];

    await client.outputs({ members, threshold: 2 });

    expect(members).toEqual(original);
    expect(get).toHaveBeenCalledWith('/outputs', {
      params: { members: hashMembers(members), threshold: 2 },
    });
  });

  it('omits members hash when safeOutputs receives an empty members array', async () => {
    const get = vi.fn().mockResolvedValue([]);
    const client = UtxoKeystoreClient({ get } as unknown as AxiosInstance);

    await client.safeOutputs({ members: [] });

    expect(get).toHaveBeenCalledWith('/safe/outputs', {
      params: { members: undefined },
    });
  });

  it('fetches a single safe output by ID', async () => {
    const output = { output_id: firstID, amount: '0.1', state: 'unspent' };
    const get = vi.fn().mockResolvedValue(output);
    const client = UtxoKeystoreClient({ get } as unknown as AxiosInstance);

    await expect(client.fetchSafeOutput(firstID)).resolves.toEqual(output);
    expect(get).toHaveBeenCalledWith(`/safe/outputs/${firstID}`);
  });

  it('paginates, deduplicates, omits empty members, and formats dust balances in safeAssetBalance', async () => {
    const singlePageOutputs = [
      { output_id: 'out-1', amount: '0.1', sequence: 1 },
      { output_id: 'out-2', amount: '0.2', sequence: 2 },
    ] as SafeUtxoOutput[];
    const get = vi.fn().mockResolvedValue(singlePageOutputs);
    const client = UtxoKeystoreClient({ get } as unknown as AxiosInstance);

    await expect(client.safeAssetBalance({ asset: 'asset-id', members: [firstID], threshold: 1 })).resolves.toBe('0.3');
    expect(get).toHaveBeenCalledWith('/safe/outputs', {
      params: { asset: 'asset-id', members: hashMembers([firstID]), threshold: 1, state: 'unspent', limit: 500 },
    });

    // Multi-page pagination with overlap deduplication (matching Go TestAssetBalancePaginationAndAggregation).
    const firstPage = Array.from({ length: 500 }, (_, i) => ({
      output_id: `output-${i}`,
      amount: '1',
      sequence: i + 1,
    })) as SafeUtxoOutput[];
    const secondPage = [
      { output_id: 'output-499', amount: '1', sequence: 500 },
      { output_id: 'last', amount: '2', sequence: 501 },
    ] as SafeUtxoOutput[];
    const pagedGet = vi.fn().mockResolvedValueOnce(firstPage).mockResolvedValueOnce(secondPage);
    const pagedClient = UtxoKeystoreClient({ get: pagedGet } as unknown as AxiosInstance);

    await expect(pagedClient.safeAssetBalance({ asset: 'asset-id' })).resolves.toBe('502');
    expect(pagedGet).toHaveBeenCalledTimes(2);
    expect(pagedGet).toHaveBeenNthCalledWith(1, '/safe/outputs', {
      params: { asset: 'asset-id', members: undefined, state: 'unspent', limit: 500 },
    });
    expect(pagedGet).toHaveBeenNthCalledWith(2, '/safe/outputs', {
      params: { asset: 'asset-id', members: undefined, state: 'unspent', limit: 500, offset: 500 },
    });

    // Empty members array omits members param, and dust balances stay plain decimal strings.
    const dustGet = vi.fn().mockResolvedValue([{ output_id: 'dust-1', amount: '0.00000001', sequence: 1 }] as SafeUtxoOutput[]);
    const dustClient = UtxoKeystoreClient({ get: dustGet } as unknown as AxiosInstance);
    await expect(dustClient.safeAssetBalance({ asset: 'asset-id', members: [] })).resolves.toBe('0.00000001');
    expect(dustGet).toHaveBeenCalledWith('/safe/outputs', {
      params: { asset: 'asset-id', members: undefined, state: 'unspent', limit: 500 },
    });

    // Stalled pagination fails fast instead of looping forever (matching Go TestAssetBalanceRejectsStalledPagination).
    const stalledPage = Array.from({ length: 500 }, (_, i) => ({
      output_id: `stalled-${i}`,
      amount: '1',
      sequence: 0,
    })) as SafeUtxoOutput[];
    const stalledGet = vi.fn().mockResolvedValue(stalledPage);
    const stalledClient = UtxoKeystoreClient({ get: stalledGet } as unknown as AxiosInstance);
    await expect(stalledClient.safeAssetBalance({ asset: 'asset-id' })).rejects.toThrow('output pagination did not advance beyond sequence 0');
    expect(stalledGet).toHaveBeenCalledTimes(1);

    // Validates limit and offset parameters.
    await expect(client.safeAssetBalance({ asset: 'asset-id', limit: 0 })).rejects.toThrow('invalid limit');
    await expect(client.safeAssetBalance({ asset: 'asset-id', limit: 501 })).rejects.toThrow('invalid limit');
    await expect(client.safeAssetBalance({ asset: 'asset-id', offset: -1 })).rejects.toThrow('invalid offset');
  });

  describe('sendTransactions', () => {
    const principal = { request_id: firstID, raw_transaction: 'aa' };
    const fee = { request_id: secondID, raw_transaction: 'bb' };
    const batch = [
      { request_id: firstID, raw: 'aa' },
      { request_id: secondID, raw: 'bb' },
    ];

    it('matches signed transactions by request ID and preserves the response order', async () => {
      const post = vi.fn().mockResolvedValue([fee, principal]);
      const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);

      await expect(client.sendTransactions(batch)).resolves.toEqual([fee, principal]);
      expect(post).toHaveBeenCalledWith('/safe/transactions', batch);
    });

    it.each([
      [null, 'invalid transaction submission response'],
      [[], 'invalid transaction submission response'],
      [[principal], 'invalid transaction submission response'],
      [[principal, fee, fee], 'invalid transaction submission response'],
      [[principal, null], 'invalid transaction submission response'],
      [[principal, principal], 'unexpected submission request ID'],
      [[principal, { ...fee, request_id: 'other' }], 'unexpected submission request ID'],
      [[principal, { request_id: secondID }], 'different raw transaction'],
      [[principal, { ...fee, raw_transaction: 'cc' }], 'different raw transaction'],
    ] as const)('rejects inconsistent submission results %j', async (response, message) => {
      const post = vi.fn().mockResolvedValue(response);
      const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);

      await expect(client.sendTransactions(batch)).rejects.toThrow(message);
      expect(post).toHaveBeenCalledOnce();
    });

    it('checks the original signed bytes even if the caller reuses the request', async () => {
      const post = vi.fn().mockResolvedValue([principal]);
      const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);
      const request = { ...batch[0] };
      const sent = client.sendTransactions([request]);
      request.raw = 'cc';
      await expect(sent).resolves.toEqual([principal]);
      expect(post).toHaveBeenCalledWith('/safe/transactions', [batch[0]]);
    });

    it('rejects empty and duplicate request IDs before submitting a batch', async () => {
      const post = vi.fn();
      const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);

      await expect(client.sendTransactions([{ request_id: '', raw: 'aa' }])).rejects.toThrow('invalid submission request ID');
      await expect(client.sendTransactions([batch[0], batch[0]])).rejects.toThrow('duplicate submission request ID');
      expect(post).not.toHaveBeenCalled();
    });
  });

  it('posts prepared ghost key requests unchanged and returns the response without checking its length', async () => {
    const response: GhostKey[] = [];
    const post = vi.fn().mockResolvedValue(response);
    const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);

    await expect(client.requestGhostKeys([{ receivers: [firstID.toUpperCase(), secondID], index: 3, hint: 'hint' }])).resolves.toBe(response);
    expect(post).toHaveBeenCalledWith('/safe/keys', [{ receivers: [firstID.toUpperCase(), secondID], index: 3, hint: 'hint' }]);
  });

  it('posts empty ghost key requests', async () => {
    const post = vi.fn().mockResolvedValue([]);
    const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);

    await client.requestGhostKeys([]);
    expect(post).toHaveBeenCalledWith('/safe/keys', []);
  });

  it('normalizes UUIDs before sorting ghost key receivers without changing the original members', async () => {
    const post = vi.fn().mockResolvedValue([{ mask: '11'.repeat(32), keys: ['22'.repeat(32), '33'.repeat(32)] }]);
    const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);
    const otherID = 'babbc527-8ad6-4218-b2d1-de46cae447c3';
    const members = [firstID.toUpperCase(), otherID];
    const recipient = { amount: '1', mixAddress: { version: 2, threshold: 2, uuidMembers: members, xinMembers: [] } };

    await client.ghostKey([recipient], 'trace-id', '');
    expect(post.mock.calls[0][1][0].receivers).toEqual([otherID, firstID]);
    expect(members).toEqual([firstID.toUpperCase(), otherID]);
  });

  it('rejects invalid receiver UUIDs before requesting ghost keys', async () => {
    const post = vi.fn();
    const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);
    const recipient = { amount: '1', mixAddress: { version: 2, threshold: 1, uuidMembers: ['invalid'], xinMembers: [] } };

    await expect(client.ghostKey([recipient], 'trace-id', '')).rejects.toThrow('invalid receiver id');
    expect(post).not.toHaveBeenCalled();
  });

  it('requests UUID ghost keys with Go-compatible ordered hint without mutating recipients', async () => {
    const ghost = { mask: '11'.repeat(32), keys: ['22'.repeat(32)] };
    const post = vi.fn().mockResolvedValue([ghost]);
    const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);
    const members = [firstID, secondID];
    const original = [...members];
    const recipient: SafeTransactionRecipient = {
      amount: '1',
      mixAddress: { version: 2, threshold: 2, uuidMembers: members, xinMembers: [] },
    };

    // Find a trace where seedHash < traceHash so ordered uniqueObjectID differs from sorted uniqueConversationID.
    let trace = 'trace-0';
    let traceHashHex = '';
    let seedHashHex = '';
    for (let i = 0; i < 100; i += 1) {
      const candidate = `trace-${i}`;
      const th = blake3Hash(Buffer.from(candidate));
      const sh = blake3Hash(Buffer.concat([th, Buffer.from(integerToBytes(0))]));
      if (sh.toString('hex') < th.toString('hex')) {
        trace = candidate;
        traceHashHex = th.toString('hex');
        seedHashHex = sh.toString('hex');
        break;
      }
    }
    expect(seedHashHex < traceHashHex).toBe(true);

    const expectedHint = uniqueObjectID(traceHashHex, seedHashHex);
    expect(expectedHint).not.toBe(uniqueConversationID(traceHashHex, seedHashHex));

    await expect(client.ghostKey([recipient], trace, '33'.repeat(32))).resolves.toEqual([ghost]);

    expect(members).toEqual(original);
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0][0]).toBe('/safe/keys');
    expect(post.mock.calls[0][1][0]).toEqual({
      receivers: [secondID, firstID],
      index: 0,
      hint: expectedHint,
    });
  });

  it('rejects ambiguous recipients before requesting any ghost keys', async () => {
    const post = vi.fn();
    const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);
    const recipient = { amount: '1', mixAddress: { version: 2, threshold: 1, uuidMembers: [firstID], xinMembers: [] } };
    // @ts-expect-error Simulate a JavaScript caller providing both destinations.
    await expect(client.ghostKey([recipient, { ...recipient, destination: 'address' }], 'trace-id', '')).rejects.toThrow('cannot specify both destination and mixAddress');
    expect(post).not.toHaveBeenCalled();
  });

  it('does not request ghost keys for withdrawal recipients', async () => {
    const post = vi.fn();
    const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);

    await expect(client.ghostKey([{ destination: 'address', amount: '1' }], 'trace-id', '33'.repeat(32))).resolves.toEqual([undefined]);
    expect(post).not.toHaveBeenCalled();
  });

  it('truncates 64-byte spend keys and validates spend keys and /safe/keys response length in ghostKey', async () => {
    const post = vi.fn().mockResolvedValue([]);
    const client = UtxoKeystoreClient({ post } as unknown as AxiosInstance);
    const uuidRecipient: SafeTransactionRecipient = {
      amount: '1',
      mixAddress: { version: 2, threshold: 1, uuidMembers: [firstID], xinMembers: [] },
    };

    await expect(client.ghostKey([uuidRecipient], 'trace-id', 'bad-key')).rejects.toThrow('invalid spend private key');
    await expect(client.ghostKey([uuidRecipient], 'trace-id', '33'.repeat(32))).rejects.toThrow('received 0 ghost key sets for 1 outputs');

    const xinRecipient: SafeTransactionRecipient = {
      amount: '1',
      mixAddress: {
        version: 2,
        threshold: 1,
        uuidMembers: [],
        xinMembers: ['XINSwYaJPnKiwBWqXm4i3e3My9GKguReMRyB1sRSexeHcQ7V66RWsicAiR2dokcQ5kiJsfY5QbEjTcqRQRCxkEyENBaz4AeB'],
      },
    };
    const seedHex = '33'.repeat(32);
    const expandedHex = `${seedHex}${'44'.repeat(32)}`;
    const invalid = { ...xinRecipient, mixAddress: { ...xinRecipient.mixAddress, threshold: 2 } };
    await expect(client.ghostKey([invalid], 'trace-id', seedHex)).rejects.toThrow('invalid threshold');
    const fromSeed = await client.ghostKey([xinRecipient], 'trace-id', seedHex);
    const fromExpanded = await client.ghostKey([xinRecipient], 'trace-id', expandedHex);
    expect(fromExpanded).toEqual(fromSeed);
  });
});
