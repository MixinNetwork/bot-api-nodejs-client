import { validate, v4 } from 'uuid';
import BigNumber from 'bignumber.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { XINAssetID } from '../../constant';
import type { Input, Output, GhostKey, PaymentParams, SafeTransaction, SafeTransactionRecipient, SafeUtxoOutput, MixAddress } from '../types';
import { Encoder, magic } from './encoder';
import { Decoder } from './decoder';
import { formatUnits, IntegerPrecision, parseInteger } from './amount';
import { base64RawURLEncode } from './base64';
import { TIPBodyForSequencerRegister } from './tip';
import { getPublicFromMainnetAddress, buildMixAddress, parseMixAddress, getMainnetAddressFromSeed, MainAddressPrefix } from './address';
import { encodeScript } from './multisigs';
import { hashParam } from './path';
import { blake3Hash, newHash, sha512Hash } from './uniq';
import { edwards25519 as ed } from './ed25519';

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
  if (params.uuid && validate(params.uuid)) address = params.uuid;
  else if (params.mainnetAddress && getPublicFromMainnetAddress(params.mainnetAddress)) address = params.mainnetAddress;
  else if (params.mixAddress && parseMixAddress(params.mixAddress)) address = params.mixAddress;
  else if (params.threshold) {
    if (params.xinMembers)
      address = buildMixAddress({
        version: 2,
        xinMembers: params.xinMembers,
        uuidMembers: [],
        threshold: params.threshold,
      });
    if (params.uuidMembers)
      address = buildMixAddress({
        version: 2,
        xinMembers: [],
        uuidMembers: params.uuidMembers,
        threshold: params.threshold,
      });
  } else throw new Error('fail to get payment destination address');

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

export const signSafeRegistration = (user_id: string, tipPin: string, privateKey: Buffer) => {
  const public_key = Buffer.from(ed25519.getPublicKey(new Uint8Array(privateKey))).toString('hex');

  const hash = newHash(Buffer.from(user_id));
  let signData = ed25519.sign(new Uint8Array(hash), new Uint8Array(privateKey));
  const signature = base64RawURLEncode(signData);

  const tipBody = TIPBodyForSequencerRegister(user_id, public_key);
  signData = ed25519.sign(new Uint8Array(tipBody), Buffer.from(tipPin, 'hex'));

  return {
    public_key,
    signature,
    pin_base64: Buffer.from(signData).toString('hex'),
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
  // The kernel encodes each amount separately, so truncate each one before summing.
  const totalOutput = rs.reduce((prev, cur) => prev.plus(transactionUnits(cur.amount)), BigNumber('0'));

  let totalInput = BigNumber('0');
  const utxos: SafeUtxoOutput[] = [];
  for (const o of outputs) {
    if (o.state !== 'unspent') continue;
    if (!options.includeInscriptions && o.inscription_hash) continue;
    utxos.push(o);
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
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 255) throw new Error(`invalid threshold: ${threshold}`);

  const mixAddress = {
    version: 2,
    threshold,
    xinMembers: [],
    uuidMembers: [],
  } as MixAddress;

  if (members.every(m => m.startsWith(MainAddressPrefix) && getPublicFromMainnetAddress(m))) mixAddress.xinMembers = members;
  if (members.every(m => validate(m))) {
    if (threshold < 1 || threshold > members.length) throw new Error(`invalid threshold: ${threshold}`);
    mixAddress.uuidMembers = members;
  }
  if (mixAddress.uuidMembers.length === 0 && mixAddress.xinMembers.length === 0) throw new Error('empty members to build safe transaction recipient');

  return {
    mixAddress,
    amount,
  };
};

export const encodeSafeTransaction = (tx: SafeTransaction, sigs: Record<number, string>[] = []) => {
  const enc = new Encoder(Buffer.from([]));

  enc.write(magic);
  enc.write(Buffer.from([0x00, tx.version]));
  enc.write(Buffer.from(tx.asset, 'hex'));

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
    enc.write(Buffer.from(r, 'hex'));
  });

  const extra = Buffer.from(tx.extra);
  enc.writeUint32(extra.byteLength);
  enc.write(extra);

  enc.writeInt(sigs.length);
  sigs.forEach(s => {
    enc.encodeSignature(s);
  });

  return enc.buf.toString('hex');
};

