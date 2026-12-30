# Blaze messaging client

[简体中文](README.zh-CN.md) · [Working example](../../example/blaze.js) · [SDK overview](../../README.md)

Blaze sends and receives Mixin Messenger messages over WebSocket. Each call to `client.loop()` owns one connection. The application decides when to reconnect. Run one loop per client to process messages in order.

## Receive and reply

Use Node.js 24.15.0 or later. Install `@mixin.dev/mixin-node-sdk` and import the client from the `/blaze` subpath. This CommonJS example prints incoming plain text and replies with `received`. Press Ctrl+C to stop.

```js
const { BlazeClient } = require('@mixin.dev/mixin-node-sdk/blaze');
const keystore = require('./keystore.json');

const client = BlazeClient(keystore);
const handler = {
  async onMessage(msg, signal) {
    if (msg.category !== 'PLAIN_TEXT') return;

    const text = Buffer.from(msg.data_base64, 'base64url').toString();
    console.log(text);

    await client.sendPlainText(msg, 'received', { signal });
  },
  syncAck() {
    return true;
  },
};

client.loop(handler).catch(console.error);
```

Supply `app_id`, `session_id` and `session_private_key` in the local keystore. The session key is a 32-byte Ed25519 seed encoded as 64 hexadecimal characters. Blaze does not need a spend key. Keep credentials out of version control. Remove `console.log(text)` before deploying to production.

## Dispatch and read receipts

Implement `onMessage(msg, signal, userId)` and optionally `onAckReceipt(msg, signal, userId)`. Both may return `Promise<void>`. The third argument is the client's `app_id`. The sender is `msg.user_id`. The second argument is cancelled when the connection ends. Pass it to sends and other cancellable work inside the callback.

1. The client matches responses to pending requests by request ID before dispatching messages. Matched responses never reach the handler.
2. When `msg.source` is `ACKNOWLEDGE_MESSAGE_RECEIPT`, the client invokes only `onAckReceipt`, if present. It never sends READ for a receipt.
3. All other messages go to `onMessage`, including transfer notifications and conversation events. Use `msg.category` to choose how to decode `data_base64`. The client leaves this Base64URL string intact.
4. After each successful `onMessage`, the client calls the optional **`syncAck(): boolean`** method once. This method is synchronous and takes no arguments. Return `true` to send `READ` for the original message ID and wait for confirmation before dispatching the next message. Return `false` or omit the method to skip READ. Callbacks still run in order.

**An early return counts as success.** The example above also marks ignored messages as read. To acknowledge selectively, reset the decision at the start of each callback and set it after processing succeeds. This example acknowledges only processed text messages. Use a separate handler for each loop.

```js
let handled = false;
const textHandler = {
  async onMessage(msg, signal) {
    handled = false;
    if (msg.category !== 'PLAIN_TEXT') return;
    await processText(msg, signal);
    handled = true;
  },
  syncAck() {
    return handled;
  },
};
```

The application supplies `processText`. If `onMessage` throws or rejects, the client skips `syncAck()` and ends the loop. Exceptions from `onAckReceipt` or `syncAck()` also end the loop. Await application work before returning to avoid acknowledging a message too early.

## Sending and deduplication

All send methods return `Promise<void>` and accept an optional final `{ signal }` argument. In the table, `msg` needs only `conversation_id` and `user_id`. The `conversation` and `recipient` arguments are IDs.

| Method                                                  | Purpose                                                                                                                     |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `sendMessage(message)`                                  | Specify the message ID and category. See the example below for the required fields. Optionally include `representative_id`. |
| `sendPlainText(msg, text)`                              | Reply with plain text.                                                                                                      |
| `sendPost(msg, post)`                                   | Reply with a Markdown post.                                                                                                 |
| `sendRecallMessage(conversation, recipient, messageId)` | Recall a message by ID.                                                                                                     |
| `sendContact(conversation, recipient, userId)`          | Share a contact.                                                                                                            |
| `sendAppCard(conversation, recipient, card)`            | Send a single-action card with `title`, `description`, `action` and `icon_url`.                                             |
| `sendAppButton(conversation, recipient, button)`        | Send a button with `label`, `action` and `color`.                                                                           |
| `sendGroupAppButton(conversation, recipient, buttons)`  | Send up to 18 buttons. Omitted fields default to empty strings.                                                             |

Pass a string or `Uint8Array` directly as `content` to `sendMessage`. The SDK encodes it as unpadded Base64URL.

Each helper except `sendMessage` generates a new message ID per call. Internal retries preserve the message ID and generate a new request ID for each attempt. For application retries or redeliveries, reuse the same `message_id` for the same operation. Deduplicate other business operations by incoming message ID. A send already handed to the writer may still arrive after cancellation or timeout.

