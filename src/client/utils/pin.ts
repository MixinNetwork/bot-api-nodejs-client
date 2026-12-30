import { ed25519 } from '@noble/curves/ed25519.js';
import { numberToBytesLE } from '@noble/curves/utils.js';
import { cbc } from '@noble/ciphers/aes.js';
import type { Keystore, AppKeystore, NetworkUserKeystore } from '../types/keystore';
import { base64RawURLDecode, base64RawURLEncode } from './base64';
import { Encoder } from './encoder';
import { edwards25519 as ed, getRandomBytes } from './ed25519';
import { isHash } from './path';
import { sha256Hash } from './uniq';

let lastNanoTime = 0n;

const isEvenHex = (value: string) => value.length > 0 && value.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(value);

const parseEd25519Seed = (keyHex: string, label: string): Buffer => {
  if (!isEvenHex(keyHex) || (keyHex.length !== 64 && keyHex.length !== 128)) {
    throw new Error(`invalid ${label}`);
  }
  return Buffer.from(keyHex.slice(0, 64), 'hex');
};

const uint64LEBuffer = (value: bigint | number): Buffer => {
  let big: bigint;
  if (typeof value === 'bigint') {
    big = value;
  } else {
    if (!Number.isFinite(value)) throw new Error('invalid uint64 value');
    big = BigInt(Math.trunc(value));
  }
  if (big < 0n || big > 0xffffffffffffffffn) {
    throw new Error('uint64 value out of range');
  }
  return Buffer.from(numberToBytesLE(big, 8));
};

export const getNanoTime = (): bigint => {
  let now = BigInt(Date.now()) * 1_000_000n;
  if (typeof process !== 'undefined' && typeof process.hrtime?.bigint === 'function') {
    now += process.hrtime.bigint() % 1_000_000n;
  }
  if (now <= lastNanoTime) {
    now = lastNanoTime + 1n;
  }
  lastNanoTime = now;
  return now;
};

export const sharedEd25519Key = (keystore: AppKeystore | NetworkUserKeystore) => {
  let pub: Uint8Array;
  if ('server_public_key' in keystore && keystore.server_public_key) {
    if (!isHash(keystore.server_public_key)) {
      throw new Error('invalid server public key');
    }
    pub = ed.edwardsToMontgomery(Buffer.from(keystore.server_public_key, 'hex'));
  } else if ('pin_token_base64' in keystore && keystore.pin_token_base64) {
    pub = base64RawURLDecode(keystore.pin_token_base64);
    if (pub.byteLength !== 32) {
      throw new Error('invalid pin token');
    }
  } else {
    throw new Error('missing setup server public key');
  }
  if (!isHash(keystore.session_private_key)) throw new Error('invalid session private key');
  const pri = ed.edwardsToMontgomeryPriv(Buffer.from(keystore.session_private_key, 'hex'));
  return Buffer.from(ed.x25519.getSharedSecret(new Uint8Array(pri), new Uint8Array(pub)));
};

export const getTipPinUpdateMsg = (pub: Buffer, counter: number) => {
  const enc = new Encoder(pub);
  enc.writeUint64(BigInt(counter));
  return enc.buf;
};

export const signEd25519PIN = (pin: string, keystore: Keystore | undefined, iterator?: bigint | number): string => {
  if (!pin) return '';
  if (!isEvenHex(pin)) throw new Error('invalid pin hex');
  if (
    !keystore ||
    !keystore.session_private_key ||
    (!('server_public_key' in keystore && keystore.server_public_key) && !('pin_token_base64' in keystore && keystore.pin_token_base64))
  ) {
    throw new Error('invalid keystore for PIN encryption');
  }

  const _pin = Buffer.from(pin, 'hex');
  const iter = uint64LEBuffer(iterator ?? getNanoTime());
  const time = uint64LEBuffer(BigInt(Math.floor(Date.now() / 1000)));
  const buffer = Buffer.concat([_pin, time, iter]);

  const iv = getRandomBytes(16);
  const sharedKey = sharedEd25519Key(keystore);

  const res = cbc(sharedKey, iv).encrypt(buffer);
  return base64RawURLEncode(Buffer.concat([iv, res]));
};

export const getCreateAddressTipBody = (asset_id: string, publicKey: string, tag: string, name: string) => {
  const msg = `TIP:ADDRESS:ADD:${asset_id + publicKey + tag + name}`;
  return sha256Hash(Buffer.from(msg));
};

export const getRemoveAddressTipBody = (address_id: string) => {
  const msg = `TIP:ADDRESS:REMOVE:${address_id}`;
  return sha256Hash(Buffer.from(msg));
};

export const getVerifyPinTipBody = (timestamp: bigint | number) => {
  const msg = `TIP:VERIFY:${`${timestamp}`.padStart(32, '0')}`;
  return Buffer.from(msg);
};

export const getOwnershipTransferTipBody = (user_id: string) => {
  const msg = `TIP:APP:OWNERSHIP:TRANSFER:${user_id}`;
  return sha256Hash(Buffer.from(msg));
};

export const getSignMultisigTipBody = (request_id: string) => {
  const msg = `TIP:MULTISIG:REQUEST:SIGN:${request_id}`;
  return sha256Hash(Buffer.from(msg));
};

export const getUnlockMultisigTipBody = (request_id: string) => {
  const msg = `TIP:MULTISIG:REQUEST:UNLOCK:${request_id}`;
  return sha256Hash(Buffer.from(msg));
};

export const isSpendPrivateSum = (keystore: Keystore | undefined): boolean => Boolean(keystore && 'is_spend_private_sum' in keystore && keystore.is_spend_private_sum);

export const signTipBody = (pin: string, msg: Buffer, isSum = false) => {
  if (isSum) {
    if (!isHash(pin)) throw new Error('invalid canonical spend private key');
    return ed.sign(msg, Buffer.from(pin, 'hex')).toString('hex');
  }
  const signData = Buffer.from(ed25519.sign(new Uint8Array(msg), parseEd25519Seed(pin, 'tip pin')));
  return signData.toString('hex');
};
