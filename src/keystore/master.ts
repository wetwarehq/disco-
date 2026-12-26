import { createHash } from 'node:crypto';
import { MASTER_KEM, type PublicKeyJson, type SealedRecord } from './seal.js';
import { SECRET_NAME } from './store.js';

const BEGIN = '-----BEGIN DISCO SEALED v1-----';
const END = '-----END DISCO SEALED v1-----';

export function fingerprint(pub: PublicKeyJson): string {
  return createHash('sha256')
    .update(JSON.stringify({ v: pub.v, kem: pub.kem, x25519: pub.x25519, mlkem: pub.mlkem }))
    .digest('hex')
    .slice(0, 32);
}

export function armor(name: string, record: SealedRecord, pub: PublicKeyJson): string {
  if (!SECRET_NAME.test(name)) throw new Error(`invalid secret name "${name}"`);
  if (record.v !== 1 || record.kem !== MASTER_KEM || pub.v !== 1 || pub.kem !== MASTER_KEM) {
    throw new Error('unsupported master key record');
  }
  const encoded = Buffer.from(JSON.stringify(record), 'utf8').toString('base64');
  const wrapped = encoded.match(/.{1,64}/g)?.join('\n') ?? '';
  return `${BEGIN}\nname: ${name}\nkem: ${MASTER_KEM}\nfpr: ${fingerprint(pub)}\n\n${wrapped}\n${END}`;
}

export function dearmor(text: string): { name: string; fpr: string; record: SealedRecord } {
  if ((text.match(/-----BEGIN DISCO SEALED v1-----/g) ?? []).length > 1) {
    throw new Error('multiple armored records');
  }
  const match =
    /-----BEGIN DISCO SEALED v1-----\r?\nname:\s*([^\r\n]+)\r?\nkem:\s*([^\r\n]+)\r?\nfpr:\s*([^\r\n]+)\r?\n\r?\n([\s\S]*?)\r?\n-----END DISCO SEALED v1-----/.exec(
      text,
    );
  if (!match) throw new Error('invalid armored record');
  const name = match[1]!.trim();
  const kem = match[2]!.trim();
  const fpr = match[3]!.trim();
  const encoded = match[4]!.replace(/\s/g, '');
  if (!SECRET_NAME.test(name)) throw new Error('invalid secret name');
  if (kem !== MASTER_KEM) throw new Error('unsupported armored KEM');
  if (!/^[0-9a-f]{32}$/.test(fpr)) throw new Error('invalid armored fingerprint');

  const bytes = Buffer.from(encoded, 'base64');
  if (!encoded || bytes.toString('base64') !== encoded) throw new Error('invalid armored record encoding');
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('invalid armored record JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid armored record JSON');
  const candidate = parsed as Partial<SealedRecord>;
  if (
    candidate.v !== 1 ||
    candidate.kem !== MASTER_KEM ||
    candidate.kem !== kem ||
    typeof candidate.epk !== 'string' ||
    typeof candidate.ct !== 'string' ||
    typeof candidate.iv !== 'string' ||
    typeof candidate.tag !== 'string' ||
    typeof candidate.data !== 'string'
  ) {
    throw new Error('invalid armored record');
  }
  return { name, fpr, record: candidate as SealedRecord };
}

export function masterKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.MASTER_KEY_FILE || '/etc/credstore/disco.master.key';
}
