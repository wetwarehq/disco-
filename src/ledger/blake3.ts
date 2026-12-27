const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const IV = new Uint32Array([
  0x6a09e667,
  0xbb67ae85,
  0x3c6ef372,
  0xa54ff53a,
  0x510e527f,
  0x9b05688c,
  0x1f83d9ab,
  0x5be0cd19,
]);
const PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];

interface Output {
  inputCv: Uint32Array;
  blockWords: Uint32Array;
  counter: bigint;
  blockLen: number;
  flags: number;
}

function rotateRight(value: number, amount: number): number {
  return (value >>> amount) | (value << (32 - amount));
}

function mix(state: Uint32Array, a: number, b: number, c: number, d: number, x: number, y: number): void {
  state[a] = (state[a]! + state[b]! + x) >>> 0;
  state[d] = rotateRight(state[d]! ^ state[a]!, 16);
  state[c] = (state[c]! + state[d]!) >>> 0;
  state[b] = rotateRight(state[b]! ^ state[c]!, 12);
  state[a] = (state[a]! + state[b]! + y) >>> 0;
  state[d] = rotateRight(state[d]! ^ state[a]!, 8);
  state[c] = (state[c]! + state[d]!) >>> 0;
  state[b] = rotateRight(state[b]! ^ state[c]!, 7);
}

function compress(
  chainingValue: Uint32Array,
  blockWords: Uint32Array,
  counter: bigint,
  blockLen: number,
  flags: number,
): Uint32Array {
  const state = new Uint32Array(16);
  state.set(chainingValue, 0);
  state.set(IV.subarray(0, 4), 8);
  state[12] = Number(counter & 0xffffffffn);
  state[13] = Number((counter >> 32n) & 0xffffffffn);
  state[14] = blockLen;
  state[15] = flags;
  let message = blockWords.slice();

  for (let round = 0; round < 7; round += 1) {
    mix(state, 0, 4, 8, 12, message[0]!, message[1]!);
    mix(state, 1, 5, 9, 13, message[2]!, message[3]!);
    mix(state, 2, 6, 10, 14, message[4]!, message[5]!);
    mix(state, 3, 7, 11, 15, message[6]!, message[7]!);
    mix(state, 0, 5, 10, 15, message[8]!, message[9]!);
    mix(state, 1, 6, 11, 12, message[10]!, message[11]!);
    mix(state, 2, 7, 8, 13, message[12]!, message[13]!);
    mix(state, 3, 4, 9, 14, message[14]!, message[15]!);
    message = Uint32Array.from(PERMUTATION, (index) => message[index]!);
  }

  const output = new Uint32Array(16);
  for (let index = 0; index < 8; index += 1) {
    output[index] = state[index]! ^ state[index + 8]!;
    output[index + 8] = state[index + 8]! ^ chainingValue[index]!;
  }
  return output;
}

function blockWords(bytes: Uint8Array): Uint32Array {
  const words = new Uint32Array(16);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = 0; index < Math.floor(bytes.length / 4); index += 1) {
    words[index] = view.getUint32(index * 4, true);
  }
  const remainder = bytes.length % 4;
  if (remainder > 0) {
    const offset = bytes.length - remainder;
    for (let index = 0; index < remainder; index += 1) {
      words[Math.floor(offset / 4)]! |= bytes[offset + index]! << (index * 8);
    }
  }
  return words;
}

function chainingValue(output: Output): Uint32Array {
  return compress(output.inputCv, output.blockWords, output.counter, output.blockLen, output.flags).subarray(0, 8);
}

function chunkOutput(chunk: Uint8Array, chunkCounter: bigint): Output {
  let cv: Uint32Array<ArrayBufferLike> = IV.slice();
  let offset = 0;
  let blocksCompressed = 0;
  while (offset + BLOCK_LEN < chunk.length) {
    const flags = blocksCompressed === 0 ? CHUNK_START : 0;
    cv = compress(cv, blockWords(chunk.subarray(offset, offset + BLOCK_LEN)), chunkCounter, BLOCK_LEN, flags).subarray(
      0,
      8,
    );
    offset += BLOCK_LEN;
    blocksCompressed += 1;
  }
  const finalBlock = chunk.subarray(offset);
  return {
    inputCv: cv,
    blockWords: blockWords(finalBlock),
    counter: chunkCounter,
    blockLen: finalBlock.length,
    flags: CHUNK_END | (blocksCompressed === 0 ? CHUNK_START : 0),
  };
}

function parentOutput(left: Uint32Array, right: Uint32Array): Output {
  const words = new Uint32Array(16);
  words.set(left, 0);
  words.set(right, 8);
  return { inputCv: IV.slice(), blockWords: words, counter: 0n, blockLen: BLOCK_LEN, flags: PARENT };
}

function rootBytes(output: Output): Uint8Array {
  const words = compress(output.inputCv, output.blockWords, 0n, output.blockLen, output.flags | ROOT);
  const bytes = new Uint8Array(32);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < 8; index += 1) view.setUint32(index * 4, words[index]!, true);
  return bytes;
}

export function blake3(input: Uint8Array): Uint8Array {
  const chunks = Math.max(1, Math.ceil(input.length / CHUNK_LEN));
  const stack: Uint32Array[] = [];
  for (let index = 0; index < chunks - 1; index += 1) {
    let cv = chainingValue(chunkOutput(input.subarray(index * CHUNK_LEN, (index + 1) * CHUNK_LEN), BigInt(index)));
    let totalChunks = index + 1;
    while ((totalChunks & 1) === 0) {
      cv = chainingValue(parentOutput(stack.pop()!, cv));
      totalChunks >>>= 1;
    }
    stack.push(cv);
  }

  const lastIndex = chunks - 1;
  let output = chunkOutput(input.subarray(lastIndex * CHUNK_LEN), BigInt(lastIndex));
  while (stack.length > 0) output = parentOutput(stack.pop()!, chainingValue(output));
  return rootBytes(output);
}
