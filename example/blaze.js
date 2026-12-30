const { uniqueObjectID } = require('../dist');
const { BlazeClient } = require('../dist/blaze');
const keystore = require('../keystore.json');

const client = BlazeClient(keystore, { userAgent: 'my-bot/1.0' });
const shutdown = new AbortController();
process.once('SIGINT', () => shutdown.abort());
process.once('SIGTERM', () => shutdown.abort());

const handler = {
  syncAck() {
    return true;
  },
  async onMessage(msg, signal, userId) {
    if (msg.category !== 'PLAIN_TEXT' || msg.user_id === userId) return;

    // Reuse the reply ID if Blaze delivers the same message again.
    await client.sendMessage(
      {
        conversation_id: msg.conversation_id,
        recipient_id: msg.user_id,
        message_id: uniqueObjectID(userId, msg.message_id, 'received'),
        category: 'PLAIN_TEXT',
        content: 'received',
      },
      { signal },
    );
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
