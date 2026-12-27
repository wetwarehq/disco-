import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Envelope } from '../src/envelope.js';
import { blake3 } from '../src/ledger/blake3.js';
import { join as joinGraph, parseRecord } from '../src/ledger/git1.js';
import { RecurseService, slugify, writeGit1Ledger, writeLessonHistory } from '../src/tools/recurse.js';

const directories: string[] = [];

async function scratch(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'disco-recurse-'));
  directories.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('recurse artifacts', () => {
  it('detects optional Git1 ledgers and chains valid records', async () => {
    const tree = await scratch();
    expect(
      (
        await writeGit1Ledger(
          tree,
          'org/web',
          'Skills',
          'antigravity',
          '# Spec\n\n## Sources\nhttps://docs.example/skills\n',
          [],
        )
      ).files,
    ).toEqual([]);
    await writeFile(join(tree, 'web.json'), JSON.stringify({ git1: { format: 'git/1' } }));
    const firstSpec = '# Spec 1\n\n## Sources\nhttps://docs.example/skills\n';
    const first = await writeGit1Ledger(tree, 'org/web', 'Skills', 'antigravity', firstSpec, []);
    expect(first.files).toEqual([
      'ledger/recurse/0001-skills.md',
      'ledger/recurse/0001-skills.git1.txt',
    ]);
    expect(first.root).toMatch(/^[0-9a-f]{64}$/);
    const firstRecord = parseRecord(await readFile(join(tree, first.files[1]!), 'utf8'));
    expect(firstRecord.delta.vertices[0]?.payload).toEqual(blake3(Buffer.from('https://docs.example/skills')));
    const second = await writeGit1Ledger(
      tree,
      'org/web',
      'Skills next',
      'antigravity',
      '# Spec 2\n\n## Sources\nhttps://docs.example/next\n',
      [],
    );
    expect(second.files[0]).toBe('ledger/recurse/0002-skills-next.md');
    const secondRecord = parseRecord(await readFile(join(tree, second.files[1]!), 'utf8'));
    expect(secondRecord.base).toEqual(joinGraph(firstRecord.base, firstRecord.delta));
  });

  it('skips a malformed latest record', async () => {
    const tree = await scratch();
    await writeFile(join(tree, 'web.json'), JSON.stringify({ git1: { format: 'git/1' } }));
    const records = join(tree, 'ledger', 'recurse');
    await mkdir(records, { recursive: true });
    await writeFile(join(records, '0001-invalid.git1.txt'), '{bad');
    const result = await writeGit1Ledger(
      tree,
      'org/web',
      'Skills',
      'antigravity',
      '# Spec\n\n## Sources\nhttps://docs.example/skills\n',
      [],
    );
    expect(result.files).toEqual([]);
    expect(result.note).toContain('failed validation');
  });

  it('keeps only the last 30 lessons and normalizes feature slugs', async () => {
    const tree = await scratch();
    const history = join(tree, 'skills', 'recurse.md');
    await writeLessonHistory(history, '- 2026-01-01 antigravity/old: lesson');
    for (let day = 2; day <= 35; day++) {
      await writeLessonHistory(history, `- 2026-01-${String(day).padStart(2, '0')} antigravity/skills: lesson`);
    }
    const contents = await readFile(history, 'utf8');
    expect(contents.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(30);
    expect(contents).not.toContain('antigravity/old');
    expect(slugify('Create A! Feature')).toBe('create-a-feature');
  });
});

describe('RecurseService', () => {
  it('refuses temporary turns before research or build', async () => {
    const start = vi.fn();
    const fetchFn = vi.fn();
    const service = new RecurseService({
      apiKey: 'test',
      researchModel: 'test/model',
      conversationModel: 'test/model',
      builds: { preflight: () => null, start },
      check: vi.fn(async () => ({ text: '' })),
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const result = await service.start(
      {
        feature: 'skills',
        source: 'antigravity',
        username: 'tester',
        channelId: 'channel',
        envelope: { ephemeral: true } as unknown as Envelope,
      },
      vi.fn(),
    );
    expect(result).toEqual({ status: 'temp' });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });
});
