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
import { uuidOrHashParam, uuidParam } from './utils/path';
import { isValidRecipientThreshold, validateRecipientDestinations } from './utils/recipient';
import { validateSubmission } from './utils/submission';

export const UtxoKeystoreClient = (axiosInstance: AxiosInstance) => {
  const requestGhostKeys = (requests: GhostKeyRequest[]): Promise<GhostKey[]> => axiosInstance.post<unknown, GhostKey[]>('/safe/keys', requests);

  return {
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

    safeAssetBalance: async (params: SafeBalanceRequest): Promise<string> => {
      const members = params.members?.length ? hashMembers(params.members) : undefined;
      const limit = params.limit ?? 500;
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        throw new Error(`invalid limit: ${limit}`);
      }
      let offset = params.offset;
      if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
        throw new Error(`invalid offset: ${offset}`);
      }

      const seen = new Set<string>();
      const uniqueOutputs: SafeUtxoOutput[] = [];

      for (;;) {
        const previousOffset = offset ?? 0;
        const outputs = await axiosInstance.get<unknown, SafeUtxoOutput[]>(`/safe/outputs`, {
          params: {
            ...params,
            members,
            state: 'unspent',
            limit,
            ...(offset !== undefined ? { offset } : {}),
          },
        });

        for (const o of outputs) {
          const key = o.output_id || `${o.transaction_hash}:${o.output_index}`;
          if (seen.has(key)) continue;
          seen.add(key);
          uniqueOutputs.push(o);
        }

        if (outputs.length < limit) {
          break;
        }

        const nextOffset = outputs[outputs.length - 1].sequence;
        if (!Number.isInteger(nextOffset) || nextOffset <= previousOffset) {
          throw new Error(`output pagination did not advance beyond sequence ${previousOffset}`);
        }
        offset = nextOffset;
      }

      return getTotalBalanceFromOutputs(uniqueOutputs).toFixed();
    },

    fetchSafeOutput: async (id: string): Promise<SafeUtxoOutput> => axiosInstance.get<unknown, SafeUtxoOutput>(`/safe/outputs/${uuidParam(id, 'output')}`),

    fetchSafeOutputs: (params: OutputFetchRequest): Promise<SafeUtxoOutput[]> => axiosInstance.post<unknown, SafeUtxoOutput[]>('/safe/outputs/fetch', params),

    fetchTransaction: async (transactionId: string): Promise<SequencerTransactionRequest> =>
      axiosInstance.get<unknown, SequencerTransactionRequest>(`/safe/transactions/${uuidOrHashParam(transactionId, 'transaction')}`),

    verifyTransaction: (params: TransactionRequest[]): Promise<SequencerTransactionRequest[]> =>
      axiosInstance.post<unknown, SequencerTransactionRequest[]>('/safe/transaction/requests', params),

    sendTransactions: async (params: TransactionRequest[]): Promise<SequencerTransactionRequest[]> => {
      const pending = new Map<string, string>();
      const batch = params.map(request => {
        if (typeof request.request_id !== 'string' || !request.request_id) throw new Error('invalid submission request ID');
        if (pending.has(request.request_id)) throw new Error(`duplicate submission request ID ${request.request_id}`);
        pending.set(request.request_id, request.raw);
        return { ...request };
      });
      const results = await axiosInstance.post<unknown, SequencerTransactionRequest[]>('/safe/transactions', batch);
      return validateSubmission(pending, results);
    },

    /**
     * Send prepared requests as-is. Each index must match its transaction output.
     * Results follow request order, even when output indexes are nonconsecutive.
     */
    requestGhostKeys,

    /** Sort UUID receivers, derive XIN keys locally and leave withdrawal outputs undefined. */
    ghostKey: async (recipients: SafeTransactionRecipient[], trace: string, spendPrivateKey: string): Promise<(GhostKey | undefined)[]> => {
      validateRecipientDestinations(recipients);
      const traceHash = blake3Hash(Buffer.from(trace));
      const hasXinRecipient = recipients.some(r => r.destination === undefined && r.mixAddress.xinMembers.length > 0);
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
        if (r.destination !== undefined) return;

        const ma = r.mixAddress;
        if (!isValidRecipientThreshold(ma)) throw new Error(`invalid threshold: ${ma.threshold}`);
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
            receivers: ma.uuidMembers.map(member => uuidParam(member, 'receiver').toLowerCase()).sort(),
            index: i,
            hint,
          });
        }
      });
      if (uuidRequests.length) {
        const ghosts = await requestGhostKeys(uuidRequests);
        if (!Array.isArray(ghosts) || ghosts.length !== uuidRequests.length) {
          throw new Error(`received ${Array.isArray(ghosts) ? ghosts.length : 0} ghost key sets for ${uuidRequests.length} outputs`);
        }
        for (const [i, ghost] of ghosts.entries()) {
          if (!ghost) throw new Error(`missing ghost keys for output ${uuidRequests[i].index}`);
          ghostKeys[uuidRequests[i].index] = ghost;
        }
      }
      return ghostKeys;
    },
  };
};

export const UtxoClient = buildClient(UtxoKeystoreClient);

export default UtxoClient;
