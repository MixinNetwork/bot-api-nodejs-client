import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { getEventListeners, on, once } from 'node:events';
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync, gunzipSync } from 'node:zlib';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { BlazeClient, BlazeCloseError, type BlazeHandler } from '../../src/blaze';
import { MessageContext } from '../../src/blaze/context';
import { readPump, run } from '../../src/blaze/transport';
import { DEFAULT_USER_AGENT } from '../../src/client/utils/user-agent';

const keys = { app_id: randomUUID(), session_id: randomUUID(), session_private_key: randomBytes(32).toString('hex') };
const message = { message_id: 'm', conversation_id: 'c', user_id: 'u', category: 'PLAIN_TEXT' };
const incoming = { action: 'CREATE_MESSAGE', data: message };
const receipt = 'ACKNOWLEDGE_MESSAGE_RECEIPT';
const pack = (obj: unknown) => gzipSync(JSON.stringify(obj));
const idle = { onMessage() {} };
const failure = (p: Promise<void>) => p.catch((error: unknown) => error);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function http(handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
}

// The peer decodes real binary frames independently of the SDK.
async function peer(autoPong = true) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong, perMessageDeflate: true });
  await once(server, 'listening');
  onTestFinished(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/blaze?x=1';
  const connect = async (client: ReturnType<typeof BlazeClient>, handler: BlazeHandler = idle, signal?: AbortSignal) => {
    const connection = once(server, 'connection');
    const done = failure(client.loop(handler, { signal }));
    const [ws, request] = (await connection) as [WebSocket, IncomingMessage];
    const frames = on(ws, 'message');
    const next = async () => {
      const frame = await frames.next();
      if (frame.done) throw new Error('Unexpected end of Blaze frames');
      const [buffer, binary] = frame.value;
      expect(binary).toBe(true);
      return JSON.parse(gunzipSync(buffer).toString()) as { id: string; action: string; params: Record<string, string> };
    };
    const list = await next();
    expect(list).toEqual({ id: expect.any(String), action: 'LIST_PENDING_MESSAGES' });
    const send = (obj: unknown) => ws.send(pack(obj));
    const subscribe = () => send({ id: list.id });
    return { done, ws, request, next, list, send, subscribe };
  };
  return { url, connect, server };
}

it('signs each upgrade, owns its headers and protocol, and leaves custom options untouched', async () => {
  const { url, connect } = await peer();
  const dialOptions = {
    headers: {
      'X-Test': ['a', 'b'],
      authorization: 'ignored',
      'X-Request-ID': 'ignored',
      'user-agent': 'ignored',
      'Sec-WebSocket-Protocol': 'ignored',
      'Sec-WebSocket-Extensions': 'ignored',
    },
    perMessageDeflate: true,
    finishRequest: vi.fn(),
  };
  const client = BlazeClient(keys, { url, dialOptions, userAgent: 'bot/1' });
  const ids = new Set();
  for (let i = 0; i < 2; i++) {
    const { ws, request, done, subscribe } = await connect(client);
    const h = request.headers;
    expect(request.url).toBe('/blaze?x=1');
    expect(ws.protocol).toBe('Mixin-Blaze-1');
    expect(ws.extensions).toBe('permessage-deflate');
    expect(h['x-test']).toBe('a, b');
    expect(h['user-agent']).toBe('bot/1');
    expect(h.authorization).toMatch(/^Bearer /);
    const claims = JSON.parse(Buffer.from(h.authorization!.split('.')[1], 'base64url').toString());
    expect(claims).toMatchObject({ uid: keys.app_id, sid: keys.session_id, jti: h['x-request-id'], sig: createHash('sha256').update('GET/blaze?x=1').digest('hex') });
    ids.add(claims.jti);
    subscribe();
    ws.close(1000, 'done');
    expect(await done).toBeInstanceOf(BlazeCloseError);
  }
  expect(ids.size).toBe(2);
  expect(dialOptions.headers.authorization).toBe('ignored');
  expect(dialOptions.finishRequest).not.toHaveBeenCalled();
});

it.each([302, 401])('refuses HTTP %i without following redirects', async status => {
  const requests: string[] = [];
  const url = await http((req, res) => {
    requests.push(req.url!);
    res.writeHead(status, { Location: '/redirect' }).end();
  });
  await expect(BlazeClient(keys, { url }).loop(idle)).rejects.toMatchObject({ status });
  expect(requests).toEqual(['/']);
});

it('rejects pre-cancellation and invalid credentials before dialing, and cancels an active upgrade', async () => {
  const arrived = Promise.withResolvers<void>();
  let calls = 0;
  const url = await http(() => {
    calls++;
    arrived.resolve();
  });
  const client = BlazeClient(keys, { url });
  const stopped = AbortSignal.abort();
  const caller = new AbortController();
  const unsent = failure(client.sendPlainText(message, 'queued', { signal: caller.signal }));
  await expect(client.loop(idle, { signal: stopped })).rejects.toBe(stopped.reason);
  caller.abort(new Error('cancel only this send'));
  expect(await unsent).toBe(caller.signal.reason);
  await expect(BlazeClient({ ...keys, session_private_key: '' }, { url }).loop(idle)).rejects.toThrow(/keystore/);
  const ctrl = new AbortController();
  const done = failure(client.loop(idle, { signal: ctrl.signal }));
  await arrived.promise;
  ctrl.abort(new Error('cancel upgrade'));
  expect(await done).toBe(ctrl.signal.reason);
  expect(calls).toBe(1);
});

