import bs58 from 'bs58';
import { describe, expect, it, vi } from 'vitest';
import type { InvoiceEntry, MixinInvoice } from '../../src/client/types';
import { buildMixAddress, getMainnetAddressFromSeed, getMixAddressBuffer } from '../../src/client/utils/address';
import { base64RawURLEncode } from '../../src/client/utils/base64';
import {
  attachInvoiceEntry,
  attachStorageEntry,
  getInvoiceBuffer,
  getInvoiceString,
  isStorageEntry,
  MixinInvoicePrefix,
  MixinInvoiceRecipientMaxLength,
  MixinInvoiceVersion,
  newMixinInvoice,
  parseMixinInvoice,
} from '../../src/client/utils/invoice';
import { ExtraSizeGeneralLimit, ExtraSizeStorageCapacity, getRecipientForStorage } from '../../src/client/utils/safe';
import { XINAssetID } from '../../src/constant';
import { newHash } from '../../src/client/utils/uniq';

const recipient = 'MIX3QEeg1WkLrjvjxyMQf6Xc8dxs81tpPc';
const traceID = '772e6bef-3bff-4fcc-987d-29bafca74d63';
const assetID = 'c6d0c728-2624-429b-8e0d-d9d19b6592fa';

const entry = (overrides: Partial<InvoiceEntry> = {}): InvoiceEntry => ({
  trace_id: traceID,
  asset_id: assetID,
  amount: '1',
  extra: Buffer.alloc(0),
  index_references: [],
  hash_references: [],
  ...overrides,
});

