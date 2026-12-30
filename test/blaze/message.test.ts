import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { DEFAULT_USER_AGENT } from '../../src/client/utils/user-agent';
import { peer, keys, message, incoming, receipt, pack, failure } from './helper';

it('holds a queued send until a loop subscribes successfully', async () => {
  const { client, open, connect } = await peer();
  const sent = client.sendPlainText(message, 'before loop');
  const first = await open();
  first.send({ id: first.list.id, error: { code: 403 } });
  expect(await first.done).toMatchObject({ code: 403 });
  const second = await connect();
  const request = await second.confirm();
  expect(request.params.data_base64).toBe(Buffer.from('before loop').toString('base64url'));
  await sent;
  await second.close();
});

it('processes fragmented messages in order and waits for the callback and READ before dispatching again', async () => {
  const { client, connect } = await peer();
  const data_base64 = randomBytes(96 * 1024).toString('base64url');
  const events: string[] = [];
  const { ws, request, close, send, next, confirm } = await connect({
    syncAck: () => true,
    async onMessage(msg, signal, userId) {
      expect(userId).toBe(keys.app_id);
      events.push(msg.category);
      if (msg.category === 'PLAIN_TEXT') {
        expect(msg.data_base64).toBe(data_base64);
        await client.sendPlainText(msg, 'hello', { signal });
        events.push('replied');
      }
    },
    onAckReceipt(msg) {
      events.push(msg.status);
    },
  });
  expect(request.headers['user-agent']).toBe(DEFAULT_USER_AGENT);
  const bytes = pack({ ...incoming, data: { ...message, data_base64 } });
  ws.send(bytes.subarray(0, 13), { fin: false });
  ws.send(bytes.subarray(13), { fin: true });
  send({ ...incoming, data: { ...message, source: receipt, status: 'DELIVERED' } });
  send({ action: receipt, data: { ...message, category: 'SYSTEM_ACCOUNT_SNAPSHOT' } });
  const reply = await next();
  expect(events).toEqual(['PLAIN_TEXT']);
  expect(reply.params.data_base64).toBe('aGVsbG8');
  send({ id: reply.id, action: 'CREATE_MESSAGE', data: { message_id: 'response' } });
  const read = await next();
  expect(read).toMatchObject({ action: receipt, params: { message_id: 'm', status: 'READ' } });
  expect(events).toEqual(['PLAIN_TEXT', 'replied']);
  send({ id: read.id });
  const second = await confirm();
  expect(events).toEqual(['PLAIN_TEXT', 'replied', 'DELIVERED', 'SYSTEM_ACCOUNT_SNAPSHOT']);
  expect(second).toMatchObject({ action: receipt, params: read.params });
  await close();
});

it.each([undefined, () => false])('dispatches the next message without READ when syncAck is omitted or returns false (case %#)', async syncAck => {
  const { connect } = await peer();
  const delivered: string[] = [];
  const finished = new Error('finished');
  const { send, done, next } = await connect({
    syncAck,
    onMessage(msg) {
      delivered.push(msg.message_id);
      if (msg.message_id === 'next') throw finished;
    },
  });
  send(incoming);
  send({ ...incoming, data: { message_id: 'next' } });
  expect(await Promise.race([done, next()])).toBe(finished);
  expect(delivered).toEqual([message.message_id, 'next']);
});

it('calls syncAck once after each successful onMessage and skips receipts', async () => {
  const { connect } = await peer();
  let current = '';
  const syncAck = vi.fn(() => current === 'read');
  const { send, confirm, close } = await connect({
    syncAck,
    async onMessage(msg) {
      await Promise.resolve();
      current = msg.message_id;
    },
  });
  send({ ...incoming, data: { message_id: 'receipt', source: receipt } });
  send({ ...incoming, data: { message_id: 'skip' } });
  send({ ...incoming, data: { message_id: 'read' } });
  expect(await confirm()).toMatchObject({ action: receipt, params: { message_id: 'read', status: 'READ' } });
  expect(syncAck.mock.results.map(result => result.value)).toEqual([false, true]);
  await close();
});

it('skips syncAck when onMessage fails', async () => {
  const { connect } = await peer();
  const syncAck = vi.fn(() => true);
  const error = new Error('message failed');
  const { send, done } = await connect({
    syncAck,
    async onMessage() {
      throw error;
    },
  });
  send(incoming);
  expect(await done).toBe(error);
  expect(syncAck).not.toHaveBeenCalled();
});

