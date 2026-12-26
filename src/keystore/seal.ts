import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  decapsulate,
  diffieHellman,
  encapsulate,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';

export const KEM = 'X25519MLKEM768' as const;
export const MASTER_KEM = 'X25519MLKEM1024' as const;
export type Kem = typeof KEM | typeof MASTER_KEM;
const VERSION = 1 as const;

export interface PublicKeyJson {
  v: 1;
  kem: Kem;
  x25519: string;
  mlkem: string;
}

export interface SealedRecord {
  v: 1;
  kem: Kem;
  epk: string;
  ct: string;
  iv: string;
  tag: string;
  data: string;
}

interface PrivateKeyJson {
  v: 1;
  kem: Kem;
  x25519: string;
  mlkem: string;
}

function isKem(value: unknown): value is Kem {
  return value === KEM || value === MASTER_KEM;
}

function mlkemAlgorithm(kem: Kem): 'ml-kem-768' | 'ml-kem-1024' {
  return kem === KEM ? 'ml-kem-768' : 'ml-kem-1024';
}

function ciphertextLength(kem: Kem): number {
  return kem === KEM ? 1088 : 1568;
}

function exportKey(key: KeyObject, type: 'spki' | 'pkcs8'): string {
  return (key.export({ format: 'der', type }) as Buffer).toString('base64');
}

function decodeBase64(value: string, label: string): Buffer {
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) throw new Error(`invalid ${label} encoding`);
  return decoded;
}

function deriveKey(kem: Kem, ss2: Buffer, ss1: Buffer, ephemeralRaw: Buffer, ciphertext: Buffer): Buffer {
  const info = createHash('sha256')
    .update(
      Buffer.concat([
        Buffer.from(kem === KEM ? 'disco-keystore/v1' : 'disco-master/v1', 'utf8'),
        ephemeralRaw,
        ciphertext,
      ]),
    )
    .digest();
  return Buffer.from(hkdfSync('sha256', Buffer.concat([ss2, ss1]), Buffer.alloc(0), info, 32));
}

