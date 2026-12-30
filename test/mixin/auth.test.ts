import { createHash } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppKeystore, Keystore, OAuthKeystore } from '../../src/client/types';
import { getChallenge, signAccessToken, signAuthenticationToken, signOauthAccessToken, signToken } from '../../src/client/utils/auth';
import { base64RawURLDecode } from '../../src/client/utils/base64';
import { sha256Hash } from '../../src/client/utils/uniq';

const privateKey = '01'.repeat(32);
const appID = '4b79fe76-0d9d-49e6-85fd-0f6be01147da';
const sessionID = 'a03a4496-3e59-4abd-bd1e-1ab8a2acb550';
const requestID = '772e6bef-3bff-4fcc-987d-29bafca74d63';

const decodePart = (value: string) => JSON.parse(base64RawURLDecode(value).toString());

describe('authentication utilities', () => {
  afterEach(() => vi.useRealTimers());

  it('creates a verifiable EdDSA token with JSON claims', () => {
    const claims = { path: '/users/<id>' };
    const [header, payload, signature] = signToken(claims, privateKey).split('.');

    expect(decodePart(header)).toEqual({ alg: 'EdDSA', typ: 'JWT' });
    expect(decodePart(payload)).toEqual(claims);
    expect(ed25519.verify(base64RawURLDecode(signature), Buffer.from(`${header}.${payload}`), ed25519.getPublicKey(Buffer.from(privateKey, 'hex')))).toBe(true);
  });

  it('signs application requests with normalized method, body hash, and timestamps', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T03:04:05Z'));
    const keystore: AppKeystore = {
      app_id: appID,
      session_id: sessionID,
      session_private_key: privateKey,
      server_public_key: '02'.repeat(32),
    };
    const body = { name: 'item' };

    const [, payloadPart] = signAccessToken('post', '/items?limit=1', body, requestID, keystore).split('.');
    const payload = decodePart(payloadPart);

    expect(payload).toMatchObject({
      uid: appID,
      sid: sessionID,
      iat: 1767323045,
      exp: 1767323345,
      jti: requestID,
      scp: 'FULL',
      sig: sha256Hash(Buffer.from('POST/items?limit=1{"name":"item"}')).toString('hex'),
    });
  });

  it('signs OAuth requests with authorization and scope claims', () => {
    const keystore: OAuthKeystore = {
      app_id: appID,
      authorization_id: sessionID,
      scope: 'ASSETS:READ',
      session_private_key: privateKey,
    };

    const [, payloadPart] = signAccessToken(undefined, '/assets/asset-id', '', requestID, keystore).split('.');

    const claims = decodePart(payloadPart);
    expect(claims).not.toHaveProperty('uid');
    expect(claims).toMatchObject({
      iss: appID,
      aid: sessionID,
      jti: requestID,
      scp: 'ASSETS:READ',
      sig: sha256Hash(Buffer.from('GET/assets/asset-id')).toString('hex'),
    });
  });

  it.each([
    undefined,
    {},
    { app_id: 'invalid', session_private_key: privateKey },
    { app_id: appID, session_private_key: '00' },
    { app_id: appID, session_private_key: `${privateKey}f` },
    { app_id: appID, session_private_key: `${privateKey}not-hex` },
    { app_id: appID, authorization_id: sessionID, scope: 'PROFILE:READ', session_private_key: 'not-hex' },
    { app_id: appID, authorization_id: '', scope: 'PROFILE:READ', session_private_key: privateKey },
    { app_id: appID, session_id: 'invalid', session_private_key: privateKey, server_public_key: '02'.repeat(32) },
    { app_id: appID, authorization_id: sessionID, scope: '', session_private_key: privateKey },
  ])('returns an empty token for incomplete or invalid credentials', keystore => {
    expect(signAccessToken('GET', '/me', '', requestID, keystore as Keystore)).toBe('');
  });

  it('rejects invalid request IDs and malformed keys on direct signing helpers', () => {
    const sessionKeystore: AppKeystore = {
      app_id: appID,
      session_id: sessionID,
      session_private_key: privateKey,
      server_public_key: '02'.repeat(32),
    };
    const oauthKeystore: OAuthKeystore = {
      app_id: appID,
      authorization_id: sessionID,
      scope: 'PROFILE:READ',
      session_private_key: privateKey,
    };

    for (const badID of ['', ' ', 'not-a-uuid', ` ${requestID}\t`, `${requestID}\n`]) {
      expect(signAccessToken('GET', '/me', '', badID, sessionKeystore)).toBe('');
      expect(signAuthenticationToken('GET', '/me', '', badID, sessionKeystore)).toBe('');
      expect(signOauthAccessToken('GET', '/me', '', badID, oauthKeystore)).toBe('');
    }
    expect(signAuthenticationToken('GET', '/me', '', requestID, { ...sessionKeystore, session_private_key: `${privateKey}zz` })).toBe('');
    expect(signOauthAccessToken('GET', '/me', '', requestID, { ...oauthKeystore, authorization_id: '' })).toBe('');
    expect(() => signToken({ uid: appID }, `${privateKey}zz`)).toThrow('invalid ed25519 private key');
  });

  it('hashes fresh verifier bytes for the Mixin PKCE challenge', () => {
    const { verifier, challenge } = getChallenge();
    const seed = base64RawURLDecode(verifier);

    expect(seed).toHaveLength(32);
    expect(challenge).toBe(createHash('sha256').update(seed).digest('base64url'));
    expect(challenge).not.toBe(createHash('sha256').update(verifier).digest('base64url'));
    expect(getChallenge().verifier).not.toBe(verifier);
  });
});
