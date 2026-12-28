import md5 from 'md5';
import { blake3 } from '@noble/hashes/blake3.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { parse as uuidParse, stringify as uuidStringify, v4 as uuid } from 'uuid';

const toBytes = (data: Buffer) => new Uint8Array(data);

/** Supporting multisig for tokens & collectibles */
export const hashMembers = (ids: string[]): string => {
  const key = [...ids].sort().join('');
  return newHash(Buffer.from(key)).toString('hex');
};

/** Generate a deterministic UUIDv3 from ordered arguments, matching Go SDK UniqueObjectId */
export const uniqueObjectID = (...args: string[]): string => {
  const res = md5(args.join(''));
  const bytes = Buffer.from(res, 'hex');

  bytes[6] = (bytes[6] & 0x0f) | 0x30;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  return uuidStringify(bytes);
};

/** Generate an unique conversation id for contact */
export const uniqueConversationID = (userID: string, recipientID: string): string => {
  const [minId, maxId] = [userID, recipientID].sort();
  return uniqueObjectID(minId, maxId);
};

/** Generate a deterministic group conversation id, matching Go SDK GroupConversationId */
export const groupConversationID = (ownerID: string, groupName: string, participants: string[], randomID: string): string => {
  const normalizedRandomID = uuidStringify(uuidParse(randomID));
  let gid = uniqueConversationID(ownerID, groupName);
  gid = uniqueConversationID(gid, normalizedRandomID);
  const sorted = [...participants].sort();
  for (const participant of sorted) {
    gid = uniqueConversationID(gid, participant);
  }
  return gid;
};
export const newHash = (data: Buffer) => Buffer.from(sha3_256.create().update(toBytes(data)).digest());

export const sha256Hash = (data: Buffer) => Buffer.from(sha256.create().update(toBytes(data)).digest());

export const sha512Hash = (data: Buffer) => Buffer.from(sha512.create().update(toBytes(data)).digest());

export const blake3Hash = (data: Buffer) => Buffer.from(blake3.create({}).update(toBytes(data)).digest());

export const getUuid = () => uuid();
