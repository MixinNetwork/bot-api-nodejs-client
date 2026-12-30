const { BlazeClient } = require('../dist/blaze');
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

    syncAck() {
      return true;
    },

    onAckReceipt(msg) {
      console.log(msg.message_id, msg.status);
    },
  })
  .catch(console.error);
