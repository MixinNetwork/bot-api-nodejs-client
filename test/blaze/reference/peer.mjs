import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

const { keys, ca, url, denied } = JSON.parse(readFileSync(0, 'utf8'));
const { BlazeClient } = await import('../../../dist/blaze/' + process.argv[2]);
const userId = keys.app_id;
const client = BlazeClient(keys, { url, dialOptions: { ca } });
keys.app_id = 'changed after construction';
const button = { label: 'label', action: 'action', color: '#fff' };
let ack = false;

await assert.rejects(
  client.loop({
    syncAck: () => ack,
    async onMessage(msg, signal, uid) {
      assert.equal(uid, userId);
      ack = msg.message_id === 'read';
      if (!ack) return client.sendPlainText(msg, msg.message_id, { signal });
      await client.sendMessage({ conversation_id: 'c', recipient_id: 'u', message_id: 'explicit', category: 'PLAIN_TEXT', content: 'hello', representative_id: 'rep' }, { signal });
      await client.sendPlainText(msg, '你好', { signal });
      await client.sendPost(msg, 'post', { signal });
      await client.sendRecallMessage('c', 'u', 'm', { signal });
      await client.sendContact('c', 'u', 'contact', { signal });
      await client.sendAppCard('c', 'u', { title: '<Title>', description: 'desc\u2028', action: 'https://example.org?a=1&b=2', icon_url: 'icon' }, { signal });
      await client.sendAppButton('c', 'u', button, { signal });
      await client.sendGroupAppButton('c', 'u', [button, { label: 'only label' }], { signal });
    },
  }),
  error => {
    assert.equal(error.code, denied.code);
    assert.equal(error.status, denied.status);
    assert.equal(error.description, denied.description);
    // Compare the nested arrays without recursing in the assertion itself.
    let actual = error.extra;
    let expected = denied.extra;
    while (Array.isArray(expected)) {
      assert.ok(Array.isArray(actual) && actual.length === 1);
      actual = actual[0];
      expected = expected[0];
    }
    assert.equal(actual, expected);
    return true;
  },
);
