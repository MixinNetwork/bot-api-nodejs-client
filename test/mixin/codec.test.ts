import BigNumber from 'bignumber.js';
import { describe, expect, it, vi } from 'vitest';
import type { Input } from '../../src/client/types';
import { parseInteger } from '../../src/client/utils/amount';
import { bytesToInterger, Decoder } from '../../src/client/utils/decoder';
import { bigNumberToBytes, Encoder, integerToBytes, putUvarInt } from '../../src/client/utils/encoder';
import { buildMultiSigsTransaction, encodeScript, getTotalBalanceFromOutputs } from '../../src/client/utils/multisigs';
import { decodeSafeTransaction, encodeSafeTransaction } from '../../src/client/utils/safe';

describe('length-prefixed buffers', () => {
  it.each([0, 1, 255, 256, 65535])('round-trips %i bytes with a big-endian uint16 length', length => {
    const payload = Buffer.alloc(length, 0xab);
    const encoder = new Encoder(undefined);
    encoder.writeBytes(payload);
    expect(encoder.buf.readUInt16BE()).toBe(length);

    const decoder = new Decoder(encoder.buf);
    const bytes = decoder.readBytes();
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(bytes.equals(payload)).toBe(true);
    expect(decoder.buf).toHaveLength(0);
  });

  it.each([0, 1, 128])('round-trips a %i-byte slice with a uint8 length', length => {
    const payload = Buffer.alloc(length, 0xff);
    const encoder = new Encoder(undefined);
    encoder.writeSlice(payload);
    expect(encoder.buf[0]).toBe(length);

    const decoder = new Decoder(encoder.buf);
    expect(decoder.readSlice()).toEqual(payload);
    expect(decoder.buf).toHaveLength(0);
  });

  it('reads adjacent fields without consuming the next prefix', () => {
    const decoder = new Decoder(Buffer.from('00036162630200ff0000', 'hex'));
    expect(decoder.readBytes()).toEqual(Buffer.from('abc'));
    expect(decoder.readSlice()).toEqual(Buffer.from([0, 255]));
    expect(decoder.readBytes()).toEqual(Buffer.alloc(0));
    expect(decoder.buf).toHaveLength(0);
  });

  it('rejects lengths above the wire limits', () => {
    const encoder = new Encoder(undefined);
    expect(() => encoder.writeBytes(Buffer.alloc(65536))).toThrow('invalid integer');
    expect(() => encoder.writeSlice(Buffer.alloc(129))).toThrow('slice too long');
    expect(encoder.buf).toHaveLength(0);
    expect(() => new Decoder(Buffer.alloc(130, 129)).readSlice()).toThrow('slice too long');
  });

  it.each(['00', '0002ff'])('rejects truncated bytes: %s', hex => {
    expect(() => new Decoder(Buffer.from(hex, 'hex')).readBytes()).toThrow('unexpected end of buffer');
  });

  it.each(['', '02ff'])('rejects a truncated slice: %s', hex => {
    expect(() => new Decoder(Buffer.from(hex, 'hex')).readSlice()).toThrow('unexpected end of buffer');
  });
});

