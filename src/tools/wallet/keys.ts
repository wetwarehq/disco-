import {
  createECDH,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';

// --- Keccak-256 (Ethereum / EIP-55 / EIP-712 / EIP-1559) ---

const KECCAK_RC: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

const KECCAK_ROT = [
  0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14,
];

const KECCAK_PI = [
  0, 10, 20, 5, 15, 16, 1, 11, 21, 6, 7, 17, 2, 12, 22, 23, 8, 18, 3, 13, 14, 24, 9, 19, 4,
];

const MASK64 = 0xffffffffffffffffn;

function rotl64(x: bigint, n: number): bigint {
  if (n === 0) return x;
  return ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64;
}

function keccakF1600(state: BigUint64Array): void {
  const c = new BigUint64Array(5);
  const d = new BigUint64Array(5);
  const b = new BigUint64Array(25);
  for (let round = 0; round < 24; round += 1) {
    for (let x = 0; x < 5; x += 1) {
      c[x] = state[x]! ^ state[x + 5]! ^ state[x + 10]! ^ state[x + 15]! ^ state[x + 20]!;
    }
    for (let x = 0; x < 5; x += 1) {
      d[x] = c[(x + 4) % 5]! ^ rotl64(c[(x + 1) % 5]!, 1);
    }
    for (let i = 0; i < 25; i += 1) {
      state[i] = state[i]! ^ d[i % 5]!;
    }
    for (let i = 0; i < 25; i += 1) {
      b[KECCAK_PI[i]!] = rotl64(state[i]!, KECCAK_ROT[i]!);
    }
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x += 1) {
        state[y + x] = b[y + x]! ^ ((~b[y + ((x + 1) % 5)]! & MASK64) & b[y + ((x + 2) % 5)]!);
      }
    }
    state[0] = state[0]! ^ KECCAK_RC[round]!;
  }
}

export function keccak256(data: Uint8Array): Buffer {
  const rate = 136; // (1600 - 512) / 8
  const state = new BigUint64Array(25);
  const paddedLen = Math.ceil((data.length + 1) / rate) * rate;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x01; // Original Keccak padding (Ethereum), NOT NIST SHA-3 0x06
  padded[paddedLen - 1] = padded[paddedLen - 1]! | 0x80;

  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  for (let offset = 0; offset < paddedLen; offset += rate) {
    for (let i = 0; i < rate / 8; i += 1) {
      state[i] = state[i]! ^ view.getBigUint64(offset + i * 8, true);
    }
    keccakF1600(state);
  }

  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i += 1) {
    out.writeBigUInt64LE(state[i]!, i * 8);
  }
  return out;
}

// --- Base58 (Solana addresses & signatures) ---

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58Encode(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  let num = 0n;
  for (const byte of bytes) {
    num = (num << 8n) + BigInt(byte);
  }
  const chars: string[] = [];
  while (num > 0n) {
    const rem = Number(num % 58n);
    num /= 58n;
    chars.push(BASE58_ALPHABET[rem]!);
  }
  for (let i = 0; i < zeros; i += 1) chars.push('1');
  return chars.reverse().join('');
}

// --- secp256k1 helpers (EVM address derivation + EIP-55 + signing) ---

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = SECP256K1_N >> 1n;
const SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP256K1_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const SECP256K1_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

function mod(a: bigint, m: bigint): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modInv(a: bigint, m: bigint): bigint {
  let t = 0n;
  let newT = 1n;
  let r = m;
  let newR = mod(a, m);
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r > 1n) throw new Error('Value is not invertible');
  return mod(t, m);
}

type Point = [bigint, bigint] | null;

function pointAdd(p1: Point, p2: Point): Point {
  if (!p1) return p2;
  if (!p2) return p1;
  const [x1, y1] = p1;
  const [x2, y2] = p2;
  if (x1 === x2) {
    if (mod(y1 + y2, SECP256K1_P) === 0n) return null;
    const lam = mod(3n * x1 * x1 * modInv(2n * y1, SECP256K1_P), SECP256K1_P);
    const x3 = mod(lam * lam - 2n * x1, SECP256K1_P);
    const y3 = mod(lam * (x1 - x3) - y1, SECP256K1_P);
    return [x3, y3];
  }
  const lam = mod((y2 - y1) * modInv(x2 - x1, SECP256K1_P), SECP256K1_P);
  const x3 = mod(lam * lam - x1 - x2, SECP256K1_P);
  const y3 = mod(lam * (x1 - x3) - y1, SECP256K1_P);
  return [x3, y3];
}

