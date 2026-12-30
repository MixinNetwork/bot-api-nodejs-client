import { Buffer as NodeBuffer } from 'node:buffer';
import { cbc } from '@noble/ciphers/aes.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { numberToBytesLE } from '@noble/curves/utils.js';
import type { AxiosInstance } from 'axios';
import { describe, expect, it, vi } from 'vitest';
import { AddressKeystoreClient } from '../../src/client/address';
import { AppKeystoreClient } from '../../src/client/app';
import { PinKeystoreClient } from '../../src/client/pin';
import type { AppKeystore, NetworkUserKeystore } from '../../src/client/types';
import { base64RawURLDecode, base64RawURLEncode } from '../../src/client/utils/base64';
import { edwards25519 as ed } from '../../src/client/utils/ed25519';
import {
  getCreateAddressTipBody,
  getNanoTime,
  getOwnershipTransferTipBody,
  getRemoveAddressTipBody,
  getSignMultisigTipBody,
  getTipPinUpdateMsg,
  getUnlockMultisigTipBody,
  getVerifyPinTipBody,
  sharedEd25519Key,
  signEd25519PIN,
  signTipBody,
} from '../../src/client/utils/pin';
import { TIPBodyForSequencerRegister, tipBody } from '../../src/client/utils/tip';
import { sha256Hash, sha512Hash } from '../../src/client/utils/uniq';
import keystore from '../keystore';

const decryptPin = (pinBase64: string, ks: AppKeystore | NetworkUserKeystore) => {
  const raw = base64RawURLDecode(pinBase64);
  const iv = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  const sharedKey = sharedEd25519Key(ks);
  const plain = NodeBuffer.from(cbc(sharedKey, iv).decrypt(ciphertext));
  const pinBytes = plain.subarray(0, plain.byteLength - 16);
  const time = plain.readBigUInt64LE(plain.byteLength - 16);
  const iterator = plain.readBigUInt64LE(plain.byteLength - 8);
  return { pinBytes, time, iterator };
};

const canonicalSpendKeyFromSeed = (seed: Buffer): Buffer => {
  const digest = sha512Hash(seed);
  const scalar = ed.setBytesWithClamping(digest.subarray(0, 32));
  return Buffer.from(numberToBytesLE(scalar, 32));
};

const serverSharedKey = (clientSessionPrivateSeedHex: string, serverPrivateSeed: Buffer): Buffer => {
  const clientPub = Buffer.from(ed25519.getPublicKey(Buffer.from(clientSessionPrivateSeedHex, 'hex')));
  const pubMont = ed.edwardsToMontgomery(clientPub);
  const privMont = ed.edwardsToMontgomeryPriv(serverPrivateSeed);
  return Buffer.from(ed.x25519.getSharedSecret(new Uint8Array(privMont), new Uint8Array(pubMont)));
};

