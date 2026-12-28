import WebSocket from 'ws';
import { v4 as uuid } from 'uuid';
import type Keystore from '../client/types/keystore';
import type { BlazeOptions, BlazeHandler } from './type';
import { websocket, sendRaw } from './utils';

export interface BlazeSession {
  ws?: WebSocket;
  pingTimeout?: ReturnType<typeof setTimeout>;
}

export const BlazeKeystoreClient = (keystore: Keystore, wsOptions: BlazeOptions | undefined) => {
  const url = 'wss://blaze.mixin.one';
  let activeSession: BlazeSession | undefined;

  const clearHeartbeat = (session: BlazeSession) => {
    clearTimeout(session.pingTimeout);
    session.pingTimeout = undefined;
  };

  const notifyError = (error: unknown) => {
    if (!wsOptions?.onError) return;
    try {
      wsOptions.onError(error);
    } catch {
      // Ignore errors from user-provided error callbacks to avoid unhandled rejections.
    }
  };

  const terminateSessionSocket = (session: BlazeSession, targetSocket?: WebSocket) => {
    const socket = targetSocket ?? session.ws;
    if (!targetSocket || session.ws === socket) clearHeartbeat(session);
    if (!socket) return;
    socket.onmessage = null;
    if (session.ws === socket) session.ws = undefined;
    socket.terminate();
  };

  const connect = (session: BlazeSession, h: BlazeHandler) => {
    if (activeSession !== session || session.ws) return;

    const socket = websocket(keystore, url, h, wsOptions);
    session.ws = socket;

    const isCurrent = () => activeSession === session && session.ws === socket;
    const dropSocket = () => terminateSessionSocket(session, socket);
    const resetHeartbeat = () => {
      if (!isCurrent()) return;
      clearHeartbeat(session);
      session.pingTimeout = setTimeout(() => {
        if (isCurrent()) dropSocket();
      }, 1000 * 30);
    };

    socket.onerror = e => {
      if (isCurrent() && e.message === 'Opening handshake has timed out') dropSocket();
    };

    socket.onopen = () => {
      if (!isCurrent()) {
        dropSocket();
        return;
      }
      resetHeartbeat();
      sendRaw(socket, { id: uuid(), action: 'LIST_PENDING_MESSAGES' });
    };

    socket.onclose = () => {
      socket.onmessage = null;
      socket.removeListener?.('ping', resetHeartbeat);
      if (session.ws === socket) {
        clearHeartbeat(session);
        session.ws = undefined;
      }
      if (activeSession !== session) return;
      try {
        connect(session, h);
      } catch (error) {
        if (activeSession === session) {
          activeSession = undefined;
          terminateSessionSocket(session);
        }
        notifyError(error);
      }
    };

    resetHeartbeat();
    socket.on?.('ping', resetHeartbeat);
  };

  return {
    loop: (h: BlazeHandler) => {
      if (activeSession) throw new Error('Blaze is already running');
      if (!h.onMessage) throw new Error('OnMessage not set');
      const session: BlazeSession = {};
      activeSession = session;
      try {
        connect(session, h);
      } catch (error) {
        if (activeSession === session) {
          activeSession = undefined;
          terminateSessionSocket(session);
        }
        throw error;
      }
    },
    stopLoop: () => {
      const session = activeSession;
      activeSession = undefined;
      if (!session) return;
      terminateSessionSocket(session);
    },
    getWebSocket: () => activeSession?.ws,
  };
};
