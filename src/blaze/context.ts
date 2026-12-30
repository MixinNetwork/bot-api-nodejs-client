import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ResponseError } from '../client/error';
import { encode, isRetryable, serverError, type Envelope } from './protocol';
import { Inbox, Outbox, REQUEST_TIMEOUT, type Write } from './queues';

const RETRY_DELAY = 3_000;

/** The Go client's messageContext outlives individual WebSocket connections. */
export class MessageContext {
  readonly inbox: Inbox;
  readonly outbox = new Outbox();
  private readonly pending = new Map<string, (reply: Envelope) => void>();
  private readonly abandoned = new Map<string, number>();

  constructor(capacity = 102_400) {
    this.inbox = new Inbox(capacity);
  }

  receive(reply: Envelope): boolean {
    const resolve = this.pending.get(reply.id);
    if (!resolve) return this.abandoned.delete(reply.id);
    this.pending.delete(reply.id);
    resolve(reply);
    return true;
  }

  private abandon(id: string) {
    if (!this.pending.delete(id)) return;
    const now = performance.now();
    for (const [key, time] of this.abandoned) {
      if (now - time <= 60_000) break;
      this.abandoned.delete(key);
    }
    this.abandoned.set(id, now);
  }

  private async exchange(id: string, frame: Buffer, signal?: AbortSignal, direct?: Write): Promise<Envelope> {
    const reply = Promise.withResolvers<Envelope>();
    this.pending.set(id, reply.resolve);
    try {
      // Subscription bypasses the queue. For other requests the first deadline
      // ends at handoff, independent of the socket write and the caller's lifetime.
      if (direct) await direct(frame);
      else await this.outbox.send(frame, signal);
    } catch (error) {
      this.pending.delete(id);
      throw error;
    }

    // A response can arrive before the socket write callback fires.
    if (!this.pending.has(id)) return reply.promise;
    const cancel = () => {
      this.abandon(id);
      reply.reject(signal?.reason);
    };
    let timer = setTimeout(() => {
      // A slow handler can leave a reply waiting in the socket when this
      // timer runs. Give the poll phase a turn before abandoning the request.
      timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.abandon(id);
        reply.reject(new Error('Blaze response timeout'));
      }, 0);
    }, REQUEST_TIMEOUT);
    try {
      if (signal?.aborted) cancel();
      else signal?.addEventListener('abort', cancel, { once: true });
      return await reply.promise;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  async request(action: string, params?: Record<string, unknown>, signal?: AbortSignal, direct?: Write): Promise<void> {
    for (;;) {
      signal?.throwIfAborted();
      const id = randomUUID();
      let reply: Envelope;
      try {
        reply = await this.exchange(id, encode(id, action, params), signal, direct);
      } catch (error) {
        signal?.throwIfAborted();
        throw serverError(error);
      }
      if (!reply.error) return;
      const { code, status, description, extra } = reply.error;
      if (!isRetryable(reply.error)) throw new ResponseError(code, description, status, extra, id, reply.error);
      try {
        await delay(RETRY_DELAY, undefined, { signal });
      } catch (error) {
        signal?.throwIfAborted();
        throw error;
      }
    }
  }
}
