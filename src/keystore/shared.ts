export const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;

const KEM = 'X25519MLKEM768';
const MASTER_KEM = 'X25519MLKEM1024';

interface KeystorePublicKey {
  v: 1;
  kem: 'X25519MLKEM768' | 'X25519MLKEM1024';
  x25519: string;
  mlkem: string;
}

interface KeystoreSealedRecord {
  v: 1;
  kem: 'X25519MLKEM768' | 'X25519MLKEM1024';
  epk: string;
  ct: string;
  iv: string;
  tag: string;
  data: string;
}

export function validPublicKey(value: unknown): value is KeystorePublicKey {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<KeystorePublicKey>;
  return (
    candidate.v === 1 &&
    (candidate.kem === KEM || candidate.kem === MASTER_KEM) &&
    typeof candidate.x25519 === 'string' &&
    typeof candidate.mlkem === 'string'
  );
}

export function validRecord(value: unknown): value is KeystoreSealedRecord {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<KeystoreSealedRecord>;
  return (
    candidate.v === 1 &&
    (candidate.kem === KEM || candidate.kem === MASTER_KEM) &&
    typeof candidate.epk === 'string' &&
    typeof candidate.ct === 'string' &&
    typeof candidate.iv === 'string' &&
    typeof candidate.tag === 'string' &&
    typeof candidate.data === 'string'
  );
}
