import { validate, v4 } from 'uuid';
import BigNumber from 'bignumber.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { XINAssetID } from '../../constant';
import type { Aggregated, Input, Output, GhostKey, PaymentParams, SafeTransaction, SafeTransactionRecipient, SafeUtxoOutput, MixAddress } from '../types';
import { AggregatedSignaturePrefix, Encoder, magic } from './encoder';
import { Decoder } from './decoder';
import { formatUnits, IntegerPrecision, MaximumEncodingInt, parseInteger } from './amount';
import { base64RawURLEncode } from './base64';
import { TIPBodyForSequencerRegister } from './tip';
import { getPublicFromMainnetAddress, buildMixAddress, parseMixAddress, getMainnetAddressFromSeed, MainAddressPrefix } from './address';
import { encodeScript, MaxMembers, MaxThreshold } from './multisigs';
import { hashParam, isHash } from './path';
import { signTipBody } from './pin';
import { blake3Hash, newHash, sha512Hash } from './uniq';
import { edwards25519 as ed } from './ed25519';

export const SliceCountLimit = 256;
export const InputIndexLimit = 1024;
export const ReferencesCountLimit = 16;
export const ExtraSizeGeneralLimit = 256;
export const ExtraSizeStorageCapacity = 1024 * 1024 * 4;
export const ExtraSizeStorageStep = 1024;
export const ExtraStoragePriceStep = '0.0001';

// The kernel's crypto.Sha256Hash uses SHA3-256 for asset IDs.
const XINAssetHash = newHash(Buffer.from(XINAssetID)).toString('hex');
const XINAssetCapacity = '750000';
const StorageThreshold = 64;
// The kernel limits the full wire transaction, including signatures, independently of extra capacity.
const TransactionMaximumSize = 4 * 1024 * 1024;

export const TxVersionHashSignature = 0x05;
export const OutputTypeScript = 0x00;
export const OutputTypeWithdrawalSubmit = 0xa1;

/**
 * Build Payment Uri on https://mixin.one
 * Destination can be set with
 *   1. uuid: uuid of the Mixin user or bot
 *   2. mainnetAddress: Mixin mainnet address started with "XIN"
 *   3. mixAddress: address encoded with members and threshold and started with "MIX"
 *   4. members and threshold: multisigs members' uuid or mainnet address, and threshold
 */
export const buildMixinOneSafePaymentUri = (params: PaymentParams) => {
  let address = '';
  if (params.uuid && validate(params.uuid)) {
    address = params.uuid;
  } else if (params.mainnetAddress && getPublicFromMainnetAddress(params.mainnetAddress)) {
    address = params.mainnetAddress;
  } else if (params.mixAddress && parseMixAddress(params.mixAddress)) {
    address = params.mixAddress;
  } else if (params.xinMembers?.length || params.uuidMembers?.length) {
    if (params.xinMembers?.length && params.uuidMembers?.length) {
      throw new Error('cannot specify both xinMembers and uuidMembers');
    }
    if (params.threshold === undefined) {
      throw new Error('invalid threshold: undefined');
    }
    address = buildMixAddress({
      version: 2,
      xinMembers: params.xinMembers ?? [],
      uuidMembers: params.uuidMembers ?? [],
      threshold: params.threshold,
    });
  }
  if (!address) throw new Error('fail to get payment destination address');

  const url = new URL(`https://mixin.one/pay/${address}`);
  const p = {
    asset: params.asset,
    amount: params.amount,
    memo: params.memo,
    inscription: params.inscription,
    inscription_collection: params.inscriptionCollection,
    trace: params.trace ?? v4(),
    return_to: params.returnTo && encodeURIComponent(params.returnTo),
  };
  for (const [key, value] of Object.entries(p)) {
    if (value) url.searchParams.set(key, value);
  }
  return url.toString();
};

export const signSafeRegistration = (user_id: string, tipPin: string, privateKey: Buffer, isSum = false) => {
  if (privateKey.byteLength !== 32 && privateKey.byteLength !== 64) {
    throw new Error('invalid private key length');
  }
  const seed = privateKey.subarray(0, 32);
  const public_key = Buffer.from(ed25519.getPublicKey(new Uint8Array(seed))).toString('hex');

  const hash = newHash(Buffer.from(user_id));
  const signData = ed25519.sign(new Uint8Array(hash), new Uint8Array(seed));
  const signature = base64RawURLEncode(signData);

  const tipBody = TIPBodyForSequencerRegister(user_id, public_key);
  const pin_base64 = signTipBody(tipPin, tipBody, isSum);

  return {
    public_key,
    signature,
    pin_base64,
  };
};

