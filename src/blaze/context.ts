import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ResponseError } from '../client/error';
import { encode, isRetryable, serverError, type Envelope, type MessageView } from './protocol';

const KEEP_ALIVE = 3_000;
type Write = (frame: Buffer) => Promise<void>;

// Register a blocked channel operation until it is accepted, cancelled or timed out.
// Removal must be synchronous so an aborted sender cannot be picked up by a new loop.
function wait<T>(signal: AbortSignal | undefined, register: (resolve: (value: T) => void) => () => void, timeout?: string): Promise<T> {
  signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const finish = () => {
    remove();
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  };
  const cancel = () => {
    finish();
    reject(signal?.reason);
  };
  const remove = register(value => {
    finish();
    resolve(value);
  });
  const timer = timeout
    ? setTimeout(() => {
        finish();
        reject(new Error(timeout));
      }, KEEP_ALIVE)
    : undefined;
  signal?.addEventListener('abort', cancel, { once: true });
  return promise;
}

// Each send wakes exactly one receiver. With zero capacity the sender waits
// for a pump to take the value, just like Go's unbuffered writeBuffer.
class Channel<T> {
  // Reversing each batch once keeps FIFO order without shifting the backlog
  // for every delivery. Both arrays share the same capacity.
  private input: T[] = [];
  private output: T[] = [];
  private readonly senders = new Set<() => T>();
  private readonly receivers = new Set<(value: T) => boolean>();

  constructor(private readonly capacity: number) {}

  get length() {
    return this.input.length + this.output.length;
  }

  send(value: T, signal: AbortSignal | undefined, timeout: string): Promise<void> | void {
    signal?.throwIfAborted();
    for (const receive of this.receivers) if (receive(value)) return;
    if (this.length < this.capacity) {
      this.input.push(value);
      return;
    }
    return wait<void>(
      signal,
      resolve => {
        const take = () => {
          resolve();
          return value;
        };
        this.senders.add(take);
        return () => this.senders.delete(take);
      },
      timeout,
    );
  }

  receive(signal: AbortSignal, ready = () => true): Promise<T> {
    signal.throwIfAborted();
    if (ready()) {
      const take = this.senders.values().next().value;
      if (!this.length && take) return Promise.resolve(take());
      if (!this.output.length && this.input.length) {
        this.output = this.input.reverse();
        this.input = [];
      }
      if (take) this.input.push(take());
      if (this.output.length) return Promise.resolve(this.output.pop()!);
    }
    return wait<T>(signal, resolve => {
      const accept = (value: T) => {
        if (!ready()) return false;
        resolve(value);
        return true;
      };
      this.receivers.add(accept);
      return () => this.receivers.delete(accept);
    });
  }
}

/** The Go client's messageContext outlives individual WebSocket connections. */
export class MessageContext {
  readonly readBuffer: Channel<MessageView>;
  private readonly writeBuffer = new Channel<Buffer>(0);
  private readonly pending = new Map<string, (reply: Envelope) => void>();
  private readonly abandoned = new Map<string, number>();

  constructor(capacity = 102_400) {
    this.readBuffer = new Channel(capacity);
  }

  receive(reply: Envelope): boolean {
    const resolve = this.pending.get(reply.id);
    if (!resolve) return this.abandoned.delete(reply.id);
    this.pending.delete(reply.id);
    resolve(reply);
    return true;
  }

  async writePump(write: Write, signal: AbortSignal, ready?: () => boolean) {
    for (;;) {
      const frame = await this.writeBuffer.receive(signal, ready);
      await write(frame);
    }
  }

  private abandon(id: string) {
    if (!this.pending.delete(id)) return;
    const now = Date.now();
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
      else await this.writeBuffer.send(frame, signal, 'Blaze handoff timeout');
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
    const timer = setTimeout(() => {
      this.abandon(id);
      reply.reject(new Error('Blaze response timeout'));
    }, KEEP_ALIVE);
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
        await delay(KEEP_ALIVE, undefined, { signal });
      } catch (error) {
        signal?.throwIfAborted();
        throw error;
      }
    }
  }
}
