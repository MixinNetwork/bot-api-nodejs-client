# Blaze 消息客户端

[English](README.md) · [完整示例](../../example/blaze.js) · [SDK 首页](../../README.zh-CN.md)

Blaze 通过 WebSocket 收发 Mixin Messenger 消息。每次 `client.loop()` 管理一条连接，应用决定何时重连。建议每个客户端同时只运行一个循环，以保持消息的处理顺序。

## 接收消息并回复

需要 Node.js 24.15.0 或更高版本。安装 `@mixin.dev/mixin-node-sdk` 后，从 `/blaze` 子路径导入客户端。下面的 CommonJS 示例会打印收到的纯文本并回复 `received`。按 Ctrl+C 停止。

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

`keystore` 需要 `app_id`、`session_id` 和 `session_private_key`（32 字节 Ed25519 种子的 64 位十六进制表示）。Blaze 无需支付私钥。请勿提交凭据文件。示例中的 `console.log(text)` 仅供本地调试，生产环境请移除。

## 消息分发与已读回执

`onMessage(msg, signal, userId)` 为必填方法，`onAckReceipt(msg, signal, userId)` 可选。两者都可以返回 `Promise<void>`。第三个参数是当前客户端的 `app_id`，发送人是 `msg.user_id`。第二个参数随本次连接结束而取消，请将它传给回调中的发送请求和其他可取消操作。

1. 客户端先按请求 ID 匹配响应。匹配成功的响应不会再次交给业务回调。
2. 当 `msg.source` 为 `ACKNOWLEDGE_MESSAGE_RECEIPT` 时，只调用 `onAckReceipt`。省略该方法会跳过回执。客户端不会对回执再发送 READ。
3. 其他消息进入 `onMessage`，包括转账通知和会话事件。根据 `msg.category` 分流。`data_base64` 保留原始 Base64URL 字符串，先按类别决定是否解码为文本或 JSON。
4. 每次 `onMessage` 成功结束后，客户端调用一次可选的 **`syncAck(): boolean`**。该方法同步执行，不接收参数。返回 `true` 时，客户端用原始消息 ID 发送 `READ`，并等待服务端确认后再分发下一条消息。返回 `false` 或省略方法时跳过 READ，回调仍按顺序执行。

**提前 `return` 也算成功。** 上面的示例会将忽略的普通消息一并标为已读。只想确认部分消息时，可在每次 `onMessage` 开始时重置判断结果，再在异步处理成功后设置它。下面的处理器只确认已处理的文本消息，供单个循环使用。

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

`processText` 由应用提供。若 `onMessage` 抛错或返回拒绝的 Promise，客户端跳过 `syncAck()` 并结束本次循环。`onAckReceipt` 或 `syncAck()` 抛错也会结束循环。请等待业务操作完成后再返回，以免过早确认消息。

## 发送消息与幂等

所有发送方法均返回 `Promise<void>`，最后可追加 `{ signal }`。下表中的 `msg` 只需包含 `conversation_id` 和 `user_id`。`conversation`、`recipient` 分别为会话 ID 和接收人 ID。

| 方法                                                    | 用法                                                                 |
| ------------------------------------------------------- | -------------------------------------------------------------------- |
| `sendMessage(message)`                                  | 显式指定消息 ID 和类别，字段见下方示例。可另传 `representative_id`。 |
| `sendPlainText(msg, text)`                              | 回复纯文本。                                                         |
| `sendPost(msg, post)`                                   | 回复 Markdown 文章。                                                 |
| `sendRecallMessage(conversation, recipient, messageId)` | 撤回指定 ID 的消息。                                                 |
| `sendContact(conversation, recipient, userId)`          | 发送用户名片。                                                       |
| `sendAppCard(conversation, recipient, card)`            | 发送单操作卡片，包含 `title`、`description`、`action`、`icon_url`。  |
| `sendAppButton(conversation, recipient, button)`        | 发送一个按钮，包含 `label`、`action`、`color`。                      |
| `sendGroupAppButton(conversation, recipient, buttons)`  | 发送最多 18 个按钮，缺失的字段默认为空字符串。                       |

`sendMessage` 接受字符串或 `Uint8Array` 作为 `content`。SDK 自动编码为无填充的 Base64URL，请直接传入原始内容。