describe('Mixin invoices', () => {
  it('rejects references to the current or a future entry', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;

    expect(() => attachInvoiceEntry(invoice, entry({ index_references: [0] }))).toThrow('invalid entry index reference');

    attachInvoiceEntry(invoice, entry());
    expect(() => attachInvoiceEntry(invoice, entry({ index_references: [1] }))).toThrow('invalid entry index reference');
    expect(() => attachInvoiceEntry(invoice, entry({ index_references: [-1] }))).toThrow('invalid entry index reference');
  });

  it('accepts a reference to an earlier entry', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;
    attachInvoiceEntry(invoice, entry());

    expect(() => attachInvoiceEntry(invoice, entry({ index_references: [0] }))).not.toThrow();
  });

  it('round-trips a valid invoice with index and hash references', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;
    attachInvoiceEntry(invoice, entry());
    attachInvoiceEntry(invoice, entry({ index_references: [0], hash_references: ['00'.repeat(32)] }));

    const parsed = parseMixinInvoice(getInvoiceString(invoice)) as MixinInvoice;

    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0].amount).toBe('1.00000000');
    expect(parsed.entries[1].index_references).toEqual([0]);
    expect(parsed.entries[1].hash_references).toEqual(['00'.repeat(32)]);
  });

  it('rejects a semantically invalid reference while encoding and parsing', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;
    invoice.entries.push(entry({ index_references: [0] }));

    expect(() => getInvoiceBuffer(invoice)).toThrow('invalid entry index reference');

    const recipientBytes = getMixAddressBuffer(invoice.recipient);
    const header = Buffer.alloc(3);
    header.writeUInt8(MixinInvoiceVersion, 0);
    header.writeUInt16BE(recipientBytes.length, 1);
    const payload = Buffer.concat([
      header,
      recipientBytes,
      Buffer.from([1]), // 1 entry
      Buffer.alloc(16, 1), // trace_id
      Buffer.alloc(16, 2), // asset_id
      Buffer.from([1, 0x31]), // amount "1"
      Buffer.from([0, 0]), // empty extra
      Buffer.from([1, 1, 0]), // 1 reference: index reference to self (0)
    ]);
    expect(parseMixinInvoice(encodeRawInvoice(payload))).toBeUndefined();
  });

  it('validates invoice version, hash references, extra error messages, uppercase XIN storage asset, trailing bytes, and strict raw base64', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;
    expect(() => getInvoiceBuffer({ ...invoice, version: 1 })).toThrow('invalid invoice version');
    expect(() => attachInvoiceEntry(invoice, entry({ hash_references: ['bad-hash'] }))).toThrow('invalid hash');

    const withBadHash = newMixinInvoice(recipient) as MixinInvoice;
    withBadHash.entries.push(entry({ hash_references: ['zz'.repeat(32)] }));
    expect(() => getInvoiceBuffer(withBadHash)).toThrow('invalid hash');

    const oversized = newMixinInvoice(recipient) as MixinInvoice;
    oversized.entries.push(entry({ extra: Buffer.alloc(ExtraSizeStorageCapacity + 1, 0x41) }));
    let oversizedErr = '';
    try {
      getInvoiceBuffer(oversized);
    } catch (e) {
      oversizedErr = (e as Error).message;
    }
    expect(oversizedErr).toBe(`invalid extra length of entry: ${ExtraSizeStorageCapacity + 1}`);

    const storageInv = newMixinInvoice(recipient) as MixinInvoice;
    attachStorageEntry(storageInv, traceID, Buffer.alloc(512));
    expect(isStorageEntry({ ...storageInv.entries[0], asset_id: XINAssetID.toUpperCase() })).toBe(true);

    // Trailing bytes inside payload must be rejected.
    const valid = newMixinInvoice(recipient) as MixinInvoice;
    attachInvoiceEntry(valid, entry());
    const validPayload = getInvoiceBuffer(valid);
    expect(parseMixinInvoice(encodeRawInvoice(Buffer.concat([validPayload, Buffer.from([0])])))).toBeUndefined();

    // Non-raw-url base64 padding ('=') must be rejected.
    expect(parseMixinInvoice(`${getInvoiceString(valid)}=`)).toBeUndefined();
  });

  it('enforces the regular-entry extra and reference limits', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;

    expect(() => attachInvoiceEntry(invoice, entry({ extra: Buffer.alloc(ExtraSizeGeneralLimit) }))).toThrow('invalid extra length');
    expect(() => attachInvoiceEntry(invoice, entry({ hash_references: Array(17).fill('00'.repeat(32)) }))).toThrow('too many references');
  });

  it('uses the Go estimate for storage invoices at exact KiB boundaries', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;

    attachStorageEntry(invoice, traceID, Buffer.alloc(1024));

    expect(invoice.entries[0].amount).toBe('0.0002');
    expect(isStorageEntry(invoice.entries[0])).toBe(true);
    expect(isStorageEntry({ ...invoice.entries[0], amount: '2e-4' })).toBe(true);
    expect(isStorageEntry({ ...invoice.entries[0], amount: '0.0001' })).toBe(false);
    expect(isStorageEntry({ ...invoice.entries[0], amount: 'invalid' })).toBe(false);
  });

  it('applies the same eight-decimal storage amount before and after invoice encoding', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;
    attachStorageEntry(invoice, traceID, Buffer.alloc(512));
    invoice.entries[0].amount = '0.000100009';

    expect(isStorageEntry(invoice.entries[0])).toBe(true);
    expect(isStorageEntry({ ...invoice.entries[0], amount: '0.000099999' })).toBe(false);
    const parsed = parseMixinInvoice(getInvoiceString(invoice)) as MixinInvoice;
    expect(isStorageEntry(parsed.entries[0])).toBe(true);
  });

  it('rejects oversized storage entries before appending them and returns false from isStorageEntry', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;
    const extra = Buffer.alloc(ExtraSizeStorageCapacity + 1);
    expect(() => attachStorageEntry(invoice, traceID, extra)).toThrow('extra data is too long');
    expect(invoice.entries).toHaveLength(0);
    expect(isStorageEntry(entry({ extra }))).toBe(false);
    expect(isStorageEntry(entry({ asset_id: XINAssetID, amount: '1', extra }))).toBe(false);
  });

  it.each(['', 'INVinvalid', `${recipient}invalid`])('returns undefined for an invalid invoice: %s', value => {
    expect(parseMixinInvoice(value)).toBeUndefined();
  });

  it.each(['1e', '1E+', '-1e-8', '1e119', '1e1000000', '9'.repeat(120), '-1', 'NaN', 'Infinity', `0x${'f'.repeat(2000)}`])(
    'rejects invalid or oversized invoice entry amount: %s',
    amount => {
      const invoice = newMixinInvoice(recipient) as MixinInvoice;
      expect(() => attachInvoiceEntry(invoice, entry({ amount }))).toThrow('invalid amount of entry');
      expect(invoice.entries).toHaveLength(0);

      invoice.entries.push(entry({ amount }));
      expect(() => getInvoiceString(invoice)).toThrow('invalid amount of entry');
    },
  );

  it.each(['0.00000001', '9'.repeat(119) + '.99999999'])('round-trips a decimal invoice amount: %s', amount => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;
    attachInvoiceEntry(invoice, entry({ amount }));
    expect(parseMixinInvoice(getInvoiceString(invoice))?.entries[0].amount).toBe(amount);
  });

  it('matches Go bot-api-go-client invoice vectors', () => {
    const goRecipient =
      'MIX4fwusRK88p5GexHWddUQuYJbKMJTAuBvhudgahRXKndvaM8FdPHS2Hgeo7DQxNVoSkKSEDyZeD8TYBhiwiea9PvCzay1A9Vx1C2nugc4iAmhwLGGv4h3GnABeCXHTwWEto9wEe1MWB49jLzy3nuoM81tqE2XnLvUWv';
    const goExpected =
      'MINAABzAgQHZ6h4KBj1RqG2zMcql6d8Q8lKyI9GcTl2tgoJBk8YEejG0McoJiRCm44N2dGbZZL6Z6h4KBj1RqG2zMcql6d8Q8lKyI9GcTl2tgoJBk8YEejG0McoJiRCm44N2dGbZZL6Z6h4KBj1RqG2zMcql6d8QwJ3LmvvO_9PzJh9Kbr8p01jxtDHKCYkQpuODdnRm2WS-gowLjEyMzQ1Njc4AAlleHRyYSBvbmUBAH7Pn8Sf9NLjZCS45T5nrtjMTp0I18vcp9i9sVPtL83eNVLRFrKdTXKbJDyjsuD5wkPWHc3kE0UNgLgQHV6QM1cKMC4yMzM0NTY3OAAJZXh0cmEgdHdvAgEAAEpfecdoclJMakqBsXQzhYTnkPCfsFnDnPKolN4bPDHGTTpvYA';
    const ethAssetID = '43d61dcd-e413-450d-80b8-101d5e903357';
    const trace2 = '3552d116-b29d-4d72-9b24-3ca3b2e0f9c2';
    const ref1 = '7ecf9fc49ff4d2e36424b8e53e67aed8cc4e9d08d7cbdca7d8bdb153ed2fcdde';
    const ref2 = '4a5f79c76872524c6a4a81b174338584e790f09fb059c39cf2a894de1b3c31c6';

    const invoice = newMixinInvoice(goRecipient) as MixinInvoice;
    attachInvoiceEntry(invoice, {
      trace_id: traceID,
      asset_id: assetID,
      amount: '0.12345678',
      extra: Buffer.from('extra one'),
      index_references: [],
      hash_references: [ref1],
    });
    attachInvoiceEntry(invoice, {
      trace_id: trace2,
      asset_id: ethAssetID,
      amount: '0.23345678',
      extra: Buffer.from('extra two'),
      index_references: [0],
      hash_references: [ref2],
    });

    expect(getInvoiceString(invoice)).toBe(goExpected);

    const parsed = parseMixinInvoice(goExpected) as MixinInvoice;
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]).toMatchObject({
      trace_id: traceID,
      asset_id: assetID,
      amount: '0.12345678',
      index_references: [],
      hash_references: [ref1],
    });
    expect(parsed.entries[0].extra.toString()).toBe('extra one');
    expect(parsed.entries[1]).toMatchObject({
      trace_id: trace2,
      asset_id: ethAssetID,
      amount: '0.23345678',
      index_references: [0],
      hash_references: [ref2],
    });
    expect(parsed.entries[1].extra.toString()).toBe('extra two');

    const goStorageInvoice =
      'MINAAAzAgIDFJ4rl_85SKOyVF61rP1FStO-4jqB1EYukCoi2unvif93ZrJMGgNMOoOjtDWCZoddA68hUS1a90SvgV7gdzg3MrDJSsiPRnE5drYKCQZPGBHoCjAuMDAwMTAwMDACxgIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIACAAYOD-20Pyt-fvn65OZKK1-RSEPJXu8gZ-_KrLbh0jaFEJwT1GeCFXYciRGTVSct_CZs-f9qAOJCk44SduqqIOak9CK9MzJgm_T-DerY739O2csRC-2sX4Ah-R1QbJ5qezfaGM-K4qQraxtxyK1pfO4T_D6IqgpNIJRL3J5jHPJoJP8FTya0QHGJWGr10Bmw4cKXSpftFg6TCbHHrOyb__WqJJbNqoLpnL5JqkvCV0yaXEdEVZAA6GP_a3o9UaEaXKbkiPnnJFYrMOeLTvnJC7fxsXgA54DiqQea9hWuXJt6knmfpXzSaeokrOc3paYZpr4neiwR9uueG1ehAnwyrk-D2gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABqfVFxksVo7gioRfc9KXiM8DXDFFshqzRNgGLqlAAACl1cqeBM9dtZC3FLov4yyxWRM_wcGStyJX_QfTnLBAHoFuZmMMO7ck3Fnkn2zEMG5gOmqsygb6PjTitArVl52NB-xRj7VM8N76bY_aBtWBb5gJCRLIR8jhRBtHRGLwQtvwIiv1ImnqRpXf_4TVBvD8Xm9fWqZTeU2cwiMABVqW12S9lFAJ2VKSb3i00EZzskBHMmOB0ma0gbstS0Out45uAggDAgkABAQAAAAKDQELAwwNBAUGBw4OCA8g6ZLRjs9oQLyLUB0LcakAAAAAAAAAAAAAAAAAAAAAAAABGY8fTDpFImPUE7LNF-vLwaDliHNk5iYaEqgXkuoWWj4AAgIFACw8edJqGExsueOKHobsji2WXlxuQ0w_qbeAxQ9DzZVcCjAuMDAwMDAwMDEACWV4dHJhIHR3bwApHoteMAZECozQp_cdSU-_yUrIj0ZxOXa2CgkGTxgR6AowLjAwMDAwMDAyAA14aW4gZXh0cmEgdHdvAgEAAQGHdCqc';
    const parsedStorage = parseMixinInvoice(goStorageInvoice) as MixinInvoice;
    expect(parsedStorage.entries).toHaveLength(3);
    expect(isStorageEntry(parsedStorage.entries[0])).toBe(true);
    expect(parsedStorage.entries.map(e => e.amount)).toEqual(['0.00010000', '0.00000001', '0.00000002']);
    expect(getInvoiceString(parsedStorage)).toBe(goStorageInvoice);
  });

  const encodeRawInvoice = (payload: Buffer) => {
    const checksum = newHash(Buffer.concat([Buffer.from(MixinInvoicePrefix), payload]));
    return `${MixinInvoicePrefix}${base64RawURLEncode(Buffer.concat([payload, checksum.subarray(0, 4)]))}`;
  };

  it('requires XIN for every entry addressed to the storage recipient', () => {
    const storage = getRecipientForStorage(Buffer.alloc(512));
    if (!('mixAddress' in storage)) throw new Error('expected storage address');
    const invoice = newMixinInvoice(buildMixAddress(storage.mixAddress)) as MixinInvoice;
    attachInvoiceEntry(invoice, entry({ asset_id: XINAssetID.toUpperCase() }));
    expect(parseMixinInvoice(getInvoiceString(invoice))?.entries[0].asset_id).toBe(XINAssetID);

    expect(() => attachInvoiceEntry(invoice, entry())).toThrow('storage requires XIN');
    expect(invoice.entries).toHaveLength(1);
    invoice.entries.push(entry());
    expect(() => getInvoiceBuffer(invoice)).toThrow('storage requires XIN');

    // Encode a regular recipient, then restore the storage threshold and checksum.
    const payload = getInvoiceBuffer({ ...invoice, recipient: { ...invoice.recipient, threshold: 1 } });
    payload[4] = storage.mixAddress.threshold;
    expect(parseMixinInvoice(encodeRawInvoice(payload))).toBeUndefined();
  });

  it('rejects a checksummed invoice with invalid XIN member keys', () => {
    const member = getMainnetAddressFromSeed(Buffer.alloc(64, 2));
    const address = buildMixAddress({ version: 2, threshold: 1, xinMembers: [member], uuidMembers: [] });
    const invoice = newMixinInvoice(address) as MixinInvoice;
    attachInvoiceEntry(invoice, entry());
    const payload = getInvoiceBuffer(invoice);
    // The invoice header and MIX header are three bytes each, followed by the spend key.
    payload.fill(0, 6, 38);
    expect(parseMixinInvoice(encodeRawInvoice(payload))).toBeUndefined();
  });

  it('rejects oversized recipient fields before base58 encoding', () => {
    const buildOversizedInvoice = (recipientLength: number) => {
      const header = Buffer.alloc(3);
      header.writeUInt8(MixinInvoiceVersion, 0);
      header.writeUInt16BE(recipientLength, 1);
      const body = Buffer.alloc(recipientLength, 0xff);
      return encodeRawInvoice(Buffer.concat([header, body, Buffer.from([0])]));
    };

    const justOverLimit = buildOversizedInvoice(MixinInvoiceRecipientMaxLength + 1);
    const maxUint16 = buildOversizedInvoice(0xffff);

    const encodeSpy = vi.spyOn(bs58, 'encode');
    try {
      const start = performance.now();
      expect(parseMixinInvoice(justOverLimit)).toBeUndefined();
      expect(parseMixinInvoice(maxUint16)).toBeUndefined();
      expect(performance.now() - start).toBeLessThan(100);
      expect(encodeSpy).not.toHaveBeenCalled();
    } finally {
      encodeSpy.mockRestore();
    }
  });

  it('rejects truncated recipient and entry payloads without reading into the trailing checksum', () => {
    const encodeSpy = vi.spyOn(bs58, 'encode');
    try {
      // Declared recipient length exceeds remaining payload bytes.
      const truncatedHeader = Buffer.alloc(3);
      truncatedHeader.writeUInt8(MixinInvoiceVersion, 0);
      truncatedHeader.writeUInt16BE(100, 1);
      const truncatedRecipient = encodeRawInvoice(Buffer.concat([truncatedHeader, Buffer.alloc(30, 0xaa)]));
      expect(parseMixinInvoice(truncatedRecipient)).toBeUndefined();
      expect(encodeSpy).not.toHaveBeenCalled();

      // Payload ends right after a valid 2-member recipient (no entry-count byte), while checksum[0] === 0x00.
      const validTwoMemberRecipient = getMixAddressBuffer({
        version: 2,
        uuidMembers: [traceID, assetID],
        xinMembers: [],
        threshold: 1,
      });
      let missingEntryCountInvoice: string | undefined;
      for (let i = 0; i < 4096; i++) {
        const candidateRecipient = Buffer.from(validTwoMemberRecipient);
        candidateRecipient.writeUInt16BE(i, candidateRecipient.length - 2);
        const header = Buffer.alloc(3);
        header.writeUInt8(MixinInvoiceVersion, 0);
        header.writeUInt16BE(candidateRecipient.length, 1);
        const payload = Buffer.concat([header, candidateRecipient]);
        const checksum = newHash(Buffer.concat([Buffer.from(MixinInvoicePrefix), payload]));
        if (checksum[0] === 0) {
          missingEntryCountInvoice = `${MixinInvoicePrefix}${base64RawURLEncode(Buffer.concat([payload, checksum.subarray(0, 4)]))}`;
          break;
        }
      }
      expect(missingEntryCountInvoice).toBeDefined();
      expect(parseMixinInvoice(missingEntryCountInvoice!)).toBeUndefined();

      // Truncated extra payload inside an entry.
      const validOneMember = getMixAddressBuffer({
        version: 2,
        uuidMembers: [traceID],
        xinMembers: [],
        threshold: 1,
      });
      const hdr = Buffer.alloc(3);
      hdr.writeUInt8(MixinInvoiceVersion, 0);
      hdr.writeUInt16BE(validOneMember.length, 1);
      const extraLen = Buffer.alloc(2);
      extraLen.writeUInt16BE(50, 0);
      const truncatedEntryPayload = Buffer.concat([
        hdr,
        validOneMember,
        Buffer.from([1]), // 1 entry
        Buffer.alloc(16, 1), // trace_id
        Buffer.alloc(16, 2), // asset_id
        Buffer.from([1, 0x31]), // amount "1"
        extraLen,
        Buffer.alloc(5, 0x41), // only 5 of 50 bytes
      ]);
      expect(parseMixinInvoice(encodeRawInvoice(truncatedEntryPayload))).toBeUndefined();
      expect(encodeSpy).not.toHaveBeenCalled();
    } finally {
      encodeSpy.mockRestore();
    }
  });

  it('round-trips valid invoices with near-limit UUID and XIN recipients', () => {
    // 63 UUID members => 3 + 63 * 16 = 1011 bytes (<= 1024)
    const uuidMembers = Array.from({ length: 63 }, () => traceID);
    const uuidRecipient = buildMixAddress({ version: 2, uuidMembers, xinMembers: [], threshold: 1 });
    const uuidInvoice = newMixinInvoice(uuidRecipient) as MixinInvoice;
    attachInvoiceEntry(uuidInvoice, entry());
    const encodedUuidInvoice = getInvoiceString(uuidInvoice);

    const encodeSpy = vi.spyOn(bs58, 'encode');
    try {
      const parsedUuidInvoice = parseMixinInvoice(encodedUuidInvoice) as MixinInvoice;
      expect(parsedUuidInvoice).toBeDefined();
      expect(parsedUuidInvoice.recipient.uuidMembers).toHaveLength(63);
      expect(parsedUuidInvoice.entries).toHaveLength(1);
      expect(encodeSpy).not.toHaveBeenCalled();
    } finally {
      encodeSpy.mockRestore();
    }

    // 15 XIN members => 3 + 15 * 64 = 963 bytes (<= 1024)
    const xinMember = getMainnetAddressFromSeed(Buffer.alloc(64, 1));
    const xinMembers = Array.from({ length: 15 }, () => xinMember);
    const xinRecipient = buildMixAddress({ version: 2, uuidMembers: [], xinMembers, threshold: 1 });
    const xinInvoice = newMixinInvoice(xinRecipient) as MixinInvoice;
    attachInvoiceEntry(xinInvoice, entry());
    const parsedXinInvoice = parseMixinInvoice(getInvoiceString(xinInvoice)) as MixinInvoice;
    expect(parsedXinInvoice).toBeDefined();
    expect(parsedXinInvoice.recipient.xinMembers).toHaveLength(15);
    expect(parsedXinInvoice.entries).toHaveLength(1);
  });

  // Use a raw amount field so the SDK encoder cannot normalize the input before decoding.
  const rawInvoiceWithAmount = (amount: string) => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;
    attachInvoiceEntry(invoice, entry());

    const payload = Buffer.from(getInvoiceBuffer(invoice));
    const idx = payload.indexOf(Buffer.from('1.00000000'));
    expect(idx).not.toBe(-1);
    const modified = Buffer.concat([payload.subarray(0, idx - 1), Buffer.from([amount.length]), Buffer.from(amount), payload.subarray(idx + '1.00000000'.length)]);

    return encodeRawInvoice(modified);
  };

  it.each([
    ['1e0', '1.00000000'],
    ['1E+2', '100.00000000'],
    ['1e-8', '0.00000001'],
    ['1e-9', '0.00000000'],
    ['1e118', '1' + '0'.repeat(118) + '.00000000'],
  ])('normalizes scientific notation like Go on invoice encode and decode: %s', (amount, expected) => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;
    attachInvoiceEntry(invoice, entry({ amount }));
    expect(getInvoiceString(invoice)).toBe(rawInvoiceWithAmount(expected));

    const parsed = parseMixinInvoice(rawInvoiceWithAmount(amount)) as MixinInvoice;
    expect(parsed.entries[0].amount).toBe(expected);
    expect(getInvoiceString(parsed)).toBe(getInvoiceString(invoice));
  });

  it.each(['x.00000000', '1e-', '1.0000e119', '9'.repeat(120)])('rejects an invalid amount in a checksummed invoice: %s', amount => {
    expect(parseMixinInvoice(rawInvoiceWithAmount(amount))).toBeUndefined();
  });

  // Ported from bot-api-go-client/invoice_1_test.go (TestMixinInvoice2)
  it('round-trips Go bot-api-go-client multisig and storage invoice vectors', () => {
    const goMultisigInvoice =
      'MINAABDAgMEU0gDF2bnQy2zryiJPLUxs2e9uuVL-ECXrZyxcvvZSOah242h0SBBKrxtr6V1Utxx4HdXLpPWReGyWKGIFBU81wK2ALlEPBVMfL1KFIpVb4jSyUrIj0ZxOXa2CgkGTxgR6AowLjAwMDEwMDAwAPABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAgQ-0C8OIh8AXfGE02q0vTkRuNpwltP7QY6htP3aL0aDvm9WS9mky8YzaUd_GwNo1XxWHn7DtPlEmjQ9wwclfWZyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGp9UXGSxWjuCKhF9z0peIzwNcMUWyGrNE2AYuqUAAAAcyah71cj4npL2IW2bMljEBZ6cYmJ5nr2jZOsG_ZA8-AQIDAQMABAQAAAAA9PMsi9JARy-NDyrssAqVNMlKyI9GcTl2tgoJBk8YEegKMC4wMDEwMDAwMAA4cHpkaEZGMnpTQ0s5UENaQmExZmFHd0lBQVFBQUFBQUFBWE4xU2VjSHowbHF1QTFPX3R2MlU5TUEBAQBSF8bg';
    const parsedMultisig = parseMixinInvoice(goMultisigInvoice) as MixinInvoice;
    expect(parsedMultisig).toBeDefined();
    expect(parsedMultisig.recipient.threshold).toBe(3);
    expect(parsedMultisig.recipient.uuidMembers).toEqual([
      '53480317-66e7-432d-b3af-28893cb531b3',
      '67bdbae5-4bf8-4097-ad9c-b172fbd948e6',
      'a1db8da1-d120-412a-bc6d-afa57552dc71',
      'e077572e-93d6-45e1-b258-a18814153cd7',
    ]);
    expect(parsedMultisig.entries).toHaveLength(2);
    expect(parsedMultisig.entries.map(e => e.amount)).toEqual(['0.00010000', '0.00100000']);
    expect(parsedMultisig.entries[1].index_references).toEqual([0]);
    expect(getInvoiceString(parsedMultisig)).toBe(goMultisigInvoice);

    const goFourEntryStorageInvoice =
      'MINAABDAgMEU0gDF2bnQy2zryiJPLUxs2e9uuVL-ECXrZyxcvvZSOah242h0SBBKrxtr6V1Utxx4HdXLpPWReGyWKGIFBU81wSE9YFuyv813oVnr-UCAG0zyUrIj0ZxOXa2CgkGTxgR6AowLjAwMDEwMDAwA-sDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACFwBiDoSoH0FUw3uTZu0zq3mEBX7hpXlTTQ8TD9EKvhUv9dvxTEPcL3C1P2jDUrGlJPzzG_FV53kgdJ0kHyz0MgAMABRQP7bQ_K35--frk5korX5FIQ8le7yBn78qstuHSNoUQnBPUZ4IVdhyJEZNVJy38Jmz5_2oA4kKTjhJ26qog5qT0siwAy2UbBMWTFpKHue8MbBzlIicMUNIud3DQgXKGHmx-8vZ8slwTsI8TOeQdfXgZDGAKbisGVQ2pyGnr3YVvJrw-Uod1NOi1_xsyK58nhIw0uQWAWKj21AakM2IJsrSzGM-K4qQraxtxyK1pfO4T_D6IqgpNIJRL3J5jHPJoJP8A_yTFWq7uEllCgNB1tevJWZMFlXHHTuIF-ISKdT2FJRY3ceEIuOwpA0WD542COvcyr6T_NdgoFf_ouTuT31387aKUEf9OwH78eeUMKgmuBxJzSH-v34cXNWJibEb2CiAzIZpovno-Q7zS1SYqxfGsp54ta-co67zbmhXJuSUHr9vNyyj4jxdY_6bGVPagndculyFLUpGFb2wnX8DlC-z60Rlvxw9YwiaOK8JQNIOl-W2S5s8iQqFWsh-9T7_FEJYFTya0QHGJWGr10Bmw4cKXSpftFg6TCbHHrOyb__WqJJbNqoLpnL5JqkvCV0yaXEdEVZAA6GP_a3o9UaEaXKbkn6V80mnqJKznN6WmGaa-J3osEfbrnhtXoQJ8Mq5Pg9oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAan1RcZLFaO4IqEX3PSl4jPA1wxRbIas0TYBi6pQAAApdXKngTPXbWQtxS6L-MssVkTP8HBkrciV_0H05ywQB4H7FGPtUzw3vptj9oG1YFvmAkJEshHyOFEG0dEYvBC2_AiK_UiaepGld__hNUG8Pxeb19aplN5TZzCIwAFWpbXuFqvBwFnmotDdGKEfoiisBrI7b741jAMiClmzYHMmXoCDwMDEAAEBAAAABEVAQECBAUGBwgJCgsMDRQPFRYXEhMOO03_rlJ9HckuDDv5__TEBgAIO_n_vMQGAAAAAAAAAAAAAAAAAAAAAAAAAMFv8oYjAOTzDwAAAAAAAQEBARmPH0w6RSJj1BOyzRfry8Gg5YhzZOYmGhKoF5LqFlo-AAQFAgcDAEsc5abK6DOus03kOJ7d6v9kaSwjiXFM9ISnTdEnHdiHCjAuMTc0NDAzNjgAFnB6ZGhGRjJ6U0NLOVBDWkJhMWZhR3cADXbhTQPbPmeleBBhDO9gObkeGP-prj3HhnnpNdmks0sKMS4wNDU0NzYwMAAWcHpkaEZGMnpTQ0s5UENaQmExZmFHdwEBAJp8zouzcjtxrINVna3DL3LJSsiPRnE5drYKCQZPGBHoCjAuMDExMDAwMDAAOHB6ZGhGRjJ6U0NLOVBDWkJhMWZhR3dJQUFRQUFBQUFBQVpwOHpvdXpjanR4cklOVm5hM0RMM0lBAwEAAQEBAveBhuo';
    const parsedFour = parseMixinInvoice(goFourEntryStorageInvoice) as MixinInvoice;
    expect(parsedFour).toBeDefined();
    expect(parsedFour.entries).toHaveLength(4);
    expect(isStorageEntry(parsedFour.entries[0])).toBe(true);
    expect(parsedFour.entries.map(e => e.amount)).toEqual(['0.00010000', '0.17440368', '1.04547600', '0.01100000']);
    expect(parsedFour.entries[2].index_references).toEqual([0]);
    expect(parsedFour.entries[3].index_references).toEqual([0, 1, 2]);
    expect(getInvoiceString(parsedFour)).toBe(goFourEntryStorageInvoice);
  });
});
