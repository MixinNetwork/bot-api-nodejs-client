import { randomBytes } from 'node:crypto';
import { deflate, gzip, ungzip } from 'pako';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import { base64RawURLDecode, base64RawURLEncode } from '../src/client/utils/base64';
import { DEFAULT_USER_AGENT } from '../src/client/utils/user-agent';
import keystore from './keystore';

const { FakeWebSocket, sockets } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  const createdSockets: InstanceType<typeof MockWebSocket>[] = [];

  class MockWebSocket extends EventEmitter {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    readyState = MockWebSocket.CONNECTING;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: ((event: { message: string }) => void) | null = null;
    sent: Uint8Array[] = [];
    terminated = 0;
    closedWith?: [number?, string?];

    constructor(
      readonly url: string,
      readonly protocol?: string,
      readonly options?: Record<string, unknown>,
    ) {
      super();
      createdSockets.push(this);
    }

    send(data: Uint8Array, cb?: () => void) {
      this.sent.push(data);
      cb?.();
    }

    close(code?: number, reason?: string) {
      this.closedWith = [code, reason];
      this.readyState = MockWebSocket.CLOSED;
      queueMicrotask(() => {
        this.onclose?.();
      });
    }

    terminate() {
      this.terminated += 1;
      const wasConnecting = this.readyState === MockWebSocket.CONNECTING;
      this.readyState = MockWebSocket.CLOSED;
      queueMicrotask(() => {
        if (wasConnecting) {
          this.onerror?.({ message: 'WebSocket was closed before the connection was established' });
        }
        this.onclose?.();
      });
    }

    triggerOpen() {
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    }

    triggerClose() {
      this.readyState = MockWebSocket.CLOSED;
      this.onclose?.();
    }

    triggerError(message: string) {
      this.onerror?.({ message });
    }

    triggerMessage(data: unknown) {
      return this.onmessage?.({ data });
    }
  }

  return { FakeWebSocket: MockWebSocket, sockets: createdSockets };
});

vi.mock('ws', () => ({
  default: FakeWebSocket,
}));

import { BlazeKeystoreClient } from '../src/blaze/client';
import { BlazeMessageTooLargeError, MAX_BLAZE_MESSAGE_SIZE, decodeBlazeMessage, decodeMessage, sendRaw, websocket } from '../src/blaze/utils';

const encodedEnvelope = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) => gzip(new TextEncoder().encode(JSON.stringify({ ...extra, data })));

const encodedIncomingMessage = (message_id: string, extra: Record<string, unknown> = {}) =>
  encodedEnvelope({ message_id, data_base64: base64RawURLEncode('hello'), ...extra }, { action: 'CREATE_MESSAGE' });

const splitChunks = (data: Uint8Array, chunkSize: number): Uint8Array[] => {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
    chunks.push(data.subarray(offset, Math.min(offset + chunkSize, data.byteLength)));
  }
  return chunks;
};

