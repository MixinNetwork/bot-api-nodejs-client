import type { AxiosInstance } from 'axios';
import type {
  AppResponse,
  AppPropertyResponse,
  AppRequest,
  AppSafeSessionRequest,
  AppSafeRegistrationRequest,
  AppSessionResponse,
  AppRegistrationResponse,
  AppSecretResponse,
  AppBillingResponse,
} from './types/app';
import { Keystore } from './types';
import { buildClient } from './utils/client';
import { getOwnershipTransferTipBody, isSpendPrivateSum, signEd25519PIN, signTipBody } from './utils';
import { uuidParam } from './utils/path';

// TODO add app api for developer document
/**
 * API for mixin users and official app
 * Notes:
 * * Some api only available for mixin official app
 * * Each Mixin user can only create two free apps
 * https://developers.mixin.one/
 */
export const AppKeystoreClient = (axiosInstance: AxiosInstance, keystore: Keystore) => ({
  /** Get information of current user's a specific app */
  fetch: async (appID: string): Promise<AppResponse> => axiosInstance.get<unknown, AppResponse>(`/apps/${uuidParam(appID, 'app')}`),

  /**
   * Get app list of current user
   * Available for mixin official developer app only
   */
  fetchList: (): Promise<AppResponse[]> => axiosInstance.get<unknown, AppResponse[]>(`/apps`),

  /**
   * Get app number of current user and the price to buy new credit
   * Available for mixin official developer app only
   */
  properties: (): Promise<AppPropertyResponse> => axiosInstance.get<unknown, AppPropertyResponse>(`/apps/property`),

  /** Get app billing */
  billing: async (appID: string): Promise<AppBillingResponse> => axiosInstance.get<unknown, AppBillingResponse>(`/safe/apps/${uuidParam(appID, 'app')}/billing`),

  /** Get user's app share list */
  favorites: async (userID: string): Promise<AppResponse[]> => axiosInstance.get<unknown, AppResponse[]>(`/users/${uuidParam(userID, 'user')}/apps/favorite`),

  /** Developer can create up to 2 free apps, or pay for more unlimited apps */
  create: (params: AppRequest): Promise<AppResponse> => axiosInstance.post<unknown, AppResponse>(`/apps`, params),

  /** Update app setting */
  update: async (appID: string, params: AppRequest): Promise<AppResponse> => axiosInstance.post<unknown, AppResponse>(`/apps/${uuidParam(appID, 'app')}`, params),

  /** Get a new app secret */
  updateSecret: async (appID: string): Promise<AppSecretResponse> => axiosInstance.post<unknown, AppSecretResponse>(`/apps/${uuidParam(appID, 'app')}/secret`),

  /**
   * Get a new app session
   * @param session_public_key: public key of ed25519 session keys
   */
  updateSafeSession: async (appID: string, data: AppSafeSessionRequest): Promise<AppSessionResponse> =>
    axiosInstance.post<unknown, AppSessionResponse>(`/safe/apps/${uuidParam(appID, 'app')}/session`, data),

  /**
   * Register app to safe, the spend private key would be the same as the tip private key
   * @param spend_public_key: hex public key of ed25519 tip/spend keys
   * @param signature_base64: signature of the SHA256Hash of the app_id using ed25519 tip/spend private key
   */
  registerSafe: async (appID: string, data: AppSafeRegistrationRequest): Promise<AppRegistrationResponse> =>
    axiosInstance.post<unknown, AppRegistrationResponse>(`/safe/apps/${uuidParam(appID, 'app')}/register`, data),

  /**
   * Add to your share list
   * User can have up to 3 favorite apps
   */
  favorite: async (appID: string): Promise<AppResponse[]> => axiosInstance.post<unknown, AppResponse[]>(`/apps/${uuidParam(appID, 'app')}/favorite`),

  /** Removing from your share list */
  unfavorite: async (appID: string): Promise<any> => axiosInstance.post<unknown, any>(`/apps/${uuidParam(appID, 'app')}/unfavorite`),

  // Migrate app to receiver id with the keystore of this app (or another owned targetAppID)
  // pin is the spend private key of this app
  migrate: async (pin: string, receiverID: string, targetAppID?: string) => {
    const appID = uuidParam(targetAppID ?? keystore.app_id, 'app');
    const receiver = uuidParam(receiverID, 'receiver');
    const msg = getOwnershipTransferTipBody(receiver);
    const signedTipPin = signTipBody(pin, msg, isSpendPrivateSum(keystore));
    const pin_base64 = signEd25519PIN(signedTipPin, keystore);
    return axiosInstance.post<unknown, AppResponse>(`/apps/${appID}/transfer`, {
      pin_base64,
      user_id: receiver,
    });
  },
});

export const AppClient = buildClient(AppKeystoreClient);

export default AppClient;
