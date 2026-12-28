/**
 * mixin uses raw url encoding as default for base64 process
 * base64RawURLEncode is the standard raw, unpadded base64 encoding
 * base64RawURLDecode is same as encode
 * like Golang version https://pkg.go.dev/encoding/base64#Encoding
 */
export const base64RawURLEncode = (raw: Buffer | Uint8Array | string): string => {
  let buf: Buffer;
  if (Buffer.isBuffer(raw)) {
    buf = raw;
  } else if (typeof raw === 'string') {
    buf = Buffer.from(raw);
  } else {
    buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (buf.length === 0) {
    return '';
  }
  return buf.toString('base64').replaceAll('=', '').replaceAll('+', '-').replaceAll('/', '_');
};

export const base64RawURLDecode = (raw: string | Buffer): Buffer => {
  const str = raw.toString();
  if (!/^[A-Za-z0-9_-]*$/.test(str) || str.length % 4 === 1) {
    throw new Error('invalid raw url base64');
  }
  const data = str.replaceAll('-', '+').replaceAll('_', '/');
  return Buffer.from(data, 'base64');
};
