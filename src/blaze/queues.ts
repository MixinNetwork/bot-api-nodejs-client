import type { MessageView } from './protocol';

export const REQUEST_TIMEOUT = 3_000;
export type Write = (frame: Buffer) => Promise<void>;

// Waking a loop only signals readiness. Ownership stays with the queue until
// the loop resumes and can start the callback or socket write synchronously.
class Waiters {
  private readonly waiting = new Set<() => void>();

  wait(signal: AbortSignal) {
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const cancel = () => {
      this.waiting.delete(wake);
      reject(signal.reason);
    };
    const wake = () => {
      this.waiting.delete(wake);
      signal.removeEventListener('abort', cancel);
      resolve();
    };
    this.waiting.add(wake);
    signal.addEventListener('abort', cancel, { once: true });
    return promise;
  }

  wake() {
    this.waiting.values().next().value?.();
  }
}

export class Outbox {
  private readonly writers = new Waiters();
  private readonly queued = new Set<() => Buffer | void>();

  send(frame: Buffer, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const deadline = performance.now() + REQUEST_TIMEOUT;
    const remove = () => {
      this.queued.delete(take);
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    };
    const cancel = () => {
      remove();
      reject(signal?.reason);
    };
    const expire = () => {
      remove();
      reject(new Error('Blaze handoff timeout'));
    };
    const take = () => {
      if (signal?.aborted) return cancel();
      // A delayed timer must not revive a queued request after a busy JS turn.
      if (performance.now() >= deadline) return expire();
      remove();
      resolve();
      return frame;
    };
    const timer = setTimeout(expire, REQUEST_TIMEOUT);
    signal?.addEventListener('abort', cancel, { once: true });
    this.queued.add(take);
    this.writers.wake();
    return promise;
  }

  async pump(write: Write, signal: AbortSignal, ready = () => true) {
    try {
      for (;;) {
        signal.throwIfAborted();
        if (!ready()) return;
        const take = this.queued.values().next().value;
        if (!take) {
          await this.writers.wait(signal);
          continue;
        }
        // No await between taking ownership and invoking write. After this
        // point only a retryable server reply can cause another attempt.
        const frame = take();
        if (frame) await write(frame);
      }
    } finally {
      if (this.queued.size) this.writers.wake();
    }
  }
}

export class BlazeQueueOverflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlazeQueueOverflowError';
  }
}

export class Inbox {
  // Reverse each batch once to avoid shifting a large backlog on every read.
  private input: MessageView[] = [];
  private output: MessageView[] = [];
  private readonly readers = new Waiters();
  private readonly blocked = new Set<() => void>();

  constructor(private readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Blaze inbox capacity must be a positive integer');
  }

  get length() {
    return this.input.length + this.output.length;
  }

  private push(message: MessageView) {
    this.input.push(message);
    this.readers.wake();
  }

  send(message: MessageView, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.length < this.capacity) return this.push(message);

    // Each connection can wait for one slot. A take refills it synchronously.
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const remove = () => {
      this.blocked.delete(admit);
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    };
    const fail = (error: unknown) => {
      remove();
      reject(error);
    };
    const cancel = () => fail(signal.reason);
    const admit = () => {
      remove();
      this.push(message);
      resolve();
    };
    const timer = setTimeout(() => fail(new BlazeQueueOverflowError('Blaze delivery timeout')), REQUEST_TIMEOUT);
    signal.addEventListener('abort', cancel, { once: true });
    this.blocked.add(admit);
    return promise;
  }

  waitReadable(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.length) return Promise.resolve();
    return this.readers.wait(signal);
  }

  take(signal: AbortSignal) {
    if (signal.aborted && this.length) this.readers.wake();
    signal.throwIfAborted();
    if (!this.output.length) {
      this.output = this.input.reverse();
      this.input = [];
    }
    const message = this.output.pop();
    if (message) this.blocked.values().next().value?.();
    return message;
  }
}
