import { describe, expect, it, vi } from 'vitest';
import type { SafeUtxoOutput, SequencerTransactionRequest } from '../../src/client/types';
import type { InscriptionUtxoClient } from '../../src/client/utils/inscription';
import {
  buildInscriptionOperationExtra,
  decodeInscriptionOperationExtra,
  getInscriptionOutput,
  InscriptionModeDone,
  InscriptionModeInstant,
  transferInscription,
} from '../../src/client/utils/inscription';
import { getMainnetAddressFromSeed } from '../../src/client/utils/address';
import { newKeyFromSeed, publicFromPrivate } from '../../src/client/utils/ed25519';
import { buildSafeTransactionRecipient, decodeSafeTransaction, getUnspentOutputsForRecipients } from '../../src/client/utils/safe';
import { SafeKeystoreClient } from '../../src/client/safe';

const userID = '67a87828-18f5-46a1-b6cc-c72a97a77c43';
const spendPrivateKey = '11'.repeat(32);
const viewKey = '01'.repeat(32);

const inscriptionOutput = (sequence: number, inscriptionHash?: string): SafeUtxoOutput =>
  ({
    state: 'unspent',
    amount: '1000',
    output_index: 0,
    sequence,
    kernel_asset_id: 'aa'.repeat(32),
    transaction_hash: `${sequence}`.padStart(64, '0'),
    inscription_hash: inscriptionHash,
  }) as SafeUtxoOutput;

describe('inscription operation extras', () => {
  it('encodes operation payloads as JSON extra', () => {
    const extra = buildInscriptionOperationExtra({
      operation: 'inscribe',
      recipient: 'MIX...',
      content: 'text/plain;charset=UTF-8,cedric.mao',
    });
    expect(JSON.parse(extra.toString())).toEqual({
      operation: 'inscribe',
      recipient: 'MIX...',
      content: 'text/plain;charset=UTF-8,cedric.mao',
    });
  });

  it('keeps the deploy modes aligned with the Go SDK', () => {
    expect(InscriptionModeInstant).toBe(1);
    expect(InscriptionModeDone).toBe(2);
  });

  it('decodes operation extras from buffer or hex string', () => {
    const inscribe = {
      operation: 'inscribe',
      recipient: 'MIX...',
      content: 'text/plain;charset=UTF-8,cedric.mao',
    } as const;
    expect(decodeInscriptionOperationExtra(buildInscriptionOperationExtra(inscribe))).toEqual(inscribe);

    const deploy = {
      version: 1,
      mode: InscriptionModeInstant,
      supply: '1000000000',
      unit: '1000000',
      symbol: 'MAO',
      name: 'Mixin Advanced Ordinals',
      icon: 'image/webp;base64,IVVB===',
    } as const;
    expect(decodeInscriptionOperationExtra(buildInscriptionOperationExtra(deploy).toString('hex'))).toEqual(deploy);

    const distribute = { distribute: 'distribute', sequence: 0 } as const;
    expect(decodeInscriptionOperationExtra(buildInscriptionOperationExtra(distribute))).toEqual(distribute);
    expect(buildInscriptionOperationExtra(distribute).toString()).toBe(JSON.stringify({ distribute: 'distribute', sequence: 0 }));

    const occupy = { operation: 'occupy', sequence: 3 } as const;
    expect(decodeInscriptionOperationExtra(buildInscriptionOperationExtra(occupy))).toEqual(occupy);
  });

  const deployWithTreasury = {
    version: 1,
    mode: InscriptionModeDone,
    supply: '100',
    unit: '1',
    symbol: 'TEST',
    name: 'Test',
    icon: 'image/png;base64,AA==',
    checksum: 'AA==',
    treasury: { ratio: '0.1', recipient: 'MIX...' },
  } as const;

  it('preserves deploy options and the maximum safe sequence', () => {
    const occupy = { operation: 'occupy', sequence: Number.MAX_SAFE_INTEGER } as const;
    expect(decodeInscriptionOperationExtra(buildInscriptionOperationExtra(deployWithTreasury))).toEqual(deployWithTreasury);
    expect(decodeInscriptionOperationExtra(buildInscriptionOperationExtra(occupy))).toEqual(occupy);
  });

  it.each([
    { version: 1, mode: 1 },
    { ...deployWithTreasury, unit: 1 },
    { ...deployWithTreasury, supply: null },
    { ...deployWithTreasury, name: undefined },
    { ...deployWithTreasury, icon: [] },
    { ...deployWithTreasury, symbol: false },
    { ...deployWithTreasury, checksum: 123 },
    { ...deployWithTreasury, treasury: null },
    { ...deployWithTreasury, treasury: { ratio: 0.1, recipient: 'MIX...' } },
    { ...deployWithTreasury, treasury: { ratio: '0.1' } },
    { operation: 'inscribe', recipient: 'MIX...', content: 123 },
    { operation: 'occupy', sequence: Number.MAX_SAFE_INTEGER + 1 },
    { distribute: 'distribute', sequence: Number.MAX_SAFE_INTEGER + 1 },
    { distribute: 'distribute', sequence: 1.5 },
  ])('rejects malformed inscription fields in %j', operation => {
    expect(() => decodeInscriptionOperationExtra(Buffer.from(JSON.stringify(operation)))).toThrow('unknown inscription operation');
  });

  it('rejects invalid or unknown operation extras', () => {
    expect(() => decodeInscriptionOperationExtra('00ff')).toThrow('invalid inscription operation extra');
    expect(() => decodeInscriptionOperationExtra(Buffer.from('"text"'))).toThrow('invalid inscription operation extra');
    expect(() => decodeInscriptionOperationExtra(Buffer.from('{}'))).toThrow('unknown inscription operation');
    expect(() => decodeInscriptionOperationExtra(Buffer.from(JSON.stringify({ operation: 'inscribe' })))).toThrow('unknown inscription operation');
    expect(() => decodeInscriptionOperationExtra(Buffer.from(JSON.stringify({ operation: 'distribute', sequence: 0 })))).toThrow('unknown inscription operation');
    expect(() => decodeInscriptionOperationExtra(Buffer.from(JSON.stringify({ operation: 'distribute', sequence: 'x' })))).toThrow('unknown inscription operation');
    expect(() => decodeInscriptionOperationExtra(Buffer.from(JSON.stringify({ distribute: 'distribute', sequence: 'x' })))).toThrow('unknown inscription operation');
    expect(() => decodeInscriptionOperationExtra(Buffer.from(JSON.stringify({ distribute: 'distribute', sequence: -1 })))).toThrow('unknown inscription operation');
    expect(() => decodeInscriptionOperationExtra(Buffer.from(JSON.stringify({ operation: 'occupy', sequence: -2 })))).toThrow('unknown inscription operation');
    expect(() => decodeInscriptionOperationExtra('zz')).toThrow('invalid inscription operation extra');
    expect(() => decodeInscriptionOperationExtra(Buffer.from(JSON.stringify({ version: 2, mode: 1 })))).toThrow('unknown inscription operation');
  });
});

