import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { blake3 } from '../src/ledger/blake3.js';
import { mint, work } from '../src/ledger/bit1.js';
import {
  Refusal,
  buildRecord,
  emptyGraph,
  eid,
  join,
  parseRecord,
  root,
  step,
  validate,
  verifyRecord,
  vid,
  type Edge,
  type Graph,
  type Vertex,
} from '../src/ledger/git1.js';
import { fingerprint, publicKeyPem, signRecord, verifySignature } from '../src/ledger/sign.js';

const officialVectors = JSON.parse(
  readFileSync(new URL('./fixtures/blake3-test-vectors.json', import.meta.url), 'utf8'),
) as { cases: { input_len: number; hash: string }[] };
const sample = readFileSync(new URL('./fixtures/astronaut-64.git1.txt', import.meta.url), 'utf8');
const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');
const payload = (value: number) => new Uint8Array(32).fill(value);

describe('BLAKE3-256', () => {
  it.each([0, 1, 1023, 1024, 1025, 2048, 2049, 3072, 3073, 4096, 4097, 5120, 8192, 31744, 102400])(
    'matches the official input-length %i vector',
    (length) => {
      const testCase = officialVectors.cases.find((entry) => entry.input_len === length);
      expect(testCase).toBeDefined();
      const input = Uint8Array.from({ length }, (_, index) => index % 251);
      expect(hex(blake3(input))).toBe(testCase!.hash.slice(0, 64));
    },
  );
});

describe('ML-DSA-87 ledger signatures', () => {
  it('round-trips signatures with canonical sorted JSON', () => {
    const pair = generateKeyPairSync('ml-dsa-87');
    const privateKey = Buffer.from(pair.privateKey.export({ format: 'der', type: 'pkcs8' })).toString('base64');
    const publicDer = Buffer.from(pair.publicKey.export({ format: 'der', type: 'spki' }));
    const publicPem = publicKeyPem(privateKey);
    const record = Buffer.from('canonical git1 record\n');
    const sigText = signRecord(record, privateKey);
    const parsed = JSON.parse(sigText) as Record<string, string>;
    const canonical = `${JSON.stringify(
      Object.fromEntries(
        Object.entries(parsed).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
      ),
      null,
      2,
    )}\n`;

    expect(verifySignature(record, sigText, publicPem)).toBe(true);
    expect(parsed.key).toBe(fingerprint(publicDer));
    expect(Object.keys(parsed)).toEqual(['alg', 'format', 'key', 'record_sha256', 'sig']);
    expect(sigText).toBe(canonical);
  });

  it('rejects tampered records and signatures from a different key', () => {
    const signer = generateKeyPairSync('ml-dsa-87');
    const other = generateKeyPairSync('ml-dsa-87');
    const privateKey = Buffer.from(signer.privateKey.export({ format: 'der', type: 'pkcs8' })).toString('base64');
    const record = Buffer.from('record bytes');
    const sigText = signRecord(record, privateKey);

    expect(verifySignature(Buffer.from('tampered record'), sigText, publicKeyPem(privateKey))).toBe(false);
    expect(
      verifySignature(
        record,
        sigText,
        other.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      ),
    ).toBe(false);
  });
});

describe('git/1 and bit/1', () => {
  it('replays every field of the astronaut known answer and serializes canonically', () => {
    const record = parseRecord(sample);
    const data = record.data;
    const expected = {
      delta_root: '41ec054ceb1c3eaf2dc33ff1b0e0b0a287d67368f345ac5a10e6524a544bcde8',
      previous_root: '3ac0e998c5f28047b30da387270b07b7cc1bcb8c971158a727bdd03becd562e9',
      root: 'b3a3177c5cf2fa5de2b4fc5f6ae5d0fd34c3ec65e16c204853caf81a1fc1da6d',
      step: '676974313ac0e998c5f28047b30da387270b07b7cc1bcb8c971158a727bdd03becd562e941ec054ceb1c3eaf2dc33ff1b0e0b0a287d67368f345ac5a10e6524a544bcde8b3a3177c5cf2fa5de2b4fc5f6ae5d0fd34c3ec65e16c204853caf81a1fc1da6d0000000000000001',
    };

    expect(hex(vid(record.base.vertices[0]!))).toBe('d4ed4be866f3bd05f9250aee3de3e2003f2c061855f9c1e8c9af1d4e1011c52c');
    expect(hex(eid(record.delta.edges[0]!))).toBe('5bd23e31cdbc4198b0abeabc33b517af8a753ce376d26c848ff46563d9d82afd');
    expect(hex(root(record.base))).toBe(expected.previous_root);
    expect(hex(root(record.delta))).toBe(expected.delta_root);
    expect(hex(root(join(record.base, record.delta)))).toBe(expected.root);
    const replay = step(record.base, record.delta);
    expect(hex(replay.step)).toBe(expected.step);
    expect(data).toMatchObject(expected);
    expect(hex(verifyRecord(sample).step)).toBe(expected.step);
    expect(buildRecord(record.base, record.delta, record.stamp)).toBe(sample);
  });

  it.each([
    ['D1', 'rank_violation', (source: Vertex, target: Vertex): Graph => {
      const sameRank = { ...source, rank: 1 };
      return {
        vertices: [sameRank, target],
        edges: [
          {
            label: 'edge',
            src: [{ vid: vid(sameRank), rank: 1 }],
            tgt: [{ vid: vid(target), rank: 1 }],
            proof: payload(3),
          },
        ],
      };
    }],
    ['D3', 'unknown_vertex', (_source: Vertex, target: Vertex): Graph => ({
      vertices: [target],
      edges: [{ label: 'edge', src: [{ vid: payload(9), rank: 0 }], tgt: [{ vid: vid(target), rank: 1 }], proof: payload(3) }],
    })],
    ['D5', 'rank_mismatch', (source: Vertex, target: Vertex): Graph => ({
      vertices: [source, target],
      edges: [{ label: 'edge', src: [{ vid: vid(source), rank: 2 }], tgt: [{ vid: vid(target), rank: 3 }], proof: payload(3) }],
    })],
  ])('refuses %s with the reference code %s', (_case, code, makeGraph) => {
    const source = { id: 'source', rank: 0, payload: payload(1) };
    const target = { id: 'target', rank: 1, payload: payload(2) };
    const graph = makeGraph(source, target);
    expect(() => validate(graph)).toThrowError(new Refusal(code));
  });

  it('refuses malformed stamps', () => {
    const data = JSON.parse(sample) as Record<string, unknown>;
    (data.stamp as Record<string, unknown>).bits = '8';
    const malformed = `${JSON.stringify(data, null, 2)}\n`;
    expect(() => verifyRecord(malformed)).toThrowError(new Refusal('bad_stamp'));
  });

  it('matches bit/1 work and mint vectors', () => {
    const challenge = bytes('f0'.repeat(32));
    const payloadBytes = bytes('0123456789abcdef'.repeat(4));
    expect(hex(work('edge.demo', payloadBytes, challenge, 844))).toBe(
      '00eba77a053cbc2acf6fe71cc5f96a296f930ccadaf2e7dc4f2d05c4a0aef3c1',
    );
    expect(mint('edge.demo', payloadBytes, challenge, 8)).toEqual({
      scope: 'edge.demo',
      payload: hex(payloadBytes),
      challenge: hex(challenge),
      counter: 844,
      bits: 8,
    });
  });
});
