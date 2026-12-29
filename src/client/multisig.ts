import type { AxiosInstance } from 'axios';
import type Keystore from './types/keystore';
import type { MultisigInitAction, MultisigRequest, MultisigUtxoResponse, MultisigRequestResponse, SafeMultisigsResponse, TransactionRequest } from './types';
import { MaxMembers, MaxThreshold } from './utils/multisigs';
import { getSignMultisigTipBody, getUnlockMultisigTipBody, isSpendPrivateSum, signEd25519PIN, signTipBody } from './utils/pin';
import { hashMembers } from './utils/uniq';
import { buildClient } from './utils/client';
import { uuidOrHashParam, uuidParam } from './utils/path';

/**
 * Users can use those APIs to manage their multisig outputs
 * Note:
 * * Before transferring tokens, user should create a request first.
 * * only unsigned request can be canceled.
 * * only uncompleted sign transaction can be unlocked.
 * Docs: https://developers.mixin.one/docs/api/multisigs/request
 */
export const MultisigKeystoreClient = (axiosInstance: AxiosInstance, keystore: Keystore) => {
  const submitMultisigAction = async (pin: string, requestID: string, action: MultisigInitAction): Promise<MultisigRequestResponse> => {
    uuidParam(requestID, 'request');
    const msg = action === 'sign' ? getSignMultisigTipBody(requestID) : getUnlockMultisigTipBody(requestID);
    const signedTipPin = signTipBody(pin, msg, isSpendPrivateSum(keystore));
    const encrypted = signEd25519PIN(signedTipPin, keystore);
    return axiosInstance.post<unknown, MultisigRequestResponse>(`/multisigs/requests/${requestID}/${action}`, { pin_base64: encrypted });
  };

  return {
    /** Get signature outputs, if an account participates in it */
    outputs: (params: MultisigRequest): Promise<MultisigUtxoResponse[]> => {
      const { members, threshold } = params;
      if (members.length === 0 || members.length > MaxMembers || !Number.isInteger(threshold) || threshold < 1 || threshold > members.length || threshold > MaxThreshold) {
        return Promise.reject(new Error('Invalid threshold or members'));
      }

      const hashedParams = {
        ...params,
        members: hashMembers(members),
      };
      return axiosInstance.get<unknown, MultisigUtxoResponse[]>(`/multisigs/outputs`, { params: hashedParams });
    },

    /** Generate a multi-signature request to obtain request_id */
    create: (action: MultisigInitAction, raw: string): Promise<MultisigRequestResponse> =>
      axiosInstance.post<unknown, MultisigRequestResponse>(`/multisigs/requests`, { action, raw }),

    /** Initiate or participate in signing */
    sign: (pin: string, requestID: string): Promise<MultisigRequestResponse> => submitMultisigAction(pin, requestID, 'sign'),

    /** Cancel my signature before the multisig finish */
    unlock: (pin: string, requestID: string): Promise<MultisigRequestResponse> => submitMultisigAction(pin, requestID, 'unlock'),

    /** Cancel my multisig request */
    cancel: async (requestID: string): Promise<MultisigRequestResponse> =>
      axiosInstance.post<unknown, MultisigRequestResponse>(`/multisigs/requests/${uuidParam(requestID, 'request')}/cancel`),

    createSafeMultisigs: (params: TransactionRequest[]): Promise<SafeMultisigsResponse[]> => axiosInstance.post<unknown, SafeMultisigsResponse[]>('/safe/multisigs', params),

    fetchSafeMultisigs: async (id: string): Promise<SafeMultisigsResponse> =>
      axiosInstance.get<unknown, SafeMultisigsResponse>(`/safe/multisigs/${uuidOrHashParam(id, 'request')}`),

    signSafeMultisigs: async (id: string, raw: string): Promise<SafeMultisigsResponse> =>
      axiosInstance.post<unknown, SafeMultisigsResponse>(`/safe/multisigs/${uuidOrHashParam(id, 'request')}/sign`, { raw }),

    unlockSafeMultisigs: async (id: string): Promise<SafeMultisigsResponse> =>
      axiosInstance.post<unknown, SafeMultisigsResponse>(`/safe/multisigs/${uuidOrHashParam(id, 'request')}/unlock`),
  };
};

export const MultisigClient = buildClient(MultisigKeystoreClient);

export default MultisigClient;