function pointMul(k: bigint, p: Point = [SECP256K1_GX, SECP256K1_GY]): Point {
  let result: Point = null;
  let addend: Point = p;
  let scalar = mod(k, SECP256K1_N);
  while (scalar > 0n) {
    if (scalar & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    scalar >>= 1n;
  }
  return result;
}

export function normalizeHexKey(raw: string): Buffer {
  const clean = raw.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error('EVM private key must be 32 bytes (64 hex chars)');
  }
  return Buffer.from(clean, 'hex');
}

export function checksumEvmAddress(lowerHex40: string): string {
  const clean = lowerHex40.replace(/^0x/i, '').toLowerCase();
  const hash = keccak256(Buffer.from(clean, 'ascii')).toString('hex');
  let out = '0x';
  for (let i = 0; i < 40; i += 1) {
    const ch = clean[i]!;
    out += parseInt(hash[i]!, 16) >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

export function evmAddressFromPrivateKey(privateKeyHex: string): string {
  const priv = normalizeHexKey(privateKeyHex);
  const ecdh = createECDH('secp256k1');
  ecdh.setPrivateKey(priv);
  const uncompressed = ecdh.getPublicKey(); // 65 bytes: 0x04 || x || y
  const hash = keccak256(uncompressed.subarray(1));
  return checksumEvmAddress(hash.subarray(12).toString('hex'));
}

export interface EvmSignature {
  r: string; // 0x + 64 hex
  s: string; // 0x + 64 hex
  v: 27 | 28;
  yParity: 0 | 1;
}

/** Signs a 32-byte digest with secp256k1 (low-S canonical + recovery parity). */
export function signEvmDigest(digest32: Uint8Array, privateKeyHex: string): EvmSignature {
  if (digest32.length !== 32) throw new Error('EVM digest must be 32 bytes');
  const d = BigInt(`0x${normalizeHexKey(privateKeyHex).toString('hex')}`);
  const z = BigInt(`0x${Buffer.from(digest32).toString('hex')}`);
  // Deterministic nonce derived from keccak256(d || z) (re-hashed if needed).
  let seed = keccak256(Buffer.concat([normalizeHexKey(privateKeyHex), Buffer.from(digest32)]));
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const k = mod(BigInt(`0x${seed.toString('hex')}`), SECP256K1_N - 1n) + 1n;
    const pt = pointMul(k);
    if (!pt) {
      seed = keccak256(seed);
      continue;
    }
    const [rx, ry] = pt;
    const r = mod(rx, SECP256K1_N);
    if (r === 0n) {
      seed = keccak256(seed);
      continue;
    }
    let s = mod(modInv(k, SECP256K1_N) * (z + r * d), SECP256K1_N);
    if (s === 0n) {
      seed = keccak256(seed);
      continue;
    }
    let yParity: 0 | 1 = (ry & 1n) === 1n ? 1 : 0;
    if (s > SECP256K1_HALF_N) {
      s = SECP256K1_N - s;
      yParity = yParity === 0 ? 1 : 0;
    }
    return {
      r: `0x${r.toString(16).padStart(64, '0')}`,
      s: `0x${s.toString(16).padStart(64, '0')}`,
      v: yParity === 0 ? 27 : 28,
      yParity,
    };
  }
  throw new Error('Failed to generate secp256k1 signature');
}

// --- RLP encoding for EIP-1559 (type 0x02) EVM transactions ---

type RlpItem = Uint8Array | RlpItem[];

function encodeLength(len: number, offset: number): Buffer {
  if (len < 56) return Buffer.from([len + offset]);
  const hex = len.toString(16);
  const lenBytes = Buffer.from(hex.length % 2 === 1 ? `0${hex}` : hex, 'hex');
  return Buffer.concat([Buffer.from([offset + 55 + lenBytes.length]), lenBytes]);
}

export function rlpEncode(item: RlpItem): Buffer {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0]! < 0x80) return Buffer.from(item);
    return Buffer.concat([encodeLength(item.length, 0x80), item]);
  }
  const encoded = Buffer.concat(item.map((child) => rlpEncode(child)));
  return Buffer.concat([encodeLength(encoded.length, 0xc0), encoded]);
}

function bigintToMinimalBytes(value: bigint): Buffer {
  if (value === 0n) return Buffer.alloc(0);
  const hex = value.toString(16);
  return Buffer.from(hex.length % 2 === 1 ? `0${hex}` : hex, 'hex');
}

function hexToBytes(hex: string): Buffer {
  const clean = hex.replace(/^0x/i, '');
  if (!clean) return Buffer.alloc(0);
  return Buffer.from(clean.length % 2 === 1 ? `0${clean}` : clean, 'hex');
}

export interface Eip1559Tx {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: string;
  value: bigint;
  data: string;
}

