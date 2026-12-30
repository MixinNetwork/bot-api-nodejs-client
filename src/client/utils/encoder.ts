import { numberToBytesBE } from '@noble/curves/utils.js';
import { parse } from 'uuid';
import BigNumber from 'bignumber.js';
import type { Aggregated, Input, Output } from '../types';
import { MaximumEncodedIntegerExponent, MaximumEncodingInt, parseInteger } from './amount';

export const AggregatedSignaturePrefix = 0xff01;
const AggregatedSignatureOrdinaryMask = 0x00;
const AggregatedSignatureSparseMask = 0x01;
const CodecInputIndexLimit = 1024;
const CodecSliceCountLimit = 256;

export const magic = Buffer.from([0x77, 0x77]);
const empty = Buffer.from([0x00, 0x00]);

// The slice format limits payloads to 128 bytes despite its uint8 length prefix.
export const validateSliceLength = (length: number) => {
  if (length > 128) throw new Error(`slice too long, length ${length}, maximum 128`);
};

const parseFixedHex = (value: string, bytes: number, label: string): Buffer => {
  if (typeof value !== 'string' || value.length !== bytes * 2 || !/^[0-9a-fA-F]+$/.test(value)) {
    throw new Error(`invalid ${label} ${value}`);
  }
  return Buffer.from(value, 'hex');
};

const parseEvenHex = (value: string, label: string): Buffer => {
  if (typeof value !== 'string' || value.length % 2 !== 0 || (value.length > 0 && !/^[0-9a-fA-F]+$/.test(value))) {
    throw new Error(`invalid ${label} ${value}`);
  }
  return value.length === 0 ? Buffer.alloc(0) : Buffer.from(value, 'hex');
};

export const integerToBytes = (x: number) => {
  if (!Number.isSafeInteger(x) || x < 0) throw new Error(`invalid integer ${x}`);
  const bytes: number[] = [];
  if (x === 0) return bytes;
  let i = x;
  do {
    bytes.unshift(i % 256);
    i = Math.floor(i / 256);
  } while (i !== 0);
  return bytes;
};

export const bigNumberToBytes = (x: BigNumber) => {
  if (!x.isInteger() || x.isLessThan(0)) throw new Error(`invalid integer ${x}`);
  if (x.isZero()) return Buffer.alloc(0);
  if (x.e === null || x.e > MaximumEncodedIntegerExponent) {
    throw new Error(`integer exceeds maximum encoded size ${MaximumEncodingInt}`);
  }
  const hex = BigInt(x.toFixed(0)).toString(16);
  if (Math.ceil(hex.length / 2) > MaximumEncodingInt) {
    throw new Error(`integer exceeds maximum encoded size ${MaximumEncodingInt}`);
  }
  return Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, 'hex');
};

export const putUvarInt = (x: number) => {
  if (!Number.isSafeInteger(x) || x < 0) throw new Error(`invalid integer ${x}`);
  const buf = [];
  let i = 0;
  while (x >= 0x80) {
    buf[i] = (x % 0x80) | 0x80;
    x = Math.floor(x / 0x80);
    i++;
  }
  buf[i] = x;
  return buf;
};

export class Encoder {
  private chunks: Buffer[] = [];
  private output: Buffer;

  constructor(buf: Buffer | undefined) {
    this.output = buf ?? Buffer.alloc(0);
  }

  get buf(): Buffer {
    if (this.chunks.length) {
      this.output = Buffer.concat(this.chunks);
      this.chunks = [];
    }
    return this.output;
  }

  set buf(buf: Buffer) {
    this.output = buf;
    this.chunks = [];
  }

  buffer() {
    return this.buf;
  }

  hex() {
    return this.buf.toString('hex');
  }

  write(buf: Buffer) {
    // A caller may still hold the last output or reuse the input after writing.
    if (!this.chunks.length && this.output.length) this.chunks.push(Buffer.from(this.output));
    this.chunks.push(Buffer.from(buf));
  }

  /** Writes a buffer with a big-endian uint16 length for Decoder.readBytes(). */
  writeBytes(buf: Buffer) {
    this.writeInt(buf.byteLength);
    this.write(buf);
  }

  /** Writes up to 128 bytes with a uint8 length for Decoder.readSlice(). */
  writeSlice(buf: Buffer) {
    validateSliceLength(buf.length);
    this.write(Buffer.from([buf.length]));
    this.write(buf);
  }

  writeInt(i: number) {
    this.writeUint16(i);
  }

  writeUint16(i: number) {
    if (!Number.isInteger(i) || i < 0 || i > MaximumEncodingInt) {
      throw new Error(`invalid integer ${i}, maximum ${MaximumEncodingInt}`);
    }
    const buf = Buffer.alloc(2);
    buf.writeUInt16BE(i);
    this.write(buf);
  }

  writeUint32(i: number) {
    if (!Number.isInteger(i) || i < 0 || i > 0xffffffff) {
      throw new Error(`invalid integer ${i}, maximum ${0xffffffff}`);
    }
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(i);
    this.write(buf);
  }

