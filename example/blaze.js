const { MixinApi, base64RawURLDecode } = require('../dist');
const { BlazeKeystoreClient } = require('../dist/blaze');
const keystore = require('../keystore.json'); // keystore from your bot

const userAgent = 'node-sdk-test';
const client = MixinApi({ keystore, requestConfig: { userAgent } });
const blaze = BlazeKeystoreClient(keystore, {
  syncAck: true, // automatically send read status after receiving message
  userAgent,
});

const handler = {
  // callback when bot receive message
  onMessage: async msg => {
    const user = await client.user.fetch(msg.user_id);
    const content = base64RawURLDecode(msg.data_base64).toString();
    console.log(`${user.full_name} send you a ${msg.category} message: ${content}`);

    // make your bot automatically reply
    const res = await client.message.sendText(msg.user_id, 'received');
    console.log(`message ${res.message_id} is sent`);
  },
  // callback when bot receive message status update
  // msg.source === 'ACKNOWLEDGE_MESSAGE_RECEIPT'
  onAckReceipt: async msg => {
    console.log(`message ${msg.message_id} is ${msg.status}`);
  },
  // callback when bot receive transfer
  // msg.category === 'SYSTEM_ACCOUNT_SNAPSHOT'
  // RECOMMEND use /snapshots api to listen transfer
  onTransfer: async msg => {
    const transfer = JSON.parse(base64RawURLDecode(msg.data_base64).toString());
    const user = await client.user.fetch(transfer.counter_user_id);
    const asset = await client.asset.fetch(transfer.asset_id);
    console.log(`user ${user.full_name} transfer ${transfer.amount} ${asset.symbol} to you`);
  },
  // callback when group information update, which your bot is in
  // msg.category === 'SYSTEM_CONVERSATION'
  onConversation: async msg => {
    const group = await client.conversation.fetch(msg.conversation_id);
    console.log(`group ${group.name} information updated`);
  },
};

const main = async () => {
  console.log(`start bot`);
  const me = await client.user.profile();
  console.log(`Bot user: ${me.full_name}`);

  // ws will auto reconnect after connect closing
  blaze.loop(handler);
};

main();
