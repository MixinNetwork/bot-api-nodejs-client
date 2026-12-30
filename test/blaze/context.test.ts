import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageContext } from '../../src/blaze/context';
import { incoming } from '../../src/blaze/protocol';
import { ResponseError } from '../../src/client/error';

type Request = { id: string; action: string; params?: Record<string, unknown> };
const parse = (data: Buffer): Request => JSON.parse(data.toString());
const success = (request: Request) => ({ id: request.id, action: request.action });
const rejection = (request: Request, code: number, status = 202) => ({
  ...success(request),
  error: { code, status, description: 'rejected', extra: 'details' },
});

describe('Blaze transactions', () => {
  let context: MessageContext;
  let loop: AbortController;
  let writes: Request[];
  beforeEach(() => {
    vi.useFakeTimers({ fakeNodeBuiltins: true });
    context = new MessageContext();
    loop = new AbortController();
    writes = [];
  });
  afterEach(() => {
    loop.abort();
    vi.useRealTimers();
  });

  const subscribe = (write: (frame: Buffer) => Promise<void>) => context.request('LIST_PENDING_MESSAGES', undefined, loop.signal, write);
  const connect = (write?: (req: Request) => Promise<void>) => {
    void context.outbox
      .pump(async bytes => {
        const request = parse(bytes);
        writes.push(request);
        await write?.(request);
      }, loop.signal)
      .catch(error => loop.abort(error));
  };

  it('does not admit earlier sends before subscription, even while the server retries', async () => {
    const frames: Request[] = [];
    const queued = context.request('QUEUED');
    const sub = subscribe(async bytes => {
      frames.push(parse(bytes));
    });
    const [first] = frames;
    expect(first.action).toBe('LIST_PENDING_MESSAGES');
    context.receive(rejection(first, 429));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2999);
    expect(frames).toHaveLength(1);
    const expired = expect(queued).rejects.toMatchObject({ code: 7000, status: 500, description: 'Blaze server error.' });
    await vi.advanceTimersByTimeAsync(1);
    await expired;
    expect(frames.map(req => req.action)).toEqual(['LIST_PENDING_MESSAGES', 'LIST_PENDING_MESSAGES']);
    context.receive(success(frames[1]));
    await sub;
    expect(frames).toHaveLength(2);
  });

  it('starts the subscription response timeout only when the socket write completes', async () => {
    const writing = Promise.withResolvers<void>();
    const subscribed = subscribe(() => writing.promise);
    await vi.advanceTimersByTimeAsync(4000);
    expect(vi.getTimerCount()).toBe(0);
    writing.resolve();
    await vi.advanceTimersByTimeAsync(2999);
    expect(vi.getTimerCount()).toBe(1);
    const expired = expect(subscribed).rejects.toMatchObject({ code: 7000, status: 500 });
    await vi.advanceTimersByTimeAsync(2);
    await expired;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts a fresh response deadline after handoff and accepts a ready reply at the deadline', async () => {
    const pending = context.request('CREATE_MESSAGE');
    await vi.advanceTimersByTimeAsync(2000);
    connect();
    await vi.advanceTimersByTimeAsync(3000);
    expect(context.receive(success(writes[0]))).toBe(true);
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    loop.abort();
    expect(getEventListeners(loop.signal, 'abort')).toHaveLength(0);
  });

  it.each(['abort', 'timeout'])('discards a late reply exactly once after %s', async mode => {
    connect();
    const caller = new AbortController();
    const pending = context.request('CREATE_MESSAGE', {}, caller.signal);
    await vi.advanceTimersByTimeAsync(3000);
    if (mode === 'abort') {
      caller.abort();
      await expect(pending).rejects.toBe(caller.signal.reason);
    } else {
      const expired = expect(pending).rejects.toMatchObject({ code: 7000, status: 500 });
      await vi.advanceTimersByTimeAsync(1);
      await expired;
    }
    expect(vi.getTimerCount()).toBe(0);
    const late = success(writes[0]);
    expect(context.receive(late)).toBe(true);
    expect(context.receive(late)).toBe(false);
  });

  it('preserves the cause of a failed subscription write as a local server error', async () => {
    const cause = new Error('socket write failed');
    const subscribed = subscribe(() => Promise.reject(cause));
    await expect(subscribed).rejects.toMatchObject({ code: 7000, status: 500, originalError: cause });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never writes requests cancelled or expired before handoff', async () => {
    const ac = new AbortController();
    const pending = context.request('WAITING', undefined, ac.signal);
    await vi.advanceTimersByTimeAsync(0);
    ac.abort();
    await expect(pending).rejects.toBe(ac.signal.reason);
    await expect(context.request('ABORTED', undefined, ac.signal)).rejects.toBe(ac.signal.reason);
    const timed = expect(context.request('EXPIRED')).rejects.toBeInstanceOf(ResponseError);
    await vi.advanceTimersByTimeAsync(3000);
    await timed;
    connect();
    expect(writes).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [429, 202],
    [500, 0],
    [0, 599],
    [7000, 0],
    [7001, 0],
  ])('retries code %i and status %i with a fresh transaction and unchanged params', async (code, status) => {
    connect();
    const params = { message_id: 'stable', data_base64: 'YQ' };
    const result = context.request('CREATE_MESSAGE', params);
    await vi.advanceTimersByTimeAsync(0);
    context.receive(rejection(writes[0], code, status));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2999);
    expect(writes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes[1].id).not.toBe(writes[0].id);
    expect(writes[1].params).toEqual(writes[0].params);
    context.receive(success(writes[1]));
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([403, 499, 600, 10002])('propagates permanent error %i exactly once', async code => {
    connect();
    const result = context.request('CREATE_MESSAGE');
    await vi.advanceTimersByTimeAsync(0);
    const reply = rejection(writes[0], code);
    expect(context.receive(reply)).toBe(true);
    await expect(result).rejects.toMatchObject({ ...reply.error, requestId: reply.id });
    expect(context.receive(reply)).toBe(false);
    expect(writes).toHaveLength(1);
  });

  it('cancels an active retry delay without another attempt', async () => {
    connect();
    const ac = new AbortController();
    const pending = context.request('CREATE_MESSAGE', undefined, ac.signal);
    await vi.advanceTimersByTimeAsync(0);
    context.receive(rejection(writes[0], 429));
    await vi.advanceTimersByTimeAsync(100);
    ac.abort(new Error('caller stopped'));
    await expect(pending).rejects.toBe(ac.signal.reason);
    await vi.advanceTimersByTimeAsync(6000);
    expect(writes).toHaveLength(1);
  });

  it('forgets abandoned IDs older than a minute when another request is abandoned', async () => {
    connect();
    const cancel = async () => {
      const controller = new AbortController();
      const request = context.request('CREATE_MESSAGE', undefined, controller.signal);
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await expect(request).rejects.toBe(controller.signal.reason);
      return success(writes.at(-1)!);
    };
    const old = await cancel();
    await vi.advanceTimersByTimeAsync(60_001);
    const fresh = await cancel();
    expect(context.receive(old)).toBe(false);
    expect(context.receive(fresh)).toBe(true);
    expect(context.receive(fresh)).toBe(false);
  });

  it('keeps the first response even if cancellation precedes the write callback', async () => {
    const writing = Promise.withResolvers<void>();
    connect(() => writing.promise);
    const ac = new AbortController();
    const result = context.request('CREATE_MESSAGE', {}, ac.signal);
    await vi.advanceTimersByTimeAsync(0);
    context.receive(success(writes[0]));
    ac.abort();
    await result;
    writing.resolve();
  });

  it('allows one active write, removes cancelled waiters, and keeps the writer alive after caller cancellation', async () => {
    const writing = Promise.withResolvers<void>();
    connect(() => writing.promise);
    const ac = new AbortController();
    const first = context.request('FIRST', undefined, ac.signal);
    const waiting = context.request('QUEUED', undefined, ac.signal);
    const next = context.request('NEXT');
    await vi.advanceTimersByTimeAsync(0);
    ac.abort();
    await Promise.all([first, waiting].map(p => expect(p).rejects.toBe(ac.signal.reason)));
    expect(writes.map(r => r.action)).toEqual(['FIRST']);
    writing.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes.map(r => r.action)).toEqual(['FIRST', 'NEXT']);
    context.receive(success(writes[1]));
    await next;
  });

  it('does not write if the caller cancels between waking a writer and starting the write', async () => {
    connect();
    const caller = new AbortController();
    const pending = context.request('FIRST', undefined, caller.signal);
    caller.abort();
    await expect(pending).rejects.toBe(caller.signal.reason);
    expect(writes).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves a request for the next writer when the notified connection stops before writing', async () => {
    const stopped = new AbortController();
    const send = vi.fn(async () => {});
    const first = context.outbox.pump(send, stopped.signal).catch(error => error);
    connect();
    const request = context.request('FIRST');
    stopped.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(await first).toBe(stopped.signal.reason);
    expect(send).not.toHaveBeenCalled();
    expect(writes.map(r => r.action)).toEqual(['FIRST']);
    context.receive(success(writes[0]));
    await request;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('checks the handoff deadline even when the event loop has not run the timer', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const expired = expect(context.request('EXPIRED')).rejects.toMatchObject({ code: 7000, originalError: { message: 'Blaze handoff timeout' } });
      now.mockReturnValue(3001);
      const current = context.request('CURRENT');
      connect();
      await vi.advanceTimersByTimeAsync(0);
      expect(writes.map(r => r.action)).toEqual(['CURRENT']);
      context.receive(success(writes[0]));
      await Promise.all([expired, current]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  it('reports a failed in-progress write even if its caller has left', async () => {
    const writing = Promise.withResolvers<void>();
    connect(() => writing.promise);
    const ac = new AbortController();
    const send = context.request('CREATE_MESSAGE', {}, ac.signal);
    await vi.advanceTimersByTimeAsync(0);
    ac.abort();
    await expect(send).rejects.toBe(ac.signal.reason);
    const error = new Error('EPIPE');
    writing.reject(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.signal.reason).toBe(error);
    expect(loop.signal.aborted).toBe(true);
  });
});

it('keeps FIFO order and capacity across partially drained batches, pressure and cancellation', async () => {
  const queue = new MessageContext(3).inbox;
  const signal = new AbortController().signal;
  const send = (id: string, owner = signal) => queue.send(incoming({ id: '', action: 'CREATE_MESSAGE', data: { message_id: id } })!, owner);
  const take = async () => {
    await queue.waitReadable(signal);
    return queue.take(signal)?.message_id;
  };
  for (const id of ['a', 'b', 'c']) send(id);
  expect(await take()).toBe('a');
  send('d');
  const cancelled = new AbortController();
  const blocked = send('x', cancelled.signal);
  const waiting = send('e');
  cancelled.abort();
  await expect(blocked).rejects.toBe(cancelled.signal.reason);
  expect(queue.length).toBe(3);
  expect(await take()).toBe('b');
  await waiting;
  expect(queue.length).toBe(3);
  expect(await Promise.all([take(), take(), take()])).toEqual(['c', 'd', 'e']);
  expect(queue.length).toBe(0);
});

it('passes a cancelled reader wakeup to another waiting loop', async () => {
  const queue = new MessageContext(1).inbox;
  const first = new AbortController();
  const second = new AbortController();
  const read = async (signal: AbortSignal) => {
    await queue.waitReadable(signal);
    return queue.take(signal);
  };
  const cancelled = read(first.signal);
  const active = read(second.signal);
  const delivery = incoming({ id: '', action: 'CREATE_MESSAGE', data: { message_id: 'only' } })!;
  queue.send(delivery, second.signal);
  first.abort();
  await expect(cancelled).rejects.toBe(first.signal.reason);
  expect(await active).toBe(delivery);
  expect(queue.length).toBe(0);
  expect(getEventListeners(second.signal, 'abort')).toHaveLength(0);
});

it('admits exactly one waiting delivery per slot in arrival order', async () => {
  const queue = new MessageContext(1).inbox;
  const signal = new AbortController().signal;
  const send = (id: string) => queue.send(incoming({ id: '', action: 'CREATE_MESSAGE', data: { message_id: id } })!, signal);
  send('a');
  const first = send('b');
  const second = send('c');
  expect(queue.take(signal)?.message_id).toBe('a');
  await first;
  expect(queue.length).toBe(1);
  expect(queue.take(signal)?.message_id).toBe('b');
  await second;
  expect(queue.take(signal)?.message_id).toBe('c');
  expect(queue.length).toBe(0);
  expect(getEventListeners(signal, 'abort')).toHaveLength(0);
});

it.each([0, -1, 0.5, NaN])('rejects invalid inbox capacity (%s)', value => {
  expect(() => new MessageContext(value)).toThrow(RangeError);
});