  writeUint64(i: bigint) {
    if (typeof i !== 'bigint') throw new TypeError('uint64 must be a bigint');
    this.write(Buffer.from(numberToBytesBE(i, 8)));
  }

  writeInteger(i: BigNumber) {
    this.writeBytes(bigNumberToBytes(i));
  }

  writeAmount(amount: BigNumber.Value) {
    this.writeInteger(parseInteger(amount));
  }

  writeUUID(id: string) {
    this.write(Buffer.from(parse(id)));
  }

  encodeInput(input: Input) {
    const i = input;
    this.write(parseFixedHex(i.hash, 32, 'input hash'));
    if (!Number.isInteger(i.index) || i.index < 0 || i.index > CodecInputIndexLimit) {
      throw new Error(`invalid input index ${i.index}`);
    }
    this.writeInt(i.index);

    const genesis = Buffer.isBuffer(i.genesis) ? i.genesis : parseEvenHex(i.genesis ?? '', 'input genesis');
    this.writeBytes(genesis);
    const d = i.deposit;
    if (typeof d === 'undefined') {
      this.write(empty);
    } else {
      this.write(magic);
      this.write(parseFixedHex(d.chain, 32, 'deposit chain'));

      this.writeBytes(Buffer.from(d.asset));
      this.writeBytes(Buffer.from(d.transaction));

      this.writeUint64(d.index);
      this.writeAmount(d.amount);
    }
    const m = i.mint;
    if (typeof m === 'undefined') {
      this.write(empty);
    } else {
      this.write(magic);
      this.writeBytes(Buffer.from(m.group ?? ''));

      this.writeUint64(m.batch);
      this.writeAmount(m.amount);
    }
  }

  encodeOutput(output: Output) {
    const o = output;
    const type = o.type ?? 0;
    if (!Number.isInteger(type) || type < 0 || type > 255) throw new Error(`invalid output type ${o.type}`);
    this.write(Buffer.from([0x00, type]));
    this.writeAmount(o.amount);

    if (o.keys.length > CodecSliceCountLimit) {
      throw new Error(`too many output keys ${o.keys.length}`);
    }
    this.writeInt(o.keys.length);
    o.keys.forEach(k => {
      // Buffer.from(k, 'hex') silently drops non-hex chars, so a typo'd key
      // would shift the whole framing and burn funds to a wrong key.
      this.write(parseFixedHex(k, 32, 'output key'));
    });

    const maskHex = o.mask || '';
    const mask = maskHex ? parseFixedHex(maskHex, 32, 'output mask') : Buffer.alloc(32, 0);
    this.write(mask);

    this.writeBytes(parseEvenHex(o.script || '', 'output script'));

    const w = o.withdrawal;
    if (!w) {
      this.write(empty);
    } else {
      this.write(magic);

      this.writeBytes(Buffer.from(w.address));
      this.writeBytes(Buffer.from(w.tag));
    }
  }

  encodeAggregatedSignature(js: Aggregated) {
    const signature = parseFixedHex(js.signature, 64, 'aggregated signature');
    if (js.signers.length > MaximumEncodingInt) {
      throw new Error(`too many aggregated signers ${js.signers.length}`);
    }
    js.signers.forEach((m, i) => {
      if (!Number.isInteger(m) || m < 0) {
        throw new Error(`invalid signer ${m}`);
      }
      if (i > 0 && m <= js.signers[i - 1]) {
        throw new Error('signers not sorted');
      }
      if (m > MaximumEncodingInt) {
        throw new Error('signer overflow');
      }
    });

    this.writeInt(MaximumEncodingInt);
    this.writeInt(AggregatedSignaturePrefix);
    this.write(signature);

    if (js.signers.length === 0) {
      this.write(Buffer.from([AggregatedSignatureOrdinaryMask]));
      this.writeInt(0);
      return;
    }

    const max = js.signers[js.signers.length - 1];

    if (((max / 8) | 0) + 1 > js.signers.length * 2) {
      this.write(Buffer.from([AggregatedSignatureSparseMask]));
      this.writeInt(js.signers.length);
      js.signers.forEach(m => this.writeInt(m));
      return;
    }

    const masks = Buffer.alloc(((max / 8) | 0) + 1);
    js.signers.forEach(m => {
      masks[(m / 8) | 0] ^= 1 << ((m % 8) | 0);
    });
    this.write(Buffer.from([AggregatedSignatureOrdinaryMask]));
    this.writeBytes(masks);
  }

  encodeSignature(sm: { [key: number]: string }) {
    const ss = Object.entries(sm)
      .map(([k, v]) => {
        if (!/^(?:0|[1-9]\d*)$/.test(k)) {
          throw new Error(`invalid signature index ${k}`);
        }
        const index = Number(k);
        if (!Number.isInteger(index) || index < 0 || index > MaximumEncodingInt) {
          throw new Error(`invalid signature index ${k}`);
        }
        return { index, sig: parseFixedHex(v, 64, 'signature') };
      })
      .sort((a, b) => a.index - b.index);

    this.writeInt(ss.length);
    ss.forEach(s => {
      this.writeUint16(s.index);
      this.write(s.sig);
    });
  }
}

export default Encoder;
