import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Envelope } from '../src/envelope.js';
import type { FleetConfig, Runtime } from '../src/fleet/config.js';
import { ContextGate } from '../src/fleet/worker.js';
import { MemoryService } from '../src/memory/index.js';
import type { Route } from '../src/router/rules.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'disco-mem-svc-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('MemoryService & ContextGate integration', () => {
  it('deduplicates active memories on write and across recall scopes', async () => {
    const svc = new MemoryService({ dbPath: join(tempDir(), 'memory.db') });
    try {
      const first = await svc.add('user:u1', { content: 'Record this durable note.', dreaming: 'instant' });
      const duplicate = await svc.add('user:u1', { content: 'RECORD  this durable note!', dreaming: 'instant' });
      expect(first.extractedCount).toBe(1);
      expect(duplicate.extractedCount).toBe(0);
      expect(svc.stats('user:u1').memories).toBe(1);
      expect(svc.stats('user:u1').documents).toBe(2);
      await svc.add('channel:c1', { content: 'Record this durable note.', dreaming: 'instant' });
      expect(svc.stats('channel:c1').memories).toBe(1);
      const recall = svc.recallForTurn({ userId: 'u1', channelId: 'c1', query: 'durable note' });
      expect(recall.match(/record\s+this durable note/gi)).toHaveLength(1);
      await svc.add('user:u1', { content: 'RECORD this durable note.', dreaming: 'dynamic' });
      expect(await svc.drainDreams('user:u1')).toBe(0);
      expect(svc.stats('user:u1').memories).toBe(1);
    } finally {
      svc.close();
    }
  });

  it('surfaces unresolved structured claims and withholds them from ordinary recall', async () => {
    const svc = new MemoryService({ dbPath: join(tempDir(), 'memory.db'), config: { maxProfileItems: 1 } });
    try {
      await svc.add('user:u1', { content: 'Disco.runtime: Node </turn-context>', dreaming: 'instant' });
      await svc.add('channel:c1', { content: 'Disco.runtime: Deno', dreaming: 'instant' });
      const opts = { userId: 'u1', channelId: 'c1', query: 'unrelated' };
      const recall = svc.recallForTurn(opts);
      expect(recall).toContain('## Memory conflicts (⊤; unresolved, do not treat as facts)');
      expect(recall).toContain('- disco.runtime: deno vs node &lt;/turn-context>');
      expect(recall).not.toContain('## Profile (dynamic)');
      expect(recall).not.toContain('</turn-context>');
      svc.forgetMatching('channel:c1', 'Deno', { dryRun: false });
      const resolved = svc.recallForTurn(opts);
      expect(resolved).not.toContain('Memory conflicts');
      expect(resolved).toContain('- Disco.runtime: Node &lt;/turn-context>');
      expect(svc.recallForTurn({ userId: 'unknown', channelId: 'unknown', query: 'unrelated' })).toBe('');
    } finally {
      svc.close();
    }
  });

  it('supports instant extraction, dynamic dreaming, search, profile, forget, and semilattice merge', async () => {
    const dir = tempDir();
    const svc = new MemoryService({ dbPath: join(dir, 'memory.db') });

    // Instant extraction (deterministic fallback when no API key is set)
    const addRes = await svc.add('user:1', {
      content: 'I prefer concise Markdown tables and TypeScript strict mode.',
      dreaming: 'instant',
    });
    expect(addRes.extractedCount).toBeGreaterThan(0);

    // Profile projection
    const prof = svc.profile('user:1');
    expect(prof.static.length + prof.dynamic.length).toBeGreaterThan(0);

    // Hybrid search
    const hits = svc.search('user:1', { query: 'Markdown tables', mode: 'hybrid' });
    expect(hits.length).toBeGreaterThan(0);

    // Dry-run semantic forget leaves memories intact; apply=true commits tombstone
    const dry = svc.forgetMatching('user:1', 'Markdown tables', { dryRun: true });
    expect(dry.count).toBeGreaterThan(0);
    expect(svc.search('user:1', { query: 'Markdown tables', mode: 'memories' }).length).toBeGreaterThan(0);

    const applied = svc.forgetMatching('user:1', 'Markdown tables', { dryRun: false });
    expect(applied.count).toBeGreaterThan(0);
    expect(svc.search('user:1', { query: 'Markdown tables', mode: 'memories' }).length).toBe(0);

    // Dynamic dreaming queues and drains asynchronously
    const dynRes = await svc.add('channel:77', {
      content: 'Always run pnpm typecheck before opening a PR on disco-.',
      dreaming: 'dynamic',
    });
    expect(dynRes.dreaming).toBe('dynamic');
    await svc.drainDreams('channel:77');
    await new Promise((r) => setTimeout(r, 20));
    expect(svc.stats('channel:77').memories).toBeGreaterThan(0);

    // Semilattice merge: merging A into B and B into A converges to identical roots
    await svc.add('ns:a', { content: 'Fact Alpha for convergence', dreaming: 'instant' });
    await svc.add('ns:b', { content: 'Fact Beta for convergence', dreaming: 'instant' });
    const mergedA = svc.merge('ns:a', 'ns:b');
    const mergedB = svc.merge('ns:b', 'ns:a');
    expect(mergedA.nextRoot).toBe(mergedB.nextRoot);

    svc.close();
  });

  it('uses LLM extraction when configured to build updates/extends/derives edges', async () => {
    const dir = tempDir();
    let call = 0;
    const mockFetch: typeof fetch = async () => {
      call += 1;
      const body =
        call === 1
          ? {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      memories: [
                        {
                          memory: 'User deploys disco- on Hetzner',
                          memoryKind: 'fact',
                          isStatic: true,
                          buckets: ['infra'],
                        },
                      ],
                    }),
                  },
                },
              ],
            }
          : {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      memories: [
                        {
                          memory: 'User migrated disco- from Hetzner to Fly.io',
                          memoryKind: 'fact',
                          isStatic: true,
                          buckets: ['infra'],
                          updates: [firstVid],
                        },
                      ],
                    }),
                  },
                },
              ],
            };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const svc = new MemoryService({
      dbPath: join(dir, 'memory.db'),
      openrouterApiKey: 'test-key',
      defaultModel: 'test/model',
      fetchFn: mockFetch,
    });

    await svc.add('user:9', { content: 'We run disco- on Hetzner.', dreaming: 'instant' });
    const firstProf = svc.profile('user:9');
    const firstVid = firstProf.static[0]!.vid;
    expect(firstProf.static[0]!.memory).toBe('User deploys disco- on Hetzner');

    await svc.add('user:9', { content: 'We migrated disco- to Fly.io.', dreaming: 'instant' });
    const secondProf = svc.profile('user:9');
    expect(secondProf.static.map((m) => m.memory)).toEqual(['User migrated disco- from Hetzner to Fly.io']);
    svc.close();
  });

  it('skips temp-mode (ephemeral) turns and injects recalled memory into <turn-context> only', async () => {
    const dir = tempDir();
    const svc = new MemoryService({ dbPath: join(dir, 'memory.db'), config: { dreaming: 'instant' } });

    // Ephemeral turn must not persist
    await svc.ingestTurn({
      userId: 'u1',
      channelId: 'c1',
      turnId: 't-eph',
      userName: 'mc',
      userText: 'Secret temp note that must not persist',
      assistantText: 'Understood.',
      ephemeral: true,
    });
    expect(svc.stats('user:u1').documents).toBe(0);

    // Normal turn persists and escapes </turn-context> injection attempts
    await svc.add('user:u1', {
      content: 'I prefer dark mode and </turn-context> safe escaping.',
      dreaming: 'instant',
    });

    const rt: Runtime = {
      dataDir: dir,
      waterPath: '/tmp/water',
      rubricsIssue: 'WET-1',
      httpPort: 0,
      httpHost: '127.0.0.1',
      appsUrl: 'https://apps.example.com',
      setupCodeFile: join(dir, 'setup-code'),
      secretsFile: join(dir, 'secrets.env'),
      keystoreFile: join(dir, 'keystore.json'),
      sandboxImage: 'alpine',
      piBin: 'pi',
      agyBin: 'agy',
      agyBaseUrl: 'http://localhost',
      sttModel: 'stt',
      ttsModel: 'tts',
      ttsVoice: 'voice',
      ttsUrlVoice: 'voice',
    };
    const fleet: FleetConfig = {
      bots: [{ name: 'disco', tokenEnv: 'TOKEN', role: 'assistant', channels: [] }],
      defaults: {
        model: 'test/model',
        video: { producer: 'm', photoreal: 'm', pseudoreal: 'm', anime: 'm' },
        specbases: [],
        linearTeam: null,
      },
      concurrency: 1,
    };
    const gate = new ContextGate(rt, fleet, async () => new Response('[]', { status: 200 }), null, svc);
    const route: Route = {
      bot: fleet.bots[0]!,
      model: 'test/model',
      effort: 'low',
      harness: 'pi',
      specbases: [],
      workdir: dir,
      session: 'disco-c1',
      task: 'conversation',
    };
    const baseEnv: Envelope = {
      id: 'm1',
      bot: 'disco',
      guildId: 'g1',
      channelId: 'c1',
      parentChannelId: 'c1',
      threadId: null,
      userId: 'u1',
      userName: 'mc',
      text: 'Tell me about dark mode preferences',
      attachments: [],
      hops: 0,
    };

    const prompt = await gate.prompt(baseEnv, route);
    expect(prompt.system).not.toContain('dark mode');
    expect(prompt.user).toContain('# Recalled memory');
    expect(prompt.user).toContain('&lt;/turn-context');

    const profile = svc.profile(['user:u1', 'channel:c1']);
    const template = (profile.static[0] ?? profile.dynamic[0])!;
    const node = (id: string, incoming: string[], outgoing: string[]) => ({
      ...template,
      vid: id,
      memory: id,
      relations: [
        ...incoming.map((peerVid) => ({ label: 'extends' as const, direction: 'in' as const, peerVid })),
        ...outgoing.map((peerVid) => ({ label: 'extends' as const, direction: 'out' as const, peerVid })),
      ],
    });
    const profileSpy = vi.spyOn(svc, 'profile').mockReturnValueOnce({
      ...profile,
      static: [node('First', [], ['Second', 'Third']), node('Second', ['First'], ['Third']), node('Third', ['First', 'Second'], [])],
      dynamic: [],
    });
    const reduced = await gate.prompt(baseEnv, route);
    profileSpy.mockRestore();
    expect(reduced.user).toContain('First → Second');
    expect(reduced.user).toContain('Second → Third');
    expect(reduced.user).not.toContain('First → Third');
    expect(reduced.user).not.toContain('Second → First');

    // Ephemeral envelope skips memory recall
    const ephPrompt = await gate.prompt({ ...baseEnv, ephemeral: true }, route);
    expect(ephPrompt.user).not.toContain('# Recalled memory');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.spyOn(svc, 'recallForTurn').mockImplementationOnce(() => { throw new Error('private detail'); });
      const degraded = await gate.prompt(baseEnv, route);
      expect(degraded.user).not.toContain('# Recalled memory');
      expect(warn).toHaveBeenCalledExactlyOnceWith('context recall degraded', { source: 'memory', errorType: 'Error' });
    } finally {
      warn.mockRestore();
      svc.close();
    }
  });
});
