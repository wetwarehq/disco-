import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inferRole, ingestReferences, packReferenceDirectory } from '../src/references/ingest.js';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'disco-reference-ingest-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('reference ingestion', () => {
  it('infers roles from reference names and honors explicit roles', () => {
    expect(inferRole('assets/background-mood.png')).toBe('environment');
    expect(inferRole('cast/hero-face.jpg')).toBe('character');
    expect(inferRole('palette-grade.webp')).toBe('style');
    expect(inferRole('chair.png')).toBe('object');
    expect(inferRole('hero.png', 'style')).toBe('style');
  });

  it.each(['http://example.com/a.png', 'file:///tmp/a.png'])('rejects unsafe URLs: %s', async (url) => {
    await expect(ingestReferences([{ url }])).rejects.toThrow('https');
  });

  it('classifies HTTPS references without an image extension by content type and text extensions', async () => {
    const [extensionless, markdown, nonImageType] = await ingestReferences([
      { url: 'https://cdn.example.test/abc?sig=1' },
      { url: 'https://cdn.example.test/notes.md' },
      { url: 'https://cdn.example.test/photo.png', contentType: 'application/octet-stream' },
    ]);
    expect(extensionless).toMatchObject({ kind: 'image' });
    expect(markdown).toMatchObject({ kind: 'text' });
    expect(nonImageType).toMatchObject({ kind: 'text' });
  });

  it('rejects local paths without allowed roots and rejects traversal or symlink escapes', async () => {
    const root = temp();
    const outside = temp();
    const target = join(root, 'image.png');
    const external = join(outside, 'outside.png');
    writeFileSync(target, Buffer.from('inside'));
    writeFileSync(external, Buffer.from('outside'));
    symlinkSync(external, join(root, 'escape.png'));

    await expect(ingestReferences([{ path: target }])).rejects.toThrow('allowedRoots');
    await expect(ingestReferences([{ path: `${root}/../outside.png` }], { allowedRoots: [root, outside] }))
      .rejects.toThrow('..');
    await expect(ingestReferences([{ path: join(root, 'escape.png') }], { allowedRoots: [root] }))
      .rejects.toThrow('outside allowedRoots');
  });

  it('requires explicit permission to ingest a directory', async () => {
    const root = temp();
    writeFileSync(join(root, 'note.txt'), 'A quiet harbor');
    await expect(ingestReferences([{ path: root }], { allowedRoots: [root] }))
      .rejects.toThrow('allowDirectoryInputs');
  });

  it('walks directories deterministically, expands JSON manifests, and skips dotfiles', async () => {
    const root = temp();
    mkdirSync(join(root, 'nested'));
    writeFileSync(join(root, 'z.txt'), 'A blue sky');
    writeFileSync(join(root, 'a.png'), Buffer.from('image-bytes'));
    writeFileSync(join(root, '.hidden.txt'), 'hidden');
    writeFileSync(join(root, 'nested', 'scene.md'), 'A quiet harbor');
    writeFileSync(
      join(root, 'manifest.json'),
      JSON.stringify({ references: [{ path: 'nested/scene.md', role: 'environment', name: 'harbor scene' }] }),
    );

    const options = { allowedRoots: [root], allowDirectoryInputs: true };
    const first = await ingestReferences([{ path: root }], options);
    const second = await ingestReferences([{ path: root }], options);
    expect(first.map((asset) => asset.id)).toEqual(second.map((asset) => asset.id));
    expect(first.map((asset) => asset.kind)).toEqual(['image', 'text', 'text']);
    expect(first.find((asset) => asset.name === 'harbor scene')).toMatchObject({ role: 'environment', text: 'A quiet harbor' });
    expect(first.some((asset) => asset.name.includes('.hidden'))).toBe(false);
    const packed = await packReferenceDirectory(root);
    expect(packed.map((input) => input.name)).toContain(join(root, 'a.png'));
  });

  it('deduplicates content and applies the image-first asset cap', async () => {
    const refs = await ingestReferences([
      { text: 'first prose' },
      { dataUrl: 'data:image/png;base64,aW1hZ2U=', name: 'first.png' },
      { text: 'first prose', name: 'duplicate.txt' },
      { dataUrl: 'data:image/jpeg;base64,c2Vjb25k', name: 'second.jpg' },
      { text: 'second prose' },
    ], { maxAssets: 2 });
    expect(refs).toHaveLength(2);
    expect(refs.every((asset) => asset.kind === 'image')).toBe(true);
  });
});
