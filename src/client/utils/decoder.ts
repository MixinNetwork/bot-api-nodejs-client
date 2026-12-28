import { stringify } from 'uuid';
import BigNumber from 'bignumber.js';
import type { Aggregated, Input, Output } from '../types';
import { MaximumEncodingInt, formatUnits } from './amount';
import { magic } from './encoder';

const empty = Buffer.from([0x00, 0x00]);
const DecoderInputIndexLimit = 1024;
const DecoderSliceCountLimit = 256;
const AggregatedSignatureOrdinaryMask = 0x00;
const AggregatedSignatureSparseMask = 0x01;

/** Decodes a safe integer, rejecting values above Number.MAX_SAFE_INTEGER. */
export const bytesToInterger = (b: Buffer) => {
  let x = 0;
  for (let i = 0; i < b.byteLength; i++) {
    const byte = b.at(i);
    x *= 0x100;
    if (byte) x += byte;
    if (!Number.isSafeInteger(x)) throw new RangeError('integer exceeds Number.MAX_SAFE_INTEGER; use Decoder.readBigInteger() for large values');
  }
  return x;
};

const bytesToBigNumber = (b: Buffer) => BigNumber(b.length ? BigInt(`0x${b.toString('hex')}`).toString(10) : '0');

export class Decoder {
  buf: Buffer;

  constructor(buf: Buffer) {
    this.buf = buf;
  }

  private ensureAvailable(len: number) {
    if (!Number.isInteger(len) || len < 0 || len > this.buf.length) {
      throw new Error(`unexpected end of buffer: need ${len} bytes, have ${this.buf.length}`);
    }
  }

  subarray(start: number, end?: number) {
    const targetEnd = end ?? this.buf.length;
    if (!Number.isInteger(start) || start < 0 || !Number.isInteger(targetEnd) || targetEnd < start || targetEnd > this.buf.length) {
      throw new Error(`unexpected end of buffer: range [${start}, ${targetEnd}) exceeds ${this.buf.length}`);
    }
    return this.buf.subarray(start, targetEnd);
  }

  read(offset: number) {
    this.ensureAvailable(offset);
    this.buf = this.buf.subarray(offset);
  }

  readByte() {
    this.ensureAvailable(1);
    const value = this.buf.readUint8();
    this.read(1);
    return value;
  }

  readBytes() {
    const len = this.readByte();
    return this.readSubarray(len).toString('hex');
  }

  readBytesBuffer() {
    const len = this.readByte();
    return this.readSubarray(len);
  }

  readSubarray(end: number) {
    this.ensureAvailable(end);
    const value = this.buf.subarray(0, end);
    this.read(end);
    return value;
  }

  readInt() {
    this.ensureAvailable(2);
    const value = this.buf.readUInt16BE();
    this.read(2);
    return value;
  }

  readUint32() {
    this.ensureAvailable(4);
    const value = this.buf.readUInt32BE();
    this.read(4);
    return value;
  }

  readUInt64() {
    this.ensureAvailable(8);
    const value = this.buf.readBigUInt64BE();
    this.read(8);
    return value;
  }

  readUUID() {
    return stringify(this.readSubarray(16));
  }

  readMagic() {
    const prefix = this.readSubarray(2);
    if (prefix.equals(magic)) return true;
    if (prefix.equals(empty)) return false;
    throw new Error(`malformed magic prefix: ${prefix.toString('hex')}`);
  }

  /** Decodes a safe integer. Use readBigInteger() for larger values. */
  readInteger() {
    const len = this.readInt();
    return bytesToInterger(this.readSubarray(len));
  }

  readBigInteger() {
    return bytesToBigNumber(this.readSubarray(this.readInt()));
  }

