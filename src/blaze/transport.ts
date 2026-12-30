import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import type { Agent, ClientRequest, IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import type { SecureContextOptions } from 'node:tls';
import { scheduler } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import WebSocket from 'ws';
import { ResponseError } from '../client/error';
import type { SessionKeystore } from '../client/types/keystore';
import { signAuthenticationToken } from '../client/utils/auth';
import { DEFAULT_USER_AGENT } from '../client/utils/user-agent';
import { decode, incoming, type MessageView } from './protocol';
import type { MessageContext } from './context';
import { BlazeQueueOverflowError } from './queues';

const SUBPROTOCOL = 'Mixin-Blaze-1';
const DISPATCH_SLICE_MS = 8;

export interface BlazeOptions {
  url?: string;
  userAgent?: string;
  dialOptions?: Pick<SecureContextOptions, 'ca' | 'cert' | 'key'> & {
    agent?: Agent;
    headers?: OutgoingHttpHeaders;
    /** Milliseconds. Zero uses the Go client's five-second default. */
    handshakeTimeout?: number;
  };
}

type Callback = (message: MessageView, signal: AbortSignal, userId: string) => void | Promise<void>;

export interface BlazeHandler {
  onMessage: Callback;
  onAckReceipt?: Callback;
  /** Called after each successful onMessage. Return true to send READ and wait for confirmation. */
  syncAck?(): boolean;
}

export class BlazeCloseError extends Error {
  constructor(
    readonly code: number,
    readonly reason: string,
  ) {
    super(`Blaze closed (${code}) ${reason}`.trim());
    this.name = 'BlazeCloseError';
  }
}

function dial(keys: SessionKeystore, options: BlazeOptions) {
  const url = new URL(options.url ?? 'wss://blaze.mixin.one');
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.hash) throw new TypeError('Invalid Blaze URL');
  const id = randomUUID();
  const token = signAuthenticationToken('GET', url.pathname + url.search, '', id, keys);
  if (!token) throw new Error('Invalid Blaze keystore');

  // Only pass transport settings. The SDK owns the signed upgrade request.
  const { agent, ca, cert, key, headers = {} } = options.dialOptions ?? {};
  const custom = Object.entries(headers).filter(
    ([name, value]) => value !== undefined && !/^(authorization$|user-agent$|x-request-id$|connection$|upgrade$|sec-websocket-)/i.test(name),
  );
  const settings = {
    agent,
    ca,
    cert,
    key,
    perMessageDeflate: false, // Blaze already compresses each envelope with gzip.
    followRedirects: false,
    // Go uses SetReadLimit(-1). ws also limits the number of fragments
    // and socket chunks independently of the byte limit.
    maxPayload: 0,
    maxFragments: 0,
    maxBufferedChunks: 0,
    // A peer close ends Go's reader immediately. Don't wait for TCP FIN
    // after echoing the close frame, or an ACK timeout can mask its cause.
    closeTimeout: 0,
    headers: {
      ...Object.fromEntries(custom),
      Authorization: `Bearer ${token}`,
      'X-Request-Id': id,
      'User-Agent': options.userAgent ?? DEFAULT_USER_AGENT,
    },
  };
  const ws = new WebSocket(url, SUBPROTOCOL, settings);
  // Go's dialer accepts no selection or a case-insensitive match. Normalize
  // just these cases before ws checks its protocol list on upgrade.
  ws.once('upgrade', response => {
    const selected = response.headers['sec-websocket-protocol'];
    if (!selected || selected.toLowerCase() === SUBPROTOCOL.toLowerCase()) response.headers['sec-websocket-protocol'] = SUBPROTOCOL;
  });
  return ws;
}