describe('transaction codec', () => {
  it('batches writes until the encoded bytes are read and reuses the result', () => {
    const encoder = new Encoder(undefined);
    const concat = vi.spyOn(Buffer, 'concat');
    try {
      for (let i = 0; i < 256; i++) encoder.writeUint16(i);
      encoder.writeUUID('12345678-1234-4567-89ab-123456789abc');
      expect(concat).not.toHaveBeenCalled();
      const result = encoder.buffer();
      expect(encoder.buf).toBe(result);
      expect(encoder.hex()).toBe(result.toString('hex'));
      expect(concat).toHaveBeenCalledOnce();
      expect(result.length).toBe(512 + 16);
      expect(result.subarray(510).toString('hex')).toBe('00ff123456781234456789ab123456789abc');
    } finally {
      concat.mockRestore();
    }
  });

  it('preserves mutable buf access and snapshots inputs and prior outputs on write', () => {
    const prefix = Buffer.from([1]);
    const encoder = new Encoder(prefix);
    expect(encoder.buf).toBe(prefix);
    const input = Buffer.from([2]);
    encoder.write(input);
    prefix[0] = 0;
    input[0] = 0;
    expect(encoder.hex()).toBe('0102');

    const previous = encoder.buf;
    previous[0] = 3;
    encoder.write(Buffer.from([4]));
    previous[0] = 0;
    expect(encoder.hex()).toBe('030204');

    encoder.writeUint16(5);
    encoder.buf = Buffer.from([6]);
    encoder.writeUint16(7);
    expect(encoder.hex()).toBe('060007');
  });

  it('accepts a numeric deposit amount and decodes it as a string', () => {
    const input: Input = {
      hash: '11'.repeat(32),
      index: 7,
      deposit: {
        chain: '22'.repeat(32),
        asset: 'asset-key',
        transaction: 'transaction-hash',
        index: 9n,
        amount: 1.25,
      },
    };
    const encoder = new Encoder(Buffer.alloc(0));

    encoder.encodeInput(input);

    expect(new Decoder(encoder.buffer()).decodeInput()).toEqual({
      ...input,
      deposit: { ...input.deposit, amount: '1.25' },
    });
  });

  it('accepts a numeric mint amount and decodes it as a string', () => {
    const input: Input = {
      hash: '33'.repeat(32),
      index: 3,
      mint: {
        group: 'universal',
        batch: 42n,
        amount: 2.5,
      },
    };
    const encoder = new Encoder(Buffer.alloc(0));

    encoder.encodeInput(input);

    expect(new Decoder(encoder.buffer()).decodeInput()).toEqual({
      ...input,
      mint: { ...input.mint, amount: '2.5' },
    });
  });

  describe.each([
    {
      kind: 'deposit' as const,
      prefix: '11'.repeat(32) + '000700007777' + '22'.repeat(32) + '000961737365742d6b657900107472616e73616374696f6e2d686173680000000000000009',
      suffix: '0000',
    },
    {
      kind: 'mint' as const,
      prefix: '33'.repeat(32) + '00030000000077770009756e6976657273616c000000000000002a',
      suffix: '',
    },
  ])('$kind amount precision', ({ kind, prefix, suffix }) => {
    it.each([
      { amount: '70000000.00000002', baseUnitsHex: '18de76816d8002' },
      { amount: '90071992.54740993', baseUnitsHex: '20000000000001' },
    ])('preserves $amount when decoding and re-encoding', ({ amount, baseUnitsHex }) => {
      // Fixed wire amounts cover base-unit integers below and above Number.MAX_SAFE_INTEGER.
      const raw = Buffer.from(`${prefix}0007${baseUnitsHex}${suffix}`, 'hex');
      const decoder = new Decoder(raw);

      const input = decoder.decodeInput();

      expect(input[kind]?.amount).toBe(amount);
      expect(decoder.buf).toHaveLength(0);

      const encoder = new Encoder(Buffer.alloc(0));
      encoder.encodeInput(input);

      expect(encoder.buffer()).toEqual(raw);
    });
  });

  it('encodes safe integers without signed 32-bit truncation', () => {
    expect(Buffer.from(integerToBytes(2 ** 32)).toString('hex')).toBe('0100000000');
    expect(putUvarInt(2 ** 31)).toEqual([0x80, 0x80, 0x80, 0x80, 0x08]);
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])('rejects an invalid integer value: %s', value => {
    expect(() => integerToBytes(value)).toThrow('invalid integer');
    expect(() => putUvarInt(value)).toThrow('invalid integer');
  });

  it('round-trips script and withdrawal outputs', () => {
    const output = {
      type: 0xa1,
      amount: '1.23456789',
      keys: ['44'.repeat(32)],
      mask: '55'.repeat(32),
      script: 'fffe01',
      withdrawal: { address: 'destination', tag: 'memo' },
    };
    const encoder = new Encoder(Buffer.alloc(0));

    encoder.encodeOutput(output);

    expect(new Decoder(encoder.buffer()).decodeOutput()).toEqual(output);
  });

  it('preserves output amounts above Number.MAX_SAFE_INTEGER base units', () => {
    const output = {
      type: 0,
      amount: '90071992.54740993',
      keys: [],
      mask: '00'.repeat(32),
      script: '',
    };
    const encoder = new Encoder(Buffer.alloc(0));

    encoder.encodeOutput(output);

    expect(new Decoder(encoder.buffer()).decodeOutput().amount).toBe(output.amount);
  });

  it.each([{ amount: '0.00000001' }, { amount: '0.0000001' }])('decodes dust output amounts as plain decimals, not exponential ($amount)', ({ amount }) => {
    const output = {
      type: 0,
      amount,
      keys: [],
      mask: '00'.repeat(32),
      script: '',
    };
    const encoder = new Encoder(Buffer.alloc(0));

    encoder.encodeOutput(output);

    const decoded = new Decoder(encoder.buffer()).decodeOutput();
    expect(decoded.amount).toBe(amount);
    expect(decoded.amount).not.toContain('e');
  });

  it('decodes dust deposit amounts as plain decimals', () => {
    const input: Input = {
      hash: '11'.repeat(32),
      index: 7,
      deposit: {
        chain: '22'.repeat(32),
        asset: 'asset-key',
        transaction: 'transaction-hash',
        index: 9n,
        amount: '0.00000001',
      },
    };
    const encoder = new Encoder(Buffer.alloc(0));

    encoder.encodeInput(input);

    expect(new Decoder(encoder.buffer()).decodeInput().deposit?.amount).toBe('0.00000001');
  });

  it('round-trips non-ASCII mint groups without corrupting batch and amount', () => {
    const input: Input = {
      hash: '33'.repeat(32),
      index: 3,
      mint: {
        group: 'é',
        batch: 42n,
        amount: '2.5',
      },
    };
    const encoder = new Encoder(Buffer.alloc(0));

    encoder.encodeInput(input);

    expect(new Decoder(encoder.buffer()).decodeInput()).toEqual(input);
  });

  it.each([256, 300, -1, 1.5, NaN])('rejects an invalid output type: %s', type => {
    const encoder = new Encoder(Buffer.alloc(0));

    expect(() => encoder.encodeOutput({ type, amount: '1', keys: [] })).toThrow('invalid output type');
  });

  it.each(['zz', '44'.repeat(31), 'abc', `${'44'.repeat(32)}f`, `${'44'.repeat(32)}zz`])('rejects an output with a malformed key: %s', key => {
    const encoder = new Encoder(Buffer.alloc(0));

    // Buffer.from(key, 'hex') silently truncates, which would shift the
    // framing and burn funds to a wrong key.
    expect(() => encoder.encodeOutput({ amount: '1', keys: [key] })).toThrow('invalid output key');
  });

  it.each(['zz', '44'.repeat(31), `${'44'.repeat(32)}f`, `${'44'.repeat(32)}zz`])('rejects an output with a malformed mask: %s', mask => {
    const encoder = new Encoder(Buffer.alloc(0));

    expect(() => encoder.encodeOutput({ amount: '1', keys: [], mask })).toThrow('invalid output mask');
  });

  it.each([undefined, '', 'Ab'.repeat(32)])('accepts uppercase hex and an optional mask: %s', mask => {
    const encoder = new Encoder(Buffer.alloc(0));
    encoder.encodeOutput({ amount: '1', keys: ['Ab'.repeat(32)], mask });
    expect(new Decoder(encoder.buffer()).decodeOutput()).toMatchObject({
      keys: ['ab'.repeat(32)],
      mask: mask ? 'ab'.repeat(32) : '00'.repeat(32),
    });
  });

  it('round-trips sorted signature entries', () => {
    const signatures = { 2: '22'.repeat(64), 0: '11'.repeat(64) };
    const encoder = new Encoder(Buffer.alloc(0));

    encoder.encodeSignature(signatures);

    const decoder = new Decoder(encoder.buffer());
    expect(decoder.decodeSignature()).toEqual(signatures);
    expect(decoder.buf).toHaveLength(0);
  });

  it('rejects integers above the uint16 limit', () => {
    expect(() => new Encoder(undefined).writeInt(0x10000)).toThrow('invalid integer');
  });

  it.each(['writeInt', 'writeUint16', 'writeUint32'] as const)('%s rejects invalid integers instead of truncating them', method => {
    const encoder = new Encoder(Buffer.alloc(0));

    for (const value of [NaN, Infinity, -1, 1.5]) {
      expect(() => encoder[method](value)).toThrow('invalid integer');
    }
    expect(encoder.buffer()).toHaveLength(0);
  });

  it('preserves fixed-width integer boundaries', () => {
    const encoder = new Encoder(Buffer.alloc(0));
    encoder.writeInt(0);
    encoder.writeUint16(0xffff);
    encoder.writeUint32(0xffffffff);

    expect(encoder.hex()).toBe('0000ffffffffffff');
    expect(() => encoder.writeUint16(0x10000)).toThrow('invalid integer');
    expect(() => encoder.writeUint32(0x100000000)).toThrow('invalid integer');
  });

  it.each([-1, 1.5, NaN])('rejects an invalid aggregated signer index: %s', index => {
    const encoder = new Encoder(Buffer.alloc(0));

    expect(() => encoder.encodeAggregatedSignature({ signature: '11'.repeat(64), signers: [index] })).toThrow('invalid signer');
  });

  it.each(['-1', '-0.00000001'])('rejects a negative output amount: %s', amount => {
    const encoder = new Encoder(Buffer.alloc(0));

    expect(() => encoder.encodeOutput({ amount, keys: [] })).toThrow('invalid integer');
  });

  it('rejects fractional big integers without changing valid encodings', () => {
    expect(() => bigNumberToBytes(BigNumber('1.5'))).toThrow('invalid integer');
    expect(bigNumberToBytes(BigNumber(0)).toString('hex')).toBe('');
    const enc = new Encoder(Buffer.alloc(0));
    enc.writeInteger(BigNumber(0));
    expect(enc.hex()).toBe('0000');
    expect(new Decoder(enc.buffer()).readBigInteger().toFixed()).toBe('0');
    expect(bigNumberToBytes(BigNumber('9007199254740993')).toString('hex')).toBe('20000000000001');
  });

  it.each(['NaN', 'Infinity', '-Infinity'])('rejects %s before entering the byte conversion loop', amount => {
    // Make a regression fail immediately instead of hanging the test process.
    const mod = vi.spyOn(BigNumber.prototype, 'mod').mockImplementation(() => {
      throw new Error('non-finite value reached byte conversion');
    });
    const toFixed = vi.spyOn(BigNumber.prototype, 'toFixed').mockImplementation(() => {
      throw new Error('non-finite value reached byte conversion');
    });
    try {
      expect(() => bigNumberToBytes(BigNumber(amount))).toThrow('invalid integer');
      expect(() => new Encoder(Buffer.alloc(0)).encodeOutput({ amount, keys: [] })).toThrow('invalid integer');
      expect(mod).not.toHaveBeenCalled();
      expect(toFixed).not.toHaveBeenCalled();
    } finally {
      mod.mockRestore();
      toFixed.mockRestore();
    }
  });

  it.each([
    '1e10001',
    '1e-10001',
    '0e10001',
    '0e-10001',
    '1e160000',
    '1e1000000',
    '1e2147483647',
    `0.${'0'.repeat(10001)}1`,
    `1${'0'.repeat(160000)}`,
    '1_000e10001',
    `0x${'f'.repeat(10000)}`,
  ])('rejects excessive or non-decimal amount %s before byte conversion across output, deposit, and mint paths', amount => {
    const toFixed = vi.spyOn(BigNumber.prototype, 'toFixed').mockImplementation(() => {
      throw new Error('oversized amount reached byte conversion');
    });
    try {
      expect(() => new Encoder(Buffer.alloc(0)).encodeOutput({ amount, keys: [] })).toThrow('invalid integer');
      expect(() =>
        new Encoder(Buffer.alloc(0)).encodeInput({
          hash: '11'.repeat(32),
          index: 0,
          deposit: { chain: '22'.repeat(32), asset: 'a', transaction: 't', index: 0n, amount },
        }),
      ).toThrow('invalid integer');
      expect(() =>
        new Encoder(Buffer.alloc(0)).encodeInput({
          hash: '33'.repeat(32),
          index: 0,
          mint: { group: 'g', batch: 0n, amount },
        }),
      ).toThrow('invalid integer');
      expect(toFixed).not.toHaveBeenCalled();
    } finally {
      toFixed.mockRestore();
    }
  });

  it('rejects oversized BigNumber values before conversion in bigNumberToBytes and writeInteger', () => {
    const toFixed = vi.spyOn(BigNumber.prototype, 'toFixed').mockImplementation(() => {
      throw new Error('oversized integer reached byte conversion');
    });
    try {
      for (const value of [BigNumber('1e157825'), BigNumber('1e1000000')]) {
        expect(() => bigNumberToBytes(value)).toThrow('maximum encoded size');
        expect(() => new Encoder(Buffer.alloc(0)).writeInteger(value)).toThrow('maximum encoded size');
      }
      expect(toFixed).not.toHaveBeenCalled();
    } finally {
      toFixed.mockRestore();
    }
  });

  it('round-trips scientific notation amounts within the decode exponent limit and enforces the 0xffff-byte maximum', () => {
    const enc = new Encoder(Buffer.alloc(0));
    enc.encodeOutput({ type: 0, amount: '1e10000', keys: [], mask: '00'.repeat(32), script: '' });
    const decoded = new Decoder(enc.buffer()).decodeOutput();
    expect(decoded.amount).toBe(`1${'0'.repeat(10000)}`);

    const maxBytes = Buffer.alloc(0xffff, 0xff);
    const maxBigInt = BigInt(`0x${maxBytes.toString('hex')}`);
    const maxDecimal = maxBigInt.toString(10);
    const maxAmount = `${maxDecimal.slice(0, -8)}.${maxDecimal.slice(-8)}`;

    const maxEnc = new Encoder(Buffer.alloc(0));
    maxEnc.encodeOutput({ type: 0, amount: maxAmount, keys: [], mask: '00'.repeat(32), script: '' });
    expect(new Decoder(maxEnc.buffer()).decodeOutput().amount).toBe(maxAmount);

    const overflowDecimal = (maxBigInt + 1n).toString(10);
    const overflowAmount = `${overflowDecimal.slice(0, -8)}.${overflowDecimal.slice(-8)}`;
    expect(() => new Encoder(Buffer.alloc(0)).encodeOutput({ type: 0, amount: overflowAmount, keys: [] })).toThrow('maximum encoded size');
    expect(() => bigNumberToBytes(BigNumber(overflowDecimal))).toThrow('maximum encoded size');
  });

  it('preserves the full uint64 range and rejects overflow and truncated input', () => {
    const enc = new Encoder(undefined);
    enc.writeUint64(0n);
    enc.writeUint64(0xffffffffffffffffn);
    expect(() => enc.writeUint64(-1n)).toThrow(RangeError);
    expect(() => enc.writeUint64(1n << 64n)).toThrow(RangeError);
    expect(enc.hex()).toBe('0000000000000000ffffffffffffffff');

    const dec = new Decoder(enc.buffer());
    expect(dec.readUInt64()).toBe(0n);
    expect(dec.readUInt64()).toBe(0xffffffffffffffffn);
    expect(() => new Decoder(Buffer.alloc(7)).readUInt64()).toThrow('unexpected end of buffer');
  });

  it('matches Go mixin/common fixed-width integer and amount wire vectors', () => {
    const enc = new Encoder(Buffer.alloc(0));
    enc.writeUint16(12);
    enc.writeUint32(64);
    enc.writeUint64(66667777n);
    enc.writeInt(129);
    expect(enc.hex()).toBe('000c000000400000000003f945010081');

    const dec = new Decoder(enc.buffer());
    expect(dec.readInt()).toBe(12);
    expect(dec.readUint32()).toBe(64);
    expect(dec.readUInt64()).toBe(66667777n);
    expect(dec.readInt()).toBe(129);

    const amountEnc = new Encoder(Buffer.alloc(0));
    amountEnc.writeInteger(parseInteger('3.14159'));
    expect(amountEnc.hex()).toBe('000412b9af98');
  });

  it('round-trips Go mixin/common v5 transaction raw hex vectors', () => {
    const withdrawalTxRaw =
      '777700052dc0ab2919c77daea5cfc0b37a2beea02142e8fdc4f60409fd40b256bb13ea290007eff98bbf1fd4632380b3f81bec40b54ceaa5d10e181b2c9e141da28b3d13c5460001000000000000a348712f7881be7a7bec9935d46578fd612a96e1cd0ac0f83520e2c0db0e98e2000100000000000030ad61194c5c3c19c0397d3ae98fb25ea4ead720fd49a86f2ab7b6db888ea61b00010000000000005981c0b5df48c066b4b3858ea949990c82cc27e030127d9eda70ff57fe9d9feb0001000000000000ad2fccec444b26794a13fb52f71348308de20f72a6dc4544195cef79f60910660001000000000000c817d2cac077b5ab21af4166f7451d9678a836db3f709b2903a971bf763b7f890001000000000000a4df50c83ed97db449ec856d660f4b0ef1f888bf2824800cf1bcf71418b32e580001000000000000000200a100060417bce6c8000000000000000000000000000000000000000000000000000000000000000000000000007777006b344b45397734746e65417472324257736d6877693645624231436257716779424248326f4367397677676e39346e5a5a4d6379694c7655347a596b6277703277754e4a595651556b77795a46664e3846726238345178556770673174656e574c61647834554552583270480000000000053be744043b00012f4d6a6fd5720be42930533d2efd2f5659f6179ea0e677edad599ef1dc6293b8ae2ebb91eac8ceb937f92c7dd5ffdb577b6506c6fbe0f2c7baf35d399dbc7bab0003fffe01000000000000001581a154c4107e519774e8784192b35a93ef68fff6ee0000';
    const withdrawalTx = decodeSafeTransaction(withdrawalTxRaw);
    expect(withdrawalTx.inputs).toHaveLength(7);
    expect(withdrawalTx.outputs).toHaveLength(2);
    expect(withdrawalTx.outputs[0].withdrawal).toEqual({
      address: '4KE9w4tneAtr2BWsmhwi6EbB1CbWqgyBBH2oCg9vwgn94nZZMcyiLvU4zYkbwp2wuNJYVQUkwyZFfN8Frb84QxUgpg1tenWLadx4UERX2pH',
      tag: '',
    });
    expect(encodeSafeTransaction(withdrawalTx, withdrawalTx.signatureMap)).toBe(withdrawalTxRaw);

    const extraTxRaw =
      '77770005a99c2e0e2b1da4d648755ef19bd95139acbbe6564cfb06dec7cd34931ca72cdc0001c19d51beba90c20ff538a32ab262ce6e32e59f03b5bfe6d8e6fe2b2544ba43b60000000000000000000100a40005e8d4a510000000000000000000000000000000000000000000000000000000000000000000000000000000000000000040cf0926f381bb17668ef4b4eab6243d4b437ae6d2372623b74f41a5597277495556515cbc346d8b639386c1e22239d032bb6f09f8b6f2ea5a3a19b41fe0bdd1de0000';
    const extraTx = decodeSafeTransaction(extraTxRaw);
    expect(Buffer.from(extraTx.extra).toString('hex')).toBe(
      'cf0926f381bb17668ef4b4eab6243d4b437ae6d2372623b74f41a5597277495556515cbc346d8b639386c1e22239d032bb6f09f8b6f2ea5a3a19b41fe0bdd1de',
    );
    expect(encodeSafeTransaction(extraTx, extraTx.signatureMap)).toBe(extraTxRaw);
  });

  it('keeps legacy integer decoding exact within the safe range', () => {
    expect(bytesToInterger(Buffer.alloc(0))).toBe(0);
    expect(bytesToInterger(Buffer.from('001fffffffffffff', 'hex'))).toBe(Number.MAX_SAFE_INTEGER);
    expect(new Decoder(Buffer.from('00071fffffffffffff', 'hex')).readInteger()).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each(['20000000000000', '20000000000001', 'ffffffffffffff'])('rejects legacy integer overflow for %s and offers an exact decoder', hex => {
    const raw = Buffer.from(`0007${hex}`, 'hex');

    expect(() => bytesToInterger(Buffer.from(hex, 'hex'))).toThrow('Number.MAX_SAFE_INTEGER');
    expect(() => new Decoder(raw).readInteger()).toThrow('Number.MAX_SAFE_INTEGER');
    expect(new Decoder(raw).readBigInteger().toFixed()).toBe(BigInt(`0x${hex}`).toString());
  });
});

describe('legacy multisig utilities', () => {
  it('encodes valid thresholds and rejects invalid thresholds', () => {
    expect(encodeScript(1)).toBe('fffe01');
    expect(encodeScript(64)).toBe('fffe40');
    expect(() => encodeScript(0)).toThrow('INVALID THRESHOLD');
    expect(() => encodeScript(-1)).toThrow('INVALID THRESHOLD');
    expect(() => encodeScript(65)).toThrow('INVALID THRESHOLD');
    expect(() => encodeScript(256)).toThrow('INVALID THRESHOLD');
    expect(() => encodeScript(1.5)).toThrow('INVALID THRESHOLD');
    expect(() => encodeScript(NaN)).toThrow('INVALID THRESHOLD');
  });

  it('sums output amounts without floating point loss', () => {
    const outputs = [{ amount: '0.1' }, { amount: '0.2' }] as Parameters<typeof getTotalBalanceFromOutputs>[0];

    expect(getTotalBalanceFromOutputs(outputs).toString()).toBe('0.3');
  });

  it('validates transaction versions, preserves Buffer extra, and omits outputs without a mask', () => {
    const transaction = {
      version: 2,
      asset: '66'.repeat(32),
      inputs: [{ hash: '77'.repeat(32), index: 0 }],
      outputs: [
        { amount: '1', keys: ['88'.repeat(32)], mask: '99'.repeat(32), script: 'fffe01' },
        { amount: '2', keys: [] },
      ],
      extra: '',
    };

    expect(buildMultiSigsTransaction(transaction)).toMatch(/^77770002/);
    expect(() => buildMultiSigsTransaction({ ...transaction, version: 1 })).toThrow('Invalid Version');

    const binaryExtra = Buffer.from('4e464f000001ab', 'hex');
    const rawWithBuf = buildMultiSigsTransaction({ ...transaction, extra: binaryExtra });
    expect(rawWithBuf).toContain(`0007${binaryExtra.toString('hex')}`);
    expect(rawWithBuf).not.toContain(Buffer.from(binaryExtra.toString('hex')).toString('hex'));
  });
});

describe('Phase 2 binary codec hardening', () => {
  it('round-trips input.genesis as hex bytes without UTF-8 double encoding', () => {
    const input: Input = {
      hash: '11'.repeat(32),
      index: 0,
      genesis: 'deadbeef010203',
    };
    const encoder = new Encoder(Buffer.alloc(0));
    encoder.encodeInput(input);
    const decoded = new Decoder(encoder.buffer()).decodeInput();
    expect(decoded).toEqual(input);

    expect(() => new Encoder(Buffer.alloc(0)).encodeInput({ ...input, genesis: 'abc' })).toThrow('invalid input genesis');
    expect(() => new Encoder(Buffer.alloc(0)).encodeInput({ ...input, genesis: 'zzzz' })).toThrow('invalid input genesis');
  });

  it('encodes and decodes aggregated signatures with ordinary, sparse, and empty signer masks', () => {
    const signature = 'ab'.repeat(64);
    for (const signers of [[], [0, 1, 2, 5, 8], [0, 100], [1, 500, 1000]]) {
      const encoder = new Encoder(Buffer.alloc(0));
      encoder.encodeAggregatedSignature({ signature, signers });
      const decoder = new Decoder(encoder.buffer());
      expect(decoder.readInt()).toBe(0xffff);
      expect(decoder.readInt()).toBe(0xff01);
      expect(decoder.decodeAggregatedSignature()).toEqual({ signature, signers });
      expect(decoder.buf).toHaveLength(0);
    }

    // Sparse encoding check: for [0, 100], max/8 + 1 = 13 > signers.length * 2 = 4 => sparse mask (0x01) with count 2.
    const sparseEnc = new Encoder(Buffer.alloc(0));
    sparseEnc.encodeAggregatedSignature({ signature, signers: [0, 100] });
    const sparseBuf = sparseEnc.buffer();
    expect(sparseBuf[4 + 64]).toBe(0x01);
    expect(sparseBuf.readUInt16BE(4 + 64 + 1)).toBe(2);

    expect(() => new Encoder(Buffer.alloc(0)).encodeAggregatedSignature({ signature: 'ab'.repeat(32), signers: [0] })).toThrow('invalid aggregated signature');
    expect(() => new Encoder(Buffer.alloc(0)).encodeAggregatedSignature({ signature, signers: [2, 1] })).toThrow('signers not sorted');
    expect(() => new Encoder(Buffer.alloc(0)).encodeAggregatedSignature({ signature, signers: [1, 1] })).toThrow('signers not sorted');
  });

  it('round-trips a v5 safe transaction with aggregated signatures (ordinary and sparse)', () => {
    for (const signers of [
      [0, 1, 3],
      [0, 200],
    ]) {
      const tx = {
        version: 5,
        asset: 'aa'.repeat(32),
        inputs: [{ hash: '11'.repeat(32), index: 0 }],
        outputs: [{ type: 0, amount: '1', keys: ['22'.repeat(32)], mask: '33'.repeat(32), script: 'fffe01' }],
        references: [],
        extra: Buffer.from('agg'),
        signatureMap: [],
        aggregatedSignature: { signature: 'cd'.repeat(64), signers },
      };
      const raw = encodeSafeTransaction(tx);
      const decoded = decodeSafeTransaction(raw);
      expect(decoded.aggregatedSignature).toEqual(tx.aggregatedSignature);
      expect(decoded.signatureMap).toEqual([]);
      expect(encodeSafeTransaction(decoded)).toBe(raw);
      const signatures = [{ 0: 'ef'.repeat(64) }];
      expect(encodeSafeTransaction(decoded, signatures)).toBe(raw);
      expect(encodeSafeTransaction({ ...decoded, signatureMap: signatures })).toBe(raw);
      expect(encodeSafeTransaction(decoded, [])).toBe(encodeSafeTransaction({ ...tx, aggregatedSignature: undefined }));
    }
  });

  it('validates fixed-length hex fields and limits in Encoder', () => {
    expect(() => new Encoder(Buffer.alloc(0)).encodeInput({ hash: 'bad', index: 0 })).toThrow('invalid input hash');
    expect(() => new Encoder(Buffer.alloc(0)).encodeInput({ hash: '11'.repeat(32), index: 1025 })).toThrow('invalid input index');
    expect(() =>
      new Encoder(Buffer.alloc(0)).encodeInput({
        hash: '11'.repeat(32),
        index: 0,
        deposit: { chain: 'bad', asset: 'a', transaction: 't', index: 0n, amount: '1' },
      }),
    ).toThrow('invalid deposit chain');
    expect(() => new Encoder(Buffer.alloc(0)).encodeOutput({ amount: '1', keys: [], script: 'abc' })).toThrow('invalid output script');
    expect(() => new Encoder(Buffer.alloc(0)).encodeOutput({ amount: '1', keys: Array(257).fill('11'.repeat(32)) })).toThrow('too many output keys');
    expect(() => new Encoder(Buffer.alloc(0)).encodeSignature({ 0: 'bad' })).toThrow('invalid signature');
  });

  it('rejects truncated buffers, bad headers, malformed magic, duplicate signatures, trailing bytes, and non-canonical encodings', () => {
    expect(() => new Decoder(Buffer.alloc(10)).decodeInput()).toThrow('unexpected end of buffer');
    expect(() => new Decoder(Buffer.alloc(10)).decodeOutput()).toThrow('unexpected end of buffer');
    expect(() => decodeSafeTransaction('not-hex')).toThrow('invalid raw transaction hex');
    expect(() => decodeSafeTransaction('777')).toThrow('invalid raw transaction hex');

    const baseTx = {
      version: 5,
      asset: 'aa'.repeat(32),
      inputs: [{ hash: '11'.repeat(32), index: 0 }],
      outputs: [{ type: 0, amount: '1', keys: ['22'.repeat(32)], mask: '33'.repeat(32), script: 'fffe01' }],
      references: [],
      extra: Buffer.alloc(0),
      signatureMap: [{ 0: '44'.repeat(64) }],
    };
    const validRaw = encodeSafeTransaction(baseTx);
    expect(encodeSafeTransaction(decodeSafeTransaction(validRaw))).toBe(validRaw);

    // Non-zero byte 2 in header (77770105...)
    expect(() => decodeSafeTransaction(`77770105${validRaw.slice(8)}`)).toThrow('invalid version');
    // Truncated raw transaction
    expect(() => decodeSafeTransaction(validRaw.slice(0, validRaw.length - 4))).toThrow('unexpected end of buffer');
    // Trailing bytes
    expect(() => decodeSafeTransaction(`${validRaw}00`)).toThrow('unexpected trailing bytes');
    // Malformed magic prefix inside input (replace 0000 after genesis length with dead)
    const badMagic = Buffer.from(validRaw, 'hex');
    const depositMagicOffset = 4 + 32 + 2 + 32 + 2 + 2;
    badMagic[depositMagicOffset] = 0xde;
    badMagic[depositMagicOffset + 1] = 0xad;
    expect(() => decodeSafeTransaction(badMagic.toString('hex'))).toThrow('malformed magic prefix');

    // Duplicate signature index in decodeSignature
    const dupSig = Buffer.concat([Buffer.from('0002', 'hex'), Buffer.from('0000', 'hex'), Buffer.alloc(64, 1), Buffer.from('0000', 'hex'), Buffer.alloc(64, 2)]);
    expect(() => new Decoder(dupSig).decodeSignature()).toThrow('duplicate signature index');

    // Non-canonical unsorted signature map in raw transaction
    const sigEnc = new Encoder(Buffer.alloc(0));
    sigEnc.writeInt(2);
    sigEnc.writeUint16(1);
    sigEnc.write(Buffer.alloc(64, 1));
    sigEnc.writeUint16(0);
    sigEnc.write(Buffer.alloc(64, 2));
    const unsignedRaw = encodeSafeTransaction(baseTx, []);
    const unsortedRaw = `${unsignedRaw.slice(0, -4)}0001${sigEnc.hex()}`;
    expect(() => decodeSafeTransaction(unsortedRaw)).toThrow('non-canonical transaction encoding');
  });
});
