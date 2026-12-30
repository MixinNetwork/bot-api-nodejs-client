import { createHash, randomUUID } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { BlazeClient, BlazeQueueOverflowError } from '../../src/blaze';
import { MessageContext } from '../../src/blaze/context';
import { readPump, run } from '../../src/blaze/transport';
import { peer, keys, message, incoming, pack, failure, idle, fakeDeadlines } from './helper';

async function http(handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
}

it('signs each handshake with the original session and resets custom dial options', async () => {
  const input = { ...keys, scope: 'PROFILE:READ', authorization_id: randomUUID() };
  const { client, connect } = await peer({ credentials: input, userAgent: 'bot/1' });
  input.app_id = randomUUID();
  const dialOptions = {
    headers: {
      'X-Test': ['a', 'b'],
      authorization: 'ignored',
      'X-Request-ID': 'ignored',
      'user-agent': 'ignored',
      'Sec-WebSocket-Protocol': 'ignored',
      'Sec-WebSocket-Extensions': 'ignored',
    },
    finishRequest: vi.fn(),
  };

  client.setDialOptions(dialOptions);
  const ids = new Set();
  for (const custom of [true, false]) {
    const { ws, request, close } = await connect();
    const h = request.headers;
    expect(request.url).toBe('/blaze?x=1');
    expect(ws.protocol).toBe('Mixin-Blaze-1');
    expect(h['sec-websocket-extensions']).toBeUndefined();
    expect(h['x-test']).toBe(custom ? 'a, b' : undefined);
    expect(h['user-agent']).toBe('bot/1');
    expect(h.authorization).toMatch(/^Bearer /);
    const claims = JSON.parse(Buffer.from(h.authorization!.split('.')[1], 'base64url').toString());
    expect(claims).toMatchObject({ uid: keys.app_id, sid: keys.session_id, scp: 'FULL', jti: h['x-request-id'], sig: createHash('sha256').update('GET/blaze?x=1').digest('hex') });
    ids.add(claims.jti);
    await close();
    client.setDialOptions();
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
  await expect(client.loop(idle, { signal: stopped })).rejects.toBe(stopped.reason);
  await expect(BlazeClient({ ...keys, session_private_key: '' }, { url }).loop(idle)).rejects.toThrow(/keystore/);
  const ctrl = new AbortController();
  const done = failure(client.loop(idle, { signal: ctrl.signal }));
  await arrived.promise;
  ctrl.abort(new Error('cancel upgrade'));
  expect(await done).toBe(ctrl.signal.reason);
  expect(calls).toBe(1);
});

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

it.each(['', 'mixin-blaze-1', 'unrelated'])('handles the negotiated subprotocol "%s"', async selected => {
  const { server, client, connect } = await peer();
  server.on('headers', headers => {
    const index = headers.findIndex(s => /^sec-websocket-protocol:/i.test(s));
    headers.splice(index, 1);
    if (selected) headers.push('Sec-WebSocket-Protocol: ' + selected);
  });
  if (selected === 'unrelated') {
    await expect(client.loop(idle)).rejects.toThrow(/invalid subprotocol/);
    return;
  }
  const { close } = await connect();
  await close();
});

it('coalesces delayed heartbeat ticks and times out on an unmatched Pong', async () => {
  const { client, connect } = await peer({ autoPong: false });
  fakeDeadlines();
  const { ws, done, confirm } = await connect();
  await Promise.all([client.sendPost(message, 'ready'), confirm()]);
  const firstPing = once(ws, 'ping');
  await vi.advanceTimersByTimeAsync(9000);
  const [first] = await firstPing;
  // A second heartbeat is due at 18s but must wait for the first Pong.
  const sent = vi.fn();
  ws.on('ping', sent);
  await vi.advanceTimersByTimeAsync(9500);
  expect(sent).not.toHaveBeenCalled();
  const secondPing = once(ws, 'ping');
  ws.pong(first);
  const [second] = await secondPing;
  expect(second).not.toEqual(first);
  ws.pong(first);
  await vi.advanceTimersByTimeAsync(10000);
  expect(await done).toMatchObject({ message: 'Blaze pong timeout' });
  expect(sent).toHaveBeenCalledOnce();
});

it('still terminates a stalled socket write after the caller cancels', async () => {
  const { client, connect } = await peer();
  fakeDeadlines();
  const ready = Promise.withResolvers<void>();
  const { send, done } = await connect({ onMessage: () => ready.resolve() });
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

it.each(['text', 'checksum'])('cancels a running listener on a %s protocol error', async mode => {
  const { connect } = await peer();
  const started = Promise.withResolvers<void>();
  const { ws, done, send } = await connect({
    async onMessage(_, signal) {
      started.resolve();
      // The loop must preserve the protocol error wrapped by the timer's AbortError.
      await delay(10_000, undefined, { signal });
    },
  });
  send(incoming);
  await started.promise;
  const corrupt = pack(incoming);
  corrupt[corrupt.length - 8] ^= 1;
  ws.send(mode === 'text' ? 'hello' : corrupt);
  expect(await done).toMatchObject({ message: expect.stringMatching(mode === 'text' ? /binary/ : /data check/) });
});

it('propagates the caller cancellation reason to an active callback, its send and the loop', async () => {
  const { client, connect } = await peer();
  const ctrl = new AbortController();
  const observed: unknown[] = [];
  const { send, next, done } = await connect(
    {
      syncAck: () => true,
      async onMessage(msg, signal) {
        const error = await failure(client.sendPlainText(msg, 'waiting', { signal }));
        observed.push(error, signal.reason);
      },
    },
    ctrl.signal,
  );
  send(incoming);
  expect((await next()).action).toBe('CREATE_MESSAGE');
  ctrl.abort(new Error('stop requested'));
  expect(await done).toBe(ctrl.signal.reason);
  expect(observed).toHaveLength(2);
  for (const error of observed) expect(error).toBe(ctrl.signal.reason);
});

it('continues routing READ and subscription replies when the shared inbox is full', async () => {
  const context = new MessageContext(1);
  const { open, connect } = await peer({ context });
  const received: string[] = [];
  const handler = {
    syncAck: () => true,
    onMessage({ message_id }: { message_id: string }) {
      received.push(message_id);
    },
  };
  const delivery = (message_id: string) => ({ ...incoming, data: { message_id } });
  const first = await connect(handler);
  first.send(delivery('a'));
  const ack = await first.next();
  expect(ack.params.message_id).toBe('a');
  first.send(delivery('b'));
  first.send(delivery('c'));
  first.send({ id: ack.id });
  expect((await first.next()).params.message_id).toBe('b');
  await first.close(1001, 'restart');
  expect(context.inbox.length).toBe(1);

  const second = await open(handler);
  second.send(delivery('d'));
  second.send(delivery('e'));
  second.subscribe();
  for (const id of ['c', 'd', 'e']) expect((await second.confirm()).params.message_id).toBe(id);
  await second.close();
  expect(received).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect(context.inbox.length).toBe(0);
});

it('applies the lookahead byte limit only when the inbox is full', async () => {
  const { connect } = await peer();
  const connection = await connect({ ...idle, syncAck: () => true });
  connection.send({ ...incoming, data: { message_id: 'large', data_base64: 'A'.repeat(8 * 1024 * 1024) } });
  expect((await connection.confirm()).params.message_id).toBe('large');
  await connection.close();
});

it.each(['messages', 'bytes'])('bounds lookahead by %s during subscription and preserves accepted messages', async limit => {
  const context = new MessageContext(1);
  const { open } = await peer({ context });
  const first = await open();
  const frame = pack(incoming);
  first.ws.send(frame); // Accepted into the inbox.
  first.ws.send(frame); // Waiting for the first free slot.
  if (limit === 'messages') {
    for (let i = 0; i < 1025; i++) first.ws.send(frame);
  } else {
    const large = pack({ ...incoming, data: { ...message, data_base64: 'A'.repeat(4 * 1024 * 1024) } });
    first.ws.send(large);
    first.ws.send(large);
  }
  expect(await first.done).toBeInstanceOf(BlazeQueueOverflowError);
  expect(context.inbox.length).toBe(1);
  const second = await open({ ...idle, syncAck: () => true });
  second.subscribe();
  expect((await second.confirm()).params.message_id).toBe('m');
  await second.close();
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
  const reader = readPump(socket, context, loop.signal, error => loop.abort(error));
  const deliver = async (message_id: string) => {
    sender.send(pack({ action: 'CREATE_MESSAGE', data: { message_id } }));
    await once(socket, 'message');
    await vi.advanceTimersByTimeAsync(0);
  };
  await deliver('first');
  expect(socket.isPaused).toBe(false);
  await deliver('second');
  expect(socket.isPaused).toBe(false);
  expect(context.inbox.length).toBe(1);
  if (mode === 'resume') {
    expect(context.inbox.take(loop.signal)?.message_id).toBe('first');
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.isPaused).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(loop.signal.aborted).toBe(false);
    expect(context.inbox.take(loop.signal)?.message_id).toBe('second');
    loop.abort();
  } else {
    await deliver('third');
    if (mode === 'timeout') {
      await vi.advanceTimersByTimeAsync(3000);
      expect(loop.signal.reason).toMatchObject({ message: 'Blaze delivery timeout' });
    } else {
      loop.abort();
    }
    const next = new AbortController().signal;
    expect(context.inbox.take(next)?.message_id).toBe('first');
    expect(context.inbox.length).toBe(0);
  }
  await reader;
  expect(vi.getTimerCount()).toBe(0);
  expect(getEventListeners(loop.signal, 'abort')).toHaveLength(0);
  expect(socket.listenerCount('message')).toBe(0);
  socket.terminate();
});

it('lets a blocked delivery time out even when a Close frame follows it', async () => {
  const { server, url } = await peer();
  const connected = once(server, 'connection');
  const context = new MessageContext(1);
  fakeDeadlines();
  const done = failure(run(context, keys, { url }, idle));
  const [ws, request] = (await connected) as [WebSocket, IncomingMessage];
  // Hold the subscription so dispatch cannot drain the one-slot buffer.
  await once(ws, 'message');
  const closed = once(ws, 'close');
  request.socket.cork();
  ws.send(pack(incoming));
  ws.send(pack({ ...incoming, data: { message_id: 'blocked' } }));
  ws.close(1001, 'restart');
  request.socket.uncork();
  await closed;
  await vi.advanceTimersByTimeAsync(3000);
  expect(await done).toMatchObject({ message: 'Blaze delivery timeout' });
  expect(context.inbox.length).toBe(1);
});

it('returns the peer close if the connection closes before subscription is confirmed', async () => {
  const { client, server } = await peer();
  server.once('connection', socket => socket.close(1001, 'early close'));
  const done = failure(client.loop(idle, { signal: AbortSignal.timeout(1500) }));
  expect(await done).toMatchObject({ name: 'BlazeCloseError', code: 1001, reason: 'early close' });
});

it.each([true, false])('ends the loop on the close frame even while the peer holds the TCP connection open (syncAck=%s)', async syncAck => {
  const { client, connect } = await peer();
  const { ws, confirm, send, done, request } = await connect({ ...idle, syncAck: () => syncAck }, AbortSignal.timeout(1500));
  await Promise.all([client.sendPost(message, 'ready'), confirm()]);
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

it('keeps in-flight transactions and cancelled IDs across loops without resending handed-off requests', async () => {
  const { client, connect } = await peer();
  const first = await connect();
  const sent = failure(client.sendPost(message, 'already sent'));
  const original = await first.next();
  const caller = new AbortController();
  const cancelled = failure(client.sendPost(message, 'cancelled', { signal: caller.signal }));
  const late = await first.next();
  caller.abort();
  expect(await cancelled).toBe(caller.signal.reason);
  await first.close(1001, 'restart');

  const delivered = vi.fn();
  const second = await connect({ onMessage: delivered });
  second.send({ ...incoming, id: late.id });
  second.send({ ...incoming, id: original.id });
  const barrier = failure(client.sendPost(message, 'new'));
  const request = await second.confirm();
  expect(request.params.data_base64).toBe(Buffer.from('new').toString('base64url'));
  expect(await barrier).toBeUndefined();
  expect(await sent).toBeUndefined();
  expect(delivered).not.toHaveBeenCalled();
  await second.close();
});

it('keeps the response deadline for an independent send after disconnect', async () => {
  const { client, connect } = await peer();
  fakeDeadlines();
  const { next, close } = await connect();
  const pending = failure(client.sendPost(message, 'in flight'));
  await next();
  await close();
  await vi.advanceTimersByTimeAsync(3001);
  expect(await pending).toMatchObject({ status: 500, code: 7000 });
});

it('retries an independent send on the next subscribed loop with its original message ID', async () => {
  const { client, connect } = await peer();
  fakeDeadlines();
  const first = await connect();
  const pending = failure(client.sendPost(message, 'retry me'));
  const rejected = await first.next();
  first.send({ id: rejected.id, error: { code: 429 } });
  await first.close(1001, 'restart');
  await vi.advanceTimersByTimeAsync(3000);
  const second = await connect();
  const retry = await second.confirm();
  expect(retry.id).not.toBe(rejected.id);
  expect(retry.params).toEqual(rejected.params);
  expect(await pending).toBeUndefined();
  await second.close();
});

it('hands a queued request to another loop if the notified writer is cancelled', async () => {
  const { client, connect } = await peer();
  const stop = new AbortController();
  const first = await connect(idle, stop.signal);
  await Promise.all([client.sendPost(message, 'ready'), first.confirm()]);
  const second = await connect();
  // The Pong follows the subscription reply, so both writers are waiting.
  second.ws.ping();
  await once(second.ws, 'pong');
  const pending = client.sendPost(message, 'next');
  stop.abort();
  expect(await first.done).toBe(stop.signal.reason);
  const [, request] = await Promise.all([pending, second.confirm()]);
  expect(request.params.data_base64).toBe(Buffer.from('next').toString('base64url'));
  await second.close();
});

it('routes independent sends past a slow handler and keeps the staged deliveries in order', async () => {
  const context = new MessageContext(1);
  const { connect } = await peer({ context });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const received: string[] = [];
  const connection = await connect({
    async onMessage({ message_id }) {
      received.push(message_id);
      if (message_id === 'hold') {
        started.resolve();
        await resume.promise;
      }
      if (message_id === 'end') throw new Error('done');
    },
  });
  const deliver = (message_id: string) => connection.send({ ...incoming, data: { message_id } });
  deliver('hold');
  await started.promise;
  for (const id of ['a', 'b', 'c', 'end']) deliver(id);
  const { user_id, ...params } = message;
  const pending = context.request('CREATE_MESSAGE', { ...params, recipient_id: user_id, data_base64: Buffer.from('independent').toString('base64url') });
  await Promise.all([pending, connection.confirm()]);
  expect(received).toEqual(['hold']);
  expect(context.inbox.length).toBe(1);
  resume.resolve();
  expect(await connection.done).toMatchObject({ message: 'done' });
  expect(received).toEqual(['hold', 'a', 'b', 'c', 'end']);
});