  decodeInput() {
    const hash = this.readSubarray(32).toString('hex');
    const index = this.readInt();
    if (index > DecoderInputIndexLimit) throw new Error(`invalid input index ${index}`);
    const input: Input = {
      hash,
      index,
    };

    const lenGenesis = this.readInt();
    if (lenGenesis > 0) {
      input.genesis = this.readSubarray(lenGenesis).toString('hex');
    }

    if (this.readMagic()) {
      const chain = this.readSubarray(32).toString('hex');
      const assetLength = this.readInt();
      const asset = this.readSubarray(assetLength).toString();
      const transactionLength = this.readInt();
      const transaction = this.readSubarray(transactionLength).toString();
      const depositIndex = this.readUInt64();
      // toFixed() renders plain decimals; toString() would give "1e-8" for dust.
      const amount = formatUnits(this.readBigInteger(), 8).toFixed();

      input.deposit = {
        chain,
        asset,
        transaction,
        index: depositIndex,
        amount,
      };
    }

    if (this.readMagic()) {
      const groupLength = this.readInt();
      const group = this.readSubarray(groupLength).toString();
      const batch = this.readUInt64();
      // toFixed() renders plain decimals; toString() would give "1e-8" for dust.
      const amount = formatUnits(this.readBigInteger(), 8).toFixed();

      input.mint = {
        group,
        batch,
        amount,
      };
    }

    return input;
  }

  decodeOutput() {
    const t = this.readSubarray(2);
    if (t.at(0) !== 0) throw new Error(`invalid output type ${t.at(0)}`);
    const type = t.at(1);
    const amount = this.readBigInteger();

    const lenKey = this.readInt();
    if (lenKey > DecoderSliceCountLimit) throw new Error(`too many output keys ${lenKey}`);
    const keys = [];
    for (let i = 0; i < lenKey; i++) {
      keys.push(this.readSubarray(32).toString('hex'));
    }
    const mask = this.readSubarray(32).toString('hex');
    const lenScript = this.readInt();
    const script = this.readSubarray(lenScript).toString('hex');

    const output: Output = {
      type,
      // toFixed() renders plain decimals; toString() would give "1e-8" for dust.
      amount: formatUnits(amount, 8).toFixed(),
      keys,
      mask,
      script,
    };

    if (this.readMagic()) {
      const addressLength = this.readInt();
      const address = this.readSubarray(addressLength).toString();
      const tagLength = this.readInt();
      const tag = this.readSubarray(tagLength).toString();
      output.withdrawal = {
        address,
        tag,
      };
    }

    return output;
  }

  decodeSignature() {
    const len = this.readInt();
    const sigs: Record<number, string> = {};
    for (let i = 0; i < len; i++) {
      const index = this.readInt();
      if (Object.prototype.hasOwnProperty.call(sigs, index)) {
        throw new Error(`duplicate signature index ${index}`);
      }
      sigs[index] = this.readSubarray(64).toString('hex');
    }
    return sigs;
  }

  decodeAggregatedSignature(): Aggregated {
    const signature = this.readSubarray(64).toString('hex');
    const typ = this.readByte();
    const signers: number[] = [];
    if (typ === AggregatedSignatureSparseMask) {
      const len = this.readInt();
      for (let i = 0; i < len; i++) {
        signers.push(this.readInt());
      }
    } else if (typ === AggregatedSignatureOrdinaryMask) {
      const len = this.readInt();
      const masks = this.readSubarray(len);
      for (let i = 0; i < masks.length; i++) {
        const ctr = masks[i];
        for (let j = 0; j < 8; j++) {
          const k = 1 << j;
          if ((ctr & k) === k) {
            signers.push(i * 8 + j);
          }
        }
      }
    } else {
      throw new Error(`invalid mask type ${typ}`);
    }

    if (signers.length > MaximumEncodingInt) {
      throw new Error(`too many aggregated signers ${signers.length}`);
    }
    let prev = -1;
    for (const signer of signers) {
      if (signer <= prev || signer > MaximumEncodingInt) {
        throw new Error(`invalid aggregated signer order ${signer} <= ${prev}`);
      }
      prev = signer;
    }

    return { signers, signature };
  }
}