export const deriveGhostPublicKey = (r: Buffer, A: Buffer, B: Buffer, index: number) => {
  const x = ed.hashScalar(ed.keyMultPubPriv(A, r), index);
  const p1 = ed.newPoint(B);
  const p2 = ed.scalarBaseMultToPoint(x);
  const p4 = p1.add(p2);
  return Buffer.from(p4.toBytes());
};

const transactionUnits = (amount: string) => {
  const units = parseInteger(amount);
  if (units.isZero()) throw new Error('invalid transaction amount: must be at least one base unit');
  return units;
};

export const getUnspentOutputsForRecipients = (outputs: SafeUtxoOutput[], rs: SafeTransactionRecipient[], options: { includeInscriptions?: boolean } = {}) => {
  if (rs.length === 0) throw new Error('empty recipients');
  // The kernel encodes each amount separately, so truncate each one before summing.
  const totalOutput = rs.reduce((prev, cur) => prev.plus(transactionUnits(cur.amount)), BigNumber('0'));

  let totalInput = BigNumber('0');
  let asset = '';
  const seen = new Set<string>();
  const utxos: SafeUtxoOutput[] = [];
  for (const o of outputs) {
    if (o.state !== 'unspent') continue;
    if (!options.includeInscriptions && o.inscription_hash) continue;
    const key = o.output_id || `${o.transaction_hash}:${o.output_index}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (o.kernel_asset_id) {
      const outputAsset = o.kernel_asset_id.toLowerCase();
      if (asset && outputAsset !== asset) throw new Error('inconsistent asset in outputs');
      asset = outputAsset;
    }

    utxos.push(o);
    if (utxos.length > SliceCountLimit) throw new Error(`too many inputs ${utxos.length}`);
    totalInput = totalInput.plus(transactionUnits(o.amount));
    if (totalInput.isLessThan(totalOutput)) continue;

    return {
      utxos,
      change: formatUnits(totalInput.minus(totalOutput), IntegerPrecision),
    };
  }
  throw new Error('insufficient total input outputs');
};

export const buildSafeTransactionRecipient = (members: string[], threshold: number, amount: string): SafeTransactionRecipient => {
  if (members.length === 0) throw new Error('empty members to build safe transaction recipient');
  if (members.length > MaxMembers) throw new Error(`too many members: ${members.length}`);
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > MaxThreshold) throw new Error(`invalid threshold: ${threshold}`);

  const mixAddress = {
    version: 2,
    threshold,
    xinMembers: [],
    uuidMembers: [],
  } as MixAddress;

  if (members.every(m => m.startsWith(MainAddressPrefix) && getPublicFromMainnetAddress(m))) mixAddress.xinMembers = members;
  if (members.every(m => validate(m))) {
    if (threshold > members.length) throw new Error(`invalid threshold: ${threshold}`);
    mixAddress.uuidMembers = members;
  }
  if (mixAddress.uuidMembers.length === 0 && mixAddress.xinMembers.length === 0) throw new Error('empty members to build safe transaction recipient');

  return {
    mixAddress,
    amount,
  };
};

const checkTransactionSize = (bytes: number) => {
  if (bytes > TransactionMaximumSize) throw new Error(`transaction too large: ${bytes} bytes, maximum ${TransactionMaximumSize}`);
};

/** An explicit empty signature list requests the unsigned payload, like Go's PayloadMarshal. */
export const encodeSafeTransaction = (tx: SafeTransaction, sigs?: Record<number, string>[]) => {
  if (tx.version !== TxVersionHashSignature) throw new Error(`invalid version ${tx.version}`);
  if (tx.inputs.length > SliceCountLimit) throw new Error(`too many transaction inputs ${tx.inputs.length}`);
  if (tx.outputs.length > SliceCountLimit) throw new Error(`too many transaction outputs ${tx.outputs.length}`);
  if (tx.references.length > SliceCountLimit) throw new Error(`too many transaction references ${tx.references.length}`);

  const enc = new Encoder(Buffer.from([]));

  enc.write(magic);
  enc.write(Buffer.from([0x00, tx.version]));
  enc.write(Buffer.from(hashParam(tx.asset), 'hex'));

  enc.writeInt(tx.inputs.length);
  tx.inputs.forEach(input => {
    enc.encodeInput(input);
  });

  enc.writeInt(tx.outputs.length);
  tx.outputs.forEach(output => {
    enc.encodeOutput(output);
  });

  enc.writeInt(tx.references.length);
  tx.references.forEach(r => {
    enc.write(Buffer.from(hashParam(r), 'hex'));
  });

  const extra = Buffer.from(tx.extra);
  checkStorageCapacity(extra);
  enc.writeUint32(extra.byteLength);
  enc.write(extra);

  // Go's EncodeTransaction prioritizes an aggregate over ordinary signatures.
  if (tx.aggregatedSignature && sigs?.length !== 0) {
    enc.encodeAggregatedSignature(tx.aggregatedSignature);
  } else {
    const signatureMap = sigs ?? tx.signatureMap ?? [];
    if (signatureMap.length >= MaximumEncodingInt || signatureMap.length > SliceCountLimit) {
      throw new Error(`too many transaction signatures ${signatureMap.length}`);
    }
    enc.writeInt(signatureMap.length);
    signatureMap.forEach(s => {
      enc.encodeSignature(s);
    });
  }

  const encoded = enc.buf;
  checkTransactionSize(encoded.byteLength);
  return encoded.toString('hex');
};

export const decodeSafeTransaction = (raw: string): SafeTransaction => {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length % 2 !== 0) {
    throw new Error('invalid raw transaction hex');
  }
  checkTransactionSize(raw.length / 2);
  if (!/^[0-9a-fA-F]+$/.test(raw)) throw new Error('invalid raw transaction hex');
  const rawBuf = Buffer.from(raw, 'hex');
  const dec = new Decoder(rawBuf);

  const header = dec.readSubarray(4);
  if (!header.subarray(0, 2).equals(magic)) throw new Error('invalid magic');
  if (header[2] !== 0x00) throw new Error('invalid version');
  const version = header[3];
  if (version !== TxVersionHashSignature) throw new Error('invalid version');

  const asset = dec.readSubarray(32).toString('hex');

  const lenInput = dec.readInt();
  if (lenInput > SliceCountLimit) throw new Error(`too many transaction inputs ${lenInput}`);
  const inputs: Input[] = [];
  for (let i = 0; i < lenInput; i++) {
    inputs.push(dec.decodeInput());
  }

  const lenOutput = dec.readInt();
  if (lenOutput > SliceCountLimit) throw new Error(`too many transaction outputs ${lenOutput}`);
  const outputs: Output[] = [];
  for (let i = 0; i < lenOutput; i++) {
    outputs.push(dec.decodeOutput());
  }

  const lenRefs = dec.readInt();
  if (lenRefs > SliceCountLimit) throw new Error(`too many transaction references ${lenRefs}`);
  const references: string[] = [];
  for (let i = 0; i < lenRefs; i++) {
    references.push(dec.readSubarray(32).toString('hex'));
  }

  const lenExtra = dec.readUint32();
  if (lenExtra > ExtraSizeStorageCapacity) throw new Error(`invalid extra size ${lenExtra}`);
  const extra = dec.readSubarray(lenExtra);

  const lenSigs = dec.readInt();
  const signatureMap: Record<number, string>[] = [];
  let aggregatedSignature: Aggregated | undefined;
  if (lenSigs === MaximumEncodingInt) {
    const prefix = dec.readInt();
    if (prefix !== AggregatedSignaturePrefix) throw new Error(`invalid prefix ${prefix}`);
    aggregatedSignature = dec.decodeAggregatedSignature();
  } else {
    if (lenSigs > SliceCountLimit) throw new Error(`too many transaction signatures ${lenSigs}`);
    for (let i = 0; i < lenSigs; i++) {
      signatureMap.push(dec.decodeSignature());
    }
  }

  if (dec.buf.length !== 0) {
    throw new Error(`unexpected trailing bytes: ${dec.buf.length}`);
  }

  const tx: SafeTransaction = {
    version,
    asset,
    extra,
    inputs,
    outputs,
    references,
    signatureMap,
    ...(aggregatedSignature ? { aggregatedSignature } : {}),
  };
  const canonical = Buffer.from(encodeSafeTransaction(tx), 'hex');
  if (!canonical.equals(rawBuf)) {
    throw new Error('non-canonical transaction encoding');
  }
  return tx;
};

const checkStorageCapacity = (extra: Buffer) => {
  if (extra.byteLength > ExtraSizeStorageCapacity) throw new Error('extra data is too long');
};

// The kernel credits a full KiB per paid step on the largest eligible storage output.
const hasStoragePayment = (asset: string, outputs: Output[], bytes: number) => {
  if (asset !== XINAssetHash) return false;
  const script = encodeScript(StorageThreshold);
  let paid = BigNumber(0);
  for (const output of outputs) {
    if (output.keys.length === 1 && output.script === script) paid = BigNumber.max(paid, output.amount);
  }
  const required = BigNumber(ExtraStoragePriceStep).times(Math.ceil(bytes / ExtraSizeStorageStep));
  return paid.lte(XINAssetCapacity) && paid.gte(required);
};

export const buildSafeTransaction = (
  utxos: SafeUtxoOutput[],
  rs: SafeTransactionRecipient[],
  gs: (GhostKey | undefined)[],
  extra: Buffer,
  references: string[] = [],
): SafeTransaction => {
  if (utxos.length === 0) throw new Error('empty inputs');
  if (utxos.length > SliceCountLimit) throw new Error(`too many inputs ${utxos.length}`);
  if (rs.length === 0) throw new Error('empty recipients');
  if (rs.length > SliceCountLimit) throw new Error(`too many outputs ${rs.length}`);
  if (references.length > ReferencesCountLimit) throw new Error(`too many references ${references.length}`);
  const normalizedReferences = references.map(r => hashParam(r).toLowerCase());
  // Ghost keys are tied to output indices, so a misplaced withdrawal cannot be reordered.
  if (rs.some((r, i) => i > 0 && 'destination' in r)) throw new Error('only the first output can be a withdrawal');
  const outputUnits = rs.map(r => transactionUnits(r.amount));
  const totalOutput = outputUnits.reduce((sum, units) => sum.plus(units), BigNumber(0));
  checkStorageCapacity(extra);

  let asset = '';
  let totalInput = BigNumber(0);
  const seenInputs = new Set<string>();
  const inputs: Input[] = [];
  utxos.forEach(o => {
    if (!o.kernel_asset_id) throw new Error('missing kernel_asset_id in output');
    const inputAsset = hashParam(o.kernel_asset_id).toLowerCase();
    if (asset && inputAsset !== asset) throw new Error('inconsistent asset in outputs');
    asset = inputAsset;
    const hash = hashParam(o.transaction_hash).toLowerCase();
    if (!Number.isInteger(o.output_index) || o.output_index < 0 || o.output_index > InputIndexLimit) throw new Error(`invalid input index ${o.output_index}`);
    const outpoint = `${hash}:${o.output_index}`;
    if (seenInputs.has(outpoint)) throw new Error(`duplicate input ${outpoint}`);
    seenInputs.add(outpoint);
    totalInput = totalInput.plus(transactionUnits(o.amount));
    inputs.push({ hash, index: o.output_index });
  });
  if (!totalInput.eq(totalOutput)) throw new Error('transaction input and output amounts do not match');

  const seenKeys = new Set<string>();
  const outputs: Output[] = [];
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    const amount = formatUnits(outputUnits[i], IntegerPrecision).toFixed();
    if ('destination' in r) {
      if (!r.destination) throw new Error('invalid withdrawal destination');
      outputs.push({
        type: OutputTypeWithdrawalSubmit,
        amount,
        withdrawal: {
          address: r.destination,
          tag: r.tag ?? '',
        },
        keys: [],
      });
      continue;
    }
    if (!r.mixAddress) throw new Error('missing address for recipient');
    if (r.mixAddress.uuidMembers.length > 0 && r.mixAddress.xinMembers.length > 0) {
      throw new Error('mix address cannot contain both uuidMembers and xinMembers');
    }
    const memberCount = r.mixAddress.uuidMembers.length + r.mixAddress.xinMembers.length;
    if (memberCount > MaxMembers) {
      throw new Error(`too many members: ${memberCount}`);
    }
    const { threshold } = r.mixAddress;
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > MaxThreshold) {
      throw new Error(`invalid threshold: ${threshold}`);
    }
    if (r.mixAddress.uuidMembers.length > 0 && threshold > r.mixAddress.uuidMembers.length) {
      throw new Error(`invalid threshold: ${threshold}`);
    }
    const ghost = gs[i];
    if (!ghost || memberCount === 0 || !Array.isArray(ghost.keys) || ghost.keys.length !== memberCount) throw new Error('invalid ghost key for normal outputs');
    const mask = hashParam(ghost.mask).toLowerCase();
    if (!ed.checkPublicKey(Buffer.from(mask, 'hex'))) throw new Error('invalid ghost mask');
    const keys = ghost.keys.map((k, j) => {
      const key = hashParam(k).toLowerCase();
      if (seenKeys.has(key)) throw new Error(`duplicate ghost key at output ${i}, index ${j}`);
      if (!ed.checkPublicKey(Buffer.from(key, 'hex'))) throw new Error(`invalid ghost key at index ${j}`);
      seenKeys.add(key);
      return key;
    });

    outputs.push({
      type: OutputTypeScript,
      amount,
      keys,
      mask,
      script: encodeScript(r.mixAddress.threshold),
    });
  }

  if (extra.byteLength > ExtraSizeGeneralLimit && !hasStoragePayment(asset, outputs, extra.byteLength)) throw new Error('extra data is too long');

  return {
    version: TxVersionHashSignature,
    asset,
    extra,
    inputs,
    outputs,
    references: normalizedReferences,
    signatureMap: [],
  };
};

/** An existing aggregate is preserved in the returned transaction. Ordinary signing cannot extend it. */
export const signSafeTransaction = (tx: SafeTransaction, views: string[], privateKey: string, index = 0, isSum = false) => {
  if (!Number.isInteger(index) || index < 0 || index > MaximumEncodingInt) {
    throw new Error(`invalid signer index ${index}`);
  }
  if (views.length !== tx.inputs.length) {
    throw new Error(`invalid views length: expected ${tx.inputs.length}, got ${views.length}`);
  }
  const existing = tx.signatureMap ?? [];
  if (tx.aggregatedSignature && existing.length > 0) {
    throw new Error(`invalid signatures map ${existing.length} with aggregated signature`);
  }
  if (existing.length > 0 && existing.length !== tx.inputs.length) {
    throw new Error(`invalid existing signatureMap length: expected ${tx.inputs.length}, got ${existing.length}`);
  }

  let y: bigint;
  if (isSum) {
    if (!isHash(privateKey)) throw new Error('invalid canonical spend private key');
    y = ed.setCanonicalBytes(Buffer.from(privateKey, 'hex'));
  } else {
    if (typeof privateKey !== 'string' || (privateKey.length !== 64 && privateKey.length !== 128) || !/^[0-9a-fA-F]+$/.test(privateKey)) {
      throw new Error('invalid spend private key');
    }
    const spenty = sha512Hash(Buffer.from(privateKey.slice(0, 64), 'hex'));
    y = ed.setBytesWithClamping(spenty.subarray(0, 32));
  }

  const raw = encodeSafeTransaction(tx, []);
  const msg = blake3Hash(Buffer.from(raw, 'hex'));

  const signaturesMap: Record<number, string>[] = [];
  for (let i = 0; i < tx.inputs.length; i++) {
    if (!isHash(views[i])) throw new Error(`invalid view key at index ${i}`);
    const viewBuffer = Buffer.from(views[i], 'hex');
    const x = ed.setCanonicalBytes(viewBuffer);
    const t = ed.scalar.add(x, y);
    const key = Buffer.from(ed.scalar.toBytes(t));
    const sig = ed.sign(msg, key);
    const sigs: Record<number, string> = { ...(existing[i] ?? {}) };
    sigs[index] = sig.toString('hex');
    signaturesMap.push(sigs);
  }

  return encodeSafeTransaction({ ...tx, signatureMap: signaturesMap });
};

export const estimateStorageCost = (extra: Buffer) => {
  checkStorageCapacity(extra);
  // Go's EstimateStorageCost includes an additional step at exact KiB boundaries.
  const steps = Math.floor(extra.byteLength / ExtraSizeStorageStep) + 1;
  return BigNumber(ExtraStoragePriceStep).times(steps);
};

export const getRecipientForStorage = (extra: Buffer) => {
  const amount = estimateStorageCost(extra).toString();
  const addr = getMainnetAddressFromSeed(Buffer.alloc(64).fill(1));
  const mixAddress = {
    version: 2,
    xinMembers: [addr],
    uuidMembers: [],
    threshold: StorageThreshold,
  } as MixAddress;
  return {
    amount,
    mixAddress,
  } as SafeTransactionRecipient;
};
