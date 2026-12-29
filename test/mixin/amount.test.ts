import BigNumber from 'bignumber.js';
import { afterEach, describe, expect, it } from 'vitest';
import { formatUnits, IntegerPrecision, MaximumEncodingInt, parseInteger, parseUnits } from '../../src/client/utils/amount';
import { Decoder } from '../../src/client/utils/decoder';
import { Encoder } from '../../src/client/utils/encoder';

describe('amount conversion', () => {
  const originalConfig = BigNumber.config();

  afterEach(() => BigNumber.config(originalConfig));

  it.each([
    { unit: 0, expected: '1' },
    { unit: 8, expected: '0.00000001' },
    { unit: 18, expected: '0.000000000000000001' },
    { unit: 24, expected: '0.000000000000000000000001' },
  ])('preserves one base unit at $unit decimal places', ({ unit, expected }) => {
    const amount = formatUnits('1', unit);

    expect(amount.toFixed()).toBe(expected);
    expect(parseUnits(amount, unit).toFixed()).toBe('1');
  });

  it('preserves transaction amounts with a caller-supplied rounding configuration', () => {
    BigNumber.config({ DECIMAL_PLACES: 2, ROUNDING_MODE: BigNumber.ROUND_UP });
    const output = { type: 0, amount: '1.23456789', keys: [], mask: '00'.repeat(32), script: '' };
    const encoder = new Encoder(Buffer.alloc(0));
    encoder.encodeOutput(output);

    expect(formatUnits('123456789', 8).toFixed()).toBe(output.amount);
    expect(new Decoder(encoder.buffer()).decodeOutput()).toEqual(output);
    expect(BigNumber.config().DECIMAL_PLACES).toBe(2);
  });

  it('keeps exact scaling and the existing floor rounding when parsing', () => {
    expect(parseUnits('90071992.54740993', 8).toFixed()).toBe('9007199254740993');
    expect(parseUnits('1.234567899', 8).toFixed()).toBe('123456789');
    expect(parseUnits('-1.234567899', 8).toFixed()).toBe('-123456790');
  });

  it.each([-1, 1.5, NaN, Infinity])('rejects an invalid unit: %s', unit => {
    expect(() => formatUnits('1', unit)).toThrow('invalid unit');
    expect(() => parseUnits('1', unit)).toThrow('invalid unit');
  });

  describe('parseInteger', () => {
    it('encodes bigint amounts exactly and rejects negative values', () => {
      const amount = 9007199254740993n;
      const units = (amount * 100000000n).toString();
      expect(parseInteger(0n).isZero()).toBe(true);
      expect(parseInteger(amount).toFixed()).toBe(units);
      const encoder = new Encoder(undefined);
      encoder.writeAmount(amount);
      expect(new Decoder(encoder.buffer()).readBigInteger().toFixed()).toBe(units);
      expect(() => parseInteger(-1n)).toThrow('invalid integer');
    });

    it.each([
      { input: '10000', expected: '10000.00000000' },
      { input: '8273', expected: '8273.00000000' },
      { input: '1.234567899', expected: '1.23456789' },
      { input: '0.000000001', expected: '0.00000000' },
      { input: '10.000000001', expected: '10.00000000' },
      { input: '0.00000001', expected: '0.00000001' },
      { input: '10.00000001', expected: '10.00000001' },
      { input: '0.1', expected: '0.10000000' },
      { input: '0.00000192', expected: '0.00000192' },
      { input: '0.003790547948714634', expected: '0.00379054' },
      { input: '3.14159', expected: '3.14159000' },
      { input: '1.23456789e2', expected: '123.45678900' },
      { input: '+12.3E-1', expected: '1.23000000' },
      { input: '1.234567899e-3', expected: '0.00123456' },
      { input: '123456789e-16', expected: '0.00000001' },
      { input: '123456789e-17', expected: '0.00000000' },
      { input: '1e-10000', expected: '0.00000000' },
      { input: '1e10000', expected: `1${'0'.repeat(10000)}.00000000` },
      { input: '0e-10000', expected: '0.00000000' },
      { input: '0e10000', expected: '0.00000000' },
      { input: '-0', expected: '0.00000000' },
      { input: 1.25, expected: '1.25000000' },
    ])('parses valid amount $input to $expected', ({ input, expected }) => {
      const value = parseInteger(input);
      expect(formatUnits(value, IntegerPrecision).toFixed(IntegerPrecision)).toBe(expected);
    });

    it.each([
      '',
      'invalid',
      'not-a-number',
      '-1',
      '-0.00000001',
      'NaN',
      'Infinity',
      '-Infinity',
      '1einvalid',
      '1e-10001',
      '1e10001',
      '0e-10001',
      '0e10001',
      '1.23456789e-9995',
      '1e-2147483648',
      '0e-2147483648',
      '0e2147483647',
      '1e2147483639',
      '1e2147483647',
      '1e160000',
      '1_000e10001',
      '0x10',
      `1${'0'.repeat(160000)}`,
    ])('rejects invalid or out-of-range amount: %s', input => {
      expect(() => parseInteger(input)).toThrow();
    });

    it('enforces the MaximumEncodingInt byte boundary', () => {
      const maxBigInt = BigInt(`0x${'ff'.repeat(MaximumEncodingInt)}`);
      const maxDecimal = maxBigInt.toString(10);
      const maxAmount = `${maxDecimal.slice(0, -IntegerPrecision)}.${maxDecimal.slice(-IntegerPrecision)}`;

      expect(parseInteger(maxAmount).toFixed(0)).toBe(maxDecimal);

      const overflowDecimal = (maxBigInt + 1n).toString(10);
      const overflowAmount = `${overflowDecimal.slice(0, -IntegerPrecision)}.${overflowDecimal.slice(-IntegerPrecision)}`;
      expect(() => parseInteger(overflowAmount)).toThrow('maximum encoded size');
      expect(() => parseInteger(BigNumber('1e1000000'))).toThrow('maximum encoded size');
    });
  });
});