it('subscribes first, handles fragmented messages in order and waits for each READ response', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const sent = client.sendPlainText(message, 'before loop');
  const data_base64 = randomBytes(96 * 1024).toString('base64url');
  const events: string[] = [];
  const { ws, request, done, send, subscribe, next } = await connect(client, {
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
  expect(ws.extensions).toBe('');
  const bytes = pack({ ...incoming, data: { ...message, data_base64 } });
  ws.send(bytes.subarray(0, 13), { fin: false });
  ws.send(bytes.subarray(13), { fin: true });
  send({ ...incoming, data: { ...message, source: receipt, status: 'DELIVERED' } });
  send({ action: receipt, data: { ...message, category: 'SYSTEM_ACCOUNT_SNAPSHOT' } });
  subscribe();
  const first = await next();
  expect(first.params.data_base64).toBe(Buffer.from('before loop').toString('base64url'));
  const reply = await next();
  expect(events).toEqual(['PLAIN_TEXT']);
  expect(reply.params.data_base64).toBe('aGVsbG8');
  send({ id: reply.id, action: 'CREATE_MESSAGE', data: { message_id: 'response' } });
  const read = await next();
  expect(read).toMatchObject({ action: receipt, params: { message_id: 'm', status: 'READ' } });
  send({ id: first.id });
  await sent;
  expect(events).toEqual(['PLAIN_TEXT', 'replied']);
  send({ id: read.id });
  const second = await next();
  expect(events).toEqual(['PLAIN_TEXT', 'replied', 'DELIVERED', 'SYSTEM_ACCOUNT_SNAPSHOT']);
  expect(second).toMatchObject({ action: receipt, params: read.params });
  send({ id: second.id });
  ws.close(1001, 'restart');
  expect(await done).toMatchObject({ name: 'BlazeCloseError', code: 1001, reason: 'restart' });
});

it('routes deeply nested replies before interpreting message data and continues the loop', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const delivered = new Error('delivered');
  const { ws, list, done, send, next } = await connect(client, {
    onMessage(msg) {
      expect(msg.message_id).toBe('m');
      throw delivered;
    },
  });
  const deep = '['.repeat(8000) + '0' + ']'.repeat(8000);
  ws.send(gzipSync(`{"id":"${list.id}","action":"CREATE_MESSAGE","data":${deep}}`));
  const result = failure(client.sendPlainText(message, 'post'));
  const request = await Promise.race([next(), done.then(error => Promise.reject(error))]);
  ws.send(gzipSync(`{"id":"${request.id}","data":${deep},"error":{"code":403,"extra":{"status":5e2,"detail":${deep}}}}`));
  await expect(result).resolves.toMatchObject({ code: 403, extra: { status: 500, detail: expect.any(Array) } });
  send(incoming);
  expect(await done).toBe(delivered);
});

it('matches Go helper payloads and correlates out-of-order responses by id', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const ctrl = new AbortController();
  const { subscribe, next, send, done } = await connect(client, idle, ctrl.signal);
  subscribe();
  const card = { title: '<Title>', action: 'https://example.org?a=1&b=2', description: 'desc\u2028', icon_url: 'icon', app_id: 'ignored' };
  const button = { color: '#fff', label: 'button', action: 'action' };
  const buttons = [...Array(17).fill(button), { label: 'last' }];
  await expect(client.sendGroupAppButton('c', 'u', [...buttons, button])).rejects.toThrow(/18/);
  const results = Promise.all([
    client.sendMessage({ conversation_id: 'c', recipient_id: 'u', message_id: 'explicit', category: 'PLAIN_DATA', content: Uint8Array.of(251, 255), representative_id: 'r' }),
    client.sendPlainText(message, '你好'),
    client.sendPost(message, 'post'),
    client.sendRecallMessage('c', 'u', 'recall'),
    client.sendContact('c', 'u', 'contact'),
    client.sendAppCard('c', 'u', card),
    client.sendAppButton('c', 'u', button),
    client.sendGroupAppButton('c', 'u', buttons),
  ]);
  const calls = await Promise.all(Array.from({ length: 8 }, next));
  expect(new Set(calls.map(c => c.id)).size).toBe(8);
  expect(new Set(calls.map(c => c.params.message_id)).size).toBe(8);
  expect(calls[0].params).toEqual({ conversation_id: 'c', recipient_id: 'u', message_id: 'explicit', category: 'PLAIN_DATA', data_base64: '-_8', representative_id: 'r' });
  const expected = [
    ['PLAIN_TEXT', '你好'],
    ['PLAIN_POST', 'post'],
    ['MESSAGE_RECALL', '{"message_id":"recall"}'],
    ['PLAIN_CONTACT', '{"user_id":"contact"}'],
    ['APP_CARD', '{"action":"https://example.org?a=1\\u0026b=2","description":"desc\\u2028","icon_url":"icon","title":"\\u003cTitle\\u003e"}'],
    ['APP_BUTTON_GROUP', '[{"action":"action","color":"#fff","label":"button"}]'],
    ['APP_BUTTON_GROUP', '[' + Array(17).fill('{"label":"button","action":"action","color":"#fff"}').join(',') + ',{"label":"last","action":"","color":""}]'],
  ];
  for (const [index, [category, content]] of expected.entries()) {
    const call = calls[index + 1];
    expect(call.action).toBe('CREATE_MESSAGE');
    expect(call.params).toEqual({
      conversation_id: 'c',
      recipient_id: 'u',
      message_id: expect.any(String),
      category,
      data_base64: Buffer.from(content).toString('base64url'),
    });
  }
  for (const { id } of calls.reverse()) send({ id, data: ['ok'] });
  await results;
  ctrl.abort();
  expect(await done).toBe(ctrl.signal.reason);
});

