# Blaze parity checks

The reference for this rewrite is `MixinNetwork/bot-api-go-client` at `b8296d382f69be494f9460c16d1d33f33ad6f2c5`. Run these commands from the Node SDK checkout.

```sh
npm run test:blaze:go -- ../bot-api-go-client
npm test
```

The first command builds both Node entry points and uses the selected Go checkout as-is. It loads [the comparison test](parity_test.go) through a temporary Go overlay. The reference client and each Node entry point connect to the same local TLS server using test credentials. No live Mixin account is needed.

The server verifies signed requests, decodes the binary gzip frames and compares the 12 requests in order, including the exact `data_base64` values. It normalizes generated request and message IDs. The trace covers subscription, all eight send helpers, a listener enabling and then disabling READ, and a rejected transaction with 8,000 levels of nesting in `extra`. A partially populated group button exercises Go's zero values.

## Source and test map

| Go SDK                                                  | Node SDK                                                                                     | Checks                                                                                                                                                 |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NewBlazeClient`, `SetDialOptions`, `connectMixinBlaze` | [index.ts](../../../src/blaze/index.ts), [transport.ts](../../../src/blaze/transport.ts)     | [loop.test.ts](../loop.test.ts) checks identity, signed headers, timeouts, redirects, subprotocol and option reset.                                    |
| `Loop`, `dispatch`, `blazeHeartbeat`                    | [transport.ts](../../../src/blaze/transport.ts)                                              | [loop.test.ts](../loop.test.ts) checks subscription order, callback cancellation, receipt routing, READ, delayed Pong and peer close before TCP FIN.   |
| `messageContext`, `readPump`, `writePump`               | [context.ts](../../../src/blaze/context.ts), [transport.ts](../../../src/blaze/transport.ts) | [loop.test.ts](../loop.test.ts) checks backpressure, shared queues across loops, concurrent writers and disconnects.                                   |
| `blazeRequest`, `writeMessageAndWait`, `tmap`           | [context.ts](../../../src/blaze/context.ts)                                                  | [context.test.ts](../context.test.ts) checks separate handoff and reply deadlines, cancellation, retries, and late response disposal.                  |
| `decodeBlazeMessage`, `parseMessage`                    | [protocol.ts](../../../src/blaze/protocol.ts)                                                | [protocol.test.ts](../protocol.test.ts) checks checksums, typed fields, zero values and opaque response data.                                          |
| `Send*`                                                 | [index.ts](../../../src/blaze/index.ts)                                                      | [peer.mjs](peer.mjs) exercises both builds against Go. [loop.test.ts](../loop.test.ts) checks byte encoding, the button limit and reordered responses. |

## Additional Go comparisons

[The edge cases](edges_test.go) run against the same checkout. The [Node peer](edges.mjs) receives the Go results over stdin.

- Feed raw JSON to both SDKs before normalizing numbers or field names. Compare routing, error details and decoding failures, including 3,000 levels of nesting, an 8 MiB string and decimal or exponent notation in typed and opaque fields.
- Hold the first callback until all deliveries are queued, then start an independent send. Check that I/O progresses with a full 102,400-message inbox. Repeat with 128 callbacks doing 26 ms of synchronous work each and with two callbacks doing 1,600 ms each. Both SDKs must receive the response before the callbacks finish, even though the combined work exceeds the three-second response timeout.
- Start the send before either slow callback. Send A, B and the reply in order, placing them in one TLS write, splitting after A or B, or using three writes with zero or 15 ms between them. Compare both Node builds with Go for delivery order and send completion before the second callback finishes.
- Send three final messages and Close in one TLS write with space available and with the inbox full. Compare the delivery order across two calls to `Loop`. Each message must arrive exactly once before the next connection's marker. Vitest also checks caller cancellation and the three-second delivery timeout while Close is pending.
- Send a single binary gzip message in 16,385 WebSocket fragments and compare the delivered ID and payload length.
- Run real heartbeats at a shorter interval in an isolated process. Hold the first Pong across two ticks and verify that only one tick is pending when the Pong arrives. Vitest also covers 14 consecutive slow Pongs at the normal nine-second interval using a controlled clock.

The remaining transport comparisons use the ESM build. The JSON cases exercise the decoder directly. Vitest runs independently of the Go checkout.
