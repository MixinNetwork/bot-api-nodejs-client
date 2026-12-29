# bot-api-nodejs-client

mixin 的 js 版 sdk

## 新版本特性

1. 更友好的类型和代码提示
2. 更规范的函数命名
3. 更全面的测试覆盖

## 安装

需要 Node.js 24.15.0 或更高版本。

```shell
npm install @mixin.dev/mixin-node-sdk
```

使用 `yarn` 安装

```shell
yarn add @mixin.dev/mixin-node-sdk
```

## 使用

1. 仅使用 Mixin 的 Api

```js
const { MixinApi } = require('@mixin.dev/mixin-node-sdk');

const keystore = {
  app_id: '',
  session_id: '',
  server_public_key: '',
  session_private_key: '',
};
const client = MixinApi({ keystore });

// 使用 Promise
client.user.profile().then(console.log);
// 使用 async await
async function getMe() {
  const me = await client.user.profile();
  console.log(me);
}
```

`MixinApi({ keystore })` 和需要认证的独立客户端（如 `UserClient`）使用 keystore 自动签名。`NetworkClient`、`OAuthClient`、`ExternalClient` 和 `CodeClient` 可省略 keystore，直接调用公开接口。需要认证的接口仍需传入 `{ keystore }`。SDK 会覆盖或移除手动设置的 `Authorization` 请求头。

```js
const { NetworkClient } = require('@mixin.dev/mixin-node-sdk');

NetworkClient().info().then(console.log).catch(console.error);
```

SDK 已移除 `request()` 方法及其业务别名。`MixinApi` 和独立客户端的通用 HTTP 请求统一使用 `client.httpRequest(config)`。

SDK 不再导出 `buildClient`、`createAxiosClient`、`createRequestClient` 和相关内部工厂类型。请使用 `MixinApi` 或 `UserClient` 等独立客户端。

读写二进制数据时，`writeBytes()` 与 `readBytes()` 使用大端 uint16 长度前缀，`writeSlice()` 与 `readSlice()` 使用 uint8 长度前缀，最多支持 128 字节。两个读取方法均返回 `Buffer`。读取单字节长度前缀的字段时，请将旧版 `readBytesBuffer()` 替换为 `readSlice()`，将旧版 `readBytes()` 替换为 `readSlice().toString('hex')`。

在 `requestConfig` 中传入 `userAgent`，即可设置 HTTP 请求的 User-Agent。独立客户端也支持此选项，其优先级高于 `requestConfig.headers['User-Agent']`。未设置时保持现有请求头行为。

```js
const client = MixinApi({ keystore, requestConfig: { userAgent: 'my-app/1.0' } });
```

请求签名使用 `SessionKeystore`：包含 `app_id`、`session_private_key` 和可选的 `session_id`。登录前尚未获取 session 时，JWT 的 `sid` 为空字符串，与 Go 客户端保持一致。OAuth 登录后使用已有的 `OAuthKeystore`，传入 `authorization_id` 和 `scope`。`AppKeystore` 和 `NetworkUserKeystore` 继续保留 PIN、Safe 操作需要的额外字段。

2. 使用 Mixin 的消息功能

每次调用 `loop()` 建立一条签名 WebSocket 连接，订阅待收消息成功后才发送业务请求。请等待返回的 Promise 或捕获异常。断线后由应用决定是否再次调用 `loop()`。握手默认使用 `mixin-node-sdk/<version>` 作为 User-Agent。

```js
const { BlazeClient } = require('@mixin.dev/mixin-node-sdk/blaze');
const keystore = require('./keystore.json');

const client = BlazeClient(keystore, { userAgent: 'my-bot/1.0' });
const shutdown = new AbortController();
process.once('SIGINT', () => shutdown.abort());

const handler = {
  syncAck: () => true,
  async onMessage(msg, signal, userId) {
    if (msg.category === 'PLAIN_TEXT' && msg.user_id !== userId) {
      await client.sendPlainText(msg, 'received', { signal });
    }
  },
  onAckReceipt(msg) {
    console.log(msg.message_id, msg.status);
  },
};

client.loop(handler, { signal: shutdown.signal }).catch(error => {
  if (error === shutdown.signal.reason) return;
  console.error(error);
  process.exitCode = 1;
});
```

- 每个 `loop()` 按顺序执行回调。回执交给 `onAckReceipt`，其余消息（包括转账、会话更新）统一交给 `onMessage`。每次 `onMessage` 成功返回后，Blaze 调用监听器可选的 `syncAck()`。只有它返回 `true` 时才发送 `READ`，并等到服务端确认后再处理下一条。
- `client.setDialOptions(options)` 只影响后续握手。调用 `client.setDialOptions()` 恢复默认配置。
- 同一客户端的各次 `loop()` 共用收发队列和事务表，重启后会继续分发已入队的消息。独立于连接的发送请求最多等待 3 秒交给已订阅的连接，随后最多等待 3 秒接收响应。断线本身不会触发重发。
- 请将回调的 `signal` 传给异步操作，以便在连接关闭时及时结束回调。取消发送会停止等待，已交给 WebSocket 的消息仍可能送达。
- 发送方法均返回 Promise。遇到错误码 429、7000、7001，或错误码和状态码中任一为 5xx 时，SDK 等待 3 秒后重试，并沿用原消息 ID。跨连接重复投递时，可按[示例](example/blaze.js)显式指定固定的回复 ID。
- **迁移说明**　`BlazeKeystoreClient` 是 `BlazeClient` 的别名。请传入包含 `app_id`、`session_id`、`session_private_key` 的会话凭据。将客户端配置中的 `syncAck: true` 改为监听器上的 `syncAck: () => true`。使用 `AbortSignal` 替代 `stopLoop()`，通过捕获 Promise 异常替代 `onError`。连接结束时，传给回调的信号会被取消。已移除原始连接访问、底层辅助函数和转账、会话专用回调。

3. 使用 PKCE 进行 OAuth 授权

每次发起授权时调用一次 `getChallenge()`。将 `challenge` 随授权请求发送，把 `verifier` 保存在本次登录的会话中。收到回调后，将授权码和原来的 `verifier` 传给 `exchangeCode`。交换授权码时无需 keystore，后续请求使用返回的客户端签名。

```js
const { MixinApi, OAuthClient, getChallenge, getED25519KeyPair, base64RawURLEncode } = require('@mixin.dev/mixin-node-sdk');

const { challenge, verifier } = getChallenge();

async function exchangeCode(app_id, code, verifier) {
  const { seed, publicKey } = getED25519KeyPair();
  const { scope, authorization_id } = await OAuthClient().getToken({
    client_id: app_id,
    code,
    code_verifier: verifier,
    ed25519: base64RawURLEncode(publicKey),
  });
  return MixinApi({
    keystore: { app_id, scope, authorization_id, session_private_key: seed.toString('hex') },
  });
}
```

如果服务端使用客户端密钥交换授权码，请在 `getToken` 中用 `client_secret` 替换 `code_verifier`，并将密钥仅保存在服务端。

## 贡献

可接受 PRs.

## API

> 1. [https://developers.mixin.one/docs/api-overview](https://developers.mixin.one/docs/api-overview)

## 版本所有

Copyright 2024 Mixin.