it('discards late replies and isolates rejected sends from the active connection', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const onMessage = vi.fn();
  const { ws, send, subscribe, next, done } = await connect(client, { onMessage });
  subscribe();
  const ac = new AbortController();
  const cancelled = failure(client.sendPost(message, 'cancel', { signal: ac.signal }));
  const first = await next();
  ac.abort();
  expect(await cancelled).toBe(ac.signal.reason);
  send({ ...incoming, id: first.id });
  const rejected = failure(client.sendPost(message, 'reject'));
  const second = await next();
  send({ id: second.id, error: { code: 403, status: 202, description: 'denied', extra: 42 } });
  expect(await rejected).toMatchObject({ code: 403, status: 202, extra: 42, requestId: second.id });
  const success = client.sendPost(message, 'ok');
  send({ id: (await next()).id });
  await success;
  expect(onMessage).not.toHaveBeenCalled();
  ws.close();
  await done;
});

it('reads a ready socket reply between a slow message and a buffered receipt', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const events: string[] = [];
  const finished = new Error('finished');
  const { send, subscribe, next, done, request } = await connect(client, {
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
  subscribe();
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

it('lets cancellation run after a slow receipt without taking the next buffered message', async () => {
  vi.useFakeTimers({ toFake: ['performance'] });
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const stop = new AbortController();
  const first = await connect(
    client,
    {
      onAckReceipt() {
        setImmediate(() => stop.abort());
        vi.advanceTimersByTime(26);
      },
      onMessage() {
        throw new Error('delivery before cancellation');
      },
    },
    stop.signal,
  );
  first.send({ ...incoming, data: { message_id: 'receipt', source: receipt } });
  first.send(incoming);
  first.subscribe();
  expect(await first.done).toBe(stop.signal.reason);

  const second = await connect(client, {
    onMessage(msg) {
      throw new Error(msg.message_id);
    },
  });
  second.subscribe();
  expect(await second.done).toMatchObject({ message: 'm' });
});

it('dispatches buffered receipts before new deliveries on the next loop after a listener error', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const error = new Error('listener failed');
  const deliveries: string[] = [];
  const first = await connect(client, {
    syncAck: () => true,
    async onMessage(msg, signal) {
      deliveries.push(msg.message_id);
      await client.sendPlainText(msg, 'inside callback', { signal });
      throw error;
    },
  });
  first.subscribe();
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

  const second = await connect(client, {
    syncAck: () => true,
    onAckReceipt(msg) {
      deliveries.push(msg.message_id);
    },
    onMessage(msg) {
      deliveries.push(msg.message_id);
    },
  });
  second.subscribe();
  second.send({ ...incoming, data: { message_id: 'c' } });
  const read = await second.next();
  expect(read).toMatchObject({ action: receipt, params: { message_id: 'c', status: 'READ' } });
  second.send({ id: read.id });
  second.ws.close();
  await second.done;
  expect(deliveries).toEqual(['a', 'b', 'c']);
});

it.each(['LIST', 'READ', 'REPLY'])('keeps a %s API error even if a malformed frame follows immediately', async stage => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const { ws, list, subscribe, next, done, send } = await connect(client, {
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

it.each(['text', 'checksum'])('cancels a running listener on a %s protocol error', async mode => {
  const { url, connect } = await peer();
  const started = Promise.withResolvers<void>();
  const { ws, done, subscribe, send } = await connect(BlazeClient(keys, { url }), {
    async onMessage(_, signal) {
      started.resolve();
      await once(signal, 'abort');
      signal.throwIfAborted();
    },
  });
  subscribe();
  send(incoming);
  await started.promise;
  const corrupt = pack(incoming);
  corrupt[corrupt.length - 8] ^= 1;
  ws.send(mode === 'text' ? 'hello' : corrupt);
  expect(await done).toMatchObject({ message: expect.stringMatching(mode === 'text' ? /binary/ : /data check/) });
});

function fakeDeadlines() {
  vi.useFakeTimers({ fakeNodeBuiltins: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
}

it.each([undefined, 0, 1250, 7000])('limits the handshake and releases HTTP with timeout %s', async handshakeTimeout => {
  const arrived = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const url = await http(req => {
    req.once('close', closed.resolve);
    arrived.resolve();
  });
  fakeDeadlines();
  const client = BlazeClient(keys, { url });
  client.setDialOptions({ handshakeTimeout });
  const done = failure(client.loop(idle));
  await arrived.promise;
  client.setDialOptions();
  const settled = vi.fn();
  void done.then(settled);
  await vi.advanceTimersByTimeAsync((handshakeTimeout || 5000) - 1);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await done).toMatchObject({ message: 'Blaze handshake timeout' });
  await closed.promise;
});

it('requires a matching pong and never overlaps heartbeats', async () => {
  const { url, connect } = await peer(false);
  fakeDeadlines();
  const ready = Promise.withResolvers<void>();
  const matched = Promise.withResolvers<void>();
  const { ws, subscribe, send, done } = await connect(BlazeClient(keys, { url }), {
    onMessage(msg) {
      if (msg.message_id === 'm') ready.resolve();
      else matched.resolve();
    },
  });
  subscribe();
  send(incoming);
  await ready.promise;
  const ping = once(ws, 'ping');
  await vi.advanceTimersByTimeAsync(9000);
  const [data] = await ping;
  ws.pong(data);
  send({ ...incoming, data: { message_id: 'after pong' } });
  await matched.promise;
  const second = once(ws, 'ping');
  await vi.advanceTimersByTimeAsync(9000);
  expect((await second)[0]).not.toEqual(data);
  const extra = vi.fn();
  ws.on('ping', extra);
  ws.pong(data);
  await vi.advanceTimersByTimeAsync(10000);
  expect(await done).toMatchObject({ message: 'Blaze pong timeout' });
  expect(extra).not.toHaveBeenCalled();
});

it('runs a pending heartbeat as soon as a late matching pong arrives', async () => {
  const { url, connect } = await peer(false);
  fakeDeadlines();
  const client = BlazeClient(keys, { url });
  const { ws, subscribe, next, send, done } = await connect(client);
  const pings: string[] = [];
  ws.on('ping', data => pings.push(data.toString()));
  subscribe();
  const ready = client.sendPost(message, 'ready');
  send({ id: (await next()).id });
  await ready;
  const first = once(ws, 'ping');
  await vi.advanceTimersByTimeAsync(9000);
  await first;
  // A second tick has occurred at 18s. The first ping expires at 19s.
  await vi.advanceTimersByTimeAsync(9500);
  expect(pings).toEqual(['1']);
  ws.pong('1');
  const barrier = once(ws, 'pong');
  ws.ping();
  await barrier;
  const after = client.sendPost(message, 'after pong');
  send({ id: (await next()).id });
  await after;
  expect(pings).toEqual(['1', '2']);
  ws.close();
  await done;
});

it('coalesces missed ticks across consecutive slow Pongs without changing the next deadline', async () => {
  const { url, connect } = await peer(false);
  fakeDeadlines();
  const client = BlazeClient(keys, { url });
  const { ws, subscribe, send, next, done } = await connect(client);
  const barrier = async () => {
    const pending = client.sendPost(message, 'barrier');
    send({ id: (await next()).id });
    await pending;
  };
  subscribe();
  await barrier();
  const sent: string[] = [];
  ws.on('ping', data => sent.push(data.toString()));
  let ping = once(ws, 'ping');
  await vi.advanceTimersByTimeAsync(9000);
  for (let i = 1; i <= 14; i++) {
    const [payload] = await ping;
    expect(payload.toString()).toBe(String(i));
    ping = once(ws, 'ping');
    await vi.advanceTimersByTimeAsync(9800);
    ws.pong(payload);
  }
  ws.pong((await ping)[0]);
  await barrier();
  // At 146.2s only one of the two outstanding ticks has been retained.
  expect(sent).toHaveLength(15);
  ping = once(ws, 'ping');
  await vi.advanceTimersByTimeAsync(6800);
  expect((await ping)[0].toString()).toBe('16');
  ws.close();
  await done;
});

it('still terminates a stalled socket write after the caller cancels', async () => {
  const { url, connect } = await peer();
  fakeDeadlines();
  const ready = Promise.withResolvers<void>();
  const client = BlazeClient(keys, { url });
  const { subscribe, send, done } = await connect(client, { onMessage: () => ready.resolve() });
  subscribe();
  send(incoming);
  await ready.promise;
  const blocked = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(() => {});
  const ctrl = new AbortController();
  const pending = failure(client.sendPost(message, 'stalled', { signal: ctrl.signal }));
  await vi.advanceTimersByTimeAsync(0);
  expect(blocked).toHaveBeenCalledOnce();
  ctrl.abort();
  expect(await pending).toBe(ctrl.signal.reason);
  const queued = failure(client.sendPost(message, 'waiting'));
  await vi.advanceTimersByTimeAsync(3000);
  expect(await queued).toMatchObject({ code: 7000, status: 500 });
  expect(blocked).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(7000);
  expect(await done).toMatchObject({ message: 'Blaze write timeout' });
});

it('never acknowledges an unsuccessful receipt listener or dispatches the next message', async () => {
  const { url, connect } = await peer();
  const onMessage = vi.fn();
  const error = new Error('receipt failed');
  const { ws, subscribe, send, done } = await connect(BlazeClient(keys, { url }), {
    syncAck: () => true,
    onMessage,
    onAckReceipt: async () => {
      throw error;
    },
  });
  const outgoing = vi.fn();
  ws.on('message', outgoing);
  subscribe();
  send({ ...incoming, data: { ...message, source: receipt } });
  send(incoming);
  expect(await done).toBe(error);
  if (ws.readyState !== WebSocket.CLOSED) await once(ws, 'close');
  expect(onMessage).not.toHaveBeenCalled();
  expect(outgoing).not.toHaveBeenCalled();
});

it('propagates the caller cancellation reason to an active callback, its send and the loop', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const ctrl = new AbortController();
  const observed: unknown[] = [];
  const { subscribe, send, next, done } = await connect(
    client,
    {
      syncAck: () => true,
      async onMessage(msg, signal) {
        const error = await failure(client.sendPlainText(msg, 'waiting', { signal }));
        observed.push(error, signal.reason);
      },
    },
    ctrl.signal,
  );
  subscribe();
  send(incoming);
  expect((await next()).action).toBe('CREATE_MESSAGE');
  ctrl.abort(new Error('stop requested'));
  expect(await done).toBe(ctrl.signal.reason);
  expect(observed).toHaveLength(2);
  for (const error of observed) expect(error).toBe(ctrl.signal.reason);
});

it('cancels an idle connection without submitting more work', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const ctrl = new AbortController();
  const { ws, subscribe, send, next, done } = await connect(client, idle, ctrl.signal);
  subscribe();
  const sent = client.sendPlainText(message, 'ready');
  send({ id: (await next()).id });
  await sent;
  const closed = once(ws, 'close');
  ctrl.abort();
  expect(await done).toBe(ctrl.signal.reason);
  await closed;
});

it.each(['resume', 'timeout', 'cancel'])('handles a full delivery buffer on %s', async mode => {
  const { server, url } = await peer();
  const connected = once(server, 'connection');
  const socket = new WebSocket(url);
  await once(socket, 'open');
  const [sender] = (await connected) as [WebSocket];
  fakeDeadlines();
  const context = new MessageContext(1);
  const loop = new AbortController();
  const reader = readPump(socket, context, loop.signal).catch(error => loop.abort(error));
  const deliver = async (message_id: string) => {
    sender.send(pack({ action: 'CREATE_MESSAGE', data: { message_id } }));
    await once(socket, 'message');
    await vi.advanceTimersByTimeAsync(0);
  };
  await deliver('first');
  expect(socket.isPaused).toBe(false);
  await deliver('second');
  expect(socket.isPaused).toBe(true);
  if (mode === 'resume') {
    expect((await context.readBuffer.receive(loop.signal)).message_id).toBe('first');
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.isPaused).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(loop.signal.aborted).toBe(false);
    expect((await context.readBuffer.receive(loop.signal)).message_id).toBe('second');
    loop.abort();
  } else if (mode === 'timeout') {
    await vi.advanceTimersByTimeAsync(3000);
    expect(loop.signal.reason).toMatchObject({ message: 'Blaze delivery timeout' });
  } else {
    loop.abort();
  }
  await reader;
  expect(vi.getTimerCount()).toBe(0);
  expect(getEventListeners(loop.signal, 'abort')).toHaveLength(0);
  expect(socket.listenerCount('message')).toBe(0);
  socket.terminate();
});

it('keeps an independent send waiting across a rejected subscription until the next loop subscribes', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const caller = new AbortController();
  const pending = failure(client.sendPlainText(message, 'queued', { signal: caller.signal }));
  const first = await connect(client);
  first.send({ id: first.list.id, error: { code: 403, status: 202, description: 'rejected' } });
  expect(await first.done).toMatchObject({ code: 403 });
  const second = await connect(client);
  const barrier = failure(client.sendPlainText(message, 'second'));
  second.subscribe();
  const queued = await second.next();
  expect(queued.params.data_base64).toBe(Buffer.from('queued').toString('base64url'));
  second.send({ id: queued.id });
  expect(await pending).toBeUndefined();
  const after = await second.next();
  second.send({ id: after.id });
  expect(await barrier).toBeUndefined();
  second.ws.close();
  await second.done;
});

it('keeps in-flight transactions and cancelled IDs across loops without resending handed-off requests', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const first = await connect(client);
  first.subscribe();
  const sent = failure(client.sendPost(message, 'already sent'));
  const original = await first.next();
  const caller = new AbortController();
  const cancelled = failure(client.sendPost(message, 'cancelled', { signal: caller.signal }));
  const late = await first.next();
  caller.abort();
  expect(await cancelled).toBe(caller.signal.reason);
  first.ws.close(1001, 'restart');
  expect(await first.done).toMatchObject({ code: 1001 });

  const delivered = vi.fn();
  const second = await connect(client, { onMessage: delivered });
  second.subscribe();
  second.send({ ...incoming, id: late.id });
  second.send({ ...incoming, id: original.id });
  const barrier = failure(client.sendPost(message, 'new'));
  const request = await second.next();
  expect(request.params.data_base64).toBe(Buffer.from('new').toString('base64url'));
  second.send({ id: request.id });
  expect(await barrier).toBeUndefined();
  expect(await sent).toBeUndefined();
  expect(delivered).not.toHaveBeenCalled();
  second.ws.close();
  await second.done;
});

it('keeps the response deadline after disconnect, returning Go error 7000 to the independent sender', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  fakeDeadlines();
  const first = await connect(client);
  first.subscribe();
  const sent = failure(client.sendPost(message, 'in flight'));
  await first.next();
  first.ws.close(1001, 'restart');
  expect(await first.done).toMatchObject({ code: 1001 });
  await vi.advanceTimersByTimeAsync(3000);
  expect(await sent).toMatchObject({ status: 500, code: 7000 });
});