describe('Blaze utilities', () => {
  beforeEach(() => {
    sockets.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects a handshake without valid credentials before opening a socket', () => {
    expect(() => websocket(undefined as never, 'wss://blaze.mixin.one', { onMessage: async () => {} })).toThrow('A valid keystore is required for Blaze authorization');
    expect(sockets).toHaveLength(0);
  });

  it('configures Blaze handshake subprotocol, signed headers, maxPayload, and fresh request IDs', () => {
    const previousJtis = new Set<string>();
    for (const userAgent of [undefined, 'blaze-test/1.0']) {
      websocket(keystore, 'wss://blaze.mixin.one', { onMessage: async () => {} }, userAgent ? { userAgent } : undefined);
      const socket = sockets[sockets.length - 1];

      expect(socket.url).toBe('wss://blaze.mixin.one');
      expect(socket.protocol).toBe('Mixin-Blaze-1');
      expect(socket.options?.handshakeTimeout).toBe(3000);
      expect(socket.options?.maxPayload).toBe(MAX_BLAZE_MESSAGE_SIZE + 1024);

      const headers = socket.options?.headers as Record<string, string>;
      expect(headers['User-Agent']).toBe(userAgent ?? DEFAULT_USER_AGENT);
      expect(headers.Authorization).toMatch(/^Bearer /);

      const token = headers.Authorization.slice('Bearer '.length);
      const payload = JSON.parse(base64RawURLDecode(token.split('.')[1]).toString());
      expect(payload.uid).toBe(keystore.app_id);
      expect(payload.sid).toBe(keystore.session_id);
      expect(previousJtis.has(payload.jti)).toBe(false);
      previousJtis.add(payload.jti);
    }
  });

  it('decodes a compressed Blaze envelope into message data', () => {
    const message = { message_id: 'message-id', data_base64: base64RawURLEncode('hello') };
    const encoded = encodedEnvelope(message);

    expect(decodeMessage(encoded)).toEqual(message);
    expect(decodeMessage(encoded.buffer)).toEqual(message);
    expect(decodeMessage(encodedEnvelope(message, { action: 'CREATE_MESSAGE' }))).toEqual(message);
    expect(decodeMessage(encodedEnvelope(message, { action: 'ACKNOWLEDGE_MESSAGE_RECEIPT' }))).toEqual(message);
  });

  it('ignores non-message actions, error responses, empty data, and messages without message_id', () => {
    const message = { message_id: 'message-id', data_base64: base64RawURLEncode('hello') };

    expect(decodeMessage(encodedEnvelope(message, { action: 'LIST_PENDING_MESSAGES' }))).toBeUndefined();
    expect(decodeMessage(encodedEnvelope(message, { action: 'UNKNOWN' }))).toBeUndefined();
    expect(decodeMessage(encodedEnvelope(message, { action: 'CREATE_MESSAGE', error: { code: 403 } }))).toBeUndefined();
    expect(decodeMessage(encodedEnvelope({ message_id: '' }, { action: 'CREATE_MESSAGE' }))).toBeUndefined();
    expect(decodeMessage(gzip(new TextEncoder().encode(JSON.stringify({ id: 'req-1', action: 'LIST_PENDING_MESSAGES' }))))).toBeUndefined();
  });

  it('enforces the decompressed byte budget and rejects gzip bombs', () => {
    const bomb = gzip(new Uint8Array(MAX_BLAZE_MESSAGE_SIZE * 4));
    expect(() => decodeBlazeMessage(bomb)).toThrow(BlazeMessageTooLargeError);
    expect(() => decodeMessage(bomb)).toThrow(BlazeMessageTooLargeError);

    const prefix = '{"action":"CREATE_MESSAGE","data":{"message_id":"exact","data_base64":"';
    const suffix = '"}}';
    const fillLength = MAX_BLAZE_MESSAGE_SIZE - new TextEncoder().encode(prefix).byteLength - new TextEncoder().encode(suffix).byteLength;
    const exactPayload = new TextEncoder().encode(`${prefix}${'a'.repeat(fillLength)}${suffix}`);
    expect(exactPayload.byteLength).toBe(MAX_BLAZE_MESSAGE_SIZE);
    expect(decodeMessage(gzip(exactPayload))?.message_id).toBe('exact');

    const oversizedPayload = new TextEncoder().encode(`${prefix}${'a'.repeat(fillLength + 1)}${suffix}`);
    expect(() => decodeMessage(gzip(oversizedPayload))).toThrow(BlazeMessageTooLargeError);
  });

  it('rejects invalid gzip, truncated streams, corrupt checksums, non-gzip zlib, and non-object JSON', () => {
    expect(() => decodeMessage(new TextEncoder().encode('not-gzip'))).toThrow();

    const valid = encodedEnvelope({ message_id: 'corrupt' }, { action: 'CREATE_MESSAGE' });
    const truncated = valid.subarray(0, valid.byteLength - 4);
    expect(() => decodeMessage(truncated)).toThrow();

    const corruptChecksum = new Uint8Array(valid);
    corruptChecksum[corruptChecksum.byteLength - 8] ^= 1;
    expect(() => decodeMessage(corruptChecksum)).toThrow();

    const zlibEncoded = deflate(new TextEncoder().encode(JSON.stringify({ action: 'CREATE_MESSAGE', data: { message_id: 'zlib' } })));
    expect(() => decodeMessage(zlibEncoded)).toThrow();

    expect(() => decodeMessage(gzip(new TextEncoder().encode('not-json')))).toThrow(SyntaxError);
    expect(() => decodeMessage(gzip(new TextEncoder().encode('null')))).toThrow(SyntaxError);
    expect(() => decodeMessage(gzip(new TextEncoder().encode('[]')))).toThrow(SyntaxError);
  });

  it('handles fragmented large messages (>32 KiB) and sends READ acknowledgements when syncAck is enabled', async () => {
    const raw = randomBytes(64 * 1024);
    const largeBody = base64RawURLEncode(raw);
    const received: Array<{ message_id: string; data_base64?: string }> = [];
    const onAckReceipt = vi.fn(async () => {});

    websocket(
      keystore,
      'wss://blaze.mixin.one',
      {
        onMessage: async msg => {
          received.push({ message_id: msg.message_id, data_base64: msg.data_base64 });
        },
        onAckReceipt,
      },
      { syncAck: true },
    );
    const socket = sockets[sockets.length - 1];
    socket.triggerOpen();

    const largeFrame = encodedEnvelope({ message_id: 'large', data_base64: largeBody }, { action: 'CREATE_MESSAGE' });
    const nextFrame = encodedEnvelope({ message_id: 'next' }, { action: 'CREATE_MESSAGE' });
    const ackFrame = encodedEnvelope({ message_id: 'ack-1', source: 'ACKNOWLEDGE_MESSAGE_RECEIPT' }, { action: 'ACKNOWLEDGE_MESSAGE_RECEIPT' });

    await socket.triggerMessage(splitChunks(largeFrame, 1024));
    await socket.triggerMessage(nextFrame);
    await socket.triggerMessage(ackFrame);

    const sentAcks = socket.sent.map(frame => JSON.parse(ungzip(frame, { toText: true })));
    expect(received).toEqual([
      { message_id: 'large', data_base64: largeBody },
      { message_id: 'next', data_base64: undefined },
    ]);
    expect(onAckReceipt).toHaveBeenCalledTimes(1);
    expect(onAckReceipt).toHaveBeenCalledWith(expect.objectContaining({ message_id: 'ack-1' }));
    expect(sentAcks).toHaveLength(2);
    expect(sentAcks[0]).toMatchObject({ action: 'ACKNOWLEDGE_MESSAGE_RECEIPT', params: { message_id: 'large', status: 'READ' } });
    expect(sentAcks[1]).toMatchObject({ action: 'ACKNOWLEDGE_MESSAGE_RECEIPT', params: { message_id: 'next', status: 'READ' } });
  });

  it('routes ack receipts, system conversations, transfers, and regular messages to matching handlers', async () => {
    const onMessage = vi.fn(async () => {});
    const onAckReceipt = vi.fn(async () => {});
    const onConversation = vi.fn(async () => {});
    const onTransfer = vi.fn(async () => {});

    websocket(keystore, 'wss://blaze.mixin.one', { onMessage, onAckReceipt, onConversation, onTransfer });
    const socket = sockets[sockets.length - 1];
    socket.triggerOpen();

    await socket.triggerMessage(encodedEnvelope({ message_id: 'ack-1', source: 'ACKNOWLEDGE_MESSAGE_RECEIPT' }, { action: 'ACKNOWLEDGE_MESSAGE_RECEIPT' }));
    await socket.triggerMessage(encodedEnvelope({ message_id: 'conv-1', category: 'SYSTEM_CONVERSATION' }, { action: 'CREATE_MESSAGE' }));
    await socket.triggerMessage(encodedEnvelope({ message_id: 'tx-1', category: 'SYSTEM_ACCOUNT_SNAPSHOT' }, { action: 'CREATE_MESSAGE' }));
    await socket.triggerMessage(encodedEnvelope({ message_id: 'msg-1', category: 'PLAIN_TEXT' }, { action: 'CREATE_MESSAGE' }));

    expect(onAckReceipt).toHaveBeenCalledWith(expect.objectContaining({ message_id: 'ack-1' }));
    expect(onConversation).toHaveBeenCalledWith(expect.objectContaining({ message_id: 'conv-1' }));
    expect(onTransfer).toHaveBeenCalledWith(expect.objectContaining({ message_id: 'tx-1' }));
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ message_id: 'msg-1' }));
  });

  it('catches oversized, malformed, non-binary frames, and handler errors without unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const cases: Array<{ name: string; data: Uint8Array | string; expectedCode: number; assertError: (err: unknown) => void }> = [
        {
          name: 'gzip bomb',
          data: gzip(new Uint8Array(MAX_BLAZE_MESSAGE_SIZE * 2)),
          expectedCode: 1009,
          assertError: err => expect(err).toBeInstanceOf(BlazeMessageTooLargeError),
        },
        {
          name: 'corrupt gzip',
          data: new TextEncoder().encode('invalid-gzip'),
          expectedCode: 1007,
          assertError: err => expect(err).toBeInstanceOf(Error),
        },
        {
          name: 'text frame',
          data: 'plain-text',
          expectedCode: 1003,
          assertError: err => expect(err).toBeInstanceOf(Error),
        },
      ];

      for (const testCase of cases) {
        const onMessage = vi.fn(async () => {});
        const errors: unknown[] = [];

        websocket(keystore, 'wss://blaze.mixin.one', { onMessage }, { onError: err => errors.push(err) });
        const socket = sockets[sockets.length - 1];
        socket.triggerOpen();

        await expect(socket.triggerMessage(testCase.data)).resolves.toBeUndefined();
        expect(socket.closedWith?.[0], testCase.name).toBe(testCase.expectedCode);
        expect(socket.onmessage, testCase.name).toBeNull();
        // Subsequent frames on the closing socket are ignored once onmessage is detached.
        await socket.triggerMessage(encodedIncomingMessage('after-reject'));
        expect(onMessage, testCase.name).not.toHaveBeenCalled();
        expect(errors, testCase.name).toHaveLength(1);
        testCase.assertError(errors[0]);
      }

      const handlerFailure = new Error('handler failed');
      const errors: unknown[] = [];
      websocket(
        keystore,
        'wss://blaze.mixin.one',
        {
          onMessage: async () => {
            throw handlerFailure;
          },
        },
        { onError: err => errors.push(err) },
      );
      const socket = sockets[sockets.length - 1];
      socket.triggerOpen();

      await expect(socket.triggerMessage(encodedIncomingMessage('m1'))).resolves.toBeUndefined();
      expect(socket.closedWith).toBeUndefined();
      expect(errors).toEqual([handlerFailure]);

      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('sends a compressed JSON message on an open socket', async () => {
    const message = { id: 'request-id', action: 'LIST_PENDING_MESSAGES' };
    const send = vi.fn((data: Uint8Array, callback: () => void) => {
      expect(JSON.parse(ungzip(data, { toText: true }))).toEqual(message);
      callback();
    });
    const socket = { readyState: FakeWebSocket.OPEN, send } as unknown as WebSocket;

    await expect(sendRaw(socket, message)).resolves.toBe(true);
    expect(send).toHaveBeenCalledOnce();
  });

  it('does not send on a socket that is not open', async () => {
    const send = vi.fn();
    const socket = { readyState: FakeWebSocket.CLOSED, send } as unknown as WebSocket;

    await expect(sendRaw(socket, { id: 'request-id', action: 'action' })).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('resolves false when an open socket never invokes its callback', async () => {
    vi.useFakeTimers();
    const socket = { readyState: FakeWebSocket.OPEN, send: vi.fn() } as unknown as WebSocket;
    const result = sendRaw(socket, { id: 'request-id', action: 'action' });

    await vi.advanceTimersByTimeAsync(5000);

    await expect(result).resolves.toBe(false);
  });
});

