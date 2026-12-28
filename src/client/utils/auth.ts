import { ed25519 } from '@noble/curves/ed25519.js';
import { validate } from 'uuid';
import type { Keystore, SessionKeystore, OAuthKeystore } from '../types/keystore';
import { base64RawURLEncode } from './base64';
import { sha256Hash } from './uniq';
import { getKeyPair, getRandomBytes } from './ed25519';
import { isHash } from './path';

export const getED25519KeyPair = () => getKeyPair();

export const getChallenge = () => {
  const seed = getRandomBytes(32);
  const verifier = base64RawURLEncode(seed);
  const challenge = base64RawURLEncode(sha256Hash(seed));
  return { verifier, challenge };
};

export const signToken = (payload: Object, private_key: string): string => {
  if (!isHash(private_key)) throw new Error('invalid ed25519 private key');
  const header = base64RawURLEncode(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }));
  const payloadStr = base64RawURLEncode(JSON.stringify(payload));
  const result = [header, payloadStr];

  const signData = ed25519.sign(new Uint8Array(Buffer.from(result.join('.'))), Buffer.from(private_key, 'hex'));
  const sign = base64RawURLEncode(signData);
  result.push(sign);
  return result.join('.');
};

const requestClaims = (method: string | undefined, uri: string, params: Object | string) => {
  // HTTP supplies the serialized body. Public signing helpers also accept JSON objects.
  const body = typeof params === 'string' ? params : (JSON.stringify(params) ?? '');
  const iat = Math.floor(Date.now() / 1000);
  return {
    iat,
    exp: iat + 300,
    sig: sha256Hash(Buffer.from((method || 'GET').toUpperCase() + uri + body)).toString('hex'),
  };
};

export const signAuthenticationToken = (methodRaw: string | undefined, uri: string, params: Object | string, requestID: string, keystore: SessionKeystore) => {
  if (!keystore || !validate(keystore.app_id) || !isHash(keystore.session_private_key) || !validate(requestID)) return '';
  if (keystore.session_id && !validate(keystore.session_id)) return '';

  const payload = {
    uid: keystore.app_id,
    sid: keystore.session_id ?? '',
    jti: requestID,
    ...requestClaims(methodRaw, uri, params),
    scp: 'FULL',
  };

  return signToken(payload, keystore.session_private_key);
};

/**
 * Sign an OAuth access token
 * Notes:
 * requestID should equal the one in header
 * scope should be oauth returned
 */
export const signOauthAccessToken = (methodRaw: string | undefined, uri: string, params: Object | string, requestID: string, keystore: OAuthKeystore) => {
  if (
    !keystore ||
    !validate(keystore.app_id) ||
    typeof keystore.authorization_id !== 'string' ||
    !keystore.authorization_id ||
    !keystore.scope ||
    !isHash(keystore.session_private_key) ||
    !validate(requestID)
  ) {
    return '';
  }

  const payload = {
    iss: keystore.app_id,
    aid: keystore.authorization_id,
    jti: requestID,
    ...requestClaims(methodRaw, uri, params),
    scp: keystore.scope,
  };

  return signToken(payload, keystore.session_private_key);
};

export const signAccessToken = (methodRaw: string | undefined, uri: string, params: Object | string, requestID: string, keystore: Keystore) => {
  if (!keystore) return '';

  if ('authorization_id' in keystore) {
    return signOauthAccessToken(methodRaw, uri, params, requestID, keystore);
  }
  return signAuthenticationToken(methodRaw, uri, params, requestID, keystore);
};