it('stops the loop if syncAck throws', async () => {
  const { connect } = await peer();
  const error = new Error('ack decision failed');
  const { send, done } = await connect({
    onMessage() {},
    syncAck() {
      throw error;
    },
  });
  send(incoming);
  expect(await done).toBe(error);
});

it('rejects boolean syncAck before connecting', async () => {
  const { client } = await peer();
  // @ts-expect-error JavaScript callers may still pass the former boolean option.
  await expect(client.loop({ onMessage() {}, syncAck: true })).rejects.toThrow('Blaze syncAck must be a method');
});

it('encodes the eight send helpers with Go-compatible payloads', async () => {
  const { client, connect } = await peer();
  const { confirm, close } = await connect();
  const raw = client.sendMessage({
    conversation_id: 'c',
    recipient_id: 'u',
    message_id: 'explicit',
    category: 'PLAIN_DATA',
    content: Uint8Array.of(251, 255),
    representative_id: 'r',
  });
  expect((await confirm()).params).toEqual({ conversation_id: 'c', recipient_id: 'u', message_id: 'explicit', category: 'PLAIN_DATA', data_base64: '-_8', representative_id: 'r' });
  await raw;

  const check = async (pending: Promise<void>, category: string, content: string) => {
    const frame = await confirm();
    await pending;
    expect(frame.action).toBe('CREATE_MESSAGE');
    expect(frame.params).toEqual({ conversation_id: 'c', recipient_id: 'u', message_id: expect.any(String), category, data_base64: Buffer.from(content).toString('base64url') });
  };
  await check(client.sendPlainText(message, '你好'), 'PLAIN_TEXT', '你好');
  await check(client.sendPost(message, 'post'), 'PLAIN_POST', 'post');
  await check(client.sendRecallMessage('c', 'u', 'recall'), 'MESSAGE_RECALL', '{"message_id":"recall"}');
  await check(client.sendContact('c', 'u', 'contact'), 'PLAIN_CONTACT', '{"user_id":"contact"}');
  const card = { title: '<Title>', action: 'a&b', description: 'desc\u2028', icon_url: 'icon', app_id: 'ignored' };
  await check(client.sendAppCard('c', 'u', card), 'APP_CARD', '{"action":"a\\u0026b","description":"desc\\u2028","icon_url":"icon","title":"\\u003cTitle\\u003e"}');
  const button = { color: '#fff', label: 'button', action: 'action' };
  await check(client.sendAppButton('c', 'u', button), 'APP_BUTTON_GROUP', '[{"action":"action","color":"#fff","label":"button"}]');
  const buttons = Array(18).fill({ label: 'last' });
  await check(client.sendGroupAppButton('c', 'u', buttons), 'APP_BUTTON_GROUP', JSON.stringify(Array(18).fill({ label: 'last', action: '', color: '' })));
  await expect(client.sendGroupAppButton('c', 'u', [...buttons, button])).rejects.toThrow(/18/);
  await close();
});

it('matches reversed replies to their requests and isolates a rejection', async () => {
  const { client, connect } = await peer();
  const { next, send, close } = await connect();
  const sent = client.sendPost(message, 'first');
  const rejected = failure(client.sendPost(message, 'second'));
  const first = await next();
  const second = await next();
  expect(second.id).not.toBe(first.id);
  expect(second.params.message_id).not.toBe(first.params.message_id);
  send({ id: second.id, error: { code: 403 } });
  send({ id: first.id });
  expect(await rejected).toMatchObject({ code: 403, requestId: second.id });
  await sent;
  await close();
});

it('routes deeply nested replies before interpreting message data and continues the loop', async () => {
  const { client, open } = await peer();
  const delivered = new Error('delivered');
  const { ws, list, done, send, next } = await open({
    onMessage(msg) {
      expect(msg.message_id).toBe('m');
      throw delivered;
    },
  });
  const deep = '['.repeat(8000) + '0' + ']'.repeat(8000);
  ws.send(gzipSync(`{"id":"${list.id}","action":"CREATE_MESSAGE","data":${deep}}`));
  const result = failure(client.sendPlainText(message, 'post'));
  const request = await next();
  ws.send(gzipSync(`{"id":"${request.id}","data":${deep},"error":{"code":403,"extra":{"status":5e2,"detail":${deep}}}}`));
  await expect(result).resolves.toMatchObject({ code: 403, extra: { status: 500, detail: expect.any(Array) } });
  send(incoming);
  expect(await done).toBe(delivered);
});