it('gives every blocked delivery its own deadline for a batch of six frames', async () => {
  const { server, url } = await peer();
  const connected = once(server, 'connection');
  // Keep all six gzip frames in the same socket read, as in the default Blaze dial.
  const socket = new WebSocket(url, { perMessageDeflate: false });
  await once(socket, 'open');
  const [sender, req] = (await connected) as [WebSocket, IncomingMessage];
  fakeDeadlines();
  const context = new MessageContext(1);
  const loop = new AbortController();
  const reader = readPump(socket, context, loop.signal).catch(error => loop.abort(error));
  const received = once(socket, 'message');
  req.socket.cork();
  for (let i = 1; i <= 6; i++) sender.send(pack({ action: 'CREATE_MESSAGE', data: { message_id: String(i) } }));
  req.socket.uncork();
  await received;
  for (let i = 1; i <= 6; i++) {
    await vi.advanceTimersByTimeAsync(800);
    expect(loop.signal.aborted).toBe(false);
    expect((await context.readBuffer.receive(loop.signal)).message_id).toBe(String(i));
  }
  loop.abort();
  await reader;
  socket.terminate();
});

it.each(['cancel', 'timeout'])('keeps a blocked delivery subject to %s when Close follows it', async mode => {
  const { server, url } = await peer();
  const connected = once(server, 'connection');
  const context = new MessageContext(1);
  const loop = new AbortController();
  const started = Promise.withResolvers<void>();
  const done = failure(
    run(
      context,
      loop,
      keys,
      { url },
      {
        async onMessage(_, signal) {
          started.resolve();
          await once(signal, 'abort');
        },
      },
    ),
  );
  const [ws, request] = (await connected) as [WebSocket, IncomingMessage];
  const [list] = await once(ws, 'message');
  ws.send(pack({ id: JSON.parse(gunzipSync(list).toString()).id }));
  ws.send(pack(incoming));
  await started.promise;
  fakeDeadlines();
  const closed = once(ws, 'close');
  request.socket.cork();
  ws.send(pack({ ...incoming, data: { message_id: 'queued' } }));
  ws.send(pack({ ...incoming, data: { message_id: 'blocked' } }));
  ws.close(1001, 'restart');
  request.socket.uncork();
  await closed;
  await vi.advanceTimersByTimeAsync(2999);
  expect(loop.signal.aborted).toBe(false);
  if (mode === 'cancel') loop.abort(new Error('caller stopped'));
  else await vi.advanceTimersByTimeAsync(1);
  expect(await done).toMatchObject({ message: mode === 'cancel' ? 'caller stopped' : 'Blaze delivery timeout' });
  expect((await context.readBuffer.receive(new AbortController().signal)).message_id).toBe('queued');
  expect(context.readBuffer.length).toBe(0);
});

