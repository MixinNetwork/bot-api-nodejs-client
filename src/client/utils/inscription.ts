import { v4 } from 'uuid';
import type { GhostKey, InscriptionOperation, SafeOutputsRequest, SafeTransactionRecipient, SafeUtxoOutput, SequencerTransactionRequest, TransactionRequest } from '../types';
import { hashParam } from './path';
import { buildSafeTransaction, buildSafeTransactionRecipient, encodeSafeTransaction, signSafeTransaction } from './safe';

export const InscriptionModeInstant = 1;
export const InscriptionModeDone = 2;

export interface InscriptionUtxoClient {
  safeOutputs: (params: SafeOutputsRequest) => Promise<SafeUtxoOutput[]>;
  ghostKey: (recipients: SafeTransactionRecipient[], trace: string, spendPrivateKey: string) => Promise<(GhostKey | undefined)[]>;
  verifyTransaction: (params: TransactionRequest[]) => Promise<SequencerTransactionRequest[]>;
  sendTransactions: (params: TransactionRequest[]) => Promise<SequencerTransactionRequest[]>;
}

export const buildInscriptionOperationExtra = (operation: InscriptionOperation): Buffer => Buffer.from(JSON.stringify(operation), 'utf8');

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const isSequence = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const isInscriptionOperation = (op: unknown): op is InscriptionOperation => {
  if (!isRecord(op)) return false;
  if (op.operation === 'inscribe') {
    return typeof op.recipient === 'string' && (op.content === undefined || typeof op.content === 'string');
  }
  if (op.operation === 'occupy') return isSequence(op.sequence);
  // The Go SDK uses "distribute" as both the field name and its value.
  if (op.distribute === 'distribute') return isSequence(op.sequence);

  const { treasury } = op;
  return (
    op.version === 1 &&
    (op.mode === InscriptionModeInstant || op.mode === InscriptionModeDone) &&
    typeof op.supply === 'string' &&
    typeof op.unit === 'string' &&
    typeof op.symbol === 'string' &&
    typeof op.name === 'string' &&
    typeof op.icon === 'string' &&
    (op.checksum === undefined || typeof op.checksum === 'string') &&
    (treasury === undefined || (isRecord(treasury) && typeof treasury.ratio === 'string' && typeof treasury.recipient === 'string'))
  );
};

export const decodeInscriptionOperationExtra = (extra: Buffer | string): InscriptionOperation => {
  let data: Buffer;
  if (typeof extra === 'string') {
    if (extra.length % 2 !== 0 || (extra.length > 0 && !/^[0-9a-fA-F]+$/.test(extra))) {
      throw new Error('invalid inscription operation extra');
    }
    data = Buffer.from(extra, 'hex');
  } else {
    data = extra;
  }
  let operation: unknown;
  try {
    operation = JSON.parse(data.toString('utf8'));
  } catch {
    throw new Error('invalid inscription operation extra');
  }
  if (!operation || typeof operation !== 'object') throw new Error('invalid inscription operation extra');

  if (!isInscriptionOperation(operation)) throw new Error('unknown inscription operation');
  return operation;
};

export interface InscriptionOutputRequest {
  members?: string[];
  threshold?: number;
  limit?: number;
}

export const getInscriptionOutput = async (utxo: InscriptionUtxoClient, inscriptionHash: string, request: InscriptionOutputRequest = {}): Promise<SafeUtxoOutput> => {
  const targetHash = hashParam(inscriptionHash).toLowerCase();
  const { members, threshold, limit = 500 } = request;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new Error(`invalid limit: ${limit}`);
  }

  let offset: number | undefined;
  const seenOffsets = new Set<number>();
  for (;;) {
    const outputs = await utxo.safeOutputs({
      members,
      threshold,
      state: 'unspent',
      offset,
      limit,
    });

    const found = outputs.find(o => o.inscription_hash?.toLowerCase() === targetHash);
    if (found) return found;

    if (outputs.length < limit) break;
    const nextOffset = outputs[outputs.length - 1].sequence;
    if (!Number.isInteger(nextOffset) || nextOffset === offset || seenOffsets.has(nextOffset)) {
      break;
    }
    seenOffsets.add(nextOffset);
    offset = nextOffset;
  }

  throw new Error(`unspent inscription output not found: ${inscriptionHash}`);
};

