import { ed25519 } from '@noble/curves/ed25519.js';
import { numberToBytesLE } from '@noble/curves/utils.js';
import { describe, expect, it, vi } from 'vitest';
import type { SafeTransactionRecipient, SafeUtxoOutput } from '../../src/client/types';
import { getMainnetAddressFromSeed } from '../../src/client/utils/address';
import { base64RawURLDecode } from '../../src/client/utils/base64';
import { edwards25519 as ed, getKeyPair, newKeyFromSeed, publicFromPrivate } from '../../src/client/utils/ed25519';
import { TIPBodyForSequencerRegister } from '../../src/client/utils/tip';
import { blake3Hash, newHash, sha512Hash } from '../../src/client/utils/uniq';
import {
  buildMixinOneSafePaymentUri,
  buildSafeTransaction,
  buildSafeTransactionRecipient,
  decodeSafeTransaction,
  encodeSafeTransaction,
  estimateStorageCost,
  ExtraSizeStorageCapacity,
  ExtraSizeStorageStep,
  getRecipientForStorage,
  getUnspentOutputsForRecipients,
  InputIndexLimit,
  OutputTypeScript,
  OutputTypeWithdrawalSubmit,
  ReferencesCountLimit,
  signSafeRegistration,
  signSafeTransaction,
  SliceCountLimit,
} from '../../src/client/utils/safe';

const userID = '67a87828-18f5-46a1-b6cc-c72a97a77c43';
const xinAsset = 'a99c2e0e2b1da4d648755ef19bd95139acbbe6564cfb06dec7cd34931ca72cdc';
const testPublicKey = (seedByte: number) => publicFromPrivate(newKeyFromSeed(Buffer.alloc(64, seedByte))).toString('hex');
const validMask = testPublicKey(1);
const validKey1 = testPublicKey(2);
const validKey2 = testPublicKey(3);
const validGhost = { mask: validMask, keys: [validKey1] };

const output = (state: SafeUtxoOutput['state'], amount: string, output_index: number) =>
  ({
    state,
    kernel_asset_id: 'aa'.repeat(32),
    amount,
    output_index,
    transaction_hash: `${output_index}`.padStart(64, '0'),
  }) as SafeUtxoOutput;