it.each([false, true])('keeps peer close status and reason when the final delivery and close arrive together (syncAck=%s)', async syncAck => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const { ws, subscribe, done, next, send, request } = await connect(client, { ...idle, syncAck: () => syncAck });
  subscribe();
  const ready = client.sendPlainText(message, 'ready');
  send({ id: (await next()).id });
  await ready;
  request.socket.cork();
  send(incoming);
  ws.close(1001, 'server restart');
  request.socket.uncork();
  expect(await done).toMatchObject({ name: 'BlazeCloseError', code: 1001, reason: 'server restart' });
});

it.each(['', 'mixin-blaze-1', 'unrelated'])('matches Go when the upgrade selects "%s"', async selected => {
  const { server, url } = await peer();
  server.on('headers', headers => {
    const index = headers.findIndex(s => /^sec-websocket-protocol:/i.test(s));
    headers.splice(index, 1);
    if (selected) headers.push('Sec-WebSocket-Protocol: ' + selected);
  });
  const requests: string[] = [];
  server.on('connection', ws => {
    ws.on('message', buffer => {
      const req = JSON.parse(gunzipSync(buffer as Buffer).toString());
      requests.push(req.action);
      ws.send(pack({ id: req.id }));
      ws.close(1000, 'done');
    });
  });
  const end = await failure(BlazeClient(keys, { url }).loop(idle));
  if (selected === 'unrelated') {
    expect(requests).toEqual([]);
    expect(end).toMatchObject({ message: expect.stringMatching(/invalid subprotocol/) });
  } else {
    expect(end).toMatchObject({ name: 'BlazeCloseError', code: 1000 });
    expect(requests).toEqual(['LIST_PENDING_MESSAGES']);
  }
});

