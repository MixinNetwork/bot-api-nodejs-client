# bot-api-nodejs-client

The Node.js version of the mixin SDK [https://developers.mixin.one/docs/api-overview](https://developers.mixin.one/docs/api-overview)

[中文版](./README.zh-CN.md)

## New version features

1. More friendly type and code hints
2. More standardized function naming
3. More comprehensive test coverage

## Install

Requires Node.js 24.15.0 or later.

```shell
npm install @mixin.dev/mixin-node-sdk
```

If you use `yarn`

```shell
yarn add @mixin.dev/mixin-node-sdk
```

## Usage

1. Use Mixin API

```js
const { MixinApi } = require('@mixin.dev/mixin-node-sdk');

const keystore = {
  app_id: '',
  session_id: '',
  server_public_key: '',
  session_private_key: '',
};
const client = MixinApi({ keystore });

// Use Promise
client.user.profile().then(console.log);
// Use async await
async function getMe() {
  const me = await client.user.profile();
  console.log(me);
}
```

`MixinApi({ keystore })` and authenticated clients such as `UserClient` sign requests automatically. You can use `NetworkClient`, `OAuthClient`, `ExternalClient`, and `CodeClient` without a keystore for public endpoints. Pass `{ keystore }` for endpoints that require authentication. The SDK replaces or removes any manually supplied `Authorization` header.

```js
const { NetworkClient } = require('@mixin.dev/mixin-node-sdk');

NetworkClient().info().then(console.log).catch(console.error);
```

The SDK has removed the `request()` aliases. Use `client.httpRequest(config)` for generic HTTP requests on both `MixinApi` and standalone clients.

The package no longer exports `buildClient`, `createAxiosClient`, `createRequestClient`, or their internal factory types. Use `MixinApi` or a standalone client such as `UserClient`.

For binary data, pair `writeBytes()` with `readBytes()` (big-endian uint16 length) and `writeSlice()` with `readSlice()` (uint8 length, up to 128 bytes). Both readers return a `Buffer`. For fields with a one-byte length prefix, replace the old `readBytesBuffer()` with `readSlice()` and the old `readBytes()` with `readSlice().toString('hex')`.

Pass `userAgent` in `requestConfig` to identify your application in HTTP requests. This option also works with individual clients and takes precedence over `requestConfig.headers['User-Agent']`. When omitted, the existing header behavior is preserved.

```js
const client = MixinApi({ keystore, requestConfig: { userAgent: 'my-app/1.0' } });
```

Use `SessionKeystore` for signing credentials: `app_id`, `session_private_key`, and an optional `session_id`. Before login, a session may not have been issued, so its JWT `sid` is an empty string, matching the Go client. After OAuth login, use the existing `OAuthKeystore` with `authorization_id` and `scope`. `AppKeystore` and `NetworkUserKeystore` retain their additional PIN and Safe fields.

2. Receive and reply with Blaze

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

This example prints incoming plain text and replies with `received`. Read receipts are off by default. See the [full example](example/blaze.js) to enable them and the [Blaze guide](src/blaze/README.md) for idempotent replies, shutdown and reconnects.

3. OAuth with PKCE

Call `getChallenge()` once per login. Send `challenge` in the authorization request and store `verifier` in the login session. On redirect, pass the authorization code and the original `verifier` to `exchangeCode`. The exchange runs without a keystore. The returned client signs subsequent requests.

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

For a server-side exchange using a client secret, replace `code_verifier` with `client_secret` in `getToken` and keep the secret on the server.

## Using the SDK in browsers and WebViews

Provide a global `Buffer` polyfill before importing the SDK. The runtime must support `BigInt` and `crypto.getRandomValues()`. The separate `@mixin.dev/mixin-node-sdk/blaze` entry requires Node.js because it uses `ws` to set custom WebSocket handshake headers.

For example, Vite projects can use `vite-plugin-node-polyfills`.

```js
// vite.config.js
import { nodePolyfills } from 'vite-plugin-node-polyfills';
// ...
export default defineConfig({
  // ...
  plugins: [
    nodePolyfills({
      globals: {
        Buffer: true,
      },
    }),
  ],
});
```

## License

```
Copyright 2024 Mixin.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

   http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```
