import type { InvoiceEntry, MixAddress, MixinInvoice } from '../types';
import Encoder from './encoder';
import { getMixAddressBuffer, parseMixAddress, parseMixAddressBuffer } from './address';
import { newHash } from './uniq';
import { base64RawURLDecode, base64RawURLEncode } from './base64';
import { Decoder } from './decoder';
import { formatUnits, IntegerPrecision, parseInteger } from './amount';
import { hashParam } from './path';
import { isStorageRecipient } from './recipient';
import { ExtraSizeGeneralLimit, ExtraSizeStorageCapacity, estimateStorageCost, ReferencesCountLimit } from './safe';
import { XINAssetID } from '../../constant';

export const MixinInvoicePrefix = 'MIN';
export const MixinInvoiceVersion = 0;
export const MixinInvoiceRecipientMaxLength = 1024;
const InvoiceAmountMaxLength = 128;

const validateInvoiceAsset = (recipient: MixAddress, assetID: string) => {
  if (isStorageRecipient(recipient) && assetID.toLowerCase() !== XINAssetID) throw new Error('storage requires XIN');
};

const parseInvoiceAmount = (amount: string) => {
  if (typeof amount !== 'string' || amount.length > InvoiceAmountMaxLength) {
    throw new Error(`invalid amount of entry: ${amount}`);
  }
  let units;
  try {
    units = parseInteger(amount);
  } catch {
    throw new Error(`invalid amount of entry: ${amount}`);
  }
  // Fixed-point encoding needs one byte for the decimal point in addition to the base-unit digits.
  if (units.e !== null && units.e + 2 > InvoiceAmountMaxLength) throw new Error(`invalid amount of entry: ${amount}`);
  return units;
};

const formatInvoiceAmount = (amount: string) => formatUnits(parseInvoiceAmount(amount), IntegerPrecision).toFixed(IntegerPrecision);

export const parseMixinInvoice = (s: string) => {
  try {
    if (!s.startsWith(MixinInvoicePrefix)) return undefined;

    const data = base64RawURLDecode(s.slice(3));
    if (data.length < 3 + 23 + 1) return undefined;

    const payload = data.subarray(0, data.length - 4);
    const msg = Buffer.concat([Buffer.from(MixinInvoicePrefix), Buffer.from(payload)]);
    const checksum = newHash(msg);
    if (!checksum.subarray(0, 4).equals(Buffer.from(data.subarray(data.length - 4)))) return undefined;

    const dec = new Decoder(payload);
    const version = dec.readByte();
    if (version !== MixinInvoiceVersion) return undefined;
    const rl = dec.readInt();
    if (rl === 0 || rl > MixinInvoiceRecipientMaxLength || rl > dec.buf.length) return undefined;
    const rb = dec.readSubarray(rl);
    const recipient = parseMixAddressBuffer(rb);
    if (!recipient) return undefined;
    const mi: MixinInvoice = {
      version: MixinInvoiceVersion,
      recipient,
      entries: [],
    };

    const el = dec.readByte();
    if (el > 128) return undefined;
    for (let i = 0; i < el; i++) {
      if (dec.buf.length < 32) return undefined;
      const trace_id = dec.readUUID();
      const asset_id = dec.readUUID();
      validateInvoiceAsset(recipient, asset_id);
      const amountLength = dec.readByte();
      if (amountLength > InvoiceAmountMaxLength || amountLength > dec.buf.length) return undefined;
      const amount = formatInvoiceAmount(dec.readSubarray(amountLength).toString());
      const extraLength = dec.readInt();
      if (extraLength > dec.buf.length) return undefined;
      const extra = dec.readSubarray(extraLength);
      const entry: InvoiceEntry = {
        trace_id,
        asset_id,
        amount,
        extra,
        index_references: [],
        hash_references: [],
      };
      const refCount = dec.readByte();
      if (refCount > ReferencesCountLimit) return undefined;
      for (let j = 0; j < refCount; j++) {
        const flag = dec.readByte();
        if (flag === 1) {
          const ref = dec.readByte();
          if (ref >= mi.entries.length) return undefined;
          entry.index_references.push(ref);
        } else if (flag === 0) {
          if (dec.buf.length < 32) return undefined;
          const hash = dec.readSubarray(32).toString('hex');
          entry.hash_references.push(hash);
        } else return undefined;
      }
      mi.entries.push(entry);
    }

    if (dec.buf.length !== 0) return undefined;
    return mi;
  } catch {
    return undefined;
  }
};

