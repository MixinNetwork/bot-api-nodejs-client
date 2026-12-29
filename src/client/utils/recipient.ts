import type { MixAddress, SafeTransactionRecipient } from '../types';
import { MaxMembers, MaxThreshold } from './multisigs';

// Go's StorageRecipient uses the mainnet address derived from 64 bytes of 0x01.
export const StorageAddress = 'XINSwYaJPnKiwBWqXm4i3e3My9GKguReMRyB1sRSexeHcQ7V66RWsicAiR2dokcQ5kiJsfY5QbEjTcqRQRCxkEyENBaz4AeB';
export const StorageThreshold = 64;

export const validateRecipientDestinations = (recipients: SafeTransactionRecipient[]) => {
  if (recipients.some(r => r.destination !== undefined && r.mixAddress !== undefined)) {
    throw new Error('cannot specify both destination and mixAddress');
  }
};

export const isStorageRecipient = ({ threshold, uuidMembers, xinMembers }: MixAddress) =>
  threshold === StorageThreshold && uuidMembers.length === 0 && xinMembers.length === 1 && xinMembers[0] === StorageAddress;

export const isValidRecipientThreshold = (ma: MixAddress) => {
  const { threshold, uuidMembers, xinMembers } = ma;
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > MaxThreshold) return false;
  if (uuidMembers.length && xinMembers.length) return false;
  const memberCount = uuidMembers.length || xinMembers.length;
  return (memberCount <= MaxMembers && threshold <= memberCount) || isStorageRecipient(ma);
};
