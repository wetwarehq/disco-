import { x25519 } from '@noble/curves/ed25519';
import { ml_kem1024, ml_kem768 } from '@noble/post-quantum/ml-kem';

type Kem = 'X25519MLKEM768' | 'X25519MLKEM1024';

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

const KEMS = {
  X25519MLKEM768: { kem: ml_kem768, publicKeyBytes: 1184, info: 'disco-keystore/v1' },
  X25519MLKEM1024: { kem: ml_kem1024, publicKeyBytes: 1568, info: 'disco-master/v1' },
} as const;

const X25519_SPKI_PREFIX = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00]);

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** SPKI puts the raw key last, after a fixed-size header. */
function rawKey(spki: string, size: number): Uint8Array {
  const der = fromBase64(spki);
  if (der.length <= size) throw new Error('invalid public key');
  return der.slice(-size);
}

/** Browser counterpart of `seal` in src/keystore/seal.ts; the record opens with the same private key. */
export async function seal(publicKey: PublicKeyJson, name: string, plaintext: string): Promise<SealedRecord> {
  const suite = KEMS[publicKey.kem];
  if (publicKey.v !== 1 || !suite) throw new Error('unsupported public key');
  const encoder = new TextEncoder();
  const ephemeral = x25519.utils.randomPrivateKey();
  const epk = x25519.getPublicKey(ephemeral);
  const ss1 = x25519.getSharedSecret(ephemeral, rawKey(publicKey.x25519, 32));
  const { cipherText, sharedSecret: ss2 } = suite.kem.encapsulate(rawKey(publicKey.mlkem, suite.publicKeyBytes));

  const info = await crypto.subtle.digest('SHA-256', concat(encoder.encode(suite.info), epk, cipherText));
  const material = await crypto.subtle.importKey('raw', concat(ss2, ss1), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(name) }, key, encoder.encode(plaintext)),
  );
  return {
    v: 1,
    kem: publicKey.kem,
    epk: toBase64(concat(X25519_SPKI_PREFIX, epk)),
    ct: toBase64(cipherText),
    iv: toBase64(iv),
    tag: toBase64(sealed.slice(-16)),
    data: toBase64(sealed.slice(0, -16)),
  };
}