it('lets each loop subscribe and stop independently on the same client', async () => {
  const { url, server, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const firstAbort = new AbortController();
  const secondAbort = new AbortController();
  const handled = vi.fn();
  const first = await connect(client, { onMessage: handled }, firstAbort.signal);
  first.subscribe();
  const ready = client.sendPlainText(message, 'ready');
  first.send({ id: (await first.next()).id });
  await ready;

  const subscribed = Promise.withResolvers<string>();
  server.once('connection', ws => {
    ws.once('message', data => {
      const req = JSON.parse(gunzipSync(data as Buffer).toString());
      ws.send(pack({ id: req.id }));
      ws.send(pack(incoming));
      subscribed.resolve(req.action);
    });
  });
  const second = failure(client.loop({ onMessage: handled }, { signal: secondAbort.signal }));
  try {
    expect(await Promise.race([subscribed.promise, second])).toBe('LIST_PENDING_MESSAGES');
    await vi.waitFor(() => expect(handled).toHaveBeenCalledTimes(1));
    secondAbort.abort();
    expect(await second).toBe(secondAbort.signal.reason);
    const sent = client.sendPlainText(message, 'still running');
    first.send({ id: (await first.next()).id });
    await sent;
    expect(handled).toHaveBeenCalledTimes(1);
  } finally {
    firstAbort.abort();
    secondAbort.abort();
    await Promise.all([first.done, second]);
  }
  expect(await first.done).toBe(firstAbort.signal.reason);
});

it('restarts the same client five times after listener errors with clean loop resources', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const failure = new Error('listener stopped');
  const controller = new AbortController();
  fakeDeadlines();
  for (let i = 0; i < 5; i++) {
    const { subscribe, send, done } = await connect(
      client,
      {
        onMessage() {
          throw failure;
        },
      },
      controller.signal,
    );
    subscribe();
    send(incoming);
    expect(await done).toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  }
});

