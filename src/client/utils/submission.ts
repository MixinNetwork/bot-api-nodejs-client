import type { SequencerTransactionRequest } from '../types';

// Consume each request ID once because the sequencer may return the batch out of order.
export const validateSubmission = (pending: Map<string, string>, results: SequencerTransactionRequest[]) => {
  if (!Array.isArray(results) || results.length !== pending.size) {
    throw new Error('invalid transaction submission response');
  }
  for (const result of results) {
    if (!result) throw new Error('invalid transaction submission response');
    const raw = pending.get(result.request_id);
    if (raw === undefined) throw new Error(`unexpected submission request ID ${result.request_id}`);
    if (result.raw_transaction !== raw) throw new Error(`sequencer returned a different raw transaction for ${result.request_id}`);
    pending.delete(result.request_id);
  }
  return results;
};
