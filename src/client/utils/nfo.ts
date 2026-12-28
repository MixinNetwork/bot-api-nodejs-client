import md5 from 'md5';
import { parse as UUIDParse, stringify } from 'uuid';
import type { NFOMemo } from '../types';
import { Encoder } from './encoder';
import { Decoder } from './decoder';

const Prefix = 'NFO';
const Version = 0x00;

export const DefaultChain = '43d61dcd-e413-450d-80b8-101d5e903357';
export const DefaultClass = '3c8c161a18ae2c8b14fda1216fff7da88c419b5d';
export const DefaultNftAssetId = '1700941284a95f31b25ec8c546008f208f88eee4419ccdcdbe6e3195e60128ca';

const tokenToBytes = (token: string | number | bigint) => {
  if (typeof token !== 'string' && typeof token !== 'number' && typeof token !== 'bigint') throw new Error(`invalid token ${token}`);
  if (typeof token === 'number' && !Number.isSafeInteger(token)) throw new Error(`invalid token ${token}`);
  if (typeof token === 'string' && !/^\d+$/.test(token)) throw new Error(`invalid token ${token}`);
  const integer = BigInt(token);
  if (integer < BigInt(0)) throw new Error(`invalid token ${token}`);
  if (integer === BigInt(0)) return Buffer.alloc(0);
  const hex = integer.toString(16);
  return Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
};

/** Use a decimal string or bigint for token IDs above Number.MAX_SAFE_INTEGER. */
export function buildTokenId(collection_id: string, token: string | number | bigint): string {
  const tokenStr = tokenToBytes(token).toString('hex');
  const msg = DefaultChain.replaceAll('-', '') + DefaultClass + collection_id.replaceAll('-', '') + tokenStr;
  const res = md5(Buffer.from(msg, 'hex'));
  const bytes = Buffer.from(res, 'hex');
  bytes[6] = (bytes[6] & 0x0f) | 0x30;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return stringify(bytes);
}

const parseEvenHex = (value: string, label: string): Buffer => {
  if (typeof value !== 'string' || value.length % 2 !== 0 || (value.length > 0 && !/^[0-9a-fA-F]+$/.test(value))) {
    throw new Error(`Invalid ${label}`);
  }
  return value.length === 0 ? Buffer.alloc(0) : Buffer.from(value, 'hex');
};

/**
 * Content must be hex string without '0x'.
 * Use a decimal string or bigint for token IDs above Number.MAX_SAFE_INTEGER.
 * */
export function buildCollectibleMemo(content: string, collection_id?: string, token_id?: string | number | bigint): string {
  const contentBuf = parseEvenHex(content, 'NFO content hex');
  const encoder = new Encoder(Buffer.from(Prefix, 'utf8'));
  encoder.write(Buffer.from([Version]));

  if (collection_id && token_id !== undefined) {
    encoder.write(Buffer.from([1]));
    encoder.writeUint64(BigInt(1));
    encoder.writeUUID(DefaultChain);

    encoder.writeSlice(Buffer.from(DefaultClass, 'hex'));
    encoder.writeSlice(Buffer.from(UUIDParse(collection_id) as Buffer));
    encoder.writeSlice(tokenToBytes(token_id));
  } else {
    encoder.write(Buffer.from([0]));
  }

  encoder.writeSlice(contentBuf);
  return encoder.buf.toString('hex');
}

export const decodeNfoMemo = (hexMemo: string) => {
  const memo = parseEvenHex(hexMemo, 'NFO memo hex');
  if (memo.byteLength < 4) throw Error(`Invalid NFO memo length: ${memo.byteLength}`);
  const prefix = memo.subarray(0, 3).toString();
  if (prefix !== Prefix) throw Error(`Invalid NFO memo prefix: ${prefix}`);
  const version = memo.readUint8(3);
  if (version !== Version) throw Error(`Invalid NFO memo version: ${version}`);

  const nm: NFOMemo = {
    prefix: Prefix,
    version: Version,
    extra: '',
  };
  const decoder = new Decoder(memo.subarray(4));
  const hint = decoder.readByte();
  if (hint !== 0 && hint !== 1) throw Error(`Invalid NFO memo hint: ${hint}`);

  if (hint === 1) {
    nm.mask = Number(decoder.readUInt64());
    if (nm.mask !== 1) throw Error(`Invalid NFO memo mask: ${nm.mask}`);

    nm.chain = decoder.readUUID();
    if (nm.chain !== DefaultChain) throw Error(`Invalid NFO memo chain: ${nm.chain}`);

    nm.class = decoder.readBytes();
    if (nm.class !== DefaultClass) throw Error(`Invalid NFO memo class: ${nm.class}`);

    const collection = decoder.readBytesBuffer();
    if (collection.byteLength !== 16) throw Error(`Invalid NFO memo collection length: ${collection.byteLength}`);
    nm.collection = stringify(collection);

    const token = decoder.readBytes();
    nm.token = token ? BigInt(`0x${token}`).toString() : '0';
  }

  nm.extra = decoder.readBytes();
  if (decoder.buf.length !== 0) throw Error(`Invalid NFO memo trailing bytes: ${decoder.buf.length}`);
  return nm;
};