describe('inscription aware output selection', () => {
  it('skips inscription outputs by default', () => {
    const inscription = inscriptionOutput(0, 'bb'.repeat(32));
    const normal = inscriptionOutput(1);
    const recipients = [buildSafeTransactionRecipient([userID], 1, '1000')];

    const result = getUnspentOutputsForRecipients([inscription, normal], recipients);

    expect(result.utxos).toEqual([normal]);
    expect(result.change.toString()).toBe('0');
  });

  it('throws when only inscription outputs can cover the recipients', () => {
    const inscription = inscriptionOutput(0, 'bb'.repeat(32));
    const recipients = [buildSafeTransactionRecipient([userID], 1, '1000')];

    expect(() => getUnspentOutputsForRecipients([inscription], recipients)).toThrow('insufficient total input outputs');
  });

  it('includes inscription outputs when explicitly requested', () => {
    const inscription = inscriptionOutput(0, 'bb'.repeat(32));
    const recipients = [buildSafeTransactionRecipient([userID], 1, '1000')];

    const result = getUnspentOutputsForRecipients([inscription], recipients, { includeInscriptions: true });

    expect(result.utxos).toEqual([inscription]);
  });
});

describe('getInscriptionOutput', () => {
  it('paginates outputs until the inscription is found', async () => {
    const target = inscriptionOutput(0, 'dd'.repeat(32));
    const pages = [[inscriptionOutput(3), inscriptionOutput(2), inscriptionOutput(1)], [target]];
    const safeOutputs = vi.fn(async () => pages.shift() ?? []);

    const found = await getInscriptionOutput({ safeOutputs } as unknown as InscriptionUtxoClient, 'DD'.repeat(32), { limit: 3 });

    expect(found).toEqual(target);
    expect(safeOutputs).toHaveBeenCalledTimes(2);
    expect(safeOutputs).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 1, state: 'unspent' }));
  });

  it('rejects malformed hashes before requesting outputs', async () => {
    const safeOutputs = vi.fn();
    await expect(getInscriptionOutput({ safeOutputs } as unknown as InscriptionUtxoClient, 'not-a-hash')).rejects.toThrow('invalid hash');
    expect(safeOutputs).not.toHaveBeenCalled();
  });

  it('throws when the inscription is nowhere unspent', async () => {
    const safeOutputs = vi.fn(async () => [inscriptionOutput(0)]);

    await expect(getInscriptionOutput({ safeOutputs } as unknown as InscriptionUtxoClient, 'dd'.repeat(32))).rejects.toThrow('unspent inscription output not found');
  });

  it('rejects invalid limits and breaks out of stagnant pagination', async () => {
    const safeOutputs = vi.fn(async () => [inscriptionOutput(5), inscriptionOutput(5)]);

    await expect(getInscriptionOutput({ safeOutputs } as unknown as InscriptionUtxoClient, 'dd'.repeat(32), { limit: 0 })).rejects.toThrow('invalid limit');
    await expect(getInscriptionOutput({ safeOutputs } as unknown as InscriptionUtxoClient, 'dd'.repeat(32), { limit: 501 })).rejects.toThrow('invalid limit');
    await expect(getInscriptionOutput({ safeOutputs } as unknown as InscriptionUtxoClient, 'dd'.repeat(32), { limit: 2 })).rejects.toThrow('unspent inscription output not found');
    expect(safeOutputs).toHaveBeenCalledTimes(2);
  });
});

