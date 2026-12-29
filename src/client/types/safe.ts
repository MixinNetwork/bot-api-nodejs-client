import type { MixAddress } from './address';
import type { InscriptionTreasury } from './inscription';

// field for:
// GET safe/assets
// GET safe/assets/:id
// POST safe/assets/fetch
export interface SafeAsset {
  type: string;
  asset_id: string;
  chain_id: string;
  symbol: string;
  name: string;
  display_symbol: string;
  display_name: string;
  icon_url: string;
  price_btc: string;
  price_usd: string;
  change_btc: string;
  change_usd: string;
  asset_key: string;
  precision: number;
  dust: string;
  confirmations: number;
  kernel_asset_id: string;
  amount: string;
  fee: string;
  reserve: string;
  snapshots_count: number;
  capitalization: number;
  liquidity: string;
  level: number;
  collection_hash?: string;
}

export interface SafeDepositEntriesRequest {
  members: string[];
  threshold: number;
  chain_id: string;
}

export interface SafeDepositEntryResponse {
  type: 'deposit_entry';
  entry_id: string;
  chain_id: string;
  members: string[];
  threshold: number;
  destination: string;
  tag: string;
  signature: string;
  is_primary: boolean;
}

export interface SafePendingDepositRequest {
  asset?: string;
  destination?: string;
  tag?: string;
  offset?: string;
  limit?: number;
}

export interface SafePendingDepositResponse {
  deposit_id: string;
  asset_id: string;
  asset_key: string;
  chain_id: string;
  kernel_asset_id: string;
  destination: string;
  tag: string;
  sender: string;
  amount: string;
  transaction_hash: string;
  output_index: number;
  block_hash: string;
  block_number: number;
  confirmations: number;
  threshold: number;
  state: string;
  extra: string;
  created_at: string;
  updated_at: string;
}

export interface SafeSnapshot {
  snapshot_id: string;
  type: string;
  asset_id: string;
  kernel_asset_id: string;
  amount: string;
  user_id: string;
  opponent_id: string;
  memo: string;
  request_id: string;
  transaction_hash: string;
  created_at: string;
  level: number;
  trace_id: string | null;
  confirmations: number | null;
  opening_balance: string | null;
  closing_balance: string | null;
  deposit: SafeDeposit | null;
  withdrawal: SafeWithdrawal | null;
  inscription_hash?: string;
}

export interface SafeDeposit {
  deposit_hash: string;
  deposit_index: number;
  sender: string;
  destination: string;
  tag: string;
}

export interface SafeWithdrawal {
  withdrawal_hash: string;
  receiver: string;
}

export interface SafeWithdrawalRecipient {
  amount: string;
  destination: string;
  mixAddress?: never;
  tag?: string;
}

export interface SafeMixinRecipient {
  mixAddress: MixAddress;
  destination?: never;
  amount: string;
}

export type SafeTransactionRecipient = SafeWithdrawalRecipient | SafeMixinRecipient;

export interface SafeWithdrawalFee {
  type: string;
  asset_id: string;
  amount: string;
}

export interface SafeCollection {
  asset_key: string;
  collection_hash: string;
  description: string;
  icon_url: string;
  kernel_asset_id: string;
  minimum_price: string;
  name: string;
  supply: string;
  symbol: string;
  type: string;
  unit: string;
  treasury?: InscriptionTreasury;
  created_at: string;
  updated_at: string;
}

export interface SafeCollectible {
  collection_hash: string;
  content_type: string;
  content_url: string;
  inscription_hash: string;
  occupied_by: string;
  owner: string;
  recipient: string;
  sequence: number;
  type: string;
  created_at: string;
  updated_at: string;
}