function parseJson(value: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`invalid ${label} JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`invalid ${label} JSON`);
  return parsed as Record<string, unknown>;
}

function parsePublicKey(value: PublicKeyJson): { kem: Kem; x25519: KeyObject; mlkem: KeyObject } {
  if (value.v !== VERSION || !isKem(value.kem)) throw new Error('unsupported keystore public key');
  if (typeof value.x25519 !== 'string' || typeof value.mlkem !== 'string') {
    throw new Error('invalid keystore public key');
  }
  const x25519 = createPublicKey({
    key: decodeBase64(value.x25519, 'X25519 public key'),
    format: 'der',
    type: 'spki',
  });
  const mlkem = createPublicKey({
    key: decodeBase64(value.mlkem, 'ML-KEM public key'),
    format: 'der',
    type: 'spki',
  });
  if (x25519.asymmetricKeyType !== 'x25519' || mlkem.asymmetricKeyType !== mlkemAlgorithm(value.kem)) {
    throw new Error('invalid keystore public key algorithms');
  }
  return { kem: value.kem, x25519, mlkem };
}

function parsePrivateKey(value: string): { kem: Kem; x25519: KeyObject; mlkem: KeyObject } {
  const parsed = parseJson(value, 'keystore private key');
  if (parsed.v !== VERSION || !isKem(parsed.kem)) throw new Error('unsupported keystore private key');
  if (typeof parsed.x25519 !== 'string' || typeof parsed.mlkem !== 'string') {
    throw new Error('invalid keystore private key');
  }
  const x25519 = createPrivateKey({
    key: decodeBase64(parsed.x25519, 'X25519 private key'),
    format: 'der',
    type: 'pkcs8',
  });
  const mlkem = createPrivateKey({
    key: decodeBase64(parsed.mlkem, 'ML-KEM private key'),
    format: 'der',
    type: 'pkcs8',
  });
  if (x25519.asymmetricKeyType !== 'x25519' || mlkem.asymmetricKeyType !== mlkemAlgorithm(parsed.kem)) {
    throw new Error('invalid keystore private key algorithms');
  }
  return { kem: parsed.kem, x25519, mlkem };
}

export function generateKeys(kem: Kem = KEM): { publicKey: PublicKeyJson; privateKey: string } {
  const x25519 = generateKeyPairSync('x25519');
  const mlkem = generateKeyPairSync(mlkemAlgorithm(kem));
  const publicKey: PublicKeyJson = {
    v: VERSION,
    kem,
    x25519: exportKey(x25519.publicKey, 'spki'),
    mlkem: exportKey(mlkem.publicKey, 'spki'),
  };
  const privateKey: PrivateKeyJson = {
    v: VERSION,
    kem,
    x25519: exportKey(x25519.privateKey, 'pkcs8'),
    mlkem: exportKey(mlkem.privateKey, 'pkcs8'),
  };
  return { publicKey, privateKey: JSON.stringify(privateKey) };
}

export function publicFromPrivate(privateKey: string): PublicKeyJson {
  const { kem, x25519, mlkem } = parsePrivateKey(privateKey);
  return {
    v: VERSION,
    kem,
    x25519: exportKey(createPublicKey(x25519), 'spki'),
    mlkem: exportKey(createPublicKey(mlkem), 'spki'),
  };
}

export function seal(publicKey: PublicKeyJson, name: string, plaintext: string): SealedRecord {
  const recipient = parsePublicKey(publicKey);
  const ephemeral = generateKeyPairSync('x25519');
  const epk = Buffer.from(ephemeral.publicKey.export({ format: 'der', type: 'spki' }) as Buffer);
  const ephemeralRaw = epk.subarray(epk.length - 32);
  if (ephemeralRaw.length !== 32) throw new Error('invalid ephemeral X25519 public key');

  const ss1 = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient.x25519 });
  const { sharedKey: ss2, ciphertext } = encapsulate(recipient.mlkem);
  const key = deriveKey(recipient.kem, ss2, ss1, ephemeralRaw, ciphertext);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(name, 'utf8'));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);

  return {
    v: VERSION,
    kem: recipient.kem,
    epk: epk.toString('base64'),
    ct: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

export function open(privateKey: string, name: string, record: SealedRecord): string {
  if (record.v !== VERSION || !isKem(record.kem)) throw new Error('unsupported sealed record');
  const { kem, x25519, mlkem } = parsePrivateKey(privateKey);
  if (record.kem !== kem) throw new Error('unsupported sealed record');
  for (const field of ['epk', 'ct', 'iv', 'tag', 'data'] as const) {
    if (typeof record[field] !== 'string') throw new Error('invalid sealed record');
  }
  const epk = decodeBase64(record.epk, 'ephemeral public key');
  const ciphertext = decodeBase64(record.ct, 'ML-KEM ciphertext');
  const iv = decodeBase64(record.iv, 'AES-GCM IV');
  const tag = decodeBase64(record.tag, 'AES-GCM tag');
  const data = decodeBase64(record.data, 'sealed data');
  if (ciphertext.length !== ciphertextLength(kem) || iv.length !== 12 || tag.length !== 16 || epk.length < 32) {
    throw new Error('invalid sealed record lengths');
  }
  const ephemeralPublicKey = createPublicKey({ key: epk, format: 'der', type: 'spki' });
  if (ephemeralPublicKey.asymmetricKeyType !== 'x25519') throw new Error('invalid ephemeral public key');
  const ephemeralRaw = epk.subarray(epk.length - 32);
  const ss1 = diffieHellman({ privateKey: x25519, publicKey: ephemeralPublicKey });
  const ss2 = decapsulate(mlkem, ciphertext);
  const key = deriveKey(kem, ss2, ss1, ephemeralRaw, ciphertext);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(name, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
