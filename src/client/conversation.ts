import { v4 as uuid } from 'uuid';
import type { AxiosInstance } from 'axios';
import type Keystore from './types/keystore';
import type { ConversationRequest, ConversationResponse, ConversationAction, ParticipantRequest } from './types/conversation';
import { groupConversationID, uniqueConversationID } from './utils/uniq';
import { buildClient } from './utils/client';
import { uuidParam } from './utils/path';

/**
 * Create and manage a conversation
 * Notes:
 * * only owner and admin can add or remove participants, and rotate conversation code
 * * only owner can change the role of participants
 * * only owner and admin can setup disappear
 * * for group conversation, creator will be the owner and can't be changed.
 * Docs: https://developers.mixin.one/docs/api/conversations/read
 */
export const ConversationKeystoreClient = (axiosInstance: AxiosInstance, keystore: Keystore) => {
  const createConversation = (params: ConversationRequest): Promise<ConversationResponse> => axiosInstance.post<unknown, ConversationResponse>('/conversations', params);

  const managerConversation = async (conversationID: string, action: ConversationAction, participant: ParticipantRequest[]): Promise<ConversationResponse> => {
    if (action !== 'ADD' && action !== 'REMOVE' && action !== 'ROLE') throw new Error('invalid conversation action');
    return axiosInstance.post<unknown, ConversationResponse>(`/conversations/${uuidParam(conversationID, 'conversation')}/participants/${action}`, participant);
  };

  const createContactConversation = (userID: string): Promise<ConversationResponse> => {
    return createConversation({
      category: 'CONTACT',
      conversation_id: uniqueConversationID(keystore.app_id, userID),
      participants: [{ user_id: userID }],
    });
  };

  const muteConversation = async (conversationID: string, duration: number): Promise<ConversationResponse> =>
    axiosInstance.post<unknown, ConversationResponse>(`/conversations/${uuidParam(conversationID, 'conversation')}/mute`, { duration });

  return {
    /** Get specific conversation information by conversationID */
    fetch: async (conversationID: string): Promise<ConversationResponse> =>
      axiosInstance.get<unknown, ConversationResponse>(`/conversations/${uuidParam(conversationID, 'conversation')}`),

    /**
     * Ensure the conversation is created
     * when creating a new group or having a conversation with a user
     * for the first time.
     */
    create: createConversation,

    /** Create a conversation with a user for the first time */
    createContact: createContactConversation,

    /** Create a new group for the first time */
    createGroup: (conversationID: string, name: string, participant: ParticipantRequest[], announcement?: string, randomID?: string) => {
      const resolvedRandomID = randomID ?? (conversationID ? undefined : uuid());
      const resolvedConversationID =
        conversationID ||
        groupConversationID(
          keystore.app_id,
          name,
          participant.map(p => p.user_id),
          resolvedRandomID!,
        );
      return createConversation({
        category: 'GROUP',
        conversation_id: resolvedConversationID,
        name,
        participants: participant,
        ...(announcement !== undefined ? { announcement } : {}),
        ...(resolvedRandomID !== undefined ? { random_id: resolvedRandomID } : {}),
      });
    },

    /** Join a group by codeID */
    joinGroup: async (codeID: string): Promise<ConversationResponse> => axiosInstance.post<unknown, ConversationResponse>(`/conversations/${uuidParam(codeID, 'code')}/join`),

    /** Exit a group */
    exitGroup: async (conversationID: string): Promise<ConversationResponse> =>
      axiosInstance.post<unknown, ConversationResponse>(`/conversations/${uuidParam(conversationID, 'conversation')}/exit`),

    /** Add/remove other participants or add/remove admin in a group */
    updateParticipants: managerConversation,

    /** Add users, if you are the owner or admin of this group conversation */
    addParticipants: (conversationID: string, userIDs: string[]) =>
      managerConversation(
        conversationID,
        'ADD',
        userIDs.map(userID => ({ user_id: userID })),
      ),

    /** Remove users, if you are the owner or admin of this group conversation */
    removeParticipants: (conversationID: string, userIDs: string[]) =>
      managerConversation(
        conversationID,
        'REMOVE',
        userIDs.map(userID => ({ user_id: userID })),
      ),

    /** Set admin privileges for a user, group owners Only */
    setAdmin: (conversationID: string, userIDs: string[]) =>
      managerConversation(
        conversationID,
        'ROLE',
        userIDs.map(userID => ({ user_id: userID, role: 'ADMIN' })),
      ),

    /** Remove admin privileges for a user, group owners Only */
    revokeAdmin: (conversationID: string, userIDs: string[]) =>
      managerConversation(
        conversationID,
        'ROLE',
        userIDs.map(userID => ({ user_id: userID, role: '' })),
      ),

    /** Reset invitation link and codeId */
    resetGroupCode: async (conversationID: string): Promise<ConversationResponse> =>
      axiosInstance.post<unknown, ConversationResponse>(`/conversations/${uuidParam(conversationID, 'conversation')}/rotate`),

    /** Update a group's title and announcement by conversationID */
    updateGroupInfo: async (conversationID: string, params: Pick<ConversationRequest, 'name' | 'announcement'>): Promise<ConversationResponse> =>
      axiosInstance.post<unknown, ConversationResponse>(`/conversations/${uuidParam(conversationID, 'conversation')}`, params),

    /** Mute contact for <duration> seconds */
    mute: (conversationID: string, duration: number) => muteConversation(conversationID, duration),

    /** Unmute contact */
    unmute: (conversationID: string) => muteConversation(conversationID, 0),

    /** Set the disappearing message expiration duration for group */
    disappearDuration: async (conversationID: string, duration: number) =>
      axiosInstance.post<unknown, ConversationResponse>(`/conversations/${uuidParam(conversationID, 'conversation')}/disappear`, { duration }),
  };
};

export const ConversationClient = buildClient(ConversationKeystoreClient);

export default ConversationClient;