describe('BlazeKeystoreClient lifecycle', () => {
  beforeEach(() => {
    sockets.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('subscribes with LIST_PENDING_MESSAGES on open and guards invalid or duplicate loops', () => {
    const client = BlazeKeystoreClient(keystore, undefined);

    expect(() => client.loop({} as never)).toThrow('OnMessage not set');

    client.loop({ onMessage: async () => {} });
    expect(() => client.loop({ onMessage: async () => {} })).toThrow('Blaze is already running');

    const socket = sockets[0];
    socket.triggerOpen();
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(ungzip(socket.sent[0], { toText: true }))).toMatchObject({ action: 'LIST_PENDING_MESSAGES' });

    client.stopLoop();
  });

  it('does not reconnect or deliver messages after stopLoop() is called on an idle open connection', async () => {
    const onMessage = vi.fn(async () => {});
    const client = BlazeKeystoreClient(keystore, undefined);

    client.loop({ onMessage });
    expect(sockets).toHaveLength(1);
    const first = sockets[0];
    first.triggerOpen();

    client.stopLoop();
    expect(client.getWebSocket()).toBeUndefined();
    expect(first.terminated).toBe(1);

    await Promise.resolve();
    expect(sockets).toHaveLength(1);

    await first.triggerMessage(encodedIncomingMessage('stale-after-stop'));
    expect(onMessage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  });

  it('does not reconnect when stopLoop() is called during the opening handshake', async () => {
    const client = BlazeKeystoreClient(keystore, undefined);

    client.loop({ onMessage: async () => {} });
    expect(sockets).toHaveLength(1);
    const first = sockets[0];

    client.stopLoop();
    await Promise.resolve();

    expect(first.terminated).toBe(1);
    expect(sockets).toHaveLength(1);
    expect(client.getWebSocket()).toBeUndefined();
  });

  it('isolates consecutive stop/restart loops so previous shutdowns never terminate new connections', async () => {
    const client = BlazeKeystoreClient(keystore, undefined);
    const handlers = Array.from({ length: 5 }, () => vi.fn(async () => {}));

    for (let i = 0; i < handlers.length; i += 1) {
      client.loop({ onMessage: handlers[i] });
      const current = sockets[sockets.length - 1];
      current.triggerOpen();

      if (i > 0) {
        const previous = sockets[sockets.length - 2];
        await Promise.resolve();
        previous.emit('ping');
        previous.triggerError('Opening handshake has timed out');
        previous.triggerOpen();
        await previous.triggerMessage(encodedIncomingMessage(`stale-${i}`));

        expect(client.getWebSocket()).toBe(current as unknown as WebSocket);
        expect(current.terminated).toBe(0);
        expect(handlers[i - 1]).not.toHaveBeenCalled();
      }

      if (i === handlers.length - 1) {
        await current.triggerMessage(encodedIncomingMessage('active-final'));
        expect(handlers[i]).toHaveBeenCalledTimes(1);
        expect(handlers[i]).toHaveBeenCalledWith(expect.objectContaining({ message_id: 'active-final' }));
      }

      client.stopLoop();
    }

    await Promise.resolve();
    expect(sockets).toHaveLength(handlers.length);
  });

  it('keeps the connection alive on ping and reconnects on heartbeat timeout, handshake timeout, or peer close', async () => {
    const client = BlazeKeystoreClient(keystore, undefined);

    client.loop({ onMessage: async () => {} });
    const first = sockets[0];
    first.triggerOpen();

    // Receiving ping within 30s resets the heartbeat timeout.
    await vi.advanceTimersByTimeAsync(20_000);
    first.emit('ping');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(first.terminated).toBe(0);
    expect(sockets).toHaveLength(1);

    // Missing ping for 30s terminates and reconnects.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.terminated).toBe(1);
    await Promise.resolve();
    expect(sockets).toHaveLength(2);

    // Opening handshake timeout terminates and reconnects.
    const second = sockets[1];
    second.triggerError('Opening handshake has timed out');
    expect(second.terminated).toBe(1);
    await Promise.resolve();
    expect(sockets).toHaveLength(3);

    // A stale onopen from an earlier socket in the same session must not cancel the new socket's heartbeat.
    const third = sockets[2];
    third.triggerOpen();
    second.triggerOpen();
    expect(third.terminated).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(third.terminated).toBe(1);
    await Promise.resolve();
    expect(sockets).toHaveLength(4);

    // Unexpected peer close reconnects.
    const fourth = sockets[3];
    fourth.triggerOpen();
    fourth.triggerClose();
    expect(sockets).toHaveLength(5);

    client.stopLoop();
  });

  it('resets active session state if starting or reconnecting the loop fails synchronously', () => {
    const invalidClient = BlazeKeystoreClient(undefined as never, undefined);

    expect(() => invalidClient.loop({ onMessage: async () => {} })).toThrow('A valid keystore is required for Blaze authorization');
    expect(() => invalidClient.loop({ onMessage: async () => {} })).toThrow('A valid keystore is required for Blaze authorization');

    const mutableKeystore = { ...keystore };
    const errors: unknown[] = [];
    const client = BlazeKeystoreClient(mutableKeystore, { onError: err => errors.push(err) });

    // stopLoop() before loop() and repeated stopLoop() are safe no-ops.
    expect(() => client.stopLoop()).not.toThrow();

    client.loop({ onMessage: async () => {} });
    const first = sockets[sockets.length - 1];
    first.triggerOpen();

    // Corrupt keystore before reconnect so connect() throws inside onclose.
    mutableKeystore.session_private_key = '';
    expect(() => first.triggerClose()).not.toThrow();
    expect(errors).toHaveLength(1);
    expect(client.getWebSocket()).toBeUndefined();

    // Restoring keystore allows loop() to start cleanly without getting stuck in "already running".
    mutableKeystore.session_private_key = keystore.session_private_key;
    expect(() => client.loop({ onMessage: async () => {} })).not.toThrow();
    expect(client.getWebSocket()).toBe(sockets[sockets.length - 1] as unknown as WebSocket);

    client.stopLoop();
    expect(() => client.stopLoop()).not.toThrow();
  });
});
