import WebSocket from 'ws';
import { gzip, ungzip } from 'pako';
import { describe, expect, it, vi } from 'vitest';
import { decodeMessage, sendRaw, websocket } from '../src/blaze/utils';
import { base64RawURLEncode } from '../src/client/utils/base64';

const encodedEnvelope = (data: Record<string, unknown>) => gzip(Buffer.from(JSON.stringify({ data })));

describe('Blaze utilities', () => {
  it('rejects a handshake without valid credentials before opening a socket', () => {
    expect(() => websocket(undefined as never, 'wss://blaze.mixin.one', { onMessage: async () => {} })).toThrow('A valid keystore is required for Blaze authorization');
  });

  it('decodes a compressed Blaze envelope into message data', () => {
    const message = { message_id: 'message-id', data_base64: base64RawURLEncode('hello') };

    expect(decodeMessage(encodedEnvelope(message))).toEqual(message);
  });

  it('sends a compressed JSON message on an open socket', async () => {
    const message = { id: 'request-id', action: 'LIST_PENDING_MESSAGES' };
    const send = vi.fn((data: Uint8Array, callback: () => void) => {
      expect(JSON.parse(ungzip(data, { toText: true }))).toEqual(message);
      callback();
    });
    const socket = { readyState: WebSocket.OPEN, send } as unknown as WebSocket;

    await expect(sendRaw(socket, message)).resolves.toBe(true);
    expect(send).toHaveBeenCalledOnce();
  });

  it('does not send on a socket that is not open', async () => {
    const send = vi.fn();
    const socket = { readyState: WebSocket.CLOSED, send } as unknown as WebSocket;

    await expect(sendRaw(socket, { id: 'request-id', action: 'action' })).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('resolves false when an open socket never invokes its callback', async () => {
    vi.useFakeTimers();
    const socket = { readyState: WebSocket.OPEN, send: vi.fn() } as unknown as WebSocket;
    const result = sendRaw(socket, { id: 'request-id', action: 'action' });

    await vi.advanceTimersByTimeAsync(5000);

    await expect(result).resolves.toBe(false);
    vi.useRealTimers();
  });
});
