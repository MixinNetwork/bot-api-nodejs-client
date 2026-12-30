const { BlazeClient } = require('../dist/blaze');
const keystore = {
  "app_id": "045d0919-2990-41d6-8176-b7041b6e9ef9",
  "session_id": "3465d62b-5b33-48a9-9970-3a1f8843b793",
  "server_public_key": "61ae4615dc722846f3b223c47a0b6df99da094a635fa3c1835e70a570940cdcf",
  "session_private_key": "4a5b9726d811644e23636ab93a077c92c5406574e69c7bee829f9f915dff1724"
};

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
