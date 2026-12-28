import { validate } from 'uuid';

const HASH_PATTERN = /^[0-9a-fA-F]{64}$/;

export const isHash = (value: unknown): value is string => typeof value === 'string' && HASH_PATTERN.test(value);

export const uuidParam = (value: string, name: string) => {
  if (!validate(value)) throw new Error(`invalid ${name} id`);
  return value;
};

export const hashParam = (value: string) => {
  if (!isHash(value)) throw new Error('invalid hash');
  return value;
};

export const uuidOrHashParam = (value: string, name: string) => {
  if (validate(value) || isHash(value)) return value;
  throw new Error(`invalid ${name} id`);
};

export const validatePath = (uri: string) => {
  let pathEnd = uri.search(/[?#]/);
  if (pathEnd === -1) {
    pathEnd = uri.length;
    // WHATWG URL parsing trims trailing C0 controls and ASCII spaces.
    while (pathEnd > 0 && uri.charCodeAt(pathEnd - 1) <= 0x20) pathEnd -= 1;
  }
  const path = uri.slice(0, pathEnd).replace(/[\t\n\r]/g, '');
  if (/(?:^|[/\\])(?:\.|%2e){1,2}(?:[/\\]|$)/i.test(path)) throw new Error('Invalid API path: dot segments are not allowed');
};

export const encodePathSegment = (value: string) => {
  if (typeof value !== 'string' || !value) throw new Error('Invalid API path: empty segment');
  // Preserve the existing rejection of dot segments before escaping separators.
  validatePath(value);
  return encodeURIComponent(value);
};
