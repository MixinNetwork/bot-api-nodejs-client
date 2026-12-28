import type { AxiosInstance } from 'axios';
import type {
  Keystore,
  AuthenticationUserResponse,
  SafeAsset,
  SafeDepositEntriesRequest,
  SafeDepositEntryResponse,
  SafePendingDepositRequest,
  SafePendingDepositResponse,
  SafeCollection,
  SafeCollectible,
  SafeSnapshot,
  SafeSnapshotsRequest,
  SafeWithdrawalFee,
  SequencerTransactionRequest,
} from './types';
import { isSpendPrivateSum, signEd25519PIN, signSafeRegistration, transferInscription, type SafeTransferInscriptionRequest } from './utils';
import { buildClient } from './utils/client';
import { UtxoKeystoreClient } from './utxo';
import { hashParam, uuidOrHashParam, uuidParam } from './utils/path';

export const SafeKeystoreClient = (axiosInstance: AxiosInstance, keystore: Keystore) => ({
  /** If you want to register safe user, you need to upgrade TIP PIN first. */
  register: (user_id: string, tipPin: string, priv: Buffer): Promise<AuthenticationUserResponse> => {
    const data = signSafeRegistration(user_id, tipPin, priv, isSpendPrivateSum(keystore));
    data.pin_base64 = signEd25519PIN(data.pin_base64, keystore);
    return axiosInstance.post<unknown, AuthenticationUserResponse>('/safe/users', data);
  },

  checkRegisteration: () => axiosInstance.get<unknown, AuthenticationUserResponse>(`/safe/me`),

  assets: (): Promise<SafeAsset[]> => axiosInstance.get<unknown, SafeAsset[]>('/safe/assets'),

  fetchAsset: async (id: string): Promise<SafeAsset> => axiosInstance.get<unknown, SafeAsset>(`/safe/assets/${uuidOrHashParam(id, 'asset')}`),

  fetchAssets: (assetIds: string[]): Promise<SafeAsset[]> => axiosInstance.post<unknown, SafeAsset[]>(`/safe/assets/fetch`, assetIds),

  fetchFee: async (asset: string, destination: string) =>
    axiosInstance.get<unknown, SafeWithdrawalFee[]>(`/safe/assets/${uuidOrHashParam(asset, 'asset')}/fees`, { params: { destination } }),

  depositEntries: (data: SafeDepositEntriesRequest) => axiosInstance.post<unknown, SafeDepositEntryResponse[]>(`/safe/deposit/entries`, data),

  createDeposit: (chain_id: string) => axiosInstance.post<unknown, SafeDepositEntryResponse[]>('/safe/deposit/entries', { chain_id }),

  pendingDeposits: (params?: SafePendingDepositRequest): Promise<SafePendingDepositResponse[]> =>
    axiosInstance.get<unknown, SafePendingDepositResponse[]>(`/safe/deposits`, { params }),

  /**
   * Get snapshots for single user
   * Or Get snapshots for all network users with app uuid passed
   */
  fetchSafeSnapshots: (data: SafeSnapshotsRequest): Promise<SafeSnapshot[]> =>
    axiosInstance.get<unknown, SafeSnapshot[]>(`/safe/snapshots`, {
      params: data,
    }),

  fetchSafeSnapshot: async (id: string): Promise<SafeSnapshot> => axiosInstance.get<unknown, SafeSnapshot>(`/safe/snapshots/${uuidParam(id, 'snapshot')}`),

  fetchInscriptionCollection: async (collectionHash: string): Promise<SafeCollection> =>
    axiosInstance.get<unknown, SafeCollection>(`/safe/inscriptions/collections/${hashParam(collectionHash)}`),

  fetchInscriptionItem: async (inscriptionHash: string): Promise<SafeCollectible> =>
    axiosInstance.get<unknown, SafeCollectible>(`/safe/inscriptions/items/${hashParam(inscriptionHash)}`),

  fetchInscriptionItems: async (collectionHash: string, offset?: number): Promise<SafeCollectible[]> =>
    axiosInstance.get<unknown, SafeCollectible[]>(`/safe/inscriptions/collections/${hashParam(collectionHash)}/items`, {
      params: offset && offset > 0 ? { offset } : undefined,
    }),

  /**
   * Transfer an inscription (collectible) to a recipient. The spend private
   * key defaults to the spend_private_key in the keystore.
   */
  transferInscription: (data: SafeTransferInscriptionRequest): Promise<SequencerTransactionRequest[]> => {
    const spendPrivateKey = data.spendPrivateKey ?? (keystore as { spend_private_key?: string } | undefined)?.spend_private_key;
    if (!spendPrivateKey) return Promise.reject(new Error('spend private key is required, set it in the keystore or pass spendPrivateKey'));
    return transferInscription(UtxoKeystoreClient(axiosInstance), {
      ...data,
      spendPrivateKey,
      isSpendPrivateSum: data.isSpendPrivateSum ?? isSpendPrivateSum(keystore),
    });
  },
});
export const SafeClient = buildClient(SafeKeystoreClient);

export default SafeClient;
