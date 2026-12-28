import type { AxiosInstance } from 'axios';
import type { CircleResponse, CircleRequest, CircleConversationResponse } from './types/circle';
import { buildClient } from './utils/client';
import { uuidParam } from './utils/path';

/**
 * Circle is used to classify conversations
 * User can have no more than 64 circles
 * Docs: https://developers.mixin.one/docs/api/circles/list
 */
export const CircleKeystoreClient = (axiosInstance: AxiosInstance) => ({
  /** Get the details of a certain circle */
  fetch: async (circleID: string): Promise<CircleResponse> => axiosInstance.get<unknown, CircleResponse>(`/circles/${uuidParam(circleID, 'circle')}`),

  /** Get all circles of a user */
  fetchList: (): Promise<CircleResponse[]> => axiosInstance.get<unknown, CircleResponse[]>('/circles'),

  /** Get all the conversations in a circle of a user */
  conversations: async (circleID: string, params?: CircleRequest): Promise<CircleConversationResponse[]> =>
    axiosInstance.get<unknown, CircleConversationResponse[]>(`/circles/${uuidParam(circleID, 'circle')}/conversations`, { params }),

  /** Create a circle */
  create: (name: string): Promise<CircleResponse> => axiosInstance.post<unknown, CircleResponse>('/circles', { name }),

  /** Modify the circle name */
  update: async (circleID: string, name: string): Promise<CircleResponse> => axiosInstance.post<unknown, CircleResponse>(`/circles/${uuidParam(circleID, 'circle')}`, { name }),

  /** Delete a circle */
  delete: async (circleID: string): Promise<any> => axiosInstance.post<unknown, any>(`/circles/${uuidParam(circleID, 'circle')}/delete`),

  /** Add the user to a circle */
  addUser: async (userID: string, circleID: string): Promise<CircleConversationResponse[]> =>
    axiosInstance.post<unknown, CircleConversationResponse[]>(`/users/${uuidParam(userID, 'user')}/circles`, { circle_id: uuidParam(circleID, 'circle'), action: 'ADD' }),

  /** Remove the user from a circle */
  removeUser: async (userID: string, circleID: string): Promise<CircleConversationResponse[]> =>
    axiosInstance.post<unknown, CircleConversationResponse[]>(`/users/${uuidParam(userID, 'user')}/circles`, { circle_id: uuidParam(circleID, 'circle'), action: 'REMOVE' }),

  /** Add the group to a certain circle */
  addConversation: async (conversationID: string, circleID: string): Promise<CircleConversationResponse[]> =>
    axiosInstance.post<unknown, CircleConversationResponse[]>(`/conversations/${uuidParam(conversationID, 'conversation')}/circles`, {
      circle_id: uuidParam(circleID, 'circle'),
      action: 'ADD',
    }),

  /** Remove the group from a certain circle */
  removeConversation: async (conversation_id: string, circleID: string): Promise<CircleConversationResponse[]> =>
    axiosInstance.post<unknown, CircleConversationResponse[]>(`/conversations/${uuidParam(conversation_id, 'conversation')}/circles`, {
      circle_id: uuidParam(circleID, 'circle'),
      action: 'REMOVE',
    }),
});

export const CircleClient = buildClient(CircleKeystoreClient);

export default CircleClient;
