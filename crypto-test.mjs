import * as b from 'mzazibaileys';
const U = b.Utils || b;
const { Curve, hkdf, aesEncryptGCM, aesEncryptCTR, aesDecryptCTR, derivePairingCodeKey, bytesToCrockford } = U;
const crypto = await import('crypto');

const pairingCode = bytesToCrockford(crypto.randomBytes(5));
const creds = b.initAuthCreds();
const companion = creds.pairingEphemeralKeyPair;

// companion_hello (what the fork sends)
const salt = crypto.randomBytes(32);
const iv = crypto.randomBytes(16);
const key = await derivePairingCodeKey(creds.pairingCode || pairingCode, salt);
const wrapped = aesEncryptCTR(companion.public, key, iv);

// phone side: derives the same key from the typed code, decrypts the companion pub
const phoneKey = await derivePairingCodeKey(pairingCode, salt);
const phoneView = aesDecryptCTR(wrapped, phoneKey, iv);

console.log('code:', pairingCode);
console.log('companion pub recovered by phone:', Buffer.compare(Buffer.from(phoneView), Buffer.from(companion.public)) === 0);

// phone wraps its own ephemeral pub with the same key -> companion deciphers it
const primary = Curve.generateKeyPair();
const salt2 = crypto.randomBytes(32);
const iv2 = crypto.randomBytes(16);
const key2 = await derivePairingCodeKey(pairingCode, salt2);
const wrappedPrimary = aesEncryptCTR(primary.public, key2, iv2);
const companionKey2 = await derivePairingCodeKey(creds.pairingCode || pairingCode, salt2);
const primarySeen = aesDecryptCTR(wrappedPrimary, companionKey2, iv2);
console.log('primary pub recovered by companion:', Buffer.compare(Buffer.from(primarySeen), Buffer.from(primary.public)) === 0);

const sharedA = Curve.sharedKey(companion.private, primarySeen);
const sharedB = Curve.sharedKey(primary.private, companion.public);
console.log('shared secrets match:', Buffer.compare(Buffer.from(sharedA), Buffer.from(sharedB)) === 0);
