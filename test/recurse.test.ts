import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Envelope } from '../src/envelope.js';
import { compilePins } from '../src/lattice/core.js';
import { blake3 } from '../src/ledger/blake3.js';
import { join as joinGraph, parseRecord } from '../src/ledger/git1.js';
import { verifySignature } from '../src/ledger/sign.js';
import type { BuildReservation, BuildRequest } from '../src/tools/build.js';
import { RECURSE_CHECK_HEADER } from '../src/tools/recurse-prompts.js';
import { recentLessonText, RecurseService, slugify, writeGit1Ledger, writeLessonHistory } from '../src/tools/recurse.js';

const directories: string[] = [];
const testSigningKeyPair = generateKeyPairSync('ml-dsa-87');
const testSigningKey = Buffer.from(
  testSigningKeyPair.privateKey.export({ format: 'der', type: 'pkcs8' }),
).toString('base64');

function writeSignedLedger(
  tree: string,
  repo: string,
  feature: string,
  source: 'antigravity' | 'prime-intellect',
  spec: string,
  changedFiles: string[],
  readStaged?: (path: string) => Promise<Buffer | null>,
) {
  return writeGit1Ledger(tree, repo, feature, source, spec, changedFiles, readStaged, testSigningKey);
}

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
    const first = await writeSignedLedger(tree, 'org/web', 'Skills', 'antigravity', firstSpec, []);
    expect(first.files.slice(0, 3)).toEqual([
      'ledger/recurse/0001-skills.md',
      'ledger/recurse/0001-skills.git1.txt',
      'ledger/recurse/0001-skills.git1.sig',
    ]);
    expect(first.files[3]).toMatch(/^ledger\/recurse\/keys\/[0-9a-f]{64}\.pem$/);
    expect(first.root).toMatch(/^[0-9a-f]{64}$/);
    const firstRecord = parseRecord(await readFile(join(tree, first.files[1]!), 'utf8'));
    expect(
      verifySignature(
        await readFile(join(tree, first.files[1]!)),
        await readFile(join(tree, first.files[2]!), 'utf8'),
        await readFile(join(tree, first.files[3]!), 'utf8'),
      ),
    ).toBe(true);
    const signatureText = await readFile(join(tree, first.files[2]!), 'utf8');
    const signatureFields = JSON.parse(signatureText) as Record<string, unknown>;
    expect(signatureText).toBe(
      `${JSON.stringify(
        Object.fromEntries(
          Object.entries(signatureFields).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
        ),
        null,
        2,
      )}\n`,
    );
    expect(firstRecord.delta.vertices[0]?.payload).toEqual(blake3(Buffer.from('https://docs.example/skills')));
    const second = await writeSignedLedger(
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

  it('hashes the staged bytes in the tree manifest', async () => {
    const tree = await scratch();
    await writeFile(join(tree, 'web.json'), JSON.stringify({ git1: { format: 'git/1' } }));
    const staged = Buffer.from([0, 255, 65, 10]);
    const readStaged = vi.fn(async (path: string) => {
      expect(path).toBe('src/staged.bin');
      return staged;
    });

    const result = await writeSignedLedger(
      tree,
      'org/web',
      'Skills',
      'antigravity',
      '# Spec\n\n## Sources\nhttps://docs.example/skills\n',
      ['src/staged.bin'],
      readStaged,
    );
    const record = parseRecord(await readFile(join(tree, result.files[1]!), 'utf8'));
    const treeVertex = record.delta.vertices.find((vertex) => vertex.id === 'tree:recurse:skills');

    expect(readStaged).toHaveBeenCalledOnce();
    expect(treeVertex?.payload).toEqual(
      blake3(Buffer.from(`src/staged.bin\0${Buffer.from(blake3(staged)).toString('hex')}\n`)),
    );
  });

  it('skips a malformed latest record', async () => {
    const tree = await scratch();
    await writeFile(join(tree, 'web.json'), JSON.stringify({ git1: { format: 'git/1' } }));
    const records = join(tree, 'ledger', 'recurse');
    await mkdir(records, { recursive: true });
    await writeFile(join(records, '0001-invalid.git1.txt'), '{bad');
    const result = await writeSignedLedger(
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

  it.each(['absent', 'invalid'] as const)(
    'skips a detected Git1 ledger with an %s signing key and writes no artifacts',
    async (keyState) => {
      const tree = await scratch();
      await writeFile(join(tree, 'web.json'), JSON.stringify({ git1: { format: 'git/1' } }));

      const result = await writeGit1Ledger(
        tree,
        'org/web',
        'Skills',
        'antigravity',
        '# Spec\n\n## Sources\nhttps://docs.example/skills\n',
        [],
        undefined,
        keyState === 'invalid' ? 'not-base64' : undefined,
      );

      expect(result).toEqual({ files: [], note: 'Ledger skipped: no ML-DSA signing key' });
      await expect(readFile(join(tree, 'ledger/recurse/0001-skills.md'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it.each(['missing', 'invalid'] as const)('skips existing records with a %s signature', async (signatureState) => {
    const tree = await scratch();
    await writeFile(join(tree, 'web.json'), JSON.stringify({ git1: { format: 'git/1' } }));
    const first = await writeSignedLedger(
      tree,
      'org/web',
      'first',
      'antigravity',
      '# First\n\n## Sources\nhttps://docs.example/first\n',
      [],
    );
    const signaturePath = join(tree, first.files[2]!);
    if (signatureState === 'missing') await rm(signaturePath);
    else await writeFile(signaturePath, '{}');

    const next = await writeSignedLedger(
      tree,
      'org/web',
      'second',
      'antigravity',
      '# Second\n\n## Sources\nhttps://docs.example/second\n',
      [],
    );

    expect(next.files).toEqual([]);
    expect(next.note).toContain('invalid signature');
    await expect(readFile(join(tree, 'ledger/recurse/0002-second.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('skips existing records when the referenced public key is missing', async () => {
    const tree = await scratch();
    await writeFile(join(tree, 'web.json'), JSON.stringify({ git1: { format: 'git/1' } }));
    const first = await writeSignedLedger(
      tree,
      'org/web',
      'first',
      'antigravity',
      '# First\n\n## Sources\nhttps://docs.example/first\n',
      [],
    );
    await rm(join(tree, first.files[3]!));

    const next = await writeSignedLedger(
      tree,
      'org/web',
      'second',
      'antigravity',
      '# Second\n\n## Sources\nhttps://docs.example/second\n',
      [],
    );

    expect(next.files).toEqual([]);
    expect(next.note).toContain('invalid signature');
  });

  it('joins records from the same parent and numbers after the highest record', async () => {
    const tree = await scratch();
    const forkTree = await scratch();
    await writeFile(join(tree, 'web.json'), JSON.stringify({ git1: { format: 'git/1' } }));
    await writeFile(join(forkTree, 'web.json'), JSON.stringify({ git1: { format: 'git/1' } }));
    const first = await writeSignedLedger(
      tree,
      'org/web',
      'first',
      'antigravity',
      '# First\n\n## Sources\nhttps://docs.example/first\n',
      [],
    );
    const fork = await writeSignedLedger(
      forkTree,
      'org/web',
      'fork',
      'antigravity',
      '# Fork\n\n## Sources\nhttps://docs.example/fork\n',
      [],
    );
    const firstRecord = parseRecord(await readFile(join(tree, first.files[1]!), 'utf8'));
    const forkRecordText = await readFile(join(forkTree, fork.files[1]!), 'utf8');
    const forkSignature = await readFile(join(forkTree, fork.files[2]!), 'utf8');
    const records = join(tree, 'ledger', 'recurse');
    await writeFile(join(records, '0004-fork.git1.txt'), forkRecordText);
    await writeFile(join(records, '0004-fork.git1.sig'), forkSignature);

    const third = await writeSignedLedger(
      tree,
      'org/web',
      'third',
      'antigravity',
      '# Third\n\n## Sources\nhttps://docs.example/third\n',
      [],
    );
    const thirdRecord = parseRecord(await readFile(join(tree, third.files[1]!), 'utf8'));
    const parsedFork = parseRecord(forkRecordText);

    expect(third.files[1]).toBe('ledger/recurse/0005-third.git1.txt');
    expect(thirdRecord.base).toEqual(
      joinGraph(
        joinGraph(firstRecord.base, firstRecord.delta),
        joinGraph(parsedFork.base, parsedFork.delta),
      ),
    );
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

  it('trims recent lesson context at a line boundary within 4,000 characters', () => {
    const lessons = Array.from({ length: 5 }, (_, index) => `- lesson ${index} ${'x'.repeat(1_000)}`).join('\n');
    const recent = recentLessonText(lessons);

    expect(recent.length).toBeLessThanOrEqual(4_000);
    expect(recent).toContain('- lesson 4 ');
    expect(recent).not.toContain('- lesson 0 ');
    expect(recent.split('\n').every((line) => line.startsWith('- lesson '))).toBe(true);
  });

  it('does not follow a symlinked lesson file outside the checkout', async () => {
    const tree = await scratch();
    const outside = join(await scratch(), 'outside.md');
    await writeFile(outside, 'outside content');
    await mkdir(join(tree, 'skills'));
    const history = join(tree, 'skills', 'recurse.md');
    await symlink(outside, history);

    await expect(writeLessonHistory(history, '- 2026-01-01 antigravity/skills: lesson', tree)).rejects.toThrow(
      'symlink in skills/recurse.md',
    );
    expect(await readFile(outside, 'utf8')).toBe('outside content');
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
      builds: {
        preflight: () => null,
        reserve: () => ({ status: 'reserved', reservation: Symbol('test') }),
        releaseReservation: vi.fn(),
        start,
      },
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

  it('writes recurse artifacts when an unrelated changed path is a symlink', async () => {
    const tree = await scratch();
    await writeFile(join(tree, 'web.json'), JSON.stringify({ git1: { format: 'git/1' } }));
    await writeFile(join(tree, 'README.md'), 'target contents');
    await mkdir(join(tree, 'docs'));
    await symlink('../README.md', join(tree, 'docs', 'link'));
    const spec = '# Skills\n\n## Sources\nhttps://antigravity.google/docs\n';
    let chatCalls = 0;
    let researchTranscript = '';
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://openrouter.ai/api/v1/chat/completions') {
        chatCalls += 1;
        if (chatCalls === 1) {
          return Response.json({
            choices: [{ message: { tool_calls: [{ id: 'call1', type: 'function', function: { name: 'search_papers', arguments: '{"query":"skills"}' } }] } }],
            usage: { cost: 0.02 },
          });
        }
        if (chatCalls === 2) researchTranscript = String(init?.body);
        return Response.json({
          choices: [{ message: { content: chatCalls === 2 ? spec : 'Keep the staged symlink content.' } }],
          usage: { cost: 0.02 },
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const artifactPaths: string[] = [];
    const readStaged = vi.fn(async (path: string) => {
      expect(path).toBe('docs/link');
      return Buffer.from('../README.md');
    });
    const buildStart = vi.fn(async (buildRequest: BuildRequest) => {
      artifactPaths.push(
        ...((await buildRequest.beforeCommit?.(tree, ['docs/link'], readStaged)) ?? []),
      );
      return { status: 'started' as const };
    });
    const service = new RecurseService({
      apiKey: 'test',
      githubToken: 'github-token',
      ledgerSigningKey: testSigningKey,
      researchModel: 'test/model',
      pins: compilePins([{ id: 'no-search', source: 'human', description: 'Block search', forbidTool: 'search_papers' }]),
      conversationModel: 'test/model',
      builds: {
        preflight: () => null,
        reserve: () => ({ status: 'reserved', reservation: Symbol('recurse-build') }),
        releaseReservation: vi.fn(),
        start: buildStart,
      },
      check: vi.fn(async () => ({ text: '' })),
      fetchFn,
    });
    const openThread = vi.fn(async () => ({ channelId: 'thread', send: vi.fn(async () => {}) }));

    await expect(
      service.start(
        {
          feature: 'skills',
          source: 'antigravity',
          username: 'tester',
          channelId: 'channel',
          envelope: { ephemeral: false, voice: false, parentChannelId: 'channel' } as unknown as Envelope,
        },
        openThread,
      ),
    ).resolves.toEqual({ status: 'started' });

    expect(readStaged).toHaveBeenCalledOnce();
    expect(researchTranscript).toContain('blocked by pin: no-search');
    expect(artifactPaths).toContain('skills/recurse.md');
    expect(artifactPaths.some((path) => path.endsWith('.git1.txt'))).toBe(true);
    expect(await readFile(join(tree, 'skills', 'recurse.md'), 'utf8')).toContain(
      'antigravity/skills: Keep the staged symlink content.',
    );
  });

  it('returns busy for an overlapping research run and transfers the build reservation', async () => {
    let resolveChat!: (response: Response) => void;
    let notifyChatStarted!: () => void;
    const chatResponse = new Promise<Response>((resolve) => {
      resolveChat = resolve;
    });
    const chatStarted = new Promise<void>((resolve) => {
      notifyChatStarted = resolve;
    });
    const spec = '# Skills $& $$\n\n## Sources\nhttps://antigravity.google/docs\n';
    const requestBodies: string[] = [];
    const reservation = Symbol('recurse-build');
    const buildStart = vi.fn(
      async (_request: BuildRequest, _ack: () => Promise<unknown>, _token?: BuildReservation) =>
        ({ status: 'started' as const }),
    );
    const reserve = vi.fn(() => ({ status: 'reserved' as const, reservation }));
    const releaseReservation = vi.fn();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'https://openrouter.ai/api/v1/chat/completions') {
        if (init?.body) requestBodies.push(String(init.body));
        notifyChatStarted();
        return chatResponse;
      }
      return new Response(null, { status: 404 });
    });
    const fetchFn = fetchMock as typeof fetch;
    const service = new RecurseService({
      apiKey: 'test',
      researchModel: 'test/model',
      conversationModel: 'test/model',
      builds: {
        preflight: () => null,
        reserve,
        releaseReservation,
        start: buildStart,
      },
      check: vi.fn(async () => ({ text: '' })),
      fetchFn,
    });
    const request = {
      feature: 'skills $& $$',
      source: 'antigravity' as const,
      username: 'tester',
      channelId: 'channel',
      envelope: { ephemeral: false, voice: false, parentChannelId: 'channel' } as unknown as Envelope,
    };
    const openThread = vi.fn(async () => ({ channelId: 'thread', send: vi.fn(async () => {}) }));

    const first = service.start(request, openThread);
    await chatStarted;
    await expect(service.start(request, openThread)).resolves.toEqual({ status: 'busy' });
    expect(reserve).toHaveBeenCalledOnce();
    expect(
      fetchMock.mock.calls.filter(([input]) => String(input) === 'https://openrouter.ai/api/v1/chat/completions'),
    )
      .toHaveLength(1);

    resolveChat(
      Response.json({
        choices: [{ message: { content: spec } }],
        usage: { cost: 0.12 },
      }),
    );
    await expect(first).resolves.toEqual({ status: 'started' });
    expect(buildStart.mock.calls[0]?.[2]).toBe(reservation);
    const requestBody = JSON.parse(requestBodies[0]!) as {
      messages: { role: string; content: string }[];
    };
    expect(requestBody.messages.find((message) => message.role === 'system')?.content).toContain(
      'Feature: skills $& $$',
    );
    expect(buildStart.mock.calls[0]?.[0].task).toContain(spec.trim());
    expect(releaseReservation).toHaveBeenCalledWith(reservation);
    expect(openThread).toHaveBeenCalledOnce();
  });

  it('logs research-loop failure and reports fallback metadata', async () => {
    const spec = '# Skills\n\n## Sources\nhttps://antigravity.google/docs';
    let chatCalls = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === 'https://openrouter.ai/api/v1/chat/completions') {
        chatCalls += 1;
        if (chatCalls === 1) return Response.json({ error: 'failed' }, { status: 502 });
        return Response.json({
          choices: [{ message: { content: spec } }],
          usage: { cost: 0.08 },
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const log = vi.fn();
    const buildStart = vi.fn(
      async (_request: BuildRequest, _ack: () => Promise<unknown>, _token?: BuildReservation) =>
        ({ status: 'started' as const }),
    );
    const researchResult = vi.fn();
    const service = new RecurseService({
      apiKey: 'test-secret',
      researchModel: 'test/model',
      conversationModel: 'test/model',
      builds: {
        preflight: () => null,
        reserve: () => ({ status: 'reserved', reservation: Symbol('recurse-build') }),
        releaseReservation: vi.fn(),
        start: buildStart,
      },
      check: vi.fn(async () => ({ text: '' })),
      fetchFn,
      log,
      onResearchResult: researchResult,
    });
    const openThread = vi.fn(async () => ({ channelId: 'thread', send: vi.fn(async () => {}) }));
    const result = await service.start(
      {
        feature: 'skills',
        source: 'antigravity',
        username: 'tester',
        channelId: 'channel',
        envelope: { ephemeral: false, voice: false, parentChannelId: 'channel' } as unknown as Envelope,
      },
      openThread,
    );

    expect(result).toEqual({ status: 'started' });
    expect(log).toHaveBeenCalledWith('recurse research loop failed', { error: 'OpenRouter 502' });
    expect(JSON.stringify(log.mock.calls)).not.toContain(spec);
    expect(researchResult).toHaveBeenCalledWith({
      spec,
      research: { costUsd: 0.08, steps: 1, fellBack: true },
    });
    expect(openThread).toHaveBeenCalledWith(
      'recurse-skills',
      expect.any(String),
      spec,
      { costUsd: 0.08, steps: 1, fellBack: true },
    );
  });

  it('chunks automated check output sent to the recurse thread', async () => {
    const spec = '# Skills\n\n## Sources\nhttps://antigravity.google/docs\n';
    const checkText = 'check output '.repeat(600);
    const threadMessages: string[] = [];
    const buildStart = vi.fn(async (_request: BuildRequest) => ({ status: 'started' as const }));
    const reservation = Symbol('recurse-build');
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === 'https://openrouter.ai/api/v1/chat/completions') {
        return Response.json({ choices: [{ message: { content: spec } }], usage: { cost: 0.02 } });
      }
      if (String(input).endsWith('/issues/1/comments')) return Response.json({});
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const service = new RecurseService({
      apiKey: 'test',
      githubToken: 'github-token',
      researchModel: 'test/model',
      conversationModel: 'test/model',
      builds: {
        preflight: () => null,
        reserve: () => ({ status: 'reserved', reservation }),
        releaseReservation: vi.fn(),
        start: buildStart,
      },
      check: vi.fn(async () => ({ text: checkText })),
      fetchFn,
    });
    const send = vi.fn(async (content: string) => {
      threadMessages.push(content);
    });
    const openThread = vi.fn(async () => ({ channelId: 'thread', send }));

    await expect(
      service.start(
        {
          feature: 'skills',
          source: 'antigravity',
          username: 'tester',
          channelId: 'channel',
          envelope: { ephemeral: false, voice: false, parentChannelId: 'channel' } as unknown as Envelope,
        },
        openThread,
      ),
    ).resolves.toEqual({ status: 'started' });
    await buildStart.mock.calls[0]![0].onOpened?.('https://github.com/org/web/pull/1');

    expect(threadMessages.length).toBeGreaterThan(1);
    expect(threadMessages.every((message) => message.length <= 2_000)).toBe(true);
    expect(threadMessages.join('')).toBe(`${RECURSE_CHECK_HEADER}\n\n${checkText}`);
  });

  it('reports the exact 24,000-character spec limit', async () => {
    const spec = 'x'.repeat(24_001);
    const reservation = Symbol('recurse-build');
    const buildStart = vi.fn(
      async (_request: BuildRequest, _ack: () => Promise<unknown>, _token?: BuildReservation) =>
        ({ status: 'started' as const }),
    );
    const releaseReservation = vi.fn();
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === 'https://openrouter.ai/api/v1/chat/completions') {
        return Response.json({ choices: [{ message: { content: spec } }], usage: { cost: 0.12 } });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const openThread = vi.fn(async () => ({ channelId: 'thread', send: vi.fn(async () => {}) }));
    const service = new RecurseService({
      apiKey: 'test',
      researchModel: 'test/model',
      conversationModel: 'test/model',
      builds: {
        preflight: () => null,
        reserve: () => ({ status: 'reserved', reservation }),
        releaseReservation,
        start: buildStart,
      },
      check: vi.fn(async () => ({ text: '' })),
      fetchFn,
    });

    await expect(
      service.start(
        {
          feature: 'skills',
          source: 'antigravity',
          username: 'tester',
          channelId: 'channel',
          envelope: { ephemeral: false, voice: false, parentChannelId: 'channel' } as unknown as Envelope,
        },
        openThread,
      ),
    ).resolves.toEqual({
      status: 'invalid',
      error: 'research spec exceeded 24,000 characters (24001)',
    });
    expect(openThread).not.toHaveBeenCalled();
    expect(buildStart).not.toHaveBeenCalled();
    expect(releaseReservation).toHaveBeenCalledWith(reservation);
  });

  it('returns a distinct empty-spec error after an empty fallback response', async () => {
    let chatCalls = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === 'https://openrouter.ai/api/v1/chat/completions') {
        chatCalls += 1;
        if (chatCalls === 1) return Response.json({ error: 'failed' }, { status: 502 });
        return Response.json({
          choices: [{ message: { content: '' } }],
          usage: { cost: 0.04 },
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const researchResult = vi.fn();
    const buildStart = vi.fn(
      async (_request: BuildRequest, _ack: () => Promise<unknown>, _token?: BuildReservation) =>
        ({ status: 'started' as const }),
    );
    const service = new RecurseService({
      apiKey: 'test',
      researchModel: 'test/model',
      conversationModel: 'test/model',
      builds: {
        preflight: () => null,
        reserve: () => ({ status: 'reserved', reservation: Symbol('recurse-build') }),
        releaseReservation: vi.fn(),
        start: buildStart,
      },
      check: vi.fn(async () => ({ text: '' })),
      fetchFn,
      onResearchResult: researchResult,
    });

    await expect(
      service.start(
        {
          feature: 'skills',
          source: 'antigravity',
          username: 'tester',
          channelId: 'channel',
          envelope: { ephemeral: false, voice: false, parentChannelId: 'channel' } as unknown as Envelope,
        },
        vi.fn(),
      ),
    ).resolves.toEqual({ status: 'invalid', error: 'research spec was empty' });
    expect(researchResult).toHaveBeenCalledWith({
      spec: '',
      research: { costUsd: 0.04, steps: 1, fellBack: true },
    });
    expect(buildStart).not.toHaveBeenCalled();
  });
});
