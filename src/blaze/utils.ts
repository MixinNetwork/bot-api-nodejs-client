import WebSocket from 'ws';
import { v4 as uuid } from 'uuid';
import { Inflate, gzip } from 'pako';
import type Keystore from '../client/types/keystore';
import type { MessageView, BlazeHandler, BlazeOptions, BlazeMessage } from './type';
import { signAccessToken } from '../client/utils/auth';
import { DEFAULT_USER_AGENT } from '../client/utils/user-agent';

export const MAX_BLAZE_MESSAGE_SIZE = 1024 * 1024;
const GZIP_WINDOW_BITS = 16 + 15;
const INFLATE_CHUNK_SIZE = 16 * 1024;
const MAX_GZIP_ENVELOPE_OVERHEAD = 1024;
const INCOMING_MESSAGE_ACTIONS = new Set(['CREATE_MESSAGE', 'ACKNOWLEDGE_MESSAGE_RECEIPT']);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

export class BlazeMessageTooLargeError extends RangeError {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Blaze message exceeds maximum decompressed size of ${maxBytes} bytes`);
    this.name = 'BlazeMessageTooLargeError';
    this.maxBytes = maxBytes;
  }
}

const concatUint8Arrays = (chunks: Uint8Array[], totalBytes?: number): Uint8Array => {
  const length = totalBytes ?? chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
};

const gunzipWithLimit = (input: Uint8Array, maxBytes: number): Uint8Array => {
  const inflator = new Inflate({
    chunkSize: INFLATE_CHUNK_SIZE,
    windowBits: GZIP_WINDOW_BITS,
  });
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  inflator.onData = chunk => {
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      throw new BlazeMessageTooLargeError(maxBytes);
    }
    chunks.push(chunk);
  };
  inflator.onEnd = () => {};

  const ok = inflator.push(input, true);
  if (!ok || inflator.err !== 0 || !inflator.ended) {
    throw new Error(inflator.msg || `Invalid Blaze gzip payload (code ${inflator.err})`);
  }

  return concatUint8Arrays(chunks, totalBytes);
};

type BlazeFrameData = WebSocket.Data | Uint8Array | Uint8Array[];

const toBinaryPayload = (data: BlazeFrameData): Uint8Array | undefined => {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data) && data.every(chunk => chunk instanceof Uint8Array)) {
    return concatUint8Arrays(data);
  }
  return undefined;
};

const createBlazeMessageListener = (
  ws: WebSocket,
  handler: BlazeHandler,
  option: BlazeOptions = {
    syncAck: false,
  },
): ((event: { data: BlazeFrameData }) => Promise<void>) => {
  const notifyError = (error: unknown) => {
    if (!option.onError) return;
    try {
      option.onError(error);
    } catch {
      // Ignore errors from user-provided error callbacks to avoid unhandled rejections.
    }
  };

  const rejectFrame = (error: unknown, closeCode: number, reason: string) => {
    ws.onmessage = null;
    notifyError(error);
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(closeCode, reason);
    }
  };

  return async event => {
    const payload = toBinaryPayload(event.data);
    if (!payload) {
      rejectFrame(new Error('Unexpected Blaze message type: expected binary frame'), 1003, 'Unsupported data');
      return;
    }

    let msg: MessageView | undefined;
    try {
      msg = decodeMessage(payload);
    } catch (error) {
      if (error instanceof BlazeMessageTooLargeError) {
        rejectFrame(error, 1009, 'Message too big');
      } else {
        rejectFrame(error, 1007, 'Invalid Blaze frame');
      }
      return;
    }
    if (!msg) return;

    try {
      if (msg.source === 'ACKNOWLEDGE_MESSAGE_RECEIPT') {
        if (handler.onAckReceipt) await handler.onAckReceipt(msg);
        else await handler.onMessage(msg);
        return;
      }

      if (msg.category === 'SYSTEM_CONVERSATION' && handler.onConversation) await handler.onConversation(msg);
      else if (msg.category === 'SYSTEM_ACCOUNT_SNAPSHOT' && handler.onTransfer) await handler.onTransfer(msg);
      else await handler.onMessage(msg);

      if (option.syncAck) {
        const message = {
          id: uuid(),
          action: 'ACKNOWLEDGE_MESSAGE_RECEIPT',
          params: { message_id: msg.message_id, status: 'READ' },
        };
        await sendRaw(ws, message);
      }
    } catch (error) {
      notifyError(error);
    }
  };
};

export function websocket(
  keystore: Keystore,
  url: string,
  handler: BlazeHandler,
  option: BlazeOptions = {
    syncAck: false,
  },
): WebSocket {
  const jwtToken = signAccessToken('GET', '/', '', uuid(), keystore);
  if (!jwtToken) throw new Error('A valid keystore is required for Blaze authorization');
  const headers = {
    Authorization: `Bearer ${jwtToken}`,
    'User-Agent': option.userAgent ?? DEFAULT_USER_AGENT,
  };
  const ws = new WebSocket(url, 'Mixin-Blaze-1', {
    headers,
    handshakeTimeout: 3000,
    maxPayload: MAX_BLAZE_MESSAGE_SIZE + MAX_GZIP_ENVELOPE_OVERHEAD,
  });

  ws.onmessage = createBlazeMessageListener(ws, handler, option);

  return ws;
}

export const decodeBlazeMessage = (data: Uint8Array | ArrayBuffer): BlazeMessage => {
  const input = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  const inflated = gunzipWithLimit(input, MAX_BLAZE_MESSAGE_SIZE);

  const parsed: unknown = JSON.parse(textDecoder.decode(inflated));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('Invalid Blaze message envelope');
  }

  return parsed as BlazeMessage;
};

export const decodeMessage = (data: Uint8Array | ArrayBuffer): MessageView | undefined => {
  const envelope = decodeBlazeMessage(data);
  if (envelope.error != null || !envelope.data || typeof envelope.data !== 'object' || Array.isArray(envelope.data)) {
    return undefined;
  }
  if (envelope.action !== undefined && !INCOMING_MESSAGE_ACTIONS.has(envelope.action)) {
    return undefined;
  }

  const msg = envelope.data as MessageView;
  if (typeof msg.message_id !== 'string' || msg.message_id.length === 0) {
    return undefined;
  }

  return msg;
};

export const sendRaw = (ws: WebSocket, message: BlazeMessage): Promise<boolean> =>
  new Promise(resolve => {
    const encoded = textEncoder.encode(JSON.stringify(message));
    const zipped = gzip(encoded, { level: 3 });
    if (ws.readyState === WebSocket.OPEN) {
      const timer = setTimeout(() => {
        resolve(false);
      }, 5000);
      const cb = () => {
        clearTimeout(timer);
        resolve(true);
      };
      ws.send(zipped, cb);
      return;
    }
    resolve(false);
  });
