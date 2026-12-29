import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { createJiti } from 'jiti';

const input = JSON.parse(readFileSync(0, 'utf8'));
const { scenario, period, keys, url, ca } = input;

if (scenario === 'json') {
  const { decode, incoming } = createJiti(import.meta.url, { fsCache: false })('../../../src/blaze/protocol.ts');
  const observe = raw => {
    try {
      const env = decode(gzipSync(raw));
      if (env.id === 'tx') return { reply: env.error ?? null };
      const msg = incoming(env);
      return msg ? { message: [msg.message_id, msg.user_id, msg.source] } : {};
    } catch {
      return { invalid: true };
    }
  };
  const mismatches = input.cases
    .filter(({ raw, observed }) => !isDeepStrictEqual(JSON.parse(JSON.stringify(observe(raw))), observed))
    .map(({ raw, observed }) => ({ raw: raw.length > 160 ? raw.slice(0, 80) + '…' + raw.slice(-80) : raw, go: observed, node: observe(raw) }));
  assert.deepEqual(mismatches, []);
  console.log(input.cases.length, 'JSON cases matched Go');
  process.exit(0);
}

// Scale the interval in this child process only. Keep the real clock, Pong
// deadline and timer implementations so pending tick semantics are exercised.
if (scenario === 'heartbeat') {
  const scale =
    interval =>
    (ms, ...args) =>
      interval(ms === 9000 ? period : ms, ...args);
  timers.setInterval = scale(timers.setInterval);
  const interval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms === 9000 ? period : ms, ...args);
  syncBuiltinESMExports();
}

const { BlazeClient } = await import('../../../dist/blaze/' + (input.build ?? 'index.mjs'));
const client = BlazeClient(keys, { url, dialOptions: { ca } });

if (scenario === 'closeOrder') {
  const order = [];
  let count = 0;
  const finished = new Error('end');
  const listener = {
    async onMessage({ message_id }) {
      if (message_id === 'hold') await timers.setTimeout(150);
      else if (message_id === 'm') count++;
      else if (message_id === 'end') throw finished;
      else {
        assert.equal(count, input.count);
        order.push(message_id);
      }
    },
  };
  await assert.rejects(client.loop(listener), { name: 'BlazeCloseError', code: 1001 });
  await assert.rejects(client.loop(listener), err => err === finished);
  assert.equal(count, input.count);
  assert.deepEqual(order, input.order);
  console.log(count, 'deliveries followed by', order.join(','), 'across close and restart');
  process.exit(0);
}

const stop = new AbortController();

function busyWait(ms) {
  const until = performance.now() + ms;
  while (performance.now() < until) {}
}

if (scenario === 'replyDuringDispatch') {
  const order = [];
  const started = performance.now();
  const sent = client.sendPlainText({ conversation_id: '', user_id: '' }, 'check').then(() => {
    // A delayed timer can let a late reply succeed after both callbacks.
    assert.ok(order.length < input.order.length, 'reply was delayed until all callbacks finished');
    console.log(input.build, 'send completed in', Math.round(performance.now() - started), 'ms');
  });
  const done = client.loop(
    {
      async onMessage({ message_id }) {
        busyWait(input.workMs);
        order.push(message_id);
        if (order.length === input.order.length) {
          await sent;
          stop.abort();
        }
      },
    },
    { signal: stop.signal },
  );
  await Promise.all([sent, assert.rejects(done, err => err === stop.signal.reason)]);
  assert.deepEqual(order, input.order);
  process.exit(0);
}

let count = 0,
  reply,
  started,
  sendMs,
  firstTurn;
const done = client.loop(
  {
    async onMessage(m, signal) {
      if (scenario === 'fragments') {
        assert.equal(m.message_id, input.id);
        assert.equal(m.data_base64.length, input.length);
        stop.abort();
      } else if (m.message_id === 'hold') {
        await client.sendPlainText(m, 'barrier', { signal });
        started = performance.now();
        setImmediate(() => {
          firstTurn = count;
        });
        reply = client.sendPlainText(m, 'during drain', { signal }).then(
          () => {
            sendMs = performance.now() - started;
          },
          error => error,
        );
      } else {
        if (input.workMs) busyWait(input.workMs);
        if (++count !== input.count) return;
        assert.ok(firstTurn < count, 'backlog starved the I/O turn');
        const duringDrain = sendMs !== undefined;
        const err = await reply;
        if (err) throw err;
        if (input.workMs) assert.ok(duringDrain, 'reply was delayed until all callbacks finished');
        console.log(count, 'deliveries in', Math.round(performance.now() - started), 'ms, concurrent send in', Math.round(sendMs), 'ms');
        stop.abort();
      }
    },
  },
  { signal: stop.signal },
);
if (scenario === 'heartbeat') setTimeout(() => stop.abort(), period * 4.75);
await assert.rejects(done, err => err === stop.signal.reason);