除 `sendMessage` 外，每次调用发送方法都会生成新的消息 ID。SDK 内部重试保留消息 ID，每次尝试使用新的请求 ID。应用主动重试或处理重投消息时，请为同一业务操作复用相同的 `message_id`，并按入站消息 ID 对其他业务操作去重。取消或超时后，已经交给连接的消息仍可能送达。

要避免重复回复，将首个示例的回调改为 `async onMessage(msg, signal, userId)`，并把 `await client.sendPlainText(msg, 'received', { signal })` 换成 `await replyOnce(msg, signal, userId)`。下面的函数为同一条入站消息生成固定的回复 ID。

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

## 连接、取消与重连

连接成功后，客户端先发送 `LIST_PENDING_MESSAGES`，收到成功响应后才开始分发消息、发送排队中的应用请求。可以在启动循环前排队，但此时就开始计算交接超时。请勿先 `await` 发送完成再启动唯一的循环。

`loop()` 在断连、协议错误、回调失败或取消时以 Promise 拒绝结束。关闭时会取消回调的 `signal`，并等待正在执行的回调结束。共用同一客户端的循环共享收件队列、发送队列和待响应请求。重连可继续处理已入队消息，断连本身不会自动重发已交给连接的请求。

如需优雅退出和自动重连，用下面的代码替换首个示例末尾的 `client.loop(handler).catch(console.error)`。收到 `SIGINT` 或 `SIGTERM` 时，应用停止监听或取消重连等待。只有 `BlazeCloseError` 会触发 5 秒后的重连。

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

## 配置、超时与错误

`BlazeClient(keystore, options)` 的第二个参数可省略。

- `url` 默认为 `wss://blaze.mixin.one`。使用可信地址，握手会携带签名。客户端指定 `Mixin-Blaze-1` 子协议，不跟随重定向，消息通过 gzip 二进制帧传输。
- `userAgent` 默认为 `mixin-node-sdk/<version>`。
- `dialOptions` 支持 `agent`、`ca`、`cert`、`key`、`headers` 和毫秒数 `handshakeTimeout`。授权、请求 ID、User-Agent 和 WebSocket 协议头由 SDK 管理。`client.setDialOptions(options)` 替换后续握手配置，调用 `client.setDialOptions()` 恢复默认值。

| 阶段            | 行为                                                                                                                                    |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 握手            | 默认 5 秒，`handshakeTimeout: 0` 也使用默认值。                                                                                         |
| 应用发送及 READ | 最多等待 3 秒交给写入端，再单独等待 3 秒响应。订阅直接写入，写入完成后开始等待响应。                                                    |
| 服务端重试      | 错误码为 429、500–599、7000、7001，或状态码为 500–599 时，等待 3 秒后重试。无固定次数上限，可使用 `AbortSignal` 设定总时限。            |
| 写入与心跳      | 单次写入限时 10 秒。每 9 秒触发心跳，等待匹配的 Pong 最多 10 秒。                                                                       |
| 消息积压        | 共享收件队列容量为 102,400 条。队首等待空位超过 3 秒，或单连接额外预读超过 1,024 条或 8 MiB 时，循环以 `BlazeQueueOverflowError` 结束。 |

`BlazeCloseError` 包含关闭码 `code` 和原因 `reason`。服务端拒绝请求时，可通过 SDK 根入口导出的 `ResponseError` 查看 `code`、`status`、`description`、`extra` 和 `requestId`。本地交接或响应超时也可能返回 7000，此时可检查 `originalError`。本地超时不会触发上表中的服务端重试。

## 从旧版迁移

- 将 `BlazeKeystoreClient` 换成 `BlazeClient`，在 handler 上实现 `syncAck() { return true; }`。不要将 `syncAck` 设为布尔值或异步方法。
- 用 `AbortController.abort()` 替代 `stopLoop()`，处理 `loop()` 的 Promise 拒绝，并由应用控制重连。
- 将 `onTransfer` 和 `onConversation` 中的逻辑移到 `onMessage`，分别判断 `SYSTEM_ACCOUNT_SNAPSHOT` 和 `SYSTEM_CONVERSATION`。客户端不再公开原始 WebSocket。