it('retries an independent send on the next subscribed loop with its original message ID', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  fakeDeadlines();
  const first = await connect(client);
  first.subscribe();
  const pending = failure(client.sendPost(message, 'retry me'));
  const rejected = await first.next();
  first.send({ id: rejected.id, error: { code: 429 } });
  first.ws.close(1001, 'restart');
  expect(await first.done).toMatchObject({ code: 1001 });
  const second = await connect(client);
  second.subscribe();
  const ready = client.sendPlainText(message, 'ready');
  second.send({ id: (await second.next()).id });
  await ready;
  const requests = vi.fn();
  second.ws.on('message', requests);
  await vi.advanceTimersByTimeAsync(2999);
  expect(requests).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const retry = await second.next();
  expect(retry.id).not.toBe(rejected.id);
  expect(retry.params).toEqual(rejected.params);
  second.send({ id: retry.id });
  expect(await pending).toBeUndefined();
  second.ws.close();
  await second.done;
});

it('snapshots signing credentials and the callback identity on construction', async () => {
  const { url, connect } = await peer();
  const input = { ...keys };
  const client = BlazeClient(input, { url });
  const delivered: string[] = [];
  for (let i = 0; i < 2; i++) {
    const { request, ws, done, subscribe, send } = await connect(client, {
      onMessage(_msg, _signal, uid) {
        delivered.push(uid);
        throw new Error('done');
      },
    });
    const claims = JSON.parse(Buffer.from(request.headers.authorization!.split('.')[1], 'base64url').toString());
    expect(claims).toMatchObject({ uid: keys.app_id, sid: keys.session_id });
    Object.assign(input, { app_id: randomUUID(), session_id: randomUUID(), session_private_key: randomBytes(32).toString('hex') });
    subscribe();
    send(incoming);
    expect(await done).toMatchObject({ message: 'done' });
    expect(delivered[i]).toBe(keys.app_id);
    if (ws.readyState !== WebSocket.CLOSED) await once(ws, 'close');
  }
});

it('signs with the session fields even if the input contains other credentials', async () => {
  const { url, connect } = await peer();
  const input = { ...keys, scope: 'PROFILE:READ', authorization_id: randomUUID() };
  const { request, ws, subscribe, done } = await connect(BlazeClient(input, { url }));
  const claims = JSON.parse(Buffer.from(request.headers.authorization!.split('.')[1], 'base64url').toString());
  subscribe();
  ws.close();
  await done;
  expect(claims).toMatchObject({ uid: keys.app_id, sid: keys.session_id, scp: 'FULL' });
});

it('sets and clears the dial options for subsequent handshakes', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const custom = { headers: { 'X-Test': 'first' }, perMessageDeflate: true };
  client.setDialOptions(custom);
  custom.perMessageDeflate = false;
  const first = await connect(client);
  expect(first.request.headers['x-test']).toBe('first');
  expect(first.ws.extensions).toBe('permessage-deflate');
  first.subscribe();
  first.ws.close();
  await first.done;
  client.setDialOptions();
  const second = await connect(client);
  expect(second.request.headers['x-test']).toBeUndefined();
  expect(second.ws.extensions).toBe('');
  second.subscribe();
  second.ws.close();
  await second.done;
});

it('consults the current listener after each message, never for a receipt', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const events: string[] = [];
  let current = '';
  const { subscribe, next, send, done } = await connect(client, {
    onMessage(msg) {
      current = msg.message_id;
      events.push(current);
      if (current === 'end') throw new Error('end');
    },
    syncAck() {
      events.push('ack? ' + current);
      return current === 'read';
    },
    onAckReceipt() {
      events.push('receipt');
    },
  });
  subscribe();
  send({ ...incoming, data: { message_id: 'skip' } });
  send({ ...incoming, data: { message_id: 'receipt', source: receipt } });
  send({ ...incoming, data: { message_id: 'read' } });
  send({ ...incoming, data: { message_id: 'end' } });
  const read = await Promise.race([
    next(),
    done.then(error => {
      throw error;
    }),
  ]);
  expect(read).toMatchObject({ action: receipt, params: { message_id: 'read', status: 'READ' } });
  expect(events).toEqual(['skip', 'ack? skip', 'receipt', 'read', 'ack? read']);
  send({ id: read.id });
  expect(await done).toMatchObject({ message: 'end' });
});

