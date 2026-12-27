import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  contextFileName,
  hasDedicatedReader,
  parseConcurrencyForTest,
  parseFirstUrl,
  parseUrl,
} from '../src/tools/parse-run.js';
import type { ParseResult } from '../src/tools/parse.js';

const result: ParseResult = {
  url: 'https://docs.example.com/page',
  title: 'Example Page',
  pages: [{ url: 'https://docs.example.com/page', title: 'Example Page', markdown: 'Body' }],
  markdown: '# Example Page\n\nBody',
  truncated: false,
};

function childProcess(): ChildProcess & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> } {
  const child = new EventEmitter() as ChildProcess & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

function spawnStub(
  output: string,
  code = 0,
): { spawnFn: typeof spawn; child: ReturnType<typeof childProcess> } {
  const child = childProcess();
  const spawnFn = vi.fn(() => {
    queueMicrotask(() => {
      child.stdout.end(output);
      child.emit('close', code, null);
    });
    return child;
  }) as unknown as typeof spawn;
  return { spawnFn, child };
}

describe('parse subprocess', () => {
  it('spawns the parser with only PATH in its environment and resolves valid JSON', async () => {
    const { spawnFn } = spawnStub(JSON.stringify(result));
    await expect(
      parseUrl('https://example.com/', {
        pages: 99,
        entry: '/fixture/parse-cli.js',
        spawnFn,
      }),
    ).resolves.toEqual(result);

    const calls = (spawnFn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const [, args, options] = calls[0] as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv; stdio: unknown },
    ];
    expect(calls[0]?.[0]).toBe(process.execPath);
    expect(args).toEqual([
      '--max-old-space-size=256',
      '--import',
      'tsx',
      '/fixture/parse-cli.js',
      'https://example.com/',
      '--pages',
      '20',
    ]);
    expect(options.env).toEqual({ PATH: process.env.PATH ?? '' });
    expect(Object.keys(options.env)).toEqual(['PATH']);
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });

  it('uses the TypeScript parser entry and tsx loader in development', async () => {
    const { spawnFn } = spawnStub(JSON.stringify(result));
    await parseUrl('https://example.com/', { spawnFn });

    const calls = (spawnFn as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const [, args] = calls[0] as unknown as [string, string[]];
    expect(args).toEqual([
      '--max-old-space-size=256',
      '--import',
      'tsx',
      fileURLToPath(new URL('../src/tools/parse-cli.ts', import.meta.url)),
      'https://example.com/',
      '--pages',
      '8',
    ]);
  });

  it('kills the child with SIGKILL on timeout and oversized stdout', async () => {
    const timeoutChild = childProcess();
    const timeoutSpawn = vi.fn(() => timeoutChild) as unknown as typeof spawn;
    await expect(parseUrl('https://example.com/', { timeoutMs: 10, spawnFn: timeoutSpawn })).rejects.toThrow(
      'parser timed out',
    );
    expect(timeoutChild.kill).toHaveBeenCalledWith('SIGKILL');

    const oversizedChild = childProcess();
    const oversizedSpawn = vi.fn(() => {
      queueMicrotask(() => oversizedChild.stdout.write('123456'));
      return oversizedChild;
    }) as unknown as typeof spawn;
    await expect(
      parseUrl('https://example.com/', { maxOutputBytes: 5, spawnFn: oversizedSpawn }),
    ).rejects.toThrow('parser output exceeded limit');
    expect(oversizedChild.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('runs at most two parser children and starts queued calls after a slot is released', async () => {
    const children = [childProcess(), childProcess(), childProcess()];
    let nextChild = 0;
    const spawnFn = vi.fn(() => children[nextChild++]!) as unknown as typeof spawn;
    const calls = children.map(() =>
      parseUrl('https://example.com/', { entry: '/fixture/parse-cli.js', spawnFn }),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(spawnFn).toHaveBeenCalledTimes(2);
    expect(parseConcurrencyForTest()).toEqual({ active: 2, queued: 1 });

    const finish = async (child: ReturnType<typeof childProcess>) => {
      const ended = new Promise<void>((resolve) => child.stdout.once('end', resolve));
      child.stdout.end(JSON.stringify(result));
      await ended;
      child.emit('close', 0, null);
    };

    await finish(children[0]!);
    await expect(calls[0]).resolves.toEqual(result);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(spawnFn).toHaveBeenCalledTimes(3);
    expect(parseConcurrencyForTest()).toEqual({ active: 2, queued: 0 });

    await Promise.all([finish(children[1]!), finish(children[2]!)]);
    await expect(Promise.all(calls)).resolves.toEqual([result, result, result]);
    expect(parseConcurrencyForTest()).toEqual({ active: 0, queued: 0 });
  });

  it('rejects with the child error field, malformed JSON and invalid result shapes', async () => {
    const failed = spawnStub(JSON.stringify({ error: 'page could not be fetched' }), 1);
    await expect(parseUrl('https://example.com/', { spawnFn: failed.spawnFn })).rejects.toThrow(
      'page could not be fetched',
    );

    const malformed = spawnStub('{');
    await expect(parseUrl('https://example.com/', { spawnFn: malformed.spawnFn })).rejects.toThrow(
      'parser returned invalid JSON',
    );

    const invalidShape = spawnStub(JSON.stringify({ url: result.url, pages: [] }));
    await expect(parseUrl('https://example.com/', { spawnFn: invalidShape.spawnFn })).rejects.toThrow(
      'parser returned invalid data',
    );
  });
});

describe('parsed URL helpers', () => {
  it.each([
    'https://x.com/alice/status/123?ref=1',
    'https://twitter.com/alice/status/123/photo/1#fragment',
    'https://github.com/owner/repo',
    'https://github.com/owner/repo/pull/12/files?x=1#diff',
    'https://github.com/owner/repo/blob/main/src/file.ts',
  ])('recognizes a dedicated reader URL: %s', (url) => {
    expect(hasDedicatedReader(url)).toBe(true);
  });

  it('only parses the first non-dedicated URL and ignores missing or dedicated URLs', async () => {
    const parse = vi.fn(async () => result);

    await expect(parseFirstUrl('Look at https://docs.example.com/a!.', parse)).resolves.toBe(result);
    expect(parse).toHaveBeenCalledWith('https://docs.example.com/a');
    await expect(parseFirstUrl('No link here', parse)).resolves.toBeNull();
    await expect(parseFirstUrl('https://github.com/owner/repo', parse)).resolves.toBeNull();
    expect(parse).toHaveBeenCalledOnce();
  });

  it('creates an ASCII-safe context filename with a title slug no longer than 40 characters', () => {
    const fileName = contextFileName({
      ...result,
      title: 'Héllo Parsing URLs and Other Things That Need to Fit in a Slug',
    });
    expect(fileName).toBe('context-docs.example.com-hello-parsing-urls-and-other-things-that.md');
    expect(fileName).toMatch(/^[\x20-\x7e]+$/);
    const titleSlug = fileName.slice('context-docs.example.com-'.length, -'.md'.length);
    expect(titleSlug.length).toBeLessThanOrEqual(40);
  });
});