export function signEip1559Transaction(tx: Eip1559Tx, privateKeyHex: string): string {
  const baseFields: RlpItem[] = [
    bigintToMinimalBytes(tx.chainId),
    bigintToMinimalBytes(tx.nonce),
    bigintToMinimalBytes(tx.maxPriorityFeePerGas),
    bigintToMinimalBytes(tx.maxFeePerGas),
    bigintToMinimalBytes(tx.gasLimit),
    hexToBytes(tx.to),
    bigintToMinimalBytes(tx.value),
    hexToBytes(tx.data),
    [], // accessList
  ];
  const unsigned = Buffer.concat([Buffer.from([0x02]), rlpEncode(baseFields)]);
  const sig = signEvmDigest(keccak256(unsigned), privateKeyHex);
  const signedFields: RlpItem[] = [
    ...baseFields,
    bigintToMinimalBytes(BigInt(sig.yParity)),
    bigintToMinimalBytes(BigInt(sig.r)),
    bigintToMinimalBytes(BigInt(sig.s)),
  ];
  const signed = Buffer.concat([Buffer.from([0x02]), rlpEncode(signedFields)]);
  return `0x${signed.toString('hex')}`;
}

// --- Solana Ed25519 helpers ---

export function solanaPrivateKeyFromBase64(pkcs8Base64: string): KeyObject {
  return createPrivateKey({
    key: Buffer.from(pkcs8Base64.trim(), 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
}

export function solanaAddressFromPrivateKey(pkcs8Base64: string): string {
  const priv = solanaPrivateKeyFromBase64(pkcs8Base64);
  const pub = createPublicKey(priv);
  const spki = Buffer.from(pub.export({ format: 'der', type: 'spki' }));
  // Ed25519 SPKI DER is 44 bytes: 12-byte ASN.1 header + 32-byte raw public key
  const rawPub = spki.subarray(spki.length - 32);
  return base58Encode(rawPub);
}

export function signSolanaMessage(message: Uint8Array, pkcs8Base64: string): Buffer {
  const priv = solanaPrivateKeyFromBase64(pkcs8Base64);
  return Buffer.from(cryptoSign(null, message, priv));
}

// --- Disco Local Agent Wallet (🗝️) ---

export interface GeneratedAgentWallet {
  evmPrivateKeyHex: string;
  evmAddress: string;
  solanaPrivateKeyPkcs8B64: string;
  solanaAddress: string;
}

export function generateAgentWallet(): GeneratedAgentWallet {
  const evmPrivateKeyHex = `0x${randomBytes(32).toString('hex')}`;
  const evmAddress = evmAddressFromPrivateKey(evmPrivateKeyHex);
  const solPair = generateKeyPairSync('ed25519');
  const solanaPrivateKeyPkcs8B64 = Buffer.from(
    solPair.privateKey.export({ format: 'der', type: 'pkcs8' }),
  ).toString('base64');
  const solanaAddress = solanaAddressFromPrivateKey(solanaPrivateKeyPkcs8B64);
  return { evmPrivateKeyHex, evmAddress, solanaPrivateKeyPkcs8B64, solanaAddress };
}

export class DiscoAgentWallet {
  readonly evmAddress: string | null;
  readonly solanaAddress: string | null;

  constructor(
    private readonly evmKeyHex?: string,
    private readonly solanaKeyPkcs8B64?: string,
  ) {
    this.evmAddress = evmKeyHex ? evmAddressFromPrivateKey(evmKeyHex) : null;
    this.solanaAddress = solanaKeyPkcs8B64 ? solanaAddressFromPrivateKey(solanaKeyPkcs8B64) : null;
  }

  hasEvm(): boolean {
    return Boolean(this.evmKeyHex && this.evmAddress);
  }

  hasSolana(): boolean {
    return Boolean(this.solanaKeyPkcs8B64 && this.solanaAddress);
  }

  signEvmDigest(digest32: Uint8Array): EvmSignature {
    if (!this.evmKeyHex) throw new Error('DISCO_WALLET_EVM_KEY is not configured in keystore');
    return signEvmDigest(digest32, this.evmKeyHex);
  }

  signEip1559Tx(tx: Eip1559Tx): string {
    if (!this.evmKeyHex) throw new Error('DISCO_WALLET_EVM_KEY is not configured in keystore');
    return signEip1559Transaction(tx, this.evmKeyHex);
  }

  signSolana(message: Uint8Array): Buffer {
    if (!this.solanaKeyPkcs8B64) throw new Error('DISCO_WALLET_SOLANA_KEY is not configured in keystore');
    return signSolanaMessage(message, this.solanaKeyPkcs8B64);
  }
}