it.each(['LIST', 'READ', 'REPLY'])('keeps a %s API error even if a malformed frame follows immediately', async stage => {
  const { client, open } = await peer();
  const { ws, list, subscribe, next, done, send } = await open({
    syncAck: () => true,
    async onMessage(msg, signal) {
      if (stage === 'REPLY') await client.sendPost(msg, 'post', { signal });
    },
  });
  if (stage !== 'LIST') {
    subscribe();
    send(incoming);
  }
  const { id } = stage === 'LIST' ? list : await next();
  const error = { code: 403, status: 202, description: 'denied', extra: { reason: 'invalid' } };
  send({ id, error });
  ws.send('bad');
  expect(await done).toMatchObject({ ...error, requestId: id });
});

it('reads a ready socket reply between a slow message and a buffered receipt', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const { client, connect } = await peer();
  const events: string[] = [];
  const finished = new Error('finished');
  const { send, next, done, request } = await connect({
    onMessage() {
      events.push('message');
      send({ id: pending.id });
      vi.advanceTimersByTime(1600);
    },
    onAckReceipt() {
      events.push('receipt');
      throw finished;
    },
  });
  const result = failure(
    client.sendPlainText(message, 'independent').then(() => {
      events.push('reply');
    }),
  );
  const pending = await next();
  request.socket.cork();
  send(incoming);
  send({ ...incoming, data: { message_id: 'receipt', source: receipt } });
  request.socket.uncork();
  expect(await done).toBe(finished);
  expect(events).toEqual(['message', 'reply', 'receipt']);
  expect(await result).toBeUndefined();
});

it('dispatches buffered receipts before new deliveries on the next loop after a listener error', async () => {
  const { client, connect } = await peer();
  const error = new Error('listener failed');
  const deliveries: string[] = [];
  const first = await connect({
    syncAck: () => true,
    async onMessage(msg, signal) {
      deliveries.push(msg.message_id);
      await client.sendPlainText(msg, 'inside callback', { signal });
      throw error;
    },
  });
  first.send({ ...incoming, data: { ...message, message_id: 'a' } });
  const reply = await first.next();
  const outgoing = vi.fn();
  first.ws.on('message', outgoing);
  // The reader must have accepted b by the time the callback sees its reply.
  first.send({ ...incoming, data: { message_id: 'b', source: receipt } });
  first.send({ id: reply.id });
  expect(await first.done).toBe(error);
  if (first.ws.readyState !== WebSocket.CLOSED) await once(first.ws, 'close');
  expect(outgoing).not.toHaveBeenCalled();

  const second = await connect({
    syncAck: () => true,
    onAckReceipt(msg) {
      deliveries.push(msg.message_id);
    },
    onMessage(msg) {
      deliveries.push(msg.message_id);
    },
  });
  second.send({ ...incoming, data: { message_id: 'c' } });
  const read = await second.confirm();
  expect(read).toMatchObject({ action: receipt, params: { message_id: 'c', status: 'READ' } });
  await second.close();
  expect(deliveries).toEqual(['a', 'b', 'c']);
});

it('retains a buffered delivery when cancellation wins before the next callback', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const { open, connect } = await peer();
  const stop = new AbortController();
  const deliveries: string[] = [];
  const first = await open(
    {
      onMessage(msg, signal) {
        deliveries.push(msg.message_id + ':' + signal.aborted);
        // Let dispatch finish this callback and start waiting for the next one.
        if (msg.message_id === 'one') queueMicrotask(() => queueMicrotask(() => stop.abort()));
      },
    },
    stop.signal,
  );
  first.send({ ...incoming, data: { message_id: 'one' } });
  first.send({ ...incoming, data: { message_id: 'two' } });
  first.subscribe();
  expect(await first.done).toBe(stop.signal.reason);
  expect(deliveries).toEqual(['one:false']);
  const second = await connect({
    onMessage(msg, signal) {
      deliveries.push(msg.message_id + ':' + signal.aborted);
      if (msg.message_id === 'end') throw new Error('done');
    },
  });
  second.send({ ...incoming, data: { message_id: 'end' } });
  expect(await second.done).toMatchObject({ message: 'done' });
  expect(deliveries).toEqual(['one:false', 'two:false', 'end:false']);
});