export const decodeSafeTransaction = (raw: string): SafeTransaction => {
  const dec = new Decoder(Buffer.from(raw, 'hex'));

  const prefix = dec.subarray(0, 2);
  if (!prefix.equals(magic)) throw new Error('invalid magic');
  dec.read(3);

  const version = dec.readByte();
  if (version !== TxVersionHashSignature) throw new Error('invalid version');

  const asset = dec.subarray(0, 32).toString('hex');
  dec.read(32);

  const lenInput = dec.readInt();
  const inputs = [];
  for (let i = 0; i < lenInput; i++) {
    inputs.push(dec.decodeInput());
  }

  const lenOutput = dec.readInt();
  const outputs = [];
  for (let i = 0; i < lenOutput; i++) {
    outputs.push(dec.decodeOutput());
  }

  const lenRefs = dec.readInt();
  const references = [];
  for (let i = 0; i < lenRefs; i++) {
    const hash = dec.subarray(0, 32).toString('hex');
    dec.read(32);
    references.push(hash);
  }

  const lenExtra = dec.readUint32();
  const extra = dec.subarray(0, lenExtra);
  dec.read(lenExtra);

  const lenSigs = dec.readInt();
  const signatureMap = [];
  for (let i = 0; i < lenSigs; i++) {
    signatureMap.push(dec.decodeSignature());
  }

  return {
    version,
    asset,
    extra,
    inputs,
    outputs,
    references,
    signatureMap,
  };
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
  if (rs.length === 0) throw new Error('empty recipients');
  if (references.length > ReferencesCountLimit) throw new Error(`too many references ${references.length}`);
  const normalizedReferences = references.map(r => hashParam(r).toLowerCase());
  const amounts = rs.map(r => formatUnits(transactionUnits(r.amount), IntegerPrecision).toFixed());
  checkStorageCapacity(extra);

  let asset = '';
  const inputs: Input[] = [];
  utxos.forEach(o => {
    if (!o.kernel_asset_id) throw new Error('missing kernel_asset_id in output');
    const inputAsset = hashParam(o.kernel_asset_id).toLowerCase();
    if (asset && inputAsset !== asset) throw new Error('inconsistent asset in outputs');
    asset = inputAsset;
    const hash = hashParam(o.transaction_hash).toLowerCase();
    if (!Number.isInteger(o.output_index) || o.output_index < 0 || o.output_index > InputIndexLimit) throw new Error(`invalid input index ${o.output_index}`);
    inputs.push({ hash, index: o.output_index });
  });

  const outputs: Output[] = [];
  for (let i = 0; i < rs.length; i++) {
    const r = rs[i];
    if ('destination' in r) {
      if (!r.destination) throw new Error('invalid withdrawal destination');
      outputs.push({
        type: OutputTypeWithdrawalSubmit,
        amount: amounts[i],
        withdrawal: {
          address: r.destination,
          tag: r.tag ?? '',
        },
        keys: [],
      });
      continue;
    }
    if (!r.mixAddress) throw new Error('missing address for recipient');
    const memberCount = r.mixAddress.uuidMembers.length + r.mixAddress.xinMembers.length;
    const ghost = gs[i];
    if (!ghost || memberCount === 0 || !Array.isArray(ghost.keys) || ghost.keys.length !== memberCount) throw new Error('invalid ghost key for normal outputs');
    const mask = hashParam(ghost.mask).toLowerCase();
    if (!ed.checkPublicKey(Buffer.from(mask, 'hex'))) throw new Error('invalid ghost mask');
    const keys = ghost.keys.map((k, j) => {
      const key = hashParam(k).toLowerCase();
      if (!ed.checkPublicKey(Buffer.from(key, 'hex'))) throw new Error(`invalid ghost key at index ${j}`);
      return key;
    });

    outputs.push({
      type: OutputTypeScript,
      amount: amounts[i],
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

export const signSafeTransaction = (tx: SafeTransaction, views: string[], privateKey: string, index = 0) => {
  const raw = encodeSafeTransaction(tx);
  const msg = blake3Hash(Buffer.from(raw, 'hex'));

  const spenty = sha512Hash(Buffer.from(privateKey.slice(0, 64), 'hex'));
  const y = ed.setBytesWithClamping(spenty.subarray(0, 32));

  const signaturesMap = [];
  for (let i = 0; i < tx.inputs.length; i++) {
    const viewBuffer = Buffer.from(views[i], 'hex');
    const x = ed.setCanonicalBytes(viewBuffer);
    const t = ed.scalar.add(x, y);
    const key = Buffer.from(ed.scalar.toBytes(t));
    const sig = ed.sign(msg, key);
    const sigs: Record<number, string> = {};
    sigs[index] = sig.toString('hex');
    signaturesMap.push(sigs);
  }

  return encodeSafeTransaction(tx, signaturesMap);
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
