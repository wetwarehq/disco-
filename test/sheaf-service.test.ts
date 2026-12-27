import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Envelope } from '../src/envelope.js';
import { loadRuntime, parseFleet } from '../src/fleet/config.js';
import { ContextGate } from '../src/fleet/worker.js';
import { route } from '../src/router/rules.js';
import { ThreadSheafService, threadKeyOf } from '../src/sheaf/index.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'disco-sheaf-test-'));
  tempDirs.push(dir);
  return dir;
}

function makeEnvelope(overrides: Partial<Envelope> = {}): Envelope {
  return {
    id: 'm1',
    bot: 'disco',
    guildId: 'guild-1',
    channelId: 'thread-1',
    parentChannelId: 'chan-1',
    threadId: 'thread-1',
    userId: 'user-1',
    userName: 'mc',
    text: 'Default message',
    attachments: [],
    hops: 0,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('ThreadSheafService', () => {
  it('propagates restricted mutual context across sibling threads and caches embeddings', async () => {
    const dir = makeTempDir();
    let embedCalls = 0;
    const mockFetch = vi.fn(async () => {
      embedCalls += 1;
      return new Response(
        JSON.stringify({
          data: [{ index: 0, embedding: [0.8, 0.6, 0.0, 0.0] }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const sheaf = new ThreadSheafService({
      dbPath: join(dir, 'sheaf.db'),
      openrouterApiKey: 'sk-test',
      knownNames: ['disco'],
      fetchFn: mockFetch,
    });

    try {
      const t1 = makeEnvelope({
        id: 'm1',
        channelId: 'thread-1',
        threadId: 'thread-1',
        text: 'For WET-198 we decided to keep src/ledger/git1.ts as the canonical join-semilattice codec.',
      });
      await sheaf.updateThread(
        t1,
        'Confirmed: WET-198 will reuse src/ledger/git1.ts and store thread stalks in SQLite WAL.',
      );

      // Query from sibling thread-2 under same parentChannelId.
      const t2 = makeEnvelope({
        id: 'm2',
        channelId: 'thread-2',
        threadId: 'thread-2',
        text: 'How should WET-198 persist thread stalks with src/ledger/git1.ts?',
      });
      const mutual = await sheaf.mutualContext(t2);
      expect(mutual).not.toBeNull();
      expect(mutual!.neighbors).toHaveLength(1);
      expect(mutual!.neighbors[0]!.discordThreadId).toBe('thread-1');
      expect(mutual!.joinedRootHex).toMatch(/^[0-9a-f]{64}$/);
      expect(mutual!.formatted).toContain('# Mutual thread context');
      expect(mutual!.formatted).toContain('<#thread-1>');
      expect(mutual!.formatted).toContain('src/ledger/git1.ts');

      // Second identical read hits SQLite embedding cache rather than OpenRouter.
      const callsAfterFirst = embedCalls;
      const mutualAgain = await sheaf.mutualContext(t2);
      expect(mutualAgain?.neighbors).toHaveLength(1);
      expect(embedCalls).toBe(callsAfterFirst);

      // Manual unlink blocks the edge immediately.
      sheaf.unlink(threadKeyOf(t1)!, threadKeyOf(t2)!);
      const afterUnlink = await sheaf.mutualContext(t2);
      expect(afterUnlink).toBeNull();
    } finally {
      sheaf.close();
    }
  });

  it('isolates ephemeral temp turns, DMs, and other parent channels in channel scope', async () => {
    const dir = makeTempDir();
    const sheaf = new ThreadSheafService({
      dbPath: join(dir, 'sheaf.db'),
      config: { scope: 'channel' },
    });

    try {
      const eph = makeEnvelope({
        channelId: 'thread-eph',
        threadId: 'thread-eph',
        ephemeral: true,
        text: 'Secret temp decision about WET-198.',
      });
      await sheaf.updateThread(eph, 'Should never be stored.');
      expect(sheaf.inspect(threadKeyOf(eph)!).stalk).toBeNull();

      const dm = makeEnvelope({
        guildId: null,
        channelId: 'dm-1',
        parentChannelId: 'dm-1',
        threadId: null,
        text: 'Private DM about WET-198.',
      });
      await sheaf.updateThread(dm, 'Also never stored.');
      expect(await sheaf.mutualContext(dm)).toBeNull();

      const priv = makeEnvelope({
        channelId: 'thread-priv',
        threadId: 'thread-priv',
        privateThread: true,
        text: 'Confidential private thread decision about WET-198.',
      });
      await sheaf.updateThread(priv, 'Must never be stored or leaked to public sibling threads.');
      expect(sheaf.inspect(threadKeyOf(priv)!).stalk).toBeNull();
      expect(await sheaf.mutualContext(priv)).toBeNull();

      // Store in chan-1, verify chan-2 does not see it under default channel scope.
      const t1 = makeEnvelope({
        parentChannelId: 'chan-1',
        channelId: 'thread-1',
        threadId: 'thread-1',
        text: 'Decision for WET-198 in chan-1 using src/ledger/git1.ts.',
      });
      await sheaf.updateThread(t1, 'Pinned WET-198 to src/ledger/git1.ts.');

      const otherChannel = makeEnvelope({
        parentChannelId: 'chan-2',
        channelId: 'thread-9',
        threadId: 'thread-9',
        text: 'Ask about WET-198 and src/ledger/git1.ts.',
      });
      expect(await sheaf.mutualContext(otherChannel)).toBeNull();
    } finally {
      sheaf.close();
    }
  });

  it('degrades gracefully when OpenRouter embeddings fail and injects safely into ContextGate', async () => {
    const dir = makeTempDir();
    const failingFetch = vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch;

    const sheaf = new ThreadSheafService({
      dbPath: join(dir, 'sheaf.db'),
      openrouterApiKey: 'sk-test',
      fetchFn: failingFetch,
    });

    try {
      const t1 = makeEnvelope({
        channelId: 'thread-1',
        threadId: 'thread-1',
        text: 'We decided WET-198 uses </turn-context> escaped safely in src/fleet/worker.ts.',
      });
      await sheaf.updateThread(t1, 'Confirmed WET-198 escapes </turn-context> in src/fleet/worker.ts.');

      const fleet = parseFleet({
        bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN', role: 'Assistant', channels: [{ channelId: 'chan-1', always: true }] }],
        integrations: { sheaf: { scope: 'channel', maxNeighbors: 3, minKernelScore: 0.2 } },
        defaults: { model: 'openrouter/test', specbases: [], linearTeam: null },
        concurrency: 2,
      });

      const rt = loadRuntime({ DATA_DIR: dir, OPENROUTER_API_KEY: 'sk-test' });
      const gate = new ContextGate(rt, fleet, failingFetch, sheaf);

      const t2 = makeEnvelope({
        channelId: 'thread-2',
        threadId: 'thread-2',
        text: 'Check WET-198 behavior in src/fleet/worker.ts.',
      });
      const r = route(t2, fleet, true)!;
      const promptWithMutual = await gate.prompt(t2, r);
      const promptWithoutMutual = await new ContextGate(rt, fleet, failingFetch, null).prompt(t2, r);

      // Prompt.system remains strictly frozen for prompt caching!
      expect(promptWithMutual.system).toBe(promptWithoutMutual.system);
      expect(promptWithMutual.user).toContain('# Mutual thread context');
      expect(promptWithMutual.user).toContain('&lt;/turn-context>');
      expect(promptWithMutual.user).not.toContain('uses </turn-context>');
    } finally {
      sheaf.close();
    }
  });

  it('detects conflicts against the current turn message and embeds the recent tail on long threads', async () => {
    const dir = makeTempDir();
    const embeddedInputs: string[] = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string | string[] };
      const text = Array.isArray(body.input) ? body.input[0] : body.input;
      if (text) embeddedInputs.push(text);
      return new Response(
        JSON.stringify({ data: [{ index: 0, embedding: [0.8, 0.6, 0.0, 0.0] }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const sheaf = new ThreadSheafService({
      dbPath: join(dir, 'sheaf.db'),
      openrouterApiKey: 'sk-test',
      fetchFn: mockFetch,
    });

    try {
      const t1 = makeEnvelope({
        channelId: 'thread-1',
        threadId: 'thread-1',
        text: 'For WET-198 we decided to keep SQLite WAL enabled for thread stalks.',
      });
      await sheaf.updateThread(t1, 'Confirmed decision for WET-198.');

      // Current message in thread-2 contradicts thread-1 without prior stored atoms in thread-2.
      const t2 = makeEnvelope({
        channelId: 'thread-2',
        threadId: 'thread-2',
        text: 'For WET-198 we decided not to use SQLite WAL for thread stalks.',
      });
      const mutual = await sheaf.mutualContext(t2);
      expect(mutual).not.toBeNull();
      expect(mutual!.tensions.length).toBeGreaterThanOrEqual(1);
      expect(mutual!.formatted).toContain('Potential cross-thread conflicts');

      // Long thread (>4000 prose chars) still embeds recent message tail.
      const longPad = 'historical context sentence about architecture and design. '.repeat(90);
      await sheaf.updateThread(t2, longPad);
      const t2Followup = makeEnvelope({
        channelId: 'thread-2',
        threadId: 'thread-2',
        text: 'Now discussing fresh canary topic zebra-quantum-lattice for WET-198.',
      });
      await sheaf.mutualContext(t2Followup);
      expect(embeddedInputs[embeddedInputs.length - 1]).toContain('zebra-quantum-lattice');
    } finally {
      sheaf.close();
    }
  });
});