async function waitForSocket({ promise, reject }: PromiseWithResolvers<void>, signal: AbortSignal, timeout: string) {
  const cancel = () => reject(signal.reason);
  const timer = setTimeout(() => reject(new Error(timeout)), 10_000);
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

async function writeGzip(ws: WebSocket, data: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  // The close event carries the peer code and reason. Sending during the
  // close handshake would report a generic write error first.
  if (ws.readyState === WebSocket.CLOSING) {
    await once(ws, 'close', { signal });
    return;
  }
  const write = Promise.withResolvers<void>();
  ws.send(gzipSync(data, { level: 3 }), error => (error ? write.reject(error) : write.resolve()));
  await waitForSocket(write, signal, 'Blaze write timeout');
}

async function ping(ws: WebSocket, payload: Buffer, signal: AbortSignal) {
  const pong = Promise.withResolvers<void>();
  const match = (data: Buffer) => {
    if (data.equals(payload)) pong.resolve();
  };
  ws.on('pong', match);
  try {
    ws.ping(payload, undefined, error => {
      if (error) pong.reject(error);
    });
    await waitForSocket(pong, signal, 'Blaze pong timeout');
  } finally {
    ws.off('pong', match);
  }
}

async function heartbeat(ws: WebSocket, signal: AbortSignal) {
  // Like time.Ticker, keep at most one tick while a Ping waits for its Pong.
  let tick = Promise.withResolvers<void>();
  const wake = () => tick.resolve();
  const interval = setInterval(wake, 9_000);
  signal.addEventListener('abort', wake, { once: true });
  try {
    for (let sequence = 1; ; sequence++) {
      await tick.promise;
      if (signal.aborted || ws.readyState !== WebSocket.OPEN) return;
      tick = Promise.withResolvers<void>();
      await ping(ws, Buffer.from(String(sequence)), signal);
    }
  } finally {
    clearInterval(interval);
    signal.removeEventListener('abort', wake);
  }
}

// A reply may follow deliveries that cannot enter the shared inbox yet.
// Keep reading a bounded number of frames while the head waits for space.
// Only the head has a delivery deadline, as in the Go reader.
const MAX_LOOKAHEAD_MESSAGES = 1024;
const MAX_LOOKAHEAD_BYTES = 8 * 1024 * 1024;

export async function readPump(ws: WebSocket, context: MessageContext, signal: AbortSignal, fail: (error: unknown) => void) {
  const backlog = new Map<MessageView, number>();
  let bytes = 0;
  let draining: Promise<void> | undefined;

  async function drain(first: Promise<void>) {
    await first;
    for (const [message, size] of backlog) {
      backlog.delete(message);
      bytes -= size;
      const blocked = context.inbox.send(message, signal);
      if (blocked) await blocked;
    }
    draining = undefined;
  }

  try {
    for await (const [frame, binary] of on(ws, 'message', { signal, close: ['close'] })) {
      signal.throwIfAborted();
      if (!binary) throw new TypeError('Expected a binary Blaze frame');
      const envelope = decode(frame);
      if (context.receive(envelope)) continue;
      const message = incoming(envelope);
      if (!message) continue;
      if (draining) {
        const size = Object.values(message).reduce((sum, value) => sum + Buffer.byteLength(value), 0);
        bytes += size;
        if (backlog.size >= MAX_LOOKAHEAD_MESSAGES || bytes > MAX_LOOKAHEAD_BYTES) throw new BlazeQueueOverflowError('Blaze delivery backlog exceeded');
        backlog.set(message, size);
      } else {
        const blocked = context.inbox.send(message, signal);
        if (blocked) draining = drain(blocked).catch(fail);
      }
    }
  } catch (error) {
    fail(error);
  }
  // A peer Close must not overtake frames that preceded it.
  await draining;
}

async function dispatch(context: MessageContext, signal: AbortSignal, userId: string, handler: BlazeHandler) {
  let deadline = performance.now() + DISPATCH_SLICE_MS;
  for (;;) {
    await context.inbox.waitReadable(signal);
    // Another loop may have won this wakeup. Never yield between taking a
    // message and starting its callback, even for an already buffered batch.
    const message = context.inbox.take(signal);
    if (!message) continue;
    if (message.source === 'ACKNOWLEDGE_MESSAGE_RECEIPT') {
      await handler.onAckReceipt?.(message, signal, userId);
    } else {
      const { message_id } = message;
      await handler.onMessage(message, signal, userId);
      if (handler.syncAck?.() === true) await context.request('ACKNOWLEDGE_MESSAGE_RECEIPT', { message_id, status: 'READ' }, signal);
    }
    if (performance.now() >= deadline) {
      // Replies can be waiting on the socket even when inbox is empty.
      // The first immediate can run in this turn's check phase. The next
      // runs after a poll phase, giving ready socket replies a chance to run.
      await scheduler.yield();
      await scheduler.yield();
      deadline = performance.now() + DISPATCH_SLICE_MS;
    }
  }
}

export async function run(context: MessageContext, keys: SessionKeystore, options: BlazeOptions, handler: BlazeHandler, parent?: AbortSignal) {
  parent?.throwIfAborted();
  if (typeof handler.onMessage !== 'function') throw new TypeError('Blaze requires onMessage');
  if (handler.syncAck !== undefined && typeof handler.syncAck !== 'function') throw new TypeError('Blaze syncAck must be a method');
  const loop = new AbortController();
  const signal = parent ? AbortSignal.any([parent, loop.signal]) : loop.signal;
  const fail = (error: unknown) => loop.abort(error);
  const handshakeTimeout = options.dialOptions?.handshakeTimeout || 5_000;
  const ws = dial(keys, options);
  const reader = readPump(ws, context, signal, fail);
  const closed = async (code: number, reason: Buffer) => {
    // Close ends the iterator after earlier frames, including a blocked delivery.
    await reader;
    fail(new BlazeCloseError(code, reason.toString()));
  };
  const refused = (_req: ClientRequest, res: IncomingMessage) => {
    const { statusCode = 0, statusMessage = 'Blaze handshake failed' } = res;
    res.destroy();
    fail(new ResponseError(statusCode, statusMessage, statusCode, undefined, undefined, { statusCode, statusMessage }));
  };
  ws.on('error', fail);
  ws.once('close', closed);
  ws.once('unexpected-response', refused);
  const handshake = setTimeout(() => fail(new Error('Blaze handshake timeout')), handshakeTimeout);
  const shutdown = () => {
    clearTimeout(handshake);
    // Terminating during the HTTP upgrade can emit an error on the next tick.
    ws.on('error', () => {});
    ws.off('error', fail);
    ws.off('close', closed);
    ws.off('unexpected-response', refused);
    if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
  };
  if (signal.aborted) {
    shutdown();
    signal.throwIfAborted();
  }
  signal.addEventListener('abort', shutdown, { once: true });

  const send = (data: Buffer) => writeGzip(ws, data, signal);
  const pumps = [reader];
  try {
    await once(ws, 'open', { signal });
    clearTimeout(handshake);
    signal.throwIfAborted();
    pumps.push(heartbeat(ws, signal).catch(fail));
    await context.request('LIST_PENDING_MESSAGES', undefined, signal, send);
    pumps.push(context.outbox.pump(send, signal, () => ws.readyState === WebSocket.OPEN).catch(fail));
    await dispatch(context, signal, keys.app_id, handler);
  } catch (error) {
    parent?.throwIfAborted();
    // Node APIs such as timers/promises wrap the abort reason in an AbortError.
    if (signal.aborted && error instanceof Error && error.name === 'AbortError' && error.cause === signal.reason) throw signal.reason;
    throw error ?? new Error('Blaze handler rejected without an error');
  } finally {
    loop.abort();
    await Promise.all(pumps);
  }
}
