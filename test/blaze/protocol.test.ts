import { deflateSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decode, encode, incoming } from '../../src/blaze/protocol';

const frame = (value: unknown) => gzipSync(JSON.stringify(value));
const read = (data: unknown, action = 'CREATE_MESSAGE') => incoming(decode(frame({ action, data })));

describe('Blaze wire format', () => {
  it('passes JSON bytes without empty params to the socket writer', () => {
    const request = encode('tx', 'LIST_PENDING_MESSAGES');
    expect(JSON.parse(request.toString())).toEqual({ id: 'tx', action: 'LIST_PENDING_MESSAGES' });
  });

  it('accepts fragmented messages beyond the default WebSocket reader size', () => {
    const data = { message_id: 'm', data_base64: 'a'.repeat(2 * 1024 * 1024) };
    const bytes = frame({ action: 'CREATE_MESSAGE', data });
    expect(incoming(decode([bytes.subarray(0, 5), bytes.subarray(5)]))).toMatchObject(data);
  });

  it('checks the checksum before exposing a transaction response', () => {
    const bytes = frame({ id: 'tx', action: 'CREATE_MESSAGE' });
    const bad = Buffer.from(bytes);
    bad[bad.length - 8] ^= 1;
    for (const input of [bad, bytes.subarray(0, -1), deflateSync('{}'), Buffer.from('{}'), gzipSync('{')]) {
      expect(() => decode(input)).toThrow();
    }
  });

  it.each([{ id: 42 }, { action: [] }, { params: [] }, { error: 1 }, { error: { code: '429' } }, { error: { status: 2.1 } }, { error: { description: {} } }])(
    'rejects invalid typed envelope fields %j',
    value => {
      expect(() => decode(frame(value))).toThrow(TypeError);
    },
  );

  it('keeps transaction data opaque until routing, including data from unknown actions', () => {
    expect(decode(frame({ id: 't', data: ['result'] })).data).toEqual(['result']);
    expect(read(['result'], 'OTHER')).toBeUndefined();
    expect(incoming(decode(frame({ action: 'CREATE_MESSAGE', error: { code: 403 }, data: { message_id: 'm' } })))).toBeUndefined();
    for (const empty of [undefined, null, {}, { message_id: null }, { message_id: '' }]) expect(read(empty)).toBeUndefined();
  });

  it('provides Go zero values for absent or null fields and accepts new categories', () => {
    expect(read({ message_id: 'm', source: null, created_at: null, category: 'NEW_CATEGORY', unknown: 123 })).toEqual({
      message_id: 'm',
      conversation_id: '',
      user_id: '',
      category: 'NEW_CATEGORY',
      status: '',
      source: '',
      quote_message_id: '',
      representative_id: '',
      data_base64: '',
      created_at: '0001-01-01T00:00:00Z',
      updated_at: '0001-01-01T00:00:00Z',
    });
    const updated_at = '2024-02-29T09:15:59.123456789+08:00';
    expect(read({ message_id: 'm', updated_at }, 'ACKNOWLEDGE_MESSAGE_RECEIPT')?.updated_at).toBe(updated_at);
  });

  it.each([{ source: 1 }, { user_id: [] }, { message_id: 1 }, { created_at: '2024-02-30T00:00:00Z' }, { updated_at: 'invalid' }])('rejects invalid message fields %j', fields => {
    expect(() => read({ message_id: 'm', ...fields })).toThrow(TypeError);
  });
});

it('matches Go struct fields without changing arbitrary JSON objects', () => {
  const envelope = decode(frame({ ID: 'tx', AcTiOn: 'CREATE_MESSAGE', Data: { MESSAGE_ID: 'last', USER_ID: 'u', CATEGORY: 'PLAIN_TEXT', CREATED_AT: '2024-01-01T00:00:00Z' } }));
  expect(envelope.id).toBe('tx');
  expect(incoming(envelope)).toMatchObject({ message_id: 'last', user_id: 'u', category: 'PLAIN_TEXT', created_at: '2024-01-01T00:00:00Z' });
  const reply = decode(frame({ Id: 'tx', DATA: { CamelCase: 2 }, ERROR: { CODE: 400, STATUS: 202, DESCRIPTION: 'invalid', EXTRA: { MyField: 1 } } }));
  expect(reply.data).toEqual({ CamelCase: 2 });
  expect(reply.error).toEqual({ code: 400, status: 202, description: 'invalid', extra: { MyField: 1 } });
  expect(() => decode(frame({ ERROR: { CODE: '400' } }))).toThrow(TypeError);
});

it('treats JSON null as an empty Go envelope', () => {
  expect(incoming(decode(frame(null)))).toBeUndefined();
});

it('checks integer spelling only on direct error fields, including escaped names', () => {
  const parse = (raw: string) => decode(gzipSync(raw));
  expect(() => parse(String.raw`{"\u0065rror":{"\u0063ode":4.29e2}}`)).toThrow(TypeError);
  expect(() => parse('{"error":{"status":500.0},"Error":null}')).toThrow(TypeError);
  const description = 'nested ] } "error": {"status": 5e2} \\';
  const reply = parse(`{"data":[{"code":4.29e2}],"error":{"description":${JSON.stringify(description)},"extra":{"status":5e2},"code":403}}`);
  expect(reply.error).toMatchObject({ code: 403, description, extra: { status: 500 } });
});

it.each(['429.0', '4.29e2', '5E+2', '500.00000000000000001'])('rejects non-integer error tokens %s without changing opaque data', raw => {
  const parse = (content: string) => decode(gzipSync(content));
  for (const field of ['code', 'STATUS']) {
    expect(() => parse(`{"id":"tx","error":{"${field}":${raw}}}`)).toThrow(TypeError);
  }
  const valid = parse(`{"id":"tx","error":{"code":429,"extra":{"status":${raw}}},"data":{"error":{"code":${raw}}}}`);
  expect(valid.error).toMatchObject({ code: 429, extra: { status: Number(raw) } });
  expect(valid.data).toEqual({ error: { code: Number(raw) } });
});

it('applies differently cased struct fields in order and respects null on pointer and scalar fields', () => {
  const source = 'ACKNOWLEDGE_MESSAGE_RECEIPT';
  expect(read({ message_id: 'a', MESSAGE_ID: null, source, Source: null, user_id: 'first', USER_ID: 'second' })).toMatchObject({ message_id: 'a', source, user_id: 'second' });
  expect(() => read({ message_id: 'a', source: 1, Source: source })).toThrow(TypeError);
  const error = { code: 429, status: 202, extra: { Keep: true } };
  expect(decode(frame({ error, Error: { Description: 'slow', Code: null } })).error).toEqual({ ...error, description: 'slow' });
  expect(decode(frame({ error, Error: null })).error).toBeUndefined();
  expect(decode(frame({ error, Error: null, ERROR: { code: 403 } })).error).toMatchObject({ code: 403, status: 0 });
});
