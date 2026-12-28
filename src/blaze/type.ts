import { MessageCategory, MessageStatus } from '../client/types/message';

export type MessageType = MessageView | TransferView | SystemConversationPayload;

export interface MessageView {
  type: 'message';
  representative_id: string;
  quote_message_id: string;
  conversation_id: string;
  user_id: string;
  session_id: string;
  message_id: string;
  category: MessageCategory;
  data_base64: string;
  status: MessageStatus;
  source: string;
  created_at: string;
  updated_at: string;
}

export interface TransferView {
  type: 'transfer';
  snapshot_id: string;
  counter_user_id: string;
  asset_id: string;
  amount: string;
  trace_id: string;
  memo: string;
  created_at: string;
}

export interface SystemConversationPayload {
  action: string;
  participant_id: string;
  user_id?: string;
  role?: string;
}

export interface BlazeOptions {
  /** User-Agent header for the WebSocket handshake. */
  userAgent?: string;
  /** whether to sync ack */
  syncAck?: boolean;
  /** Optional callback invoked when decoding or handling an inbound Blaze frame fails. */
  onError?: (error: unknown) => void;
}

export interface BlazeHandler {
  onMessage: (message: MessageView) => void | Promise<void>;
  onAckReceipt?: (message: MessageView) => void | Promise<void>;
  onTransfer?: (transfer: MessageView) => void | Promise<void>;
  onConversation?: (conversation: MessageView) => void | Promise<void>;
}

export interface BlazeMessage {
  id: string;
  action: string;
  params?: { [key: string]: any };
  data?: MessageType;
  error?: Record<string, unknown>;
}
