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

2. 使用 Blaze 收发消息

```js
const { BlazeClient } = require('@mixin.dev/mixin-node-sdk/blaze');
const keystore = require('./keystore.json');

const client = BlazeClient(keystore);

client
  .loop({
    async onMessage(msg) {
      if (msg.category !== 'PLAIN_TEXT') return;

      const text = Buffer.from(msg.data_base64, 'base64url').toString();
      console.log(text);

      await client.sendPlainText(msg, 'received');
    },
  })
  .catch(console.error);
```

示例会打印收到的纯文本并回复 `received`。默认不发送已读回执。如何开启已读回执请看[完整示例](example/blaze.js)，幂等回复、停止监听和重连请看 [Blaze 详细文档](src/blaze/README.zh-CN.md)。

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

## 在浏览器和 WebView 中使用 SDK

导入 SDK 前，需通过 polyfill 提供全局 `Buffer`。运行环境还需支持 `BigInt` 和 `crypto.getRandomValues()`。Vite 项目可参考[配置示例](./README.md#using-the-sdk-in-browsers-and-webviews)。

独立入口 `@mixin.dev/mixin-node-sdk/blaze` 使用 `ws` 设置 WebSocket 握手请求头，需在 Node.js 中运行。

## 贡献

可接受 PRs.

## API

> 1. [https://developers.mixin.one/docs/api-overview](https://developers.mixin.one/docs/api-overview)

## 版本所有

Copyright 2024 Mixin.
