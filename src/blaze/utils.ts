import WebSocket from 'ws';
import { v4 as uuid } from 'uuid';
import { gzip, ungzip } from 'pako';
import type Keystore from '../client/types/keystore';
import type { MessageView, BlazeHandler, BlazeOptions, BlazeMessage } from './type';
import { signAccessToken } from '../client/utils/auth';
import { DEFAULT_USER_AGENT } from '../client/utils/user-agent';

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
  });

  ws.onmessage = async event => {
    const msg = decodeMessage(event.data as Uint8Array);
    if (!msg) return;

    if (msg.source === 'ACKNOWLEDGE_MESSAGE_RECEIPT' && handler.onAckReceipt) await handler.onAckReceipt(msg);
    else if (msg.category === 'SYSTEM_CONVERSATION' && handler.onConversation) await handler.onConversation(msg);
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
  };

  return ws;
}

export const decodeMessage = (data: Uint8Array): MessageView => {
  const t = ungzip(data, { toText: true });
  const msgObj = JSON.parse(t);

  return msgObj.data;
};

export const sendRaw = (ws: WebSocket, message: BlazeMessage): Promise<boolean> =>
  new Promise(resolve => {
    const buffer = Buffer.from(JSON.stringify(message), 'utf-8');
    const zipped = gzip(buffer);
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