describe('PIN & TIP utilities and clients', () => {
  const tipSeed = '04'.repeat(32);
  const tipPub = Buffer.from(ed25519.getPublicKey(Buffer.from(tipSeed, 'hex')));

  it('produces strictly monotonic nanosecond bigint timestamps', () => {
    const samples = Array.from({ length: 100 }, () => getNanoTime());
    for (let i = 1; i < samples.length; i += 1) {
      expect(typeof samples[i]).toBe('bigint');
      expect(samples[i]).toBeGreaterThan(samples[i - 1]);
    }
  });

  it('encrypts Ed25519 PIN with explicit 64-bit iterator and short-circuits empty PIN', () => {
    expect(signEd25519PIN('', keystore)).toBe('');

    const pinHex = 'ab'.repeat(64);
    const iterator = 1798473971123456789n;
    const encrypted = signEd25519PIN(pinHex, keystore, iterator);
    const decrypted = decryptPin(encrypted, keystore);

    expect(decrypted.pinBytes.toString('hex')).toBe(pinHex);
    expect(decrypted.iterator).toBe(iterator);
    expect(Number(decrypted.time)).toBeGreaterThan(1_700_000_000);
  });

  it('validates PIN hex and keystore inputs strictly', () => {
    expect(() => signEd25519PIN('12345', keystore)).toThrow('invalid pin hex');
    expect(() => signEd25519PIN('zzzz', keystore)).toThrow('invalid pin hex');
    expect(() => signEd25519PIN('123456', undefined)).toThrow('invalid keystore');
    expect(() => signEd25519PIN('123456', { ...keystore, server_public_key: '' })).toThrow('invalid keystore');
    expect(() => signTipBody('short', Buffer.from('msg'))).toThrow('invalid tip pin');
  });

  it('supports pin_token_base64 fallback with a 32-byte session seed', () => {
    const montPub = Buffer.from(ed.edwardsToMontgomery(Buffer.from(keystore.server_public_key, 'hex')));
    const networkUserKeystore: NetworkUserKeystore & { server_public_key?: string } = {
      app_id: keystore.app_id,
      session_id: keystore.session_id,
      session_private_key: keystore.session_private_key,
      pin_token_base64: base64RawURLEncode(montPub),
      server_public_key: '',
    };

    expect(sharedEd25519Key(networkUserKeystore)).toEqual(sharedEd25519Key(keystore));
  });

  it('rejects expanded session keys before encrypting or sending the PIN', () => {
    const sessionPub = Buffer.from(ed25519.getPublicKey(Buffer.from(keystore.session_private_key, 'hex'))).toString('hex');
    const expanded = { ...keystore, session_private_key: keystore.session_private_key + sessionPub };
    const post = vi.fn();
    const client = PinKeystoreClient({ post } as unknown as AxiosInstance, expanded);
    expect(() => client.verify('123456')).toThrow('invalid session private key');
    expect(post).not.toHaveBeenCalled();
  });

  // Ported from bot-api-go-client/core_regression_test.go (TestTIPBodies)
  it('matches Go SDK TIP body byte vectors', () => {
    expect(getVerifyPinTipBody(42)).toEqual(Buffer.from('TIP:VERIFY:00000000000000000000000000000042'));
    expect(getVerifyPinTipBody(42n)).toEqual(Buffer.from('TIP:VERIFY:00000000000000000000000000000042'));
    expect(getCreateAddressTipBody('asset', 'destination', 'tag', 'label')).toEqual(tipBody('TIP:ADDRESS:ADD:assetdestinationtaglabel'));
    expect(getRemoveAddressTipBody('address-id')).toEqual(tipBody('TIP:ADDRESS:REMOVE:address-id'));
    expect(getOwnershipTransferTipBody('receiver')).toEqual(tipBody('TIP:APP:OWNERSHIP:TRANSFER:receiver'));
    expect(getSignMultisigTipBody('request-id')).toEqual(tipBody('TIP:MULTISIG:REQUEST:SIGN:request-id'));
    expect(getUnlockMultisigTipBody('request-id')).toEqual(tipBody('TIP:MULTISIG:REQUEST:UNLOCK:request-id'));
    expect(TIPBodyForSequencerRegister('user', 'public')).toEqual(tipBody('SEQUENCER:REGISTER:userpublic'));

    const pub = Buffer.alloc(32, 1);
    const migrated = getTipPinUpdateMsg(pub, 1);
    expect(migrated).toHaveLength(40);
    expect(migrated.subarray(0, 32)).toEqual(pub);
    expect(NodeBuffer.from(migrated).readBigUInt64BE(32)).toBe(1n);
  });

  // Ported from bot-api-go-client/pin_unit_test.go (TestTIPSigningWithSeedAndCanonicalSpendKeys)
  it('signs TIP bodies with both seed and canonical spend keys matching Go SDK', () => {
    const seed = sha256Hash(Buffer.from('TestTIPSigningWithSeedAndCanonicalSpendKeys'));
    const pub = Buffer.from(ed25519.getPublicKey(seed));
    const canonical = canonicalSpendKeyFromSeed(seed);
    const hashBody = sha256Hash(Buffer.from('TestTIPSigningWithSeedAndCanonicalSpendKeys:hash'));

    for (const body of [getVerifyPinTipBody(123), getCreateAddressTipBody('asset', 'destination', 'tag', 'label'), hashBody]) {
      const seedSig = signTipBody(seed.toString('hex'), body, false);
      expect(seedSig).toBe(Buffer.from(ed25519.sign(body, seed)).toString('hex'));

      const canonicalSig = signTipBody(canonical.toString('hex'), body, true);
      const raw = Buffer.from(canonicalSig, 'hex');
      expect(raw).toHaveLength(64);
      expect(ed25519.verify(raw, body, pub)).toBe(true);

      const tampered = Buffer.from(body);
      tampered[0] ^= 1;
      expect(ed25519.verify(raw, tampered, pub)).toBe(false);

      if (body.byteLength === 32) {
        expect(canonicalSig).toBe(ed.sign(body, canonical).toString('hex'));
      }
    }
  });

  // Ported from bot-api-go-client/pin_unit_test.go (TestTIPSigningRejectsInvalidCanonicalSpendKey)
  it('rejects invalid canonical spend keys', () => {
    expect(() => signTipBody('ff'.repeat(32), getVerifyPinTipBody(123), true)).toThrow('invalid scalar encoding');
    expect(() => signTipBody('01'.repeat(16), getVerifyPinTipBody(123), true)).toThrow('invalid canonical spend private key');
    expect(ed.isReduced(Buffer.alloc(0))).toBe(false);
    expect(ed.isReduced(Buffer.alloc(31, 1))).toBe(false);
    expect(ed.isReduced(Buffer.alloc(33, 0))).toBe(false);
  });

  it('sends pin_base64 on pin.verify', async () => {
    const post = vi.fn().mockResolvedValue({ user_id: keystore.app_id });
    const client = PinKeystoreClient({ post } as unknown as AxiosInstance, keystore);

    await client.verify('123456');

    expect(post).toHaveBeenCalledOnce();
    const [path, body] = post.mock.calls[0];
    expect(path).toBe('/pin/verify');
    expect(body).toEqual({ pin_base64: expect.stringMatching(/^[A-Za-z0-9_-]+$/) });
    expect(body).not.toHaveProperty('pin');
    expect(decryptPin(body.pin_base64, keystore).pinBytes.toString('hex')).toBe('123456');
  });

  // Ported from bot-api-go-client/pin_unit_test.go (TestVerifyPINTipWithCanonicalSpendKey)
  it.each([
    { label: 'seed spend key', isSum: false },
    { label: 'canonical spend key (is_spend_private_sum)', isSum: true },
  ])('verifies raw 112-byte CBC layout, PKCS#7 padding, server ECDH, iterator, and TIP signature in verifyTipPin with $label', async ({ isSum }) => {
    const spendSeed = sha256Hash(Buffer.from('canonical TIP spend key'));
    const spendPub = Buffer.from(ed25519.getPublicKey(spendSeed));
    const spendPin = isSum ? canonicalSpendKeyFromSeed(spendSeed).toString('hex') : spendSeed.toString('hex');

    const serverSeed = sha256Hash(Buffer.from('TIP verification server'));
    const serverPubHex = Buffer.from(ed25519.getPublicKey(serverSeed)).toString('hex');
    const ks: AppKeystore = {
      ...keystore,
      server_public_key: serverPubHex,
      is_spend_private_sum: isSum,
    };

    const post = vi.fn().mockResolvedValue({ user_id: 'verified' });
    const client = PinKeystoreClient({ post } as unknown as AxiosInstance, ks);

    await expect(client.verifyTipPin(spendPin)).resolves.toEqual({ user_id: 'verified' });

    expect(post).toHaveBeenCalledOnce();
    const [path, rawBody] = post.mock.calls[0];
    expect(path).toBe('/pin/verify');
    expect(typeof rawBody).toBe('string');

    const match = (rawBody as string).match(/"timestamp":(\d+)/);
    expect(match).not.toBeNull();
    const timestamp = BigInt(match![1]);
    const parsed = JSON.parse(rawBody as string);

    const encrypted = base64RawURLDecode(parsed.pin_base64);
    expect(encrypted).toHaveLength(112);

    const shared = serverSharedKey(ks.session_private_key, serverSeed);
    const plain = NodeBuffer.from(cbc(shared, encrypted.subarray(0, 16), { disablePadding: true }).decrypt(encrypted.subarray(16)));
    expect(plain).toHaveLength(96);
    expect(plain.subarray(80)).toEqual(NodeBuffer.alloc(16, 16));
    expect(plain.readBigUInt64LE(72)).toBe(timestamp);
    expect(ed25519.verify(plain.subarray(0, 64), getVerifyPinTipBody(timestamp), spendPub)).toBe(true);
  });

  // Ported from bot-api-go-client/validation_unit_test.go (TestVerifyPINTipReturnsSigningError)
  it('throws before sending a request when verifyTipPin receives an invalid spend key', () => {
    const post = vi.fn();
    const client = PinKeystoreClient({ post } as unknown as AxiosInstance, keystore);

    expect(() => client.verifyTipPin('invalid')).toThrow('invalid tip pin');
    expect(post).not.toHaveBeenCalled();
  });

  it('encrypts pin.update with strictly increasing iterators and empty secondPin support', async () => {
    const post = vi.fn().mockResolvedValue({ user_id: keystore.app_id });
    const client = PinKeystoreClient({ post } as unknown as AxiosInstance, keystore);

    await client.update('11'.repeat(32), '22'.repeat(32));
    const [, updateBody] = post.mock.calls[0];
    const oldDec = decryptPin(updateBody.old_pin_base64, keystore);
    const newDec = decryptPin(updateBody.pin_base64, keystore);
    expect(newDec.iterator).toBeGreaterThan(oldDec.iterator);

    await client.update('11'.repeat(32));
    const [, emptyBody] = post.mock.calls[1];
    expect(emptyBody.pin_base64).toBe('');
  });

  it('validates public key and counter in updateTipPin', async () => {
    const post = vi.fn().mockResolvedValue({ user_id: keystore.app_id });
    const client = PinKeystoreClient({ post } as unknown as AxiosInstance, keystore);

    expect(() => client.updateTipPin('', `${'aa'.repeat(32)}zz`, 1)).toThrow('invalid public key');
    expect(() => client.updateTipPin('', tipPub.toString('hex'), -1)).toThrow('invalid counter');
    expect(() => client.updateTipPin('', tipPub.toString('hex'), 1.5)).toThrow('invalid counter');

    await client.updateTipPin('', tipPub.toString('hex'), 1);
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0][1].old_pin_base64).toBe('');
    expect(post.mock.calls[0][1].pin_base64).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('sends chain_id, tag, and pin_base64 with valid TIP signatures on address.create and address.delete', async () => {
    const post = vi.fn().mockResolvedValue({});
    const client = AddressKeystoreClient({ post } as unknown as AxiosInstance, keystore);
    const chainID = '43d61dcd-e413-450d-80b8-101d5e903357';
    const assetID = 'c94ac88f-4671-3976-b60a-09064f1811e8';
    const addressID = '67a87828-18f5-46a1-b6cc-c72a97a77c43';

    await client.create(tipSeed, { chain_id: chainID, asset_id: assetID, destination: '0xabc', tag: 'memo', label: 'wallet' });
    const [createPath, createBody] = post.mock.calls[0];
    expect(createPath).toBe('/addresses');
    expect(createBody).toEqual({
      chain_id: chainID,
      asset_id: assetID,
      destination: '0xabc',
      tag: 'memo',
      label: 'wallet',
      pin_base64: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
    });
    const createDec = decryptPin(createBody.pin_base64, keystore);
    expect(ed25519.verify(createDec.pinBytes, getCreateAddressTipBody(assetID, '0xabc', 'memo', 'wallet'), tipPub)).toBe(true);

    // Defaults omitted tag to "" in both payload and TIP signature body, matching Go SDK.
    await client.create(tipSeed, { chain_id: chainID, asset_id: assetID, destination: '0xdef', label: 'no-tag' });
    const [, defaultTagBody] = post.mock.calls[1];
    expect(defaultTagBody).toEqual({
      chain_id: chainID,
      asset_id: assetID,
      destination: '0xdef',
      tag: '',
      label: 'no-tag',
      pin_base64: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
    });
    const defaultTagDec = decryptPin(defaultTagBody.pin_base64, keystore);
    expect(ed25519.verify(defaultTagDec.pinBytes, getCreateAddressTipBody(assetID, '0xdef', '', 'no-tag'), tipPub)).toBe(true);

    await client.delete(tipSeed, addressID);
    const [deletePath, deleteBody] = post.mock.calls[2];
    expect(deletePath).toBe(`/addresses/${addressID}/delete`);
    expect(deleteBody).toEqual({ pin_base64: expect.stringMatching(/^[A-Za-z0-9_-]+$/) });
    const deleteDec = decryptPin(deleteBody.pin_base64, keystore);
    expect(ed25519.verify(deleteDec.pinBytes, getRemoveAddressTipBody(addressID), tipPub)).toBe(true);
  });

  it('uses canonical spend key on app.migrate when keystore sets is_spend_private_sum', async () => {
    const spendSeed = Buffer.from(tipSeed, 'hex');
    const canonical = canonicalSpendKeyFromSeed(spendSeed).toString('hex');
    const receiverID = '67a87828-18f5-46a1-b6cc-c72a97a77c43';
    const ks: AppKeystore = { ...keystore, is_spend_private_sum: true };
    const post = vi.fn().mockResolvedValue({});
    const client = AppKeystoreClient({ post } as unknown as AxiosInstance, ks);

    await client.migrate(canonical, receiverID);

    expect(post).toHaveBeenCalledOnce();
    const [path, body] = post.mock.calls[0];
    expect(path).toBe(`/apps/${ks.app_id}/transfer`);
    expect(body.user_id).toBe(receiverID);
    const dec = decryptPin(body.pin_base64, ks);
    expect(ed25519.verify(dec.pinBytes, getOwnershipTransferTipBody(receiverID), tipPub)).toBe(true);
  });
});