export interface TransferInscriptionParams {
  inscriptionHash?: string;
  utxo?: SafeUtxoOutput;
  receivers: string[];
  threshold: number;
  spendPrivateKey: string;
  isSpendPrivateSum?: boolean;
  memo?: string;
  signerIndex?: number;
  request_id?: string;
  members?: string[];
  ownershipThreshold?: number;
}

export type SafeTransferInscriptionRequest = Omit<TransferInscriptionParams, 'spendPrivateKey'> & {
  /** defaults to the spend_private_key in the keystore */
  spendPrivateKey?: string;
};

/**
 * Transfer an inscription to a recipient by spending the inscription output
 * entirely: inscriptions can't be split or merged, and no change is allowed.
 */
export const transferInscription = async (utxo: InscriptionUtxoClient, params: TransferInscriptionParams): Promise<SequencerTransactionRequest[]> => {
  const { threshold, inscriptionHash } = params;
  const receivers = [...params.receivers];
  // Inscription recipients must be able to satisfy the threshold even for XIN addresses.
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > receivers.length) throw new Error(`invalid threshold: ${threshold}`);
  let utxoOutput = params.utxo ? { ...params.utxo } : undefined;
  if (!utxoOutput) {
    if (inscriptionHash === undefined) throw new Error('either utxo or inscriptionHash is required to transfer an inscription');
    utxoOutput = await getInscriptionOutput(utxo, inscriptionHash, {
      members: params.members,
      threshold: params.ownershipThreshold,
    });
  }

  if (!utxoOutput.inscription_hash) throw new Error('the output does not carry an inscription');
  const outputHash = hashParam(utxoOutput.inscription_hash).toLowerCase();
  if (inscriptionHash !== undefined && outputHash !== hashParam(inscriptionHash).toLowerCase()) throw new Error('inscription hash mismatch');
  if (utxoOutput.state !== 'unspent') throw new Error(`the inscription output is ${utxoOutput.state}`);

  const request_id = params.request_id ?? v4();
  const extra = params.memo ? Buffer.from(params.memo, 'utf8') : Buffer.alloc(0);
  const recipients = [buildSafeTransactionRecipient(receivers, threshold, utxoOutput.amount)];

  const ghosts = await utxo.ghostKey(recipients, request_id, params.spendPrivateKey);
  const tx = buildSafeTransaction([utxoOutput], recipients, ghosts, extra);
  const raw = encodeSafeTransaction(tx);

  const verified = await utxo.verifyTransaction([{ raw, request_id }]);
  if (!Array.isArray(verified) || verified.length !== 1 || !verified[0]) {
    throw new Error('invalid verification response');
  }
  if (verified[0].request_id !== request_id) {
    throw new Error(`unexpected verification request ID ${verified[0].request_id}`);
  }
  if (verified[0].state !== 'unspent') {
    throw new Error(`unexpected verification state ${verified[0].state}`);
  }
  if (!Array.isArray(verified[0].views) || verified[0].views.length !== tx.inputs.length) {
    throw new Error('invalid views to sign the inscription transaction');
  }

  const signedRaw = signSafeTransaction(tx, verified[0].views, params.spendPrivateKey, params.signerIndex ?? 0, params.isSpendPrivateSum);
  const sent = await utxo.sendTransactions([{ raw: signedRaw, request_id }]);
  if (!Array.isArray(sent) || sent.length !== 1 || !sent[0]) {
    throw new Error('invalid transaction submission response');
  }
  if (sent[0].request_id !== request_id) {
    throw new Error(`unexpected submission request ID ${sent[0].request_id}`);
  }
  if (sent[0].raw_transaction !== signedRaw) {
    throw new Error(`sequencer returned a different raw transaction for ${request_id}`);
  }
  return sent;
};
