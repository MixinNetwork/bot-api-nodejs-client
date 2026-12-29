import { v4 as uuid } from 'uuid';
import { XINAssetID } from '../../src/constant';
import type { MixinInvoice } from '../../src/client/types/invoice';
import { signAccessToken } from '../../src/client/utils/auth';
import { base64RawURLEncode, base64RawURLDecode } from '../../src/client/utils/base64';
import { groupConversationID, hashMembers, newHash, uniqueConversationID, uniqueObjectID } from '../../src/client/utils/uniq';
import {
  buildMixAddress,
  getMainnetAddressFromPublic,
  getMainnetAddressFromSeed,
  getMixAddressStringFromBuffer,
  getPublicFromMainnetAddress,
  MixAddressVersion,
  parseMixAddress,
  parseMixAddressBuffer,
} from '../../src/client/utils/address';
import { newKeyFromSeed, publicFromPrivate } from '../../src/client/utils/ed25519';
import { buildMixinOneSafePaymentUri, buildSafeTransactionRecipient, getRecipientForStorage } from '../../src/client/utils/safe';
import { attachInvoiceEntry, getInvoiceString, MixinInvoiceVersion, newMixinInvoice, parseMixinInvoice } from '../../src/client/utils/invoice';
import keystore from '../keystore';