it('keeps a receipt on its own callback when a later case variant is null', async () => {
  const { url, connect } = await peer();
  const { subscribe, send, done } = await connect(BlazeClient(keys, { url }), {
    onMessage() {
      throw new Error('unexpected message');
    },
    onAckReceipt() {
      throw new Error('receipt');
    },
    syncAck: () => true,
  });
  subscribe();
  send({ ...incoming, data: { ...message, source: receipt, Source: null } });
  expect(await done).toMatchObject({ message: 'receipt' });
});

it('returns a rejected transaction even if Error uses the Go field name', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const { subscribe, next, send, ws, done } = await connect(client);
  subscribe();
  const pending = failure(client.sendPost(message, 'post'));
  const { id } = await next();
  send({ id, Error: { Code: 403, Status: 202, Description: 'denied', Extra: { KeepCase: 'exact' } } });
  const result = await pending;
  ws.close();
  await done;
  expect(result).toMatchObject({ name: 'ResponseError', code: 403, status: 202, description: 'denied', extra: { KeepCase: 'exact' }, requestId: id });
});

it('returns the peer close if the connection closes before subscription is confirmed', async () => {
  const { url, server } = await peer();
  server.once('connection', socket => socket.close(1001, 'early close'));
  const client = BlazeClient(keys, { url });
  const done = failure(client.loop(idle, { signal: AbortSignal.timeout(1500) }));
  expect(await done).toMatchObject({ name: 'BlazeCloseError', code: 1001, reason: 'early close' });
});

it('ends the loop on the close frame even while the peer holds the TCP connection open', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const { ws, subscribe, next, send, done, request } = await connect(client, { ...idle, syncAck: () => true }, AbortSignal.timeout(1500));
  subscribe();
  const ready = client.sendPost(message, 'ready');
  send({ id: (await next()).id });
  await ready;
  request.socket.pause();
  try {
    request.socket.cork();
    send(incoming);
    ws.close(1001, 'restart');
    request.socket.uncork();
    expect(await done).toMatchObject({ name: 'BlazeCloseError', code: 1001, reason: 'restart' });
  } finally {
    request.socket.resume();
  }
});

it('does not let a closing connection take a send from a healthy writer', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const observed = Promise.withResolvers<void>();
  const listener = { onMessage: () => observed.resolve() };
  const first = await connect(client, listener);
  first.subscribe();
  const ready = client.sendPlainText(message, 'ready');
  first.send({ id: (await first.next()).id });
  await ready;
  const second = await connect(client, listener);
  second.subscribe();
  second.ws.ping();
  await once(second.ws, 'pong');
  const received: string[] = [];
  second.ws.on('message', raw => {
    const request = JSON.parse(gunzipSync(raw as Buffer).toString());
    received.push(Buffer.from(request.params.data_base64, 'base64url').toString());
    second.send({ id: request.id });
  });
  const socket = first.request.socket;
  socket.pause();
  try {
    socket.cork();
    first.send(incoming);
    first.ws.close(1001, 'restart');
    socket.uncork();
    await Promise.race([observed.promise, first.done]);
    const signal = AbortSignal.timeout(1500);
    await Promise.all(['one', 'two'].map(text => client.sendPlainText(message, text, { signal })));
    expect(received).toEqual(['one', 'two']);
  } finally {
    socket.resume();
    second.ws.close();
    await Promise.all([first.done, second.done]);
  }
});

it('shares one client between twelve loops without listener warnings or duplicated work', async () => {
  const { url, connect } = await peer();
  const client = BlazeClient(keys, { url });
  const warnings: Error[] = [];
  const record = (warning: Error) => {
    if (warning.name === 'MaxListenersExceededWarning') warnings.push(warning);
  };
  process.on('warning', record);
  const loops: Promise<unknown>[] = [];
  const controllers: AbortController[] = [];
  const deliveries: string[] = [];
  const sent: string[] = [];
  try {
    for (let i = 0; i < 12; i++) {
      const ctrl = new AbortController();
      controllers.push(ctrl);
      const { ws, done, subscribe, send } = await connect(
        client,
        {
          onMessage(msg) {
            deliveries.push(msg.message_id);
          },
        },
        ctrl.signal,
      );
      loops.push(done);
      ws.on('message', data => {
        const req = JSON.parse(gunzipSync(data as Buffer).toString());
        sent.push(req.params.message_id);
        send({ id: req.id });
      });
      subscribe();
      send({ ...incoming, data: { message_id: String(i) } });
    }
    await vi.waitFor(() => expect(deliveries).toHaveLength(12));
    await Promise.all(deliveries.map(id => client.sendPlainText(message, id)));
    expect(new Set(deliveries).size).toBe(12);
    expect(new Set(sent).size).toBe(12);
    expect(sent).toHaveLength(12);
    expect(warnings).toHaveLength(0);
  } finally {
    controllers.forEach(ctrl => ctrl.abort());
    await Promise.all(loops);
    process.off('warning', record);
  }
});
