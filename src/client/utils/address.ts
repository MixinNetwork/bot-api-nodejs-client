import bs58 from 'bs58';
import { stringify, parse } from 'uuid';
import type { MixAddress } from '../types';
import { newHash } from './uniq';
import { checkPublicKey, newKeyFromSeed, publicFromPrivate } from './ed25519';
import { MaxMembers, MaxThreshold } from './multisigs';

export const MainAddressPrefix = 'XIN';
export const MixAddressPrefix = 'MIX';
export const MixAddressVersion = 2;

// Base58 max encoded lengths: ceil(68 * log58(256)) = 93, ceil((3 + 64 * 64 + 4) * log58(256)) = 5604
const MainAddressMaxEncodedLength = 93;
const MixAddressMaxEncodedLength = 5604;

export const getPublicFromMainnetAddress = (address: string) => {
  try {
    if (!address.startsWith(MainAddressPrefix)) return undefined;

    const encoded = address.slice(3);
    if (encoded.length < 68 || encoded.length > MainAddressMaxEncodedLength) return undefined;

    const data = bs58.decode(encoded);
    if (data.length !== 68) return undefined;

    const payload = data.subarray(0, data.length - 4);
    const msg = Buffer.concat([Buffer.from(MainAddressPrefix), Buffer.from(payload)]);
    const checksum = newHash(msg);
    if (!checksum.subarray(0, 4).equals(Buffer.from(data.subarray(data.length - 4)))) return undefined;
    if (!checkPublicKey(payload.subarray(0, 32)) || !checkPublicKey(payload.subarray(32, 64))) return undefined;
    return Buffer.from(payload);
  } catch {
    return undefined;
  }
};

export const getMainnetAddressFromPublic = (pubKey: Buffer) => {
  const msg = Buffer.concat([Buffer.from(MainAddressPrefix), pubKey]);
  const checksum = newHash(msg);
  const data = Buffer.concat([pubKey, checksum.subarray(0, 4)]);
  return `${MainAddressPrefix}${bs58.encode(data)}`;
};

export const getMainnetAddressFromSeed = (seed: Buffer) => {
  const hash1 = newHash(seed);
  const hash2 = newHash(hash1);
  const src = Buffer.concat([hash1, hash2]);
  const spend = newKeyFromSeed(seed);
  const view = newKeyFromSeed(src);
  const pub = Buffer.concat([publicFromPrivate(spend), publicFromPrivate(view)]);
  return getMainnetAddressFromPublic(pub);
};

export const parseMixAddressBuffer = (payload: Buffer | Uint8Array): MixAddress | undefined => {
  if (payload.length < 3 + 16 || payload.length > 3 + 64 * 64) {
    return undefined;
  }

  const version = payload.at(0);
  const threshold = payload.at(1);
  const total = payload.at(2);
  if (version !== MixAddressVersion) return undefined;
  if (!threshold || threshold > MaxThreshold || !total || total > MaxMembers) return undefined;

  const memberData = payload.subarray(3);
  const members: string[] = [];
  if (memberData.length === total * 16) {
    for (let i = 0; i < total; i++) {
      const id = stringify(memberData, 16 * i);
      members.push(id);
    }
    return {
      version,
      uuidMembers: members,
      xinMembers: [],
      threshold,
    };
  }
  if (memberData.length === total * 64) {
    for (let i = 0; i < total; i++) {
      const pub = memberData.subarray(64 * i, 64 * (i + 1));
      const addr = getMainnetAddressFromPublic(Buffer.from(pub));
      members.push(addr);
    }
    return {
      version,
      uuidMembers: [],
      xinMembers: members,
      threshold,
    };
  }

  return undefined;
};

export const parseMixAddress = (address: string): MixAddress | undefined => {
  try {
    if (!address.startsWith(MixAddressPrefix)) return undefined;

    const encoded = address.slice(3);
    if (encoded.length < 3 + 16 + 4 || encoded.length > MixAddressMaxEncodedLength) return undefined;

    const data = bs58.decode(encoded);
    if (data.length < 3 + 16 + 4 || data.length > 3 + 64 * 64 + 4) {
      return undefined;
    }

    const payload = data.subarray(0, data.length - 4);
    const msg = Buffer.concat([Buffer.from(MixAddressPrefix), Buffer.from(payload)]);
    const checksum = newHash(msg);
    if (!checksum.subarray(0, 4).equals(Buffer.from(data.subarray(data.length - 4)))) return undefined;

    return parseMixAddressBuffer(payload);
  } catch {
    return undefined;
  }
};

export const getMixAddressBuffer = (ma: MixAddress) => {
  if (ma.uuidMembers.length > 0 && ma.xinMembers.length > 0) {
    throw new Error('mix address cannot contain both uuidMembers and xinMembers');
  }
  const isUUID = ma.uuidMembers.length > 0;
  const members = isUUID ? ma.uuidMembers : ma.xinMembers;
  if (members.length === 0 || members.length > MaxMembers) {
    throw new Error(`invalid members length: ${members.length}`);
  }
  const maxThreshold = isUUID ? members.length : MaxThreshold;
  if (!Number.isInteger(ma.threshold) || ma.threshold < 1 || ma.threshold > maxThreshold) {
    throw new Error(`invalid threshold: ${ma.threshold}`);
  }

  const prefix = Buffer.concat([Buffer.from([MixAddressVersion]), Buffer.from([ma.threshold]), Buffer.from([members.length])]);

  const memberData: Buffer[] = [];
  if (ma.uuidMembers.length)
    members.forEach(addr => {
      const id = parse(addr);
      if (!id) throw new Error(`invalid uuid address: ${addr}`);
      memberData.push(Buffer.from(Uint8Array.from(id)));
    });
  else if (ma.xinMembers)
    members.forEach(addr => {
      const pub = getPublicFromMainnetAddress(addr);
      if (!pub) throw new Error(`invalid mainnet address: ${addr}`);
      memberData.push(pub);
    });

  return Buffer.concat([prefix, ...memberData]);
};

export const getMixAddressStringFromBuffer = (data: Buffer) => {
  const msg = Buffer.concat([Buffer.from(MixAddressPrefix), data]);
  const checksum = newHash(msg);
  const buffer = Buffer.concat([data, checksum.subarray(0, 4)]);
  return `${MixAddressPrefix}${bs58.encode(buffer)}`;
};

export const buildMixAddress = (ma: MixAddress): string => {
  const data = getMixAddressBuffer(ma);
  return getMixAddressStringFromBuffer(data);
};