describe('Tests for utils', () => {
  test('base64 encode & decode should be url safe', () => {
    // buffer to base64
    expect(base64RawURLEncode(Buffer.from('a'))).toMatch('YQ');
    expect(base64RawURLEncode(Buffer.from('ab'))).toMatch('YWI');
    expect(base64RawURLEncode(Buffer.from('abcde'))).toMatch('YWJjZGU');
    expect(base64RawURLEncode(Buffer.from('abcdefghijklmnopqrstuvwxyz'))).toMatch('YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo');

    // string to base64
    expect(base64RawURLEncode('abcdefghijklmnopqrstuvwxyz')).toMatch('YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo');

    // empty string to base64
    expect(base64RawURLEncode('')).toMatch('');

    // base64 string to buffer
    let buf = base64RawURLDecode('YQ');
    expect(buf.toString()).toMatch('a');
    buf = base64RawURLDecode('YWI');
    expect(buf.toString()).toMatch('ab');
    buf = base64RawURLDecode('YWJjZGU');
    expect(buf.toString()).toMatch('abcde');
    buf = base64RawURLDecode('YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo');
    expect(buf.toString()).toMatch('abcdefghijklmnopqrstuvwxyz');

    // base64 buffer to string
    buf = base64RawURLDecode(Buffer.from('YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo'));
    expect(buf.toString()).toMatch('abcdefghijklmnopqrstuvwxyz');

    // strict raw url base64 rejection
    for (const invalid of ['YQ==', 'ab+c', 'ab/c', 'abc!', 'a']) {
      expect(() => base64RawURLDecode(invalid)).toThrow('invalid raw url base64');
    }
  });

  test('tests for hashMembers', () => {
    let hash = hashMembers(['965e5c6e-434c-3fa9-b780-c50f43cd955c']);
    expect(hash).toBe('b9f49cf777dc4d03bc54cd1367eebca319f8603ea1ce18910d09e2c540c630d8');
    const ids = ['965e5c6e-434c-3fa9-b780-c50f43cd955c', 'd1e9ec7e-199d-4578-91a0-a69d9a7ba048'];
    hash = hashMembers(ids);
    expect(hash).toBe('6064ec68a229a7d2fe2be652d11477f21705a742e08b75564fd085650f1deaeb');
    const reverseIds = ['d1e9ec7e-199d-4578-91a0-a69d9a7ba048', '965e5c6e-434c-3fa9-b780-c50f43cd955c'];
    const originalOrder = [...reverseIds];
    hash = hashMembers(reverseIds);
    expect(hash).toBe('6064ec68a229a7d2fe2be652d11477f21705a742e08b75564fd085650f1deaeb');
    expect(reverseIds).toEqual(originalOrder);
  });

  test('tests for uniqueConversationID and uniqueObjectID', () => {
    expect(uniqueConversationID('965e5c6e-434c-3fa9-b780-c50f43cd955c', 'd1e9ec7e-199d-4578-91a0-a69d9a7ba048')).toMatch('60478c27-1052-3df5-b938-b96a8b907e76');
    expect(uniqueConversationID('d1e9ec7e-199d-4578-91a0-a69d9a7ba048', '965e5c6e-434c-3fa9-b780-c50f43cd955c')).toMatch('60478c27-1052-3df5-b938-b96a8b907e76');
    expect(uniqueObjectID('965e5c6e-434c-3fa9-b780-c50f43cd955c', 'd1e9ec7e-199d-4578-91a0-a69d9a7ba048')).toBe('60478c27-1052-3df5-b938-b96a8b907e76');
    expect(uniqueObjectID('d1e9ec7e-199d-4578-91a0-a69d9a7ba048', '965e5c6e-434c-3fa9-b780-c50f43cd955c')).not.toBe('60478c27-1052-3df5-b938-b96a8b907e76');
  });

  test('tests for auth', () => {
    expect(signAccessToken('GET', '/me', '', uuid(), keystore)).not.toBe('');
    expect(signAccessToken('POST', '/me', { foo: 'bar' }, uuid(), keystore)).not.toBe('');
  });

  test('tests for mix address', () => {
    let members = ['67a87828-18f5-46a1-b6cc-c72a97a77c43'];
    let address = buildMixAddress({ version: 2, uuidMembers: members, threshold: 1, xinMembers: [] });
    expect('MIX3QEeg1WkLrjvjxyMQf6Xc8dxs81tpPc').toBe(address);

    let ma = parseMixAddress('MIX3QEeg1WkLrjvjxyMQf6Xc8dxs81tpPc');
    expect(ma).not.toBe(undefined);
    expect(ma!.uuidMembers.join(',')).toBe(members.join(','));
    expect(ma!.threshold).toBe(1);

    members = [
      '67a87828-18f5-46a1-b6cc-c72a97a77c43',
      'c94ac88f-4671-3976-b60a-09064f1811e8',
      'c6d0c728-2624-429b-8e0d-d9d19b6592fa',
      '67a87828-18f5-46a1-b6cc-c72a97a77c43',
      'c94ac88f-4671-3976-b60a-09064f1811e8',
      'c6d0c728-2624-429b-8e0d-d9d19b6592fa',
      '67a87828-18f5-46a1-b6cc-c72a97a77c43',
    ];
    address = buildMixAddress({ version: 2, uuidMembers: members, threshold: 4, xinMembers: [] });
    expect(
      'MIX4fwusRK88p5GexHWddUQuYJbKMJTAuBvhudgahRXKndvaM8FdPHS2Hgeo7DQxNVoSkKSEDyZeD8TYBhiwiea9PvCzay1A9Vx1C2nugc4iAmhwLGGv4h3GnABeCXHTwWEto9wEe1MWB49jLzy3nuoM81tqE2XnLvUWv',
    ).toBe(address);
    ma = parseMixAddress(
      'MIX4fwusRK88p5GexHWddUQuYJbKMJTAuBvhudgahRXKndvaM8FdPHS2Hgeo7DQxNVoSkKSEDyZeD8TYBhiwiea9PvCzay1A9Vx1C2nugc4iAmhwLGGv4h3GnABeCXHTwWEto9wEe1MWB49jLzy3nuoM81tqE2XnLvUWv',
    );
    expect(ma).not.toBe(undefined);
    expect(ma!.uuidMembers.join(',')).toBe(members.join(','));
    expect(ma!.threshold).toBe(4);

    members = ['XIN3BMNy9pQyj5XWDJtTbaBVE2zQ66zBo2weyc43iL286asdqwApWswAzQC5qba26fh3fzHK9iMoxyx1q3Lgj45KJftzGD9q'];
    address = buildMixAddress({ version: 2, uuidMembers: [], threshold: 1, xinMembers: members });
    expect('MIXPYWwhjxKsbFRzAP2Dcb2mMjj7sQQo4MpCSv3NYaYCdQ2kEcbcimpPT81gaxtuNhunLWPx7Sv7fawjZ8DhRmEj8E2hrQM4Z6e').toBe(address);
    ma = parseMixAddress('MIXPYWwhjxKsbFRzAP2Dcb2mMjj7sQQo4MpCSv3NYaYCdQ2kEcbcimpPT81gaxtuNhunLWPx7Sv7fawjZ8DhRmEj8E2hrQM4Z6e');
    expect(ma).not.toBe(undefined);
    expect(ma!.xinMembers.join(',')).toBe(members.join(','));
    expect(ma!.threshold).toBe(1);

    members = [
      'XINGNzunRUMmKGqDhnf1MT8tR7ek6ozg2V6dXFHCCg3tndnSRcAdzET8Fw4ktcQKshzteDmyV2RE8aFiKPz8ewrvsj3s7fvC',
      'XINMd9kCbxEoEetZuDM8gGJS11X3TVrRLwzhnqgMr65qjJBkCncNqSAngESpC7Hddnsw1D9Jo2QJakbFPr8WyrM6VkskGkB8',
      'XINLM7VuMYSjvKiEQPyLpaG7NDLDPngWWFBZpVJjhGamMsgPbmeSsGs3fQzNoqSr6syBTyLM3i69T7iSN8Tru7aQadiKLkSV',
    ];
    address = buildMixAddress({ version: 2, uuidMembers: [], threshold: 2, xinMembers: members });
    expect(
      'MIXBCirWksVv9nuphqbtNRZZvwKsXHHMUnB5hVrVY1P7f4eBdLpDoLwiQoHYPvXia2wFepnX6hJwTjHybzBiroWVEMaFHeRFfLpcU244tzRM8smak9iRAD4PJRHN1MLHRWFtErottp9t7piaRVZBzsQXpSsaSgagj93voQdUuXhuQGZNj3Fme5YYMHfJBWjoRFHis4mnhBgxkyEGRUHAVYnfej2FhrypJmMDu74irRTdj2xjQYr6ovBJSUBYDBcvAyLPE3cEKc4JsPz7b9',
    ).toBe(address);
    ma = parseMixAddress(
      'MIXBCirWksVv9nuphqbtNRZZvwKsXHHMUnB5hVrVY1P7f4eBdLpDoLwiQoHYPvXia2wFepnX6hJwTjHybzBiroWVEMaFHeRFfLpcU244tzRM8smak9iRAD4PJRHN1MLHRWFtErottp9t7piaRVZBzsQXpSsaSgagj93voQdUuXhuQGZNj3Fme5YYMHfJBWjoRFHis4mnhBgxkyEGRUHAVYnfej2FhrypJmMDu74irRTdj2xjQYr6ovBJSUBYDBcvAyLPE3cEKc4JsPz7b9',
    );
    expect(ma).not.toBe(undefined);
    expect(ma!.xinMembers.join(',')).toBe(members.join(','));
    expect(ma!.threshold).toBe(2);
  });

  test.each([-1, 0, 1.5, NaN, Infinity, 3])('rejects an invalid UUID MIX address threshold: %s', threshold => {
    const members = ['67a87828-18f5-46a1-b6cc-c72a97a77c43', '965e5c6e-434c-3fa9-b780-c50f43cd955c'];

    expect(() => buildMixAddress({ version: 2, uuidMembers: members, xinMembers: [], threshold })).toThrow('invalid threshold');
  });

  test('supports 64-of-1 mainnet storage MIX addresses matching Go SDK and rejects invalid mainnet thresholds', () => {
    const storageRecipient = getRecipientForStorage(Buffer.alloc(1));
    expect('mixAddress' in storageRecipient).toBe(true);
    if (!('mixAddress' in storageRecipient)) return;
    const storageMixAddress = buildMixAddress(storageRecipient.mixAddress);
    expect(storageMixAddress).toBe('MIXSK6TsZiYZ8uUxjggvf5CmfYmny8qf831CrXaGEZ2KwkwWguJn1Y21Nh1Rw1sN5GFnFW1R2Qc3p6KtAbqpEGXq4MMSTZET3YP');

    const parsedStorage = parseMixAddress(storageMixAddress);
    expect(parsedStorage).toEqual(storageRecipient.mixAddress);

    // A one-member MIX address with threshold 64 must name the storage recipient.
    const nonStorage = 'MIXSK624cFT3CXbbjYxU17CeYWCwj6CZgkp2VsfiRsDMXw4MzpfYKPKKYwLmfDby2z85MLAbSWZbAB1dfPetCxUf7vwwJnToaG8';
    expect(parseMixAddress(nonStorage)).toBeUndefined();
    expect(() => buildMixinOneSafePaymentUri({ mixAddress: nonStorage })).toThrow('fail to get payment destination address');
    const other = getMainnetAddressFromSeed(Buffer.alloc(64, 2));
    expect(() => buildMixAddress({ version: 2, uuidMembers: [], xinMembers: [other], threshold: 64 })).toThrow('invalid threshold');
    expect(() => buildMixinOneSafePaymentUri({ xinMembers: [other], threshold: 2 })).toThrow('invalid threshold');

    const zeroThresholdMix = getMixAddressStringFromBuffer(Buffer.concat([Buffer.from([2, 0, 1]), Buffer.alloc(16)]));
    expect(parseMixAddress(zeroThresholdMix)).toBeUndefined();

    const xinMember = getMainnetAddressFromSeed(Buffer.alloc(64).fill(1));
    for (const threshold of [-1, 0, 1.5, 2, 63, NaN, Infinity, 65, 256]) {
      expect(() => buildMixAddress({ version: 2, uuidMembers: [], xinMembers: [xinMember], threshold })).toThrow('invalid threshold');
    }
    const over64UUIDs = Array.from({ length: 65 }, () => '67a87828-18f5-46a1-b6cc-c72a97a77c43');
    const over64Xins = Array.from({ length: 65 }, () => xinMember);
    expect(() => buildMixAddress({ version: 2, uuidMembers: over64UUIDs, xinMembers: [], threshold: 1 })).toThrow('invalid members length');
    expect(() => buildMixAddress({ version: 2, uuidMembers: [], xinMembers: over64Xins, threshold: 1 })).toThrow('invalid members length');
  });

  test('only allows XIN payments to the storage recipient', () => {
    const storage = getRecipientForStorage(Buffer.alloc(512));
    if (!('mixAddress' in storage)) throw new Error('expected storage address');
    const { xinMembers, threshold } = storage.mixAddress;
    const mixAddress = buildMixAddress(storage.mixAddress);
    for (const destination of [{ mixAddress }, { xinMembers, threshold }]) {
      expect(() => buildMixinOneSafePaymentUri(destination)).toThrow('storage requires XIN');
      expect(() => buildMixinOneSafePaymentUri({ ...destination, asset: 'c6d0c728-2624-429b-8e0d-d9d19b6592fa' })).toThrow('storage requires XIN');
      expect(() => buildMixinOneSafePaymentUri({ ...destination, asset: XINAssetID, inscription: 'ab'.repeat(32) })).toThrow('storage requires XIN');
      const uri = buildMixinOneSafePaymentUri({ ...destination, asset: XINAssetID });
      expect(new URL(uri).pathname).toBe(`/pay/${mixAddress}`);
    }
  });

  test('rejects fractional thresholds in payment URIs', () => {
    const params = {
      asset: 'c6d0c728-2624-429b-8e0d-d9d19b6592fa',
      amount: '1',
      uuidMembers: ['67a87828-18f5-46a1-b6cc-c72a97a77c43', '965e5c6e-434c-3fa9-b780-c50f43cd955c'],
    };

    expect(() => buildMixinOneSafePaymentUri({ ...params, threshold: 1.5 })).toThrow('invalid threshold');
    const uri = buildMixinOneSafePaymentUri({ ...params, threshold: 2 });
    const address = new URL(uri).pathname.split('/').pop()!;
    expect(parseMixAddress(address)?.threshold).toBe(2);
  });

  test('builds an inscription payment URI for NFT collectibles', () => {
    const inscriptionHash = '7ecf9fc49ff4d2e36424b8e53e67aed8cc4e9d08d7cbdca7d8bdb153ed2fcdde';
    const trace = '772e6bef-3bff-4fcc-987d-29bafca74d63';
    const uuid = '06bb6333-26d1-48a4-b775-89e0e4b609ea';

    const uri = buildMixinOneSafePaymentUri({
      uuid,
      inscription: inscriptionHash,
      trace,
    });
    const url = new URL(uri);
    expect(`${url.origin}${url.pathname}`).toBe(`https://mixin.one/pay/${uuid}`);
    expect(url.searchParams.get('inscription')).toBe(inscriptionHash);
    expect(url.searchParams.get('trace')).toBe(trace);
    expect(url.searchParams.get('asset')).toBeNull();
    expect(url.searchParams.get('amount')).toBeNull();

    // without inscription, the param should be absent as before
    const plainUri = buildMixinOneSafePaymentUri({
      uuid,
      asset: 'c6d0c728-2624-429b-8e0d-d9d19b6592fa',
      amount: '1',
      trace,
    });
    expect(new URL(plainUri).searchParams.get('inscription')).toBeNull();
  });

  test('builds an inscription_collection payment URI to pick a collectible from a collection', () => {
    const collectionHash = '4a5f79c76872524c6a4a81b174338584e790f09fb059c39cf2a894de1b3c31c6';
    const trace = '3552d116-b29d-4d72-9b24-3ca3b2e0f9c2';
    const uuid = '06bb6333-26d1-48a4-b775-89e0e4b609ea';

    const uri = buildMixinOneSafePaymentUri({
      uuid,
      inscriptionCollection: collectionHash,
      memo: 'pick one from the collection',
      trace,
    });
    const url = new URL(uri);
    expect(`${url.origin}${url.pathname}`).toBe(`https://mixin.one/pay/${uuid}`);
    expect(url.searchParams.get('inscription_collection')).toBe(collectionHash);
    expect(url.searchParams.get('inscription')).toBeNull();
    expect(url.searchParams.get('trace')).toBe(trace);
    expect(url.searchParams.get('memo')).toBe('pick one from the collection');
  });

  test('tests for invoice', () => {
    const BTC = 'c6d0c728-2624-429b-8e0d-d9d19b6592fa';
    const ETH = '43d61dcd-e413-450d-80b8-101d5e903357';

    const recipient =
      'MIX4fwusRK88p5GexHWddUQuYJbKMJTAuBvhudgahRXKndvaM8FdPHS2Hgeo7DQxNVoSkKSEDyZeD8TYBhiwiea9PvCzay1A9Vx1C2nugc4iAmhwLGGv4h3GnABeCXHTwWEto9wEe1MWB49jLzy3nuoM81tqE2XnLvUWv';
    let mi = newMixinInvoice(recipient);
    expect(mi).not.toBeUndefined();

    const trace1 = '772e6bef-3bff-4fcc-987d-29bafca74d63';
    const amt1 = '0.12345678';
    const ref1 = '7ecf9fc49ff4d2e36424b8e53e67aed8cc4e9d08d7cbdca7d8bdb153ed2fcdde';
    attachInvoiceEntry(mi as MixinInvoice, {
      trace_id: trace1,
      asset_id: BTC,
      amount: amt1,
      extra: Buffer.from('extra one'),
      index_references: [],
      hash_references: [ref1],
    });

    const trace2 = '3552d116-b29d-4d72-9b24-3ca3b2e0f9c2';
    const amt2 = '0.23345678';
    const ref2 = '4a5f79c76872524c6a4a81b174338584e790f09fb059c39cf2a894de1b3c31c6';
    attachInvoiceEntry(mi as MixinInvoice, {
      trace_id: trace2,
      asset_id: ETH,
      amount: amt2,
      extra: Buffer.from('extra two'),
      index_references: [0],
      hash_references: [ref2],
    });

    const str = getInvoiceString(mi as MixinInvoice);
    expect(str).toEqual(
      'MINAABzAgQHZ6h4KBj1RqG2zMcql6d8Q8lKyI9GcTl2tgoJBk8YEejG0McoJiRCm44N2dGbZZL6Z6h4KBj1RqG2zMcql6d8Q8lKyI9GcTl2tgoJBk8YEejG0McoJiRCm44N2dGbZZL6Z6h4KBj1RqG2zMcql6d8QwJ3LmvvO_9PzJh9Kbr8p01jxtDHKCYkQpuODdnRm2WS-gowLjEyMzQ1Njc4AAlleHRyYSBvbmUBAH7Pn8Sf9NLjZCS45T5nrtjMTp0I18vcp9i9sVPtL83eNVLRFrKdTXKbJDyjsuD5wkPWHc3kE0UNgLgQHV6QM1cKMC4yMzM0NTY3OAAJZXh0cmEgdHdvAgEAAEpfecdoclJMakqBsXQzhYTnkPCfsFnDnPKolN4bPDHGTTpvYA',
    );

    mi = parseMixinInvoice(str);
    expect(mi).not.toBeUndefined();
    mi = mi as MixinInvoice;
    expect(mi.version).toEqual(MixinInvoiceVersion);
    expect(buildMixAddress(mi.recipient)).toEqual(recipient);
    expect(mi.entries).toHaveLength(2);

    const e1 = mi.entries[0];
    expect(e1.trace_id).toEqual(trace1);
    expect(e1.asset_id).toEqual(BTC);
    expect(e1.amount).toEqual(amt1);
    expect(e1.extra).toEqual(Buffer.from('extra one'));
    expect(e1.index_references).toHaveLength(0);
    expect(e1.hash_references).toHaveLength(1);
    expect(e1.hash_references[0]).toEqual(ref1);

    const e2 = mi.entries[1];
    expect(e2.trace_id).toEqual(trace2);
    expect(e2.asset_id).toEqual(ETH);
    expect(e2.amount).toEqual(amt2);
    expect(e2.extra).toEqual(Buffer.from('extra two'));
    expect(e2.index_references).toHaveLength(1);
    expect(e2.index_references[0]).toEqual(0);
    expect(e2.hash_references).toHaveLength(1);
    expect(e2.hash_references[0]).toEqual(ref2);
  });

  // Ported from mixin/common/address_test.go (TestVanishAddress, TestAddressDerivationAndSerialization)
  // and mixin/common/coverage_test.go (TestAddressAndMintParsingEdges)
  test('tests for mainnet address', () => {
    // Vanish zero seed produces identity spend key and must fail.
    expect(() => getMainnetAddressFromSeed(Buffer.alloc(64, 0))).toThrow();

    const sa = 'XINSwYaJPnKiwBWqXm4i3e3My9GKguReMRyB1sRSexeHcQ7V66RWsicAiR2dokcQ5kiJsfY5QbEjTcqRQRCxkEyENBaz4AeB';
    const addr = getMainnetAddressFromSeed(Buffer.alloc(64, 1));
    expect(addr).toEqual(sa);
    const pub1 = getPublicFromMainnetAddress(addr);
    expect(pub1?.byteLength).toBe(64);
    expect(getMainnetAddressFromPublic(pub1!)).toBe(sa);

    // Deterministic derivation vector: seed = [1, 2, ..., 64]
    const seed = Buffer.from(Array.from({ length: 64 }, (_, i) => i + 1));
    const expectedAddr = 'XIN8AJMgQUD11jZYN9ggbQDqkmozrha3zPEZxEkKxVFBufZpEVMtrR6PjtmgtNAH6jrg8dTUQFb9waqqw9euU7Ea8AC6DEu8';
    const hash1 = newHash(seed);
    const hash2 = newHash(hash1);
    const privSpend = newKeyFromSeed(seed);
    const privView = newKeyFromSeed(Buffer.concat([hash1, hash2]));
    const pubSpend = publicFromPrivate(privSpend);
    const pubView = publicFromPrivate(privView);

    expect(getMainnetAddressFromSeed(seed)).toBe(expectedAddr);
    expect(privSpend.toString('hex')).toBe('c91e0907d114fd83c1edc396490bb2dafa43c19815b0354e70dc80c317c3cb0a');
    expect(privView.toString('hex')).toBe('8665767180c62fa337b2ff051e0387af66f6feb46acacb82884b062f1fd5ed0b');
    expect(pubSpend.toString('hex')).toBe('36bb0e309e7e9a82f1527df2c6b0e48181589097fe90c1282c558207ea27ce66');
    expect(pubView.toString('hex')).toBe('af8f69545b784e71de5e0a0261cb107aea99e9d7fe0df35537899cd9f05ea644');
    expect(newHash(Buffer.concat([pubSpend, pubView])).toString('hex')).toBe('013ada6acca01c3ba1fce30afa922a029bb224d4ab158127428b9e85c7175c32');

    const decodedPub = getPublicFromMainnetAddress(expectedAddr);
    expect(decodedPub).toEqual(Buffer.concat([pubSpend, pubView]));
    expect(getMainnetAddressFromPublic(decodedPub!)).toBe(expectedAddr);

    // Invalid checksum, prefix, format, and empty input
    expect(getPublicFromMainnetAddress(`${expectedAddr.slice(0, 95)}7`)).toBeUndefined();
    expect(getPublicFromMainnetAddress('')).toBeUndefined();
    expect(getPublicFromMainnetAddress('ABC')).toBeUndefined();
    expect(getPublicFromMainnetAddress('XIN1')).toBeUndefined();

    // Valid checksum but invalid Ed25519 prime-order spend/view public keys (all-zero torsion point & identity point)
    const badSpend = getMainnetAddressFromPublic(Buffer.concat([Buffer.alloc(32, 0), pubView]));
    const badView = getMainnetAddressFromPublic(Buffer.concat([pubSpend, Buffer.alloc(32, 0)]));
    const identityKey = Buffer.alloc(32, 0);
    identityKey[0] = 1;
    const identitySpend = getMainnetAddressFromPublic(Buffer.concat([identityKey, pubView]));
    expect(getPublicFromMainnetAddress(badSpend)).toBeUndefined();
    expect(getPublicFromMainnetAddress(badView)).toBeUndefined();
    expect(getPublicFromMainnetAddress(identitySpend)).toBeUndefined();
  });

  test.each([0, 32])('rejects a MIX address with an invalid XIN public key at offset %i in a later member', offset => {
    const valid = getPublicFromMainnetAddress(getMainnetAddressFromSeed(Buffer.alloc(64, 2)))!;
    const invalid = Buffer.from(valid);
    invalid.fill(0, offset, offset + 32);
    const payload = Buffer.concat([Buffer.from([MixAddressVersion, 1, 2]), valid, invalid]);
    const mixAddress = getMixAddressStringFromBuffer(payload);
    expect(parseMixAddressBuffer(payload)).toBeUndefined();
    expect(parseMixAddress(mixAddress)).toBeUndefined();
    expect(() => buildMixinOneSafePaymentUri({ mixAddress })).toThrow('fail to get payment destination address');
  });

  // Ported from bot-api-go-client/core_regression_test.go (TestMixAddressRejectsMalformedPayloads)
  test('rejects malformed MIX address buffers and strings', () => {
    expect(parseMixAddressBuffer(Buffer.alloc(0))).toBeUndefined();
    expect(parseMixAddressBuffer(Buffer.concat([Buffer.from([MixAddressVersion, 1, 1]), Buffer.alloc(16, 1)]))).toBeUndefined();
    expect(parseMixAddressBuffer(Buffer.concat([Buffer.from([MixAddressVersion, 0, 1]), Buffer.alloc(16)]))).toBeUndefined();
    expect(parseMixAddressBuffer(Buffer.concat([Buffer.from([MixAddressVersion, 65, 1]), Buffer.alloc(64)]))).toBeUndefined();
    expect(parseMixAddressBuffer(Buffer.concat([Buffer.from([MixAddressVersion + 1, 1, 1]), Buffer.alloc(16)]))).toBeUndefined();
    expect(parseMixAddressBuffer(Buffer.from([MixAddressVersion, 1, 0]))).toBeUndefined();
    expect(parseMixAddressBuffer(Buffer.concat([Buffer.from([MixAddressVersion, 1, 65]), Buffer.alloc(65 * 16)]))).toBeUndefined();
    expect(parseMixAddressBuffer(Buffer.concat([Buffer.from([MixAddressVersion, 1, 2]), Buffer.alloc(16)]))).toBeUndefined();
    expect(parseMixAddressBuffer(Buffer.concat([Buffer.from([MixAddressVersion, 2, 1]), Buffer.alloc(16)]))).toBeUndefined();
    expect(parseMixAddressBuffer(Buffer.concat([Buffer.from([MixAddressVersion, 64, 1]), Buffer.alloc(16)]))).toBeUndefined();
    expect(parseMixAddressBuffer(Buffer.concat([Buffer.from([MixAddressVersion, 2, 1]), Buffer.alloc(64)]))).toBeUndefined();
    expect(parseMixAddress('invalid')).toBeUndefined();
    expect(() =>
      buildMixAddress({
        version: 2,
        uuidMembers: ['67a87828-18f5-46a1-b6cc-c72a97a77c43'],
        xinMembers: [getMainnetAddressFromSeed(Buffer.alloc(64, 1))],
        threshold: 1,
      }),
    ).toThrow('cannot contain both uuidMembers and xinMembers');
  });

  // Ported from bot-api-go-client/utils_test.go (TestGroupConversationId)
  test('matches Go SDK GroupConversationId vector', () => {
    const ownerID = 'c8cb0ac7-d456-4341-be66-0b143aa09922';
    const participants = [
      'f937ca18-d1ff-46f5-99e8-e23fbd6fd5f2',
      '0e0a20c8-31b8-4093-81b8-9cebd9bc8afc',
      '8391e472-cdbe-4704-be1f-7d184635b885',
      '831fdb67-13ed-4dc5-ac64-dda89aeda2bb',
      'f7ff9dde-18c2-4375-8097-b364068b120e',
      '088c1e3e-1f07-4065-85b5-6b49b4370d32',
    ];
    const randomID = '01d21e2c-76f5-4940-8ea0-9b7f21728674';
    expect(groupConversationID(ownerID, 'Mixin Rocks', participants, randomID)).toBe('5dac944e-2037-31b4-bbd9-e5fd3ffe571e');
  });

  test('accepts max-size 64-member mainnet MIX address and rejects oversized addresses before base58 decode', () => {
    const xinMember = getMainnetAddressFromSeed(Buffer.alloc(64).fill(1));
    const maxMembers = Array.from({ length: 64 }, () => xinMember);
    const maxMixAddress = buildMixAddress({ version: 2, uuidMembers: [], xinMembers: maxMembers, threshold: 64 });
    const parsed = parseMixAddress(maxMixAddress);
    expect(parsed).not.toBeUndefined();
    expect(parsed!.xinMembers).toHaveLength(64);
    expect(parsed!.threshold).toBe(64);

    const oversizedXin = `XIN${'z'.repeat(100000)}`;
    const oversizedMix = `MIX${'z'.repeat(100000)}`;
    const start = performance.now();
    expect(getPublicFromMainnetAddress(oversizedXin)).toBeUndefined();
    expect(parseMixAddress(oversizedMix)).toBeUndefined();
    expect(() => buildMixinOneSafePaymentUri({ mainnetAddress: oversizedXin })).toThrow('fail to get payment destination address');
    expect(() => buildMixinOneSafePaymentUri({ mixAddress: oversizedMix })).toThrow('fail to get payment destination address');
    expect(() => buildSafeTransactionRecipient([oversizedXin], 1, '1')).toThrow('empty members to build safe transaction recipient');
    expect(performance.now() - start).toBeLessThan(100);
  });
});
