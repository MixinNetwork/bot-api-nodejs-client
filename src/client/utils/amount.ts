import BigNumber from 'bignumber.js';

export const IntegerPrecision = 8;
export const MaximumEncodingInt = 0xffff;
export const MaximumEncodedIntegerExponent = Math.floor(MaximumEncodingInt * 8 * Math.log10(2));
export const MaximumDecodeExponent = 10000;
const MaximumAmountStringLength = MaximumEncodedIntegerExponent + 16;

const validateUnit = (unit: number) => {
  if (!Number.isSafeInteger(unit) || unit < 0) throw new Error(`invalid unit: ${unit}`);
};

const validateDecimalString = (amount: string) => {
  // Reject oversized inputs (e.g. huge zero-padded or plain digit strings) before parsing.
  if (amount.length > MaximumAmountStringLength) {
    throw new Error(`invalid integer: length ${amount.length} exceeds maximum ${MaximumAmountStringLength}`);
  }
  const trimmed = amount.trim();
  // Require strict base-10 decimal syntax; rejects empty/non-numeric strings, NaN/Infinity,
  // numeric separators ('1_000'), and non-decimal prefixes ('0x', '0b', '0o') that BigNumber accepts.
  const match = /^[+-]?(?:\d+(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(trimmed);
  if (!match) {
    throw new Error(`invalid integer ${amount}`);
  }
  // Reject extreme scientific exponents (e.g. '1e10001', '0e-10001', '1e2147483647') and
  // excessive fractional precision (e.g. > 10000 decimal digits), matching Go's MaxDecodeExponent.
  const fracLen = (match[1] ?? match[2] ?? '').length;
  const exp = match[3] !== undefined ? Number(match[3]) : 0;
  if (!Number.isFinite(exp) || Math.abs(exp) > MaximumDecodeExponent || Math.abs(exp - fracLen) > MaximumDecodeExponent) {
    throw new Error(`invalid integer ${amount}: exponent exceeds maximum ${MaximumDecodeExponent}`);
  }
};

export const formatUnits = (amount: BigNumber.Value, unit: number) => {
  validateUnit(unit);
  return BigNumber(amount).shiftedBy(-unit);
};
export const parseUnits = (amount: BigNumber.Value, unit: number) => {
  validateUnit(unit);
  return BigNumber(amount).shiftedBy(unit).integerValue(BigNumber.ROUND_FLOOR);
};

/**
 * Parses a non-negative Mixin amount into its 8-decimal base-unit integer,
 * mirroring Go's `common.parseInteger` / `common.NewIntegerFromString`.
 */
export const parseInteger = (x: BigNumber.Value): BigNumber => {
  if (typeof x === 'string') {
    validateDecimalString(x);
  } else if (typeof x !== 'number' && typeof x !== 'bigint' && !BigNumber.isBigNumber(x)) {
    throw new Error(`invalid integer ${x}`);
  }

  const parsed = BigNumber(x);
  if (!parsed.isFinite() || parsed.isLessThan(0)) {
    throw new Error(`invalid integer ${x}`);
  }
  if (parsed.isZero()) return BigNumber(0);

  const scaled = parsed.shiftedBy(IntegerPrecision).integerValue(BigNumber.ROUND_FLOOR);
  if (scaled.isZero()) return BigNumber(0);
  if (scaled.e === null || scaled.e > MaximumEncodedIntegerExponent) {
    throw new Error(`integer exceeds maximum encoded size ${MaximumEncodingInt}`);
  }
  if (scaled.e === MaximumEncodedIntegerExponent && Math.ceil(BigInt(scaled.toFixed(0)).toString(16).length / 2) > MaximumEncodingInt) {
    throw new Error(`integer exceeds maximum encoded size ${MaximumEncodingInt}`);
  }
  return scaled;
};