describe('safe transaction utilities', () => {
  it('selects only unspent outputs and returns exact change', () => {
    const spent = output('spent', '100', 0);
    const first = output('unspent', '0.4', 1);
    const signed = output('signed', '100', 2);
    const second = output('unspent', '0.7', 3);
    const recipients: SafeTransactionRecipient[] = [buildSafeTransactionRecipient([userID], 1, '1')];

    const result = getUnspentOutputsForRecipients([spent, first, signed, second], recipients);

    expect(result.utxos).toEqual([first, second]);
    expect(result.change.toString()).toBe('0.1');
  });

  it('throws when unspent outputs cannot cover the recipients', () => {
    const recipients: SafeTransactionRecipient[] = [buildSafeTransactionRecipient([userID], 1, '1')];

    expect(() => getUnspentOutputsForRecipients([output('spent', '10', 0), output('unspent', '0.9', 1)], recipients)).toThrow('insufficient total input outputs');
  });

  it('truncates each payment before selecting inputs and calculating change', () => {
    const first = output('unspent', '0.300000001', 0);
    const recipient = buildSafeTransactionRecipient([userID], 1, '0.100000009');
    const withdrawal = { destination: 'address', amount: '0.200000009' };
    const { utxos, change } = getUnspentOutputsForRecipients([first, output('unspent', '1', 1)], [withdrawal, recipient]);

    expect(utxos).toEqual([first]);
    expect(change.isZero()).toBe(true);
    const tx = buildSafeTransaction(utxos, [withdrawal, recipient], [undefined, validGhost], Buffer.alloc(0));
    expect(tx.outputs.map(o => o.amount)).toEqual(['0.2', '0.1']);
  });

  it('returns one base unit of change even above Number.MAX_SAFE_INTEGER base units', () => {
    const input = output('unspent', '90071992.54740993', 0);
    const recipient = buildSafeTransactionRecipient([userID], 1, '90071992.547409929');
    expect(getUnspentOutputsForRecipients([input], [recipient]).change.toFixed()).toBe('0.00000001');
  });

  it('rejects invalid inputs and payments smaller than one base unit', () => {
    const recipient = { destination: 'address', amount: '0.000000009' };
    const input = output('unspent', '1', 0);
    expect(() => getUnspentOutputsForRecipients([input], [recipient])).toThrow('invalid transaction amount');
    expect(() => getUnspentOutputsForRecipients([output('unspent', '0', 0)], [{ ...recipient, amount: '1' }])).toThrow('invalid transaction amount');
    expect(() => buildSafeTransaction([input], [recipient], [], Buffer.alloc(0))).toThrow('invalid transaction amount');
    expect(() => buildSafeTransaction([input], [{ ...recipient, amount: 'wrong' }], [], Buffer.alloc(0))).toThrow('invalid integer');
  });

  it('rejects mixed or empty recipient member formats', () => {
    expect(() => buildSafeTransactionRecipient([], 1, '1')).toThrow('empty members');
    expect(() => buildSafeTransactionRecipient([userID, 'XIN-not-an-address'], 1, '1')).toThrow('empty members');
    expect(() => buildSafeTransactionRecipient(['XIN-not-an-address'], 1, '1')).toThrow('empty members');
    expect(() => buildSafeTransactionRecipient([userID], 0, '1')).toThrow('invalid threshold');
  });

  it('builds script and withdrawal outputs', () => {
    const utxo = output('unspent', '1.5', 1);
    const normal = buildSafeTransactionRecipient([userID], 1, '1');
    const withdrawal: SafeTransactionRecipient = { destination: 'external-address', tag: 'memo', amount: '0.5' };

    const transaction = buildSafeTransaction([utxo], [withdrawal, normal], [undefined, validGhost], Buffer.from('memo'), ['dd'.repeat(32)]);

    expect(transaction.inputs).toEqual([{ hash: utxo.transaction_hash, index: 1 }]);
    expect(transaction.outputs).toEqual([
      {
        type: OutputTypeWithdrawalSubmit,
        amount: '0.5',
        withdrawal: { address: 'external-address', tag: 'memo' },
        keys: [],
      },
      {
        type: OutputTypeScript,
        amount: '1',
        keys: [validKey1],
        mask: validMask,
        script: 'fffe01',
      },
    ]);
    expect(transaction.references).toEqual(['dd'.repeat(32)]);
  });

  it('accepts ghost masks and keys when the browser Buffer polyfill only compares Buffers', () => {
    const recipient = buildSafeTransactionRecipient([userID], 1, '1');
    const equals = vi.spyOn(Buffer.prototype, 'equals').mockImplementation(function (this: Buffer, other) {
      if (!Buffer.isBuffer(other)) throw new TypeError('Argument must be a Buffer');
      return Buffer.compare(this, other) === 0;
    });
    try {
      const tx = buildSafeTransaction([output('unspent', '1', 0)], [recipient], [validGhost], Buffer.alloc(0));
      expect(tx.outputs[0]).toMatchObject(validGhost);
    } finally {
      equals.mockRestore();
    }
  });

  it('rejects mixed withdrawal and Mixin destinations before selecting or building', () => {
    const inputs = [output('unspent', '1', 0)];
    // @ts-expect-error A recipient cannot be both a withdrawal and a Mixin transfer.
    const recipient: SafeTransactionRecipient = { ...buildSafeTransactionRecipient([userID], 1, '1'), destination: 'address' };
    expect(() => getUnspentOutputsForRecipients(inputs, [recipient])).toThrow('cannot specify both destination and mixAddress');
    expect(() => buildSafeTransaction(inputs, [recipient], [validGhost], Buffer.alloc(0))).toThrow('cannot specify both destination and mixAddress');
  });

  it('preserves the encoded transaction when the caller reuses the extra buffer', () => {
    const extra = Buffer.from('memo');
    const recipient = buildSafeTransactionRecipient([userID], 1, '1');
    const tx = buildSafeTransaction([output('unspent', '1', 0)], [recipient], [validGhost], extra);
    const raw = encodeSafeTransaction(tx);
    extra.fill(0);
    expect(encodeSafeTransaction(tx)).toBe(raw);
  });

  it('rejects misplaced or multiple withdrawals without reordering recipients', () => {
    const input = output('unspent', '2', 0);
    const normal = buildSafeTransactionRecipient([userID], 1, '1');
    const withdrawal = { destination: 'address', amount: '1' };
    const recipients = [normal, withdrawal];
    expect(() => buildSafeTransaction([input], recipients, [validGhost, undefined], Buffer.alloc(0))).toThrow('only the first output');
    expect(recipients).toEqual([normal, withdrawal]);
    expect(() => buildSafeTransaction([input], [withdrawal, withdrawal], [], Buffer.alloc(0))).toThrow('only the first output');
  });

  it('identifies duplicate inputs by normalized transaction hash and output index', () => {
    const first = { ...output('unspent', '1', 0), transaction_hash: 'ab'.repeat(32), output_id: 'first' };
    const second = { ...first, transaction_hash: first.transaction_hash.toUpperCase(), output_id: 'second' };
    const build = (other: SafeUtxoOutput) => buildSafeTransaction([first, other], [{ destination: 'address', amount: '2' }], [], Buffer.alloc(0));
    expect(() => build(second)).toThrow('duplicate input');
    expect(build({ ...second, output_index: 1 }).inputs).toHaveLength(2);
  });

  it('rejects an imbalance of one base unit even above Number.MAX_SAFE_INTEGER', () => {
    const input = output('unspent', '90071992.54740993', 0);
    for (const amount of ['90071992.54740992', '90071992.54740994']) {
      expect(() => buildSafeTransaction([input], [{ destination: 'address', amount }], [], Buffer.alloc(0))).toThrow('amounts do not match');
    }
    expect(() => buildSafeTransaction([output('unspent', '0', 0)], [{ destination: 'address', amount: '1' }], [], Buffer.alloc(0))).toThrow('invalid transaction amount');
  });

  it('rejects duplicate ghost keys within and across outputs regardless of case', () => {
    const input = output('unspent', '2', 0);
    const single = buildSafeTransactionRecipient([userID], 1, '1');
    const multi = buildSafeTransactionRecipient([userID, '965e5c6e-434c-3fa9-b780-c50f43cd955c'], 2, '2');
    const duplicate = validKey1.toUpperCase();
    expect(() => buildSafeTransaction([input], [multi], [{ mask: validMask, keys: [validKey1, duplicate] }], Buffer.alloc(0))).toThrow('duplicate ghost key');
    expect(() => buildSafeTransaction([input], [single, single], [validGhost, { mask: validMask, keys: [duplicate] }], Buffer.alloc(0))).toThrow('duplicate ghost key');
  });

  it('enforces threshold bounds for UUID and mainnet recipients while supporting 64-of-1 storage outputs', () => {
    const utxo = output('unspent', '1', 1);
    const address = getMainnetAddressFromSeed(Buffer.alloc(64, 1));

    const other = getMainnetAddressFromSeed(Buffer.alloc(64, 2));
    for (const threshold of [-1, 0, 1.5, 2, 63, NaN, Infinity, 65, 255]) {
      expect(() => buildSafeTransactionRecipient([address], threshold, '1')).toThrow('invalid threshold');
    }
    const storageStyleRecipient = buildSafeTransactionRecipient([address], 64, '1');
    const xinInput = { ...utxo, kernel_asset_id: xinAsset };
    expect(() => buildSafeTransactionRecipient([other], 64, '1')).toThrow('invalid threshold');
    expect(() => buildSafeTransactionRecipient([address, other], 64, '1')).toThrow('invalid threshold');
    expect(() => buildSafeTransactionRecipient([address, other], 2, '1')).not.toThrow();
    expect(() => buildSafeTransaction([utxo], [storageStyleRecipient], [validGhost], Buffer.alloc(0))).toThrow('storage requires XIN');
    for (const [member, threshold] of [
      [address, 2],
      [other, 64],
    ] as const) {
      const recipient = { amount: '1', mixAddress: { version: 2, threshold, uuidMembers: [], xinMembers: [member] } };
      expect(() => buildSafeTransaction([xinInput], [recipient], [validGhost], Buffer.alloc(0))).toThrow('invalid threshold');
    }
    const transaction = buildSafeTransaction([xinInput], [storageStyleRecipient], [validGhost], Buffer.alloc(0));
    expect(transaction.outputs).toEqual([
      {
        type: OutputTypeScript,
        amount: '1',
        keys: validGhost.keys,
        mask: validGhost.mask,
        script: 'fffe40',
      },
    ]);

    // UUID recipients must satisfy 1 <= threshold <= min(members.length, 64).
    for (const threshold of [-1, 0, 1.5, NaN, 2, 65]) {
      expect(() => buildSafeTransactionRecipient([userID], threshold, '1')).toThrow('invalid threshold');
    }
    const over64UUIDs = Array.from({ length: 65 }, () => userID);
    const over64Xins = Array.from({ length: 65 }, () => address);
    expect(() => buildSafeTransactionRecipient(over64UUIDs, 1, '1')).toThrow('too many members');
    expect(() => buildSafeTransactionRecipient(over64Xins, 1, '1')).toThrow('too many members');

    // buildSafeTransaction also validates hand-constructed MixAddress thresholds and member counts.
    expect(() =>
      buildSafeTransaction([utxo], [{ amount: '1', mixAddress: { version: 2, threshold: 1, uuidMembers: over64UUIDs, xinMembers: [] } }], [validGhost], Buffer.alloc(0)),
    ).toThrow('too many members');
    expect(() =>
      buildSafeTransaction([utxo], [{ amount: '1', mixAddress: { version: 2, threshold: 0, uuidMembers: [], xinMembers: [address] } }], [validGhost], Buffer.alloc(0)),
    ).toThrow('invalid threshold');
    expect(() =>
      buildSafeTransaction([utxo], [{ amount: '1', mixAddress: { version: 2, threshold: 65, uuidMembers: [], xinMembers: [address] } }], [validGhost], Buffer.alloc(0)),
    ).toThrow('invalid threshold');
    expect(() =>
      buildSafeTransaction([utxo], [{ amount: '1', mixAddress: { version: 2, threshold: 2, uuidMembers: [userID], xinMembers: [] } }], [validGhost], Buffer.alloc(0)),
    ).toThrow('invalid threshold');
  });

  it('round-trips a full safe transaction through encoding', () => {
    const utxo = output('unspent', '1.00000001', 1);
    const normal = buildSafeTransactionRecipient([userID], 1, '1');
    const withdrawal: SafeTransactionRecipient = { destination: 'external-address', tag: 'memo', amount: '0.00000001' };

    const transaction = buildSafeTransaction([utxo], [withdrawal, normal], [undefined, validGhost], Buffer.from('memo'), ['dd'.repeat(32)]);
    const signatures = [{ 0: '11'.repeat(64) }];
    const raw = encodeSafeTransaction(transaction, signatures);
    const decoded = decodeSafeTransaction(raw);

    expect(decoded.version).toBe(transaction.version);
    expect(decoded.asset).toBe(transaction.asset);
    expect(decoded.inputs).toEqual(transaction.inputs);
    expect(decoded.outputs[0].withdrawal).toEqual({ address: 'external-address', tag: 'memo' });
    expect(decoded.outputs[0].amount).toBe('0.00000001');
    expect(decoded.outputs[1]).toEqual(transaction.outputs[1]);
    expect(decoded.references).toEqual(transaction.references);
    expect(Buffer.from(decoded.extra).toString()).toBe('memo');
    expect(decoded.signatureMap).toEqual(signatures);
    expect(encodeSafeTransaction(decoded, decoded.signatureMap)).toBe(raw);
  });

  it('limits the entire encoded transaction to 4 MiB including signatures', () => {
    const limit = 4 * 1024 * 1024;
    const storage = getRecipientForStorage(Buffer.alloc(limit));
    const input = { ...output('unspent', storage.amount, 1), kernel_asset_id: xinAsset };
    const tx = buildSafeTransaction([input], [storage], [validGhost], Buffer.alloc(0));
    const signatures = [{ 0: '11'.repeat(64) }];
    const overhead = encodeSafeTransaction(tx, signatures).length / 2;
    const atLimit = { ...tx, extra: Buffer.alloc(limit - overhead) };
    const raw = encodeSafeTransaction(atLimit, signatures);

    expect(raw.length / 2).toBe(limit);
    expect(decodeSafeTransaction(raw).signatureMap).toEqual(signatures);
    expect(() => decodeSafeTransaction(`${raw}00`)).toThrow('transaction too large');

    const overLimit = { ...tx, extra: Buffer.alloc(limit - overhead + 1) };
    expect(encodeSafeTransaction(overLimit, []).length / 2).toBeLessThan(limit);
    expect(() => encodeSafeTransaction(overLimit, signatures)).toThrow('transaction too large');
  });

  // Go TestBuildRawTransactionExtraLimit with input hash 00…01, index 1, trace "trace" and spend key 01 × 32.
  it.each([
    {
      name: 'ordinary',
      asset: 'fe6b7788944d328778f98e3e81588215b5a07de4f9a4a7de4db4535b404e65db',
      recipient: { destination: 'destination', amount: '1' },
      ghost: undefined,
      limit: 256,
      hash: 'f6322bae32b010fdd1ec4f0e03fbc891d20af292c9bd21ff31fff41ea573de2b',
    },
    {
      name: 'storage',
      asset: xinAsset,
      recipient: getRecipientForStorage(Buffer.alloc(1)),
      ghost: {
        mask: '111cc6acd53dc260d10f610c873b1280afb4b4975cf4fff671e33493ba064290',
        keys: ['3066c165add91764d717a701e169611488b2e01b58372383c487a0df740f8cb3'],
      },
      limit: 1024,
      hash: '539e673d3836e23cd5060f59fa91f7dff55bc5d943b411c1db6b012a4bd32cfa',
    },
  ])('matches the Go $name transaction hash at the extra limit and rejects one more byte', ({ asset, recipient, ghost, limit, hash }) => {
    const input = { ...output('unspent', recipient.amount, 1), kernel_asset_id: asset };
    const build = (size: number) => buildSafeTransaction([input], [recipient], [ghost], Buffer.alloc(size, 1));
    const raw = encodeSafeTransaction(build(limit));
    expect(blake3Hash(Buffer.from(raw, 'hex')).toString('hex')).toBe(hash);
    expect(() => build(limit + 1)).toThrow('extra data is too long');
  });

  it('uses only kernel_asset_id and normalizes the hash without changing the inputs', () => {
    const first = { ...output('unspent', '1', 0), kernel_asset_id: xinAsset.toUpperCase(), asset: 'bb'.repeat(32) };
    const second = { ...output('unspent', '1', 1), kernel_asset_id: xinAsset };
    const tx = buildSafeTransaction([first, second], [{ destination: 'address', amount: '2' }], [], Buffer.alloc(0));

    expect(tx.asset).toBe(xinAsset);
    expect(first.kernel_asset_id).toBe(xinAsset.toUpperCase());
  });

  it('rejects missing, malformed or inconsistent kernel_asset_id values', () => {
    const input = output('unspent', '1', 0);
    const build = (...inputs: SafeUtxoOutput[]) => buildSafeTransaction(inputs, [{ destination: 'address', amount: '1' }], [], Buffer.alloc(0));
    const legacy = { ...input, kernel_asset_id: '', asset: xinAsset };

    expect(() => build(legacy)).toThrow('missing kernel_asset_id');
    expect(() => build({ ...input, kernel_asset_id: userID })).toThrow('invalid hash');
    expect(() => build(input, { ...output('unspent', '1', 1), kernel_asset_id: xinAsset })).toThrow('inconsistent asset');
  });

  it('validates transaction inputs, references, recipients, ghosts, and extra size', () => {
    const first = output('unspent', '1', 1);
    const recipient = buildSafeTransactionRecipient([userID], 1, '1');

    expect(() => buildSafeTransaction([], [recipient], [], Buffer.alloc(0))).toThrow('empty inputs');
    expect(() => buildSafeTransaction([first], [], [], Buffer.alloc(0))).toThrow('empty recipients');
    expect(() => buildSafeTransaction([{ ...first, transaction_hash: 'bad' }], [recipient], [validGhost], Buffer.alloc(0))).toThrow('invalid hash');
    expect(() => buildSafeTransaction([{ ...first, output_index: InputIndexLimit + 1 }], [recipient], [validGhost], Buffer.alloc(0))).toThrow('invalid input index');
    expect(() => buildSafeTransaction([{ ...first, output_index: -1 }], [recipient], [validGhost], Buffer.alloc(0))).toThrow('invalid input index');
    expect(() => buildSafeTransaction([first], [recipient], [validGhost], Buffer.alloc(0), ['bad'])).toThrow('invalid hash');
    expect(() => buildSafeTransaction([first], [recipient], [validGhost], Buffer.alloc(0), Array(ReferencesCountLimit + 1).fill('dd'.repeat(32)))).toThrow('too many references');
    expect(() => buildSafeTransaction([first], [{ destination: '', amount: '1' }], [], Buffer.alloc(0))).toThrow('invalid withdrawal destination');
    expect(() => buildSafeTransaction([first], [recipient], [], Buffer.alloc(0))).toThrow('invalid ghost key');
    expect(() => buildSafeTransaction([first], [recipient], [{ mask: validMask, keys: [] }], Buffer.alloc(0))).toThrow('invalid ghost key');
    expect(() => buildSafeTransaction([first], [recipient], [{ mask: validMask, keys: [validKey1, validKey2] }], Buffer.alloc(0))).toThrow('invalid ghost key');
    expect(() => buildSafeTransaction([first], [recipient], [{ mask: '', keys: [validKey1] }], Buffer.alloc(0))).toThrow('invalid hash');
    expect(() => buildSafeTransaction([first], [recipient], [{ mask: 'ff'.repeat(32), keys: [validKey1] }], Buffer.alloc(0))).toThrow('invalid ghost mask');
    expect(() => buildSafeTransaction([first], [recipient], [{ mask: validMask, keys: ['ff'.repeat(32)] }], Buffer.alloc(0))).toThrow('invalid ghost key at index 0');
    expect(() => buildSafeTransaction([first], [getRecipientForStorage(Buffer.alloc(1))], [], Buffer.alloc(ExtraSizeStorageCapacity + 1))).toThrow('extra data is too long');
  });

  it('matches Go storage estimates at step and capacity boundaries', () => {
    for (const size of [0, 255, 256, 512, 1023]) {
      expect(estimateStorageCost(Buffer.alloc(size)).toString()).toBe('0.0001');
    }
    expect(estimateStorageCost(Buffer.alloc(1024)).toString()).toBe('0.0002');
    expect(estimateStorageCost(Buffer.alloc(1025)).toString()).toBe('0.0002');
    expect(estimateStorageCost(Buffer.alloc(ExtraSizeStorageCapacity)).toString()).toBe('0.4097');
    expect(() => estimateStorageCost(Buffer.alloc(ExtraSizeStorageCapacity + 1))).toThrow('extra data is too long');
  });

  it('counts only the largest single-key XIN storage output towards the extra limit', () => {
    const input = { ...output('unspent', '1', 0), kernel_asset_id: xinAsset };
    const normal = buildSafeTransactionRecipient([userID], 1, '0.9997');
    const storage = getRecipientForStorage(Buffer.alloc(1));
    const recipients = [normal, storage, { ...storage, amount: '0.0002' }];
    const ghosts = [validGhost, { mask: validMask, keys: [validKey2] }, { mask: validMask, keys: [testPublicKey(4)] }];
    const extra = Buffer.alloc(2 * ExtraSizeStorageStep);

    expect(buildSafeTransaction([input], recipients, ghosts, extra).extra).toEqual(extra);
    expect(() => buildSafeTransaction([input], recipients, ghosts, Buffer.alloc(extra.length + 1))).toThrow('extra data is too long');
    expect(() => buildSafeTransaction([output('unspent', '1', 0)], recipients, ghosts, extra)).toThrow('storage requires XIN');
    const secondAddr = getMainnetAddressFromSeed(Buffer.alloc(64, 2));
    const multiRecipient = buildSafeTransactionRecipient([getMainnetAddressFromSeed(Buffer.alloc(64, 1)), secondAddr], 2, '0.0002');
    const multiKey = { mask: validMask, keys: [testPublicKey(4), testPublicKey(5)] };
    expect(() => buildSafeTransaction([input], [normal, storage, multiRecipient], [ghosts[0], ghosts[1], multiKey], extra)).toThrow('extra data is too long');
    const oversized = { ...storage, amount: '750000.00000001' };
    expect(() => buildSafeTransaction([{ ...input, amount: oversized.amount }], [oversized], [validGhost], extra)).toThrow('extra data is too long');
  });

  it('supports 32-byte seed, 64-byte expanded key, and canonical spend key in signSafeRegistration', () => {
    const keyPair = getKeyPair();
    const tipSeedHex = keyPair.seed.toString('hex');
    const regFromSeed = signSafeRegistration(userID, tipSeedHex, keyPair.seed);
    const regFromExpanded = signSafeRegistration(userID, keyPair.privateKey.toString('hex'), keyPair.privateKey);

    expect(regFromExpanded).toEqual(regFromSeed);
    expect(regFromSeed.public_key).toBe(keyPair.publicKey.toString('hex'));
    expect(ed25519.verify(base64RawURLDecode(regFromSeed.signature), newHash(Buffer.from(userID)), keyPair.publicKey)).toBe(true);
    expect(ed25519.verify(Buffer.from(regFromSeed.pin_base64, 'hex'), TIPBodyForSequencerRegister(userID, regFromSeed.public_key), keyPair.publicKey)).toBe(true);

    const digest = sha512Hash(keyPair.seed);
    const canonical = Buffer.from(numberToBytesLE(ed.setBytesWithClamping(digest.subarray(0, 32)), 32)).toString('hex');
    const regCanonical = signSafeRegistration(userID, canonical, keyPair.privateKey, true);
    expect(ed25519.verify(Buffer.from(regCanonical.pin_base64, 'hex'), TIPBodyForSequencerRegister(userID, regCanonical.public_key), keyPair.publicKey)).toBe(true);

    expect(() => signSafeRegistration(userID, tipSeedHex, Buffer.alloc(16))).toThrow('invalid private key length');
  });

  it('signs safe transactions with seed, 64-byte expanded key, and canonical spend key', () => {
    const utxo = output('unspent', '1', 0);
    const recipient = buildSafeTransactionRecipient([userID], 1, '1');
    const tx = buildSafeTransaction([utxo], [recipient], [validGhost], Buffer.from('sign-test'));
    const view = '0164ba23d5aa1953132bc0bf5d12d0af7e66de2ba8773701ef135e015f24bb0b';
    const seed = Buffer.alloc(32, 7);
    const pub = Buffer.from(ed25519.getPublicKey(seed));
    const expandedHex = Buffer.concat([seed, pub]).toString('hex');
    const canonicalHex = Buffer.from(numberToBytesLE(ed.setBytesWithClamping(sha512Hash(seed).subarray(0, 32)), 32)).toString('hex');

    const signedSeed = signSafeTransaction(tx, [view], seed.toString('hex'), 0, false);
    const signedExpanded = signSafeTransaction(tx, [view], expandedHex, 0, false);
    const signedCanonical = signSafeTransaction(tx, [view], canonicalHex, 0, true);
    expect(signedExpanded).toBe(signedSeed);
    expect(signedCanonical).toBe(signedSeed);

    expect(() => signSafeTransaction(tx, [], seed.toString('hex'))).toThrow('invalid views length');
    expect(() => signSafeTransaction(tx, ['bad'], seed.toString('hex'))).toThrow('invalid view key');
    expect(() => signSafeTransaction(tx, [view], 'short')).toThrow('invalid spend private key');
    expect(() => signSafeTransaction(tx, [view], 'ff'.repeat(32), 0, true)).toThrow('invalid scalar encoding');
    expect(() => signSafeTransaction(tx, [view], seed.toString('hex'), -1)).toThrow('invalid signer index');
  });

  it('rebuilds every input signature map from the unsigned payload like Go signRawTransaction', () => {
    const inputs = [output('unspent', '0.4', 0), output('unspent', '0.6', 1)];
    const recipient = buildSafeTransactionRecipient([userID], 1, '1');
    const tx = buildSafeTransaction(inputs, [recipient], [validGhost], Buffer.alloc(0));
    const views = ['01'.repeat(32), '02'.repeat(32)];
    const seed = '07'.repeat(32);
    const previousRaw = signSafeTransaction(tx, views, '09'.repeat(32), 1);
    const previous = decodeSafeTransaction(previousRaw);
    const signed = signSafeTransaction(previous, views, seed);
    expect(signed).toBe(signSafeTransaction(tx, views, seed));
    expect(decodeSafeTransaction(signed).signatureMap?.map(Object.keys)).toEqual([['0'], ['0']]);
    expect(signSafeTransaction(decodeSafeTransaction(signed), views, '09'.repeat(32), 1)).toBe(previousRaw);
    expect(encodeSafeTransaction(previous)).toBe(previousRaw);
  });

  it('preserves the aggregate when signing a decoded transaction and rejects mixed input signatures', () => {
    const recipient = buildSafeTransactionRecipient([userID], 1, '1');
    const tx = buildSafeTransaction([output('unspent', '1', 0)], [recipient], [validGhost], Buffer.from('agg'));
    const views = ['01'.repeat(32)];
    const seed = '07'.repeat(32);
    const raw = encodeSafeTransaction({ ...tx, aggregatedSignature: { signature: 'cd'.repeat(64), signers: [0] } });
    const decoded = decodeSafeTransaction(raw);

    expect(signSafeTransaction(decoded, views, seed)).toBe(raw);
    expect(decoded.signatureMap).toEqual([]);
    expect(encodeSafeTransaction(decoded, [])).toBe(encodeSafeTransaction(tx));
    const mixed = { ...decoded, signatureMap: [{ 0: 'ef'.repeat(64) }] };
    expect(() => signSafeTransaction(mixed, views, seed)).toThrow('invalid signatures map');
  });

  it('encodes returnTo and rejects ambiguous or empty payment destinations in buildMixinOneSafePaymentUri', () => {
    const returnTo = 'https://example.com/callback?order=123&status=ok';
    const uri = buildMixinOneSafePaymentUri({ uuid: userID, returnTo, trace: userID });
    expect(new URL(uri).searchParams.get('return_to')).toBe(encodeURIComponent(returnTo));

    const xinMember = getMainnetAddressFromSeed(Buffer.alloc(64, 1));
    expect(() => buildMixinOneSafePaymentUri({ threshold: 1 })).toThrow('fail to get payment destination address');
    expect(() => buildMixinOneSafePaymentUri({ xinMembers: [xinMember], uuidMembers: [userID], threshold: 1 })).toThrow('cannot specify both xinMembers and uuidMembers');
  });

  it('deduplicates outputs and enforces recipient, asset, and input-count boundaries in getUnspentOutputsForRecipients', () => {
    const recipient = buildSafeTransactionRecipient([userID], 1, '1');
    expect(() => getUnspentOutputsForRecipients([output('unspent', '1', 0)], [])).toThrow('empty recipients');

    const dup = output('unspent', '0.6', 0);
    expect(() => getUnspentOutputsForRecipients([dup, dup], [recipient])).toThrow('insufficient total input outputs');

    const otherAsset = { ...output('unspent', '0.6', 1), kernel_asset_id: xinAsset };
    expect(() => getUnspentOutputsForRecipients([dup, otherAsset], [recipient])).toThrow('inconsistent asset');

    const many = Array.from({ length: SliceCountLimit + 1 }, (_, i) => output('unspent', '0.001', i));
    expect(() => getUnspentOutputsForRecipients(many, [buildSafeTransactionRecipient([userID], 1, '1')])).toThrow('too many inputs');
  });
});
