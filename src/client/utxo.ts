import type { AxiosInstance } from 'axios';
import type {
  GhostKey,
  GhostKeyRequest,
  OutputFetchRequest,
  OutputsRequest,
  SafeOutputsRequest,
  SafeBalanceRequest,
  SafeUtxoOutput,
  TransactionRequest,
  SequencerTransactionRequest,
  UtxoOutput,
  SafeTransactionRecipient,
} from './types';
import { blake3Hash, deriveGhostPublicKey, getPublicFromMainnetAddress, getTotalBalanceFromOutputs, hashMembers, integerToBytes, uniqueObjectID } from './utils';
import { buildClient } from './utils/client';
import { edwards25519 as ed, newKeyFromSeed } from './utils/ed25519';
import { uuidOrHashParam } from './utils/path';

export const UtxoKeystoreClient = (axiosInstance: AxiosInstance) => ({
  outputs: (params: OutputsRequest): Promise<UtxoOutput[]> =>
    axiosInstance.get<unknown, UtxoOutput[]>(`/outputs`, {
      params: {
        ...params,
        members: hashMembers(params.members),
      },
    }),

  /**
   * Utxos of current user will be returned, if members and threshold are not provided.
   */
  safeOutputs: (params: SafeOutputsRequest): Promise<SafeUtxoOutput[]> =>
    axiosInstance.get<unknown, SafeUtxoOutput[]>(`/safe/outputs`, {
      params: {
        ...params,
        members: params.members?.length ? hashMembers(params.members) : undefined,
      },
    }),

  safeAssetBalance: async (params: SafeBalanceRequest) => {
    const outputs = await axiosInstance.get<unknown, SafeUtxoOutput[]>(`/safe/outputs`, {
      params: {
        ...params,
        members: params.members ? hashMembers(params.members) : undefined,
        state: 'unspent',
      },
    });
    return getTotalBalanceFromOutputs(outputs).toString();
  },

  fetchSafeOutputs: (params: OutputFetchRequest): Promise<SafeUtxoOutput[]> => axiosInstance.post<unknown, SafeUtxoOutput[]>('/safe/outputs/fetch', params),

  fetchTransaction: async (transactionId: string): Promise<SequencerTransactionRequest> =>
    axiosInstance.get<unknown, SequencerTransactionRequest>(`/safe/transactions/${uuidOrHashParam(transactionId, 'transaction')}`),

  verifyTransaction: (params: TransactionRequest[]): Promise<SequencerTransactionRequest[]> =>
    axiosInstance.post<unknown, SequencerTransactionRequest[]>('/safe/transaction/requests', params),

  sendTransactions: (params: TransactionRequest[]): Promise<SequencerTransactionRequest[]> =>
    axiosInstance.post<unknown, SequencerTransactionRequest[]>('/safe/transactions', params),

  /**
   * Get one-time information to transfer assets to single user or multisigs group, not required for Mixin Kernel Address
   * index in GhostKeyRequest MUST be the same with the index of corresponding output
   * receivers will be sorted in the function
   */
  ghostKey: async (recipients: SafeTransactionRecipient[], trace: string, spendPrivateKey: string): Promise<(GhostKey | undefined)[]> => {
    const traceHash = blake3Hash(Buffer.from(trace));
    const hasXinRecipient = recipients.some(r => !('destination' in r) && r.mixAddress.xinMembers.length > 0);
    let privSpend: Buffer | undefined;
    if (hasXinRecipient || spendPrivateKey) {
      if (typeof spendPrivateKey !== 'string' || (spendPrivateKey.length !== 64 && spendPrivateKey.length !== 128) || !/^[0-9a-fA-F]+$/.test(spendPrivateKey)) {
        throw new Error('invalid spend private key');
      }
      privSpend = Buffer.from(spendPrivateKey.slice(0, 64), 'hex');
    }
    const ghostKeys: (GhostKey | undefined)[] = new Array(recipients.length).fill(undefined);
    const uuidRequests: GhostKeyRequest[] = [];

    recipients.forEach((r, i) => {
      if ('destination' in r) return;

      const ma = r.mixAddress;
      const seedHash = blake3Hash(Buffer.concat([traceHash, Buffer.from(integerToBytes(i))]));
      if (ma.xinMembers.length) {
        const privHash = blake3Hash(Buffer.concat([seedHash, privSpend!]));
        const key = newKeyFromSeed(Buffer.concat([traceHash, privHash]));
        const mask = ed.publicFromPrivate(key).toString('hex');
        const keys = ma.xinMembers.map(member => {
          const pub = getPublicFromMainnetAddress(member);
          if (!pub) throw new Error(`invalid mainnet address: ${member}`);
          const spendKey = pub.subarray(0, 32);
          const viewKey = pub.subarray(32, 64);
          const k = deriveGhostPublicKey(key, viewKey, spendKey, i);
          return k.toString('hex');
        });
        ghostKeys[i] = {
          mask,
          keys,
        };
      } else {
        const hint = uniqueObjectID(traceHash.toString('hex'), seedHash.toString('hex'));
        uuidRequests.push({
          receivers: [...ma.uuidMembers].sort(),
          index: i,
          hint,
        });
      }
    });
    if (uuidRequests.length) {
      const ghosts = await axiosInstance.post<unknown, GhostKey[]>('/safe/keys', uuidRequests);
      if (!Array.isArray(ghosts) || ghosts.length !== uuidRequests.length) {
        throw new Error(`received ${Array.isArray(ghosts) ? ghosts.length : 0} ghost key sets for ${uuidRequests.length} outputs`);
      }
      ghosts.forEach((ghost, i) => {
        if (!ghost) {
          throw new Error(`missing ghost keys for output ${uuidRequests[i].index}`);
        }
        const { index } = uuidRequests[i];
        ghostKeys[index] = ghost;
      });
    }
    return ghostKeys;
  },
});

export const UtxoClient = buildClient(UtxoKeystoreClient);

export default UtxoClient;
