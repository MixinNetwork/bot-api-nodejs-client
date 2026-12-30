import { gunzipSync } from 'node:zlib';
import type WebSocket from 'ws';
import { ResponseError } from '../client/error';

/** Blaze may deliver categories and statuses newer than this SDK. */
export interface MessageView {
  message_id: string;
  conversation_id: string;
  user_id: string;
  category: string;
  data_base64: string;
  representative_id: string;
  quote_message_id: string;
  status: string;
  source: string;
  created_at: string;
  updated_at: string;
}

interface ApiError {
  code: number;
  status: number;
  description: string;
  extra?: unknown;
}

export interface Envelope {
  id: string;
  action: string;
  data?: unknown;
  error?: ApiError;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Expected a Blaze JSON object');
  return value as Record<string, unknown>;
}

// Go applies matching struct fields in input order. Null leaves a scalar
// unchanged, while a null error clears the pointer and a null extra clears it.
function readError(raw: unknown, previous?: ApiError): ApiError {
  const error = previous ?? { code: 0, status: 0, description: '' };
  for (const [name, value] of Object.entries(object(raw))) {
    const key = name.toLowerCase();
    if (key === 'extra') error.extra = value;
    else if (value != null) {
      if (key === 'code' || key === 'status') {
        if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new TypeError('Expected a Blaze integer');
        error[key] = value;
      } else if (key === 'description') error.description = text(value);
    }
  }
  return error;
}

// JSON.parse turns 429.0 and 4.29e2 into 429. Mark such values as non-numeric
// in a validation-only copy so readError rejects them only for code/status.
// Matches inside strings stay inside strings. Never return the marked data.
function checkErrorIntegers(json: string) {
  const marked = json.replace(/"\s*:\s*-?\d+[.eE][\d.eE+-]*/g, '":false');
  if (marked === json) return;
  for (const [name, value] of Object.entries(object(JSON.parse(marked)))) {
    if (name.toLowerCase() === 'error' && value != null) readError(value);
  }
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Expected a Blaze string');
  return value;
}

function timestamp(value: unknown): string {
  const date = text(value);
  const day = date.slice(0, 10);
  if (
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:[.,]\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(date) ||
    !Number.isFinite(Date.parse(day)) ||
    !new Date(day).toISOString().startsWith(day)
  ) {
    throw new TypeError('Invalid Blaze timestamp');
  }
  return date;
}

export function encode(id: string, action: string, params?: Record<string, unknown>): Buffer {
  return Buffer.from(JSON.stringify({ id, action, params }));
}

export function decode(frame: WebSocket.RawData): Envelope {
  // Finish decompression (including CRC validation) before resolving a transaction.
  const bytes = Array.isArray(frame) ? Buffer.concat(frame) : frame;
  const json = gunzipSync(bytes).toString('utf8');
  const payload = JSON.parse(json);
  const result: Envelope = { id: '', action: '' };
  for (const [name, value] of Object.entries(object(payload ?? {}))) {
    const key = name.toLowerCase();
    if (key === 'data') result.data = value;
    else if (key === 'error') {
      if (value != null && !result.error) checkErrorIntegers(json);
      result.error = value == null ? undefined : readError(value, result.error);
    } else if (value != null) {
      if (key === 'params') object(value);
      if (key === 'id' || key === 'action') result[key] = text(value);
    }
  }
  return result;
}

export function incoming({ action, data, error }: Envelope): MessageView | undefined {
  if (error || data == null || (action !== 'CREATE_MESSAGE' && action !== 'ACKNOWLEDGE_MESSAGE_RECEIPT')) return;
  const view: MessageView = {
    message_id: '',
    conversation_id: '',
    user_id: '',
    category: '',
    data_base64: '',
    representative_id: '',
    quote_message_id: '',
    status: '',
    source: '',
    created_at: '0001-01-01T00:00:00Z',
    updated_at: '0001-01-01T00:00:00Z',
  };
  for (const [name, value] of Object.entries(object(data))) {
    const key = name.toLowerCase() as keyof MessageView;
    if (value == null || !Object.hasOwn(view, key)) continue;
    view[key] = key === 'created_at' || key === 'updated_at' ? timestamp(value) : text(value);
  }
  return view.message_id ? view : undefined;
}

export function isRetryable({ code, status }: ApiError): boolean {
  return code === 429 || (code >= 500 && code < 600) || (status >= 500 && status < 600) || code === 7000 || code === 7001;
}

export function serverError(cause: unknown) {
  return new ResponseError(7000, 'Blaze server error.', 500, undefined, undefined, cause);
}