export const newMixinInvoice = (recipient: string) => {
  const r = parseMixAddress(recipient);
  if (!r) return r;
  return {
    version: MixinInvoiceVersion,
    recipient: r,
    entries: [],
  } as MixinInvoice;
};

export const attachInvoiceEntry = (invoice: MixinInvoice, entry: InvoiceEntry) => {
  validateInvoiceAsset(invoice.recipient, entry.asset_id);
  parseInvoiceAmount(entry.amount);
  if (entry.extra.byteLength >= ExtraSizeGeneralLimit) {
    throw new Error('invalid extra length');
  }
  if (entry.hash_references.length + entry.index_references.length > ReferencesCountLimit) {
    throw new Error('too many references');
  }
  entry.index_references.forEach(ref => {
    if (!Number.isInteger(ref) || ref < 0 || ref >= invoice.entries.length) {
      throw new Error(`invalid entry index reference: ${ref}`);
    }
  });
  entry.hash_references.forEach(ref => {
    hashParam(ref);
  });
  invoice.entries.push(entry);
};

export const attachStorageEntry = (invoice: MixinInvoice, trace_id: string, extra: Buffer) => {
  const amount = estimateStorageCost(extra).toFixed();
  const entry: InvoiceEntry = {
    trace_id,
    asset_id: XINAssetID,
    amount,
    extra,
    index_references: [],
    hash_references: [],
  };
  invoice.entries.push(entry);
};

export const isStorageEntry = (entry: InvoiceEntry) => {
  if (entry.asset_id.toLowerCase() !== XINAssetID || entry.extra.byteLength <= ExtraSizeGeneralLimit || entry.extra.byteLength > ExtraSizeStorageCapacity) return false;
  const expected = parseInteger(estimateStorageCost(entry.extra));
  try {
    return expected.eq(parseInvoiceAmount(entry.amount));
  } catch {
    return false;
  }
};

export const getInvoiceBuffer = (invoice: MixinInvoice) => {
  if (invoice.version !== MixinInvoiceVersion) {
    throw new Error(`invalid invoice version: ${invoice.version}`);
  }
  const enc = new Encoder(Buffer.from([invoice.version]));

  const r = getMixAddressBuffer(invoice.recipient);
  if (r.byteLength > MixinInvoiceRecipientMaxLength) {
    throw new Error(`invalid recipient length: ${r.byteLength}`);
  }
  enc.writeUint16(r.byteLength);
  enc.write(r);

  if (invoice.entries.length > 128) {
    throw new Error(`invalid count of entries: ${invoice.entries.length}`);
  }
  enc.write(Buffer.from([invoice.entries.length]));

  invoice.entries.forEach((entry, entryIndex) => {
    validateInvoiceAsset(invoice.recipient, entry.asset_id);
    enc.writeUUID(entry.trace_id);
    enc.writeUUID(entry.asset_id);
    const amount = formatInvoiceAmount(entry.amount);
    enc.write(Buffer.from([amount.length]));
    enc.write(Buffer.from(amount));
    if (entry.extra.length > ExtraSizeStorageCapacity) {
      throw new Error(`invalid extra length of entry: ${entry.extra.length}`);
    }
    enc.writeUint16(entry.extra.length);
    enc.write(entry.extra);

    const rl = entry.index_references.length + entry.hash_references.length;
    if (rl > ReferencesCountLimit) {
      throw new Error(`invalid count of references: ${entry.index_references.length} ${entry.hash_references.length}`);
    }
    enc.write(Buffer.from([rl]));
    entry.index_references.forEach(ref => {
      if (!Number.isInteger(ref) || ref < 0 || ref >= entryIndex || ref > 255) {
        throw new Error(`invalid entry index reference: ${ref}`);
      }
      enc.write(Buffer.from([1, ref]));
    });
    entry.hash_references.forEach(ref => {
      enc.write(Buffer.concat([Buffer.from([0]), Buffer.from(hashParam(ref), 'hex')]));
    });
  });
  return enc.buffer();
};

export const getInvoiceString = (invoice: MixinInvoice) => {
  const payload = getInvoiceBuffer(invoice);

  const msg = Buffer.concat([Buffer.from(MixinInvoicePrefix), payload]);
  const checksum = newHash(msg);
  const data = Buffer.concat([payload, checksum.subarray(0, 4)]);
  return `${MixinInvoicePrefix}${base64RawURLEncode(data)}`;
};
