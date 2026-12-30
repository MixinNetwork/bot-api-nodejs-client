import { randomBytes, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync, gunzipSync } from 'node:zlib';
import { afterEach, expect, onTestFinished, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { BlazeClient, BlazeCloseError, type BlazeHandler, type BlazeOptions } from '../../src/blaze';
import type { MessageContext } from '../../src/blaze/context';
import { run } from '../../src/blaze/transport';

export const keys = { app_id: randomUUID(), session_id: randomUUID(), session_private_key: randomBytes(32).toString('hex') };
export const message = { message_id: 'm', conversation_id: 'c', user_id: 'u', category: 'PLAIN_TEXT' };
export const incoming = { action: 'CREATE_MESSAGE', data: message };
export const receipt = 'ACKNOWLEDGE_MESSAGE_RECEIPT';
export const pack = (obj: unknown) => gzipSync(JSON.stringify(obj));
export const idle = { onMessage() {} };
export const failure = (p: Promise<void>) => p.catch((error: unknown) => error);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

export function fakeDeadlines() {
  vi.useFakeTimers({ fakeNodeBuiltins: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
}

// The peer decodes real binary frames independently of the SDK.
export async function peer({
  autoPong = true,
  credentials = keys,
  context,
  ...options
}: Pick<BlazeOptions, 'userAgent'> & { context?: MessageContext; autoPong?: boolean; credentials?: typeof keys } = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong });
  await once(server, 'listening');
  onTestFinished(async () => {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/blaze?x=1';
  const client = BlazeClient(credentials, { url, ...options });
  // Leave LIST_PENDING_MESSAGES unanswered only when the test needs to control subscription.
  async function open(handler: BlazeHandler = idle, signal?: AbortSignal) {
    const connection = once(server, 'connection');
    const done = failure(context ? run(context, credentials, { url, ...options }, handler, signal) : client.loop(handler, { signal }));
    const [ws, request] = (await connection) as [WebSocket, IncomingMessage];
    const frames = on(ws, 'message', { close: ['close'] });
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
    const confirm = async () => {
      const frame = await next();
      send({ id: frame.id });
      return frame;
    };
    const close = async (code = 1000, reason = '') => {
      ws.close(code, reason);
      const error = await done;
      expect(error).toBeInstanceOf(BlazeCloseError);
      expect(error).toMatchObject({ code, reason });
    };
    return { done, ws, request, next, list, send, subscribe, confirm, close };
  }
  async function connect(handler?: BlazeHandler, signal?: AbortSignal) {
    const connection = await open(handler, signal);
    connection.subscribe();
    return connection;
  }
  return { url, client, connect, open, server };
}
