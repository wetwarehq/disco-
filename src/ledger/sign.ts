import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';

const SIGNATURE_PREFIX = Buffer.from('disco/recurse-ledger/1\0', 'utf8');

interface SignatureRecord {
  alg: 'ML-DSA-87';
  format: 'disco-ledger-sig/1';
  key: string;
  record_sha256: string;
  sig: string;
}

function decodePrivateKey(privateKeyPkcs8B64: string) {
  const der = Buffer.from(privateKeyPkcs8B64, 'base64');
  if (!privateKeyPkcs8B64 || der.toString('base64') !== privateKeyPkcs8B64) {
    throw new Error('invalid ML-DSA signing key');
  }
  const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  if (key.asymmetricKeyType !== 'ml-dsa-87') throw new Error('invalid ML-DSA signing key');
  return key;
}

function publicDer(privateKeyPkcs8B64: string): Buffer {
  return Buffer.from(
    createPublicKey(decodePrivateKey(privateKeyPkcs8B64)).export({ format: 'der', type: 'spki' }),
  );
}

function message(recordBytes: Uint8Array): Buffer {
  return Buffer.concat([SIGNATURE_PREFIX, Buffer.from(recordBytes)]);
}

function canonicalSignature(record: SignatureRecord): string {
  const sorted = Object.fromEntries(
    Object.entries(record).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

export function fingerprint(spkiDer: Uint8Array): string {
  return createHash('sha256').update(spkiDer).digest('hex');
}

export function signRecord(recordBytes: Uint8Array, privateKeyPkcs8B64: string): string {
  const key = decodePrivateKey(privateKeyPkcs8B64);
  const publicDerBytes = Buffer.from(createPublicKey(key).export({ format: 'der', type: 'spki' }));
  const record = Buffer.from(recordBytes);
  const signature: SignatureRecord = {
    alg: 'ML-DSA-87',
    format: 'disco-ledger-sig/1',
    key: fingerprint(publicDerBytes),
    record_sha256: createHash('sha256').update(record).digest('hex'),
    sig: cryptoSign(null, message(record), key).toString('base64'),
  };
  return canonicalSignature(signature);
}

export function verifySignature(recordBytes: Uint8Array, sigText: string, spkiPem: string): boolean {
  try {
    const parsed = JSON.parse(sigText) as Partial<SignatureRecord>;
    if (
      !parsed ||
      parsed.alg !== 'ML-DSA-87' ||
      parsed.format !== 'disco-ledger-sig/1' ||
      typeof parsed.key !== 'string' ||
      !/^[0-9a-f]{64}$/.test(parsed.key) ||
      typeof parsed.record_sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(parsed.record_sha256) ||
      typeof parsed.sig !== 'string'
    ) {
      return false;
    }
    const signature: SignatureRecord = {
      alg: parsed.alg,
      format: parsed.format,
      key: parsed.key,
      record_sha256: parsed.record_sha256,
      sig: parsed.sig,
    };
    if (canonicalSignature(signature) !== sigText) return false;
    const record = Buffer.from(recordBytes);
    if (createHash('sha256').update(record).digest('hex') !== signature.record_sha256) return false;
    const key = createPublicKey(spkiPem);
    if (key.asymmetricKeyType !== 'ml-dsa-87') return false;
    const der = Buffer.from(key.export({ format: 'der', type: 'spki' }));
    if (fingerprint(der) !== signature.key) return false;
    const encoded = Buffer.from(signature.sig, 'base64');
    if (!signature.sig || encoded.toString('base64') !== signature.sig) return false;
    return cryptoVerify(null, message(record), key, encoded);
  } catch {
    return false;
  }
}

export function publicKeyPem(privateKeyPkcs8B64: string): string {
  return createPublicKey(decodePrivateKey(privateKeyPkcs8B64))
    .export({ format: 'pem', type: 'spki' })
    .toString();
}

export function publicKeyDer(privateKeyPkcs8B64: string): Buffer {
  return publicDer(privateKeyPkcs8B64);
}
