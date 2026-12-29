import { randomUUID } from 'node:crypto';
import type { SessionKeystore } from '../client/types/keystore';
import type { AppButtonView } from '../client/types/message';
import { base64RawURLEncode } from '../client/utils/base64';
import type { MessageView } from './protocol';
import { MessageContext } from './context';
import { run, type BlazeHandler, type BlazeOptions } from './transport';

export { BlazeCloseError, type BlazeHandler, type BlazeOptions } from './transport';
export type { MessageView } from './protocol';

export interface BlazeRequestOptions {
  signal?: AbortSignal;
}

export interface BlazeSendMessage {
  conversation_id: string;
  recipient_id: string;
  message_id: string;
  category: string;
  content: string | Uint8Array;
  representative_id?: string;
}

type Recipient = Pick<MessageView, 'conversation_id' | 'user_id'>;

// Blaze uses the Go client's single-action card format.
interface Card {
  title: string;
  description: string;
  action: string;
  icon_url: string;
}

// data_base64 contains the JSON bytes. Go sorts map keys, preserves struct
// field order and escapes HTML characters and the two Unicode line separators.
function jsonContent(value: object) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function BlazeClient({ app_id, session_id, session_private_key }: Required<SessionKeystore>, { url, userAgent, dialOptions }: BlazeOptions = {}) {
  const context = new MessageContext();
  const credentials = { app_id, session_id, session_private_key };
  const options: BlazeOptions = { url, userAgent, dialOptions: { ...dialOptions } };

  /** Only affects future handshakes. Call without arguments to restore defaults. */
  function setDialOptions(value?: BlazeOptions['dialOptions']) {
    options.dialOptions = { ...value };
  }

  /** Each call owns its connection. All calls share the client's message context. */
  async function loop(handler: BlazeHandler, { signal }: BlazeRequestOptions = {}): Promise<void> {
    const current = new AbortController();
    const cancel = () => current.abort(signal?.reason);
    try {
      signal?.throwIfAborted();
      signal?.addEventListener('abort', cancel, { once: true });
      if (typeof handler.onMessage !== 'function') throw new TypeError('Blaze requires onMessage');
      await run(context, current, credentials, options, handler);
    } catch (error) {
      signal?.throwIfAborted();
      // Node APIs such as timers/promises wrap the abort reason in an AbortError.
      if (current.signal.aborted && error instanceof Error && error.name === 'AbortError' && error.cause === current.signal.reason) throw current.signal.reason;
      throw error ?? new Error('Blaze handler rejected without an error');
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  function sendMessage(message: BlazeSendMessage, options?: BlazeRequestOptions) {
    const { conversation_id, recipient_id, message_id, category, content, representative_id = '' } = message;
    return context.request('CREATE_MESSAGE', { conversation_id, recipient_id, message_id, category, data_base64: base64RawURLEncode(content), representative_id }, options?.signal);
  }

  function send(conversation_id: string, recipient_id: string, category: string, content: string, options?: BlazeRequestOptions) {
    return context.request(
      'CREATE_MESSAGE',
      {
        conversation_id,
        recipient_id,
        message_id: randomUUID(),
        category,
        data_base64: base64RawURLEncode(content),
      },
      options?.signal,
    );
  }

  return {
    loop,
    setDialOptions,
    sendMessage,
    sendPlainText: (msg: Recipient, text: string, options?: BlazeRequestOptions) => send(msg.conversation_id, msg.user_id, 'PLAIN_TEXT', text, options),
    sendPost: (msg: Recipient, post: string, options?: BlazeRequestOptions) => send(msg.conversation_id, msg.user_id, 'PLAIN_POST', post, options),
    sendRecallMessage: (conversation: string, recipient: string, message_id: string, options?: BlazeRequestOptions) =>
      send(conversation, recipient, 'MESSAGE_RECALL', jsonContent({ message_id }), options),
    sendContact: (conversation: string, recipient: string, user_id: string, options?: BlazeRequestOptions) =>
      send(conversation, recipient, 'PLAIN_CONTACT', jsonContent({ user_id }), options),
    sendAppCard: (conversation: string, recipient: string, { action, description, icon_url, title }: Card, options?: BlazeRequestOptions) =>
      send(conversation, recipient, 'APP_CARD', jsonContent({ action, description, icon_url, title }), options),
    sendAppButton: (conversation: string, recipient: string, { action, color, label }: AppButtonView, options?: BlazeRequestOptions) =>
      send(conversation, recipient, 'APP_BUTTON_GROUP', jsonContent([{ action, color, label }]), options),
    sendGroupAppButton: (conversation: string, recipient: string, buttons: readonly Partial<AppButtonView>[], options?: BlazeRequestOptions) => {
      if (buttons.length > 18) return Promise.reject(new RangeError('too many buttons, maximum is 18'));
      const group = buttons.map(({ label = '', action = '', color = '' }) => ({ label, action, color }));
      return send(conversation, recipient, 'APP_BUTTON_GROUP', jsonContent(group), options);
    },
  };
}

export const BlazeKeystoreClient = BlazeClient;