To avoid duplicate replies, change the first example’s callback to `async onMessage(msg, signal, userId)` and replace `await client.sendPlainText(msg, 'received', { signal })` with `await replyOnce(msg, signal, userId)`. This helper generates the same reply ID each time Blaze delivers the same message.

```js
const { uniqueObjectID } = require('@mixin.dev/mixin-node-sdk');

function replyOnce(msg, signal, userId) {
  return client.sendMessage(
    {
      conversation_id: msg.conversation_id,
      recipient_id: msg.user_id,
      message_id: uniqueObjectID(userId, msg.message_id, 'received'),
      category: 'PLAIN_TEXT',
      content: 'received',
    },
    { signal },
  );
}
```

## Connection lifecycle and reconnects

After connecting, the client sends `LIST_PENDING_MESSAGES`. Dispatch and application writes start only after the subscription succeeds. Sends can queue before startup, but their handoff deadline starts immediately. Start the loop before awaiting a send when there is no other active writer.

`loop()` rejects on disconnect, protocol errors, handler failure or cancellation. Shutdown cancels the callback signal and waits for the running callback to finish. Loops on the same client share incoming and outgoing queues and pending requests. Restarting the same client preserves buffered deliveries. A disconnect alone never replays a request already handed to the writer.

For graceful shutdown and automatic reconnects, replace `client.loop(handler).catch(console.error)` in the first example with the code below. A `SIGINT` or `SIGTERM` stops the loop or cancels the delay. Only `BlazeCloseError` triggers a retry after five seconds.

```js
const { setTimeout: delay } = require('node:timers/promises');
const { BlazeCloseError } = require('@mixin.dev/mixin-node-sdk/blaze');

const shutdown = new AbortController();
process.once('SIGINT', () => shutdown.abort());
process.once('SIGTERM', () => shutdown.abort());

async function listen(signal) {
  while (!signal.aborted) {
    try {
      await client.loop(handler, { signal });
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof BlazeCloseError)) throw error;
      await delay(5000, undefined, { signal });
    }
  }
}

listen(shutdown.signal).catch(error => {
  if (shutdown.signal.aborted) return;
  console.error(error);
  process.exitCode = 1;
});
```

## Options, timeouts and errors

The second argument to `BlazeClient(keystore, options)` is optional.

- `url` defaults to `wss://blaze.mixin.one`. Use a trusted endpoint because the handshake carries signed credentials. The client requests the `Mixin-Blaze-1` subprotocol, refuses redirects and exchanges binary gzip frames.
- `userAgent` defaults to `mixin-node-sdk/<version>`.
- `dialOptions` accepts `agent`, `ca`, `cert`, `key`, `headers` and `handshakeTimeout` in milliseconds. The SDK controls authorization, request ID, User-Agent and WebSocket protocol headers. Use `client.setDialOptions(options)` to replace settings for future handshakes or `client.setDialOptions()` to restore defaults.

| Stage                      | Behavior                                                                                                                                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Handshake                  | Defaults to 5 seconds. Zero selects this default.                                                                                                                                                                 |
| Application sends and READ | Up to 3 seconds for handoff, then a separate 3 seconds for a response. Subscription writes directly and starts its response timer after the write completes.                                                      |
| Server retries             | Retry after 3 seconds for error codes 429, 500–599, 7000 or 7001, or status 500–599. There is no fixed retry count. Use an `AbortSignal` for an overall deadline.                                                 |
| Writes and heartbeat       | Each write has a 10-second timeout. The client schedules a Ping every 9 seconds and allows 10 seconds for a matching Pong.                                                                                        |
| Incoming queue             | The shared inbox holds 102,400 messages. The loop ends with `BlazeQueueOverflowError` if the next delivery waits 3 seconds for space or a connection reads ahead by more than 1,024 additional messages or 8 MiB. |

`BlazeCloseError` exposes the close `code` and `reason`. For API rejections, inspect `code`, `status`, `description`, `extra` and `requestId` on `ResponseError`, exported from the SDK root. Local handoff and response timeouts can also produce code 7000. Inspect `originalError` for the cause. Local timeouts do not trigger the server retry policy.

## Migration

- Replace `BlazeKeystoreClient` with `BlazeClient`. Implement `syncAck() { return true; }` on the handler. Do not use a boolean property or an async method.
- Replace `stopLoop()` with `AbortController.abort()`, handle rejections from `loop()` and manage reconnects in the application.
- Move `onTransfer` and `onConversation` logic into `onMessage`, checking for `SYSTEM_ACCOUNT_SNAPSHOT` and `SYSTEM_CONVERSATION` respectively. The client no longer exposes the raw WebSocket.
