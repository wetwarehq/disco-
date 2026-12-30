import { readFileSync, writeFileSync } from 'node:fs';

const dahPath = 'src/memory/dah.ts';
const dah = readFileSync(dahPath, 'utf8');
const oldSlot = 'const slot = /^[\\p{L}\\p{N}][\\p{L}\\p{N} _-]{0,79}$/u;';
const newSlot = 'const slot = /^[\\p{L}\\p{N}][\\p{L}\\p{N}_-]{0,39}$/u;';
if (!dah.includes(oldSlot)) {
  throw new Error(`Expected slot regex not found in ${dahPath}`);
}
writeFileSync(dahPath, dah.replace(oldSlot, newSlot));

const idxPath = 'src/memory/index.ts';
let idx = readFileSync(idxPath, 'utf8');
const replacements = [
  ['const DEFAULT_MAX_RECALL_BYTES = 8 * 1024;', 'const DEFAULT_MAX_RECALL_BYTES = 3 * 1024;'],
  ['const DEFAULT_MAX_PROFILE_ITEMS = 12;', 'const DEFAULT_MAX_PROFILE_ITEMS = 6;'],
  ['const DEFAULT_MAX_SEARCH_RESULTS = 6;', 'const DEFAULT_MAX_SEARCH_RESULTS = 4;'],
];
for (const [from, to] of replacements) {
  if (!idx.includes(from)) {
    throw new Error(`Expected constant not found in ${idxPath}: ${from}`);
  }
  idx = idx.replace(from, to);
}
writeFileSync(idxPath, idx);
console.log('Applied #109 surgical patch.');
