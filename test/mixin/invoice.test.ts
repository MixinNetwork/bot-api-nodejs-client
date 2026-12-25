import { describe, expect, it } from 'vitest';
import type { InvoiceEntry, MixinInvoice } from '../../src/client/types';
import { attachInvoiceEntry, attachStorageEntry, getInvoiceString, isStorageEntry, newMixinInvoice, parseMixinInvoice } from '../../src/client/utils/invoice';
import { estimateStorageCost, ExtraSizeGeneralLimit } from '../../src/client/utils/safe';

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

  it('rejects a semantically invalid reference while parsing', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;
    invoice.entries.push(entry({ index_references: [0] }));

    expect(parseMixinInvoice(getInvoiceString(invoice))).toBeUndefined();
  });

  it('enforces the regular-entry extra and reference limits', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;

    expect(() => attachInvoiceEntry(invoice, entry({ extra: Buffer.alloc(ExtraSizeGeneralLimit) }))).toThrow('invalid extra length');
    expect(() => attachInvoiceEntry(invoice, entry({ hash_references: Array(17).fill('00'.repeat(32)) }))).toThrow('too many references');
  });

  it('builds and recognizes storage entries', () => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;

    attachStorageEntry(invoice, traceID, Buffer.alloc(ExtraSizeGeneralLimit + 1));

    expect(invoice.entries).toHaveLength(1);
    expect(isStorageEntry(invoice.entries[0])).toBe(true);
    expect(isStorageEntry({ ...invoice.entries[0], amount: '0' })).toBe(false);
  });

  it.each(['', 'INVinvalid', `${recipient}invalid`])('returns undefined for an invalid invoice: %s', value => {
    expect(parseMixinInvoice(value)).toBeUndefined();
  });

  it.each(['1e119', '1e1000000', '-1', 'NaN', 'Infinity', `0x${'f'.repeat(2000)}`])('rejects invalid or oversized invoice entry amount: %s', amount => {
    const invoice = newMixinInvoice(recipient) as MixinInvoice;
    attachInvoiceEntry(invoice, entry({ amount }));

    expect(() => getInvoiceString(invoice)).toThrow('invalid amount of entry');
  });

  it('matches Go bot-api-go-client invoice and storage cost vectors', () => {
    expect(estimateStorageCost(Buffer.alloc(255)).toFixed(8)).toBe('0.00010000');
    expect(estimateStorageCost(Buffer.alloc(256)).toFixed(8)).toBe('0.00010000');
    expect(estimateStorageCost(Buffer.alloc(512)).toFixed(8)).toBe('0.00010000');
    expect(estimateStorageCost(Buffer.alloc(1024)).toFixed(8)).toBe('0.00020000');
    expect(estimateStorageCost(Buffer.alloc(1025)).toFixed(8)).toBe('0.00020000');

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
});