describe('transferInscription', () => {
  const request_id = '00000000-0000-4000-8000-000000000001';
  const ghost = {
    mask: publicFromPrivate(newKeyFromSeed(Buffer.alloc(64, 4))).toString('hex'),
    keys: [publicFromPrivate(newKeyFromSeed(Buffer.alloc(64, 5))).toString('hex')],
  };

  const transferClient = (utxo: SafeUtxoOutput) => {
    const sendTransactions = vi.fn<InscriptionUtxoClient['sendTransactions']>(async params =>
      params.map(p => ({ request_id: p.request_id, raw_transaction: p.raw }) as SequencerTransactionRequest),
    );
    const verifyTransaction = vi.fn<InscriptionUtxoClient['verifyTransaction']>(async params =>
      params.map(p => ({ request_id: p.request_id, state: 'unspent', views: [viewKey] }) as SequencerTransactionRequest),
    );
    return {
      client: {
        safeOutputs: vi.fn(async () => [utxo]),
        ghostKey: vi.fn(async () => [ghost]),
        verifyTransaction,
        sendTransactions,
      },
      sendTransactions,
    };
  };

  it('rejects unreachable XIN thresholds before looking up or signing an inscription', async () => {
    const inscriptionHash = 'dd'.repeat(32);
    const { client } = transferClient(inscriptionOutput(7, inscriptionHash));
    const receivers = [getMainnetAddressFromSeed(Buffer.alloc(64, 1))];
    await expect(transferInscription(client, { inscriptionHash, receivers, threshold: 2, spendPrivateKey })).rejects.toThrow('invalid threshold');
    expect(client.safeOutputs).not.toHaveBeenCalled();
    expect(client.ghostKey).not.toHaveBeenCalled();
    expect(client.sendTransactions).not.toHaveBeenCalled();
  });

  it('matches a supplied inscription output case-insensitively and validates both hashes', async () => {
    const utxo = inscriptionOutput(7, 'DD'.repeat(32));
    const { client } = transferClient(utxo);
    const params = { utxo, inscriptionHash: 'dd'.repeat(32), receivers: [userID], threshold: 1, spendPrivateKey, request_id };
    await expect(transferInscription(client, params)).resolves.toHaveLength(1);
    await expect(transferInscription(client, { ...params, inscriptionHash: '' })).rejects.toThrow('invalid hash');
    await expect(transferInscription(client, { ...params, utxo: inscriptionOutput(7, 'bad') })).rejects.toThrow('invalid hash');
    expect(client.safeOutputs).not.toHaveBeenCalled();
    expect(client.ghostKey).toHaveBeenCalledOnce();
    expect(utxo.inscription_hash).toBe('DD'.repeat(32));
  });

  it('spends the whole inscription output to the recipient', async () => {
    const utxo = inscriptionOutput(7, 'dd'.repeat(32));
    const { client, sendTransactions } = transferClient(utxo);

    const results = await transferInscription(client, {
      inscriptionHash: 'DD'.repeat(32),
      receivers: [userID],
      threshold: 1,
      spendPrivateKey,
      memo: 'enjoy',
      request_id,
    });

    expect(results[0].request_id).toBe(request_id);
    expect(client.safeOutputs).toHaveBeenCalledWith({ members: undefined, threshold: undefined, state: 'unspent', offset: undefined, limit: 500 });

    const raw = sendTransactions.mock.calls[0][0][0].raw;
    expect(results[0].raw_transaction).toBe(raw);
    const tx = decodeSafeTransaction(raw);
    expect(tx.inputs).toEqual([{ hash: utxo.transaction_hash, index: utxo.output_index }]);
    expect(tx.outputs).toHaveLength(1);
    expect(tx.outputs[0].amount).toBe('1000');
    expect(tx.outputs[0].keys).toEqual(ghost.keys);
    expect(Buffer.from(tx.extra).toString()).toBe('enjoy');
    expect(tx.signatureMap?.[0]?.[0]).toHaveLength(128);
  });

  it.each([
    [[], 'invalid verification response'],
    [[null], 'invalid verification response'],
    [[{ state: 'unspent', views: [viewKey] }], 'unexpected verification request ID'],
    [[{ request_id: userID, state: 'unspent', views: [viewKey] }], 'unexpected verification request ID'],
    [[{ request_id, views: [viewKey] }], 'unexpected verification state'],
    [[{ request_id, state: 'spent', views: [viewKey] }], 'unexpected verification state'],
    [[{ request_id, state: 'unspent', views: [] }], 'invalid views'],
    [[{ request_id, state: 'unspent', views: { length: 1, 0: viewKey } }], 'invalid views'],
  ] as const)('does not submit an invalid verification result %j', async (response, message) => {
    const utxo = inscriptionOutput(7, 'dd'.repeat(32));
    const { client } = transferClient(utxo);
    client.verifyTransaction.mockResolvedValueOnce(response as unknown as SequencerTransactionRequest[]);
    await expect(transferInscription(client, { utxo, receivers: [userID], threshold: 1, spendPrivateKey, request_id })).rejects.toThrow(message);
    expect(client.sendTransactions).not.toHaveBeenCalled();
  });

  it.each([
    [[], 'invalid transaction submission response'],
    [[null], 'invalid transaction submission response'],
    [[{}, {}], 'invalid transaction submission response'],
    [[{}], 'unexpected submission request ID'],
    [[{ request_id: userID }], 'unexpected submission request ID'],
    [[{ request_id }], 'different raw transaction'],
    [[{ request_id, raw_transaction: 'abcd' }], 'different raw transaction'],
  ] as const)('rejects an invalid submission result %j', async (response, message) => {
    const utxo = inscriptionOutput(7, 'dd'.repeat(32));
    const { client } = transferClient(utxo);
    client.sendTransactions.mockResolvedValueOnce(response as unknown as SequencerTransactionRequest[]);
    await expect(transferInscription(client, { utxo, receivers: [userID], threshold: 1, spendPrivateKey, request_id })).rejects.toThrow(message);
    expect(client.sendTransactions).toHaveBeenCalledOnce();
  });

  it('rejects outputs without inscription or with mismatched hash', async () => {
    const plain = inscriptionOutput(0);
    await expect(transferInscription(transferClient(plain).client, { utxo: plain, receivers: [userID], threshold: 1, spendPrivateKey })).rejects.toThrow(
      'does not carry an inscription',
    );

    const inscribed = inscriptionOutput(0, 'dd'.repeat(32));
    await expect(
      transferInscription(transferClient(inscribed).client, {
        utxo: inscribed,
        inscriptionHash: 'ee'.repeat(32),
        receivers: [userID],
        threshold: 1,
        spendPrivateKey,
      }),
    ).rejects.toThrow('inscription hash mismatch');
  });

  it('requires either utxo or inscriptionHash', async () => {
    await expect(transferInscription({} as InscriptionUtxoClient, { receivers: [userID], threshold: 1, spendPrivateKey })).rejects.toThrow(
      'either utxo or inscriptionHash is required',
    );
  });
});

describe('client.safe.transferInscription', () => {
  it('rejects when no spend private key is available', async () => {
    const axiosInstance = { get: vi.fn(), post: vi.fn() } as never;
    const client = SafeKeystoreClient(axiosInstance, { app_id: 'app', session_id: 'session', server_public_key: 'server', session_private_key: 'private' });

    await expect(client.transferInscription({ inscriptionHash: 'dd'.repeat(32), receivers: [userID], threshold: 1 })).rejects.toThrow('spend private key is required');
  });
});
