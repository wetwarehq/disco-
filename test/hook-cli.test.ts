import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const available = spawnSync('sh', ['-c', 'command -v curl >/dev/null 2>&1'], { stdio: 'ignore' }).status === 0;
const script = fileURLToPath(new URL('../bin/disco', import.meta.url));
const servers: Server[] = [];
const tempDirs: string[] = [];

async function listen() {
  const requests: { body: Record<string, unknown>; authorization: string | undefined; accept: string | undefined }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    requests.push({
      body,
      authorization: req.headers.authorization,
      accept: req.headers.accept,
    });
    if (body.cmd === 'image') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('Midjourney prompt (anime): a blue bird --niji --ar 16:9');
      return;
    }
    if (body.cmd === 'video') {
      res.writeHead(200, {
        'content-type': 'video/mp4',
        'content-disposition': 'attachment; filename="video.mp4"',
      });
      res.end('video bytes');
      return;
    }
    let output = 'plain reply';
    if (req.headers.accept === 'application/json') {
      if (body.cmd === 'explain') {
        const args = body.args as Record<string, unknown>;
        output =
          args.target === 'question without a page'
            ? JSON.stringify({ output: 'explained' })
            : JSON.stringify({ output: 'explained', context_md: '# Parsed page' });
      } else {
        output = JSON.stringify({ reply: 'json reply' });
      }
    }
    res.writeHead(200, {
      'content-type': req.headers.accept === 'application/json' ? 'application/json' : 'text/plain',
      ...(req.headers.accept === 'text/plain' ? { 'x-disco-echo': 'failed' } : {}),
    });
    res.end(output);
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });
  servers.push(server);
  const address = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

function runCli(
  url: string,
  tempDir: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', [script, ...args], {
      cwd: tempDir,
      env: {
        ...process.env,
        DISCO_URL: url,
        DISCO_HOOK_TOKEN: 'cli-test-token',
        TMPDIR: tempDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!available)('bin/disco', () => {
  it('sends wallet invest with its amount, and requires an amount and channel', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-autoinvest-'));
    tempDirs.push(tempDir);
    const { url, requests } = await listen();
    const result = await runCli(url, tempDir, ['wallet', 'invest', 'WETH', '--usd', '5', '--channel', '123']);
    expect(result.code).toBe(0);
    expect(requests[0]!.body).toMatchObject({
      cmd: 'wallet',
      channel: '123',
      args: { op: 'invest', ticker: 'WETH', budget_usd: '5' },
    });
    expect((await runCli(url, tempDir, ['wallet', 'invest', 'WETH', '--channel', '123'])).code).toBe(2);
    expect((await runCli(url, tempDir, ['wallet', 'invest', 'WETH', '--usd', '5'])).code).toBe(2);
    expect(requests).toHaveLength(1);
});

  it('packs repeatable video URL and local-file references', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-video-refs-'));
    tempDirs.push(tempDir);
    const image = join(tempDir, 'portrait.png');
    writeFileSync(image, Buffer.from('png-bytes'));
    const { url, requests } = await listen();
    const result = await runCli(url, tempDir, [
      'video',
      'animate the portrait',
      '--ref',
      'https://cdn.example.test/landscape.jpg',
      '--ref',
      image,
      '--out',
      join(tempDir, 'video.mp4'),
    ]);
    expect(result.code).toBe(0);
    expect(requests[0]?.body).toMatchObject({
      cmd: 'video',
      args: {
        prompt: 'animate the portrait',
        references: [
          { url: 'https://cdn.example.test/landscape.jpg', name: 'landscape.jpg' },
          { dataUrl: `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`, name: 'portrait.png' },
        ],
      },
    });
  });

  it('sends a large local image reference without passing the JSON body as an argument', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-large-video-ref-'));
    tempDirs.push(tempDir);
    const image = join(tempDir, 'large.png');
    const imageBytes = Buffer.alloc(200 * 1024, 0x5a);
    writeFileSync(image, imageBytes);
    const { url, requests } = await listen();
    const result = await runCli(url, tempDir, [
      'video',
      'animate this image',
      '--ref',
      image,
      '--out',
      join(tempDir, 'video.mp4'),
    ]);

    expect(result.code).toBe(0);
    const args = requests[0]?.body.args as Record<string, unknown>;
    const references = args.references as { dataUrl: string }[];
    expect(Buffer.from(references[0]!.dataUrl.split(',')[1]!, 'base64')).toEqual(imageBytes);
  });

  it('packs top-level video directory references and requires explicit opt-in', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-video-dir-'));
    const refsDir = join(tempDir, 'refs');
    mkdirSync(refsDir);
    tempDirs.push(tempDir);
    writeFileSync(join(refsDir, 'b.txt'), 'Blue sky');
    writeFileSync(join(refsDir, 'a.png'), Buffer.from('image'));
    const { url, requests } = await listen();

    const rejected = await runCli(url, tempDir, ['video', '--ref-dir', refsDir]);
    expect(rejected.code).toBe(2);
    expect(requests).toHaveLength(0);

    const packed = await runCli(url, tempDir, [
      'video',
      '--ref-dir',
      refsDir,
      '--allow-directory-inputs',
      '--out',
      join(tempDir, 'video.mp4'),
    ]);
    expect(packed.code).toBe(0);
    expect(requests[0]?.body).toMatchObject({
      cmd: 'video',
      args: {
        references: [
          { dataUrl: `data:image/png;base64,${Buffer.from('image').toString('base64')}`, name: 'a.png' },
          { text: 'Blue sky', name: 'b.txt' },
        ],
      },
    });
  });

  it('skips unsupported files in video reference directories but rejects them as explicit references', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-video-unsupported-ref-'));
    const refsDir = join(tempDir, 'refs');
    mkdirSync(refsDir);
    tempDirs.push(tempDir);
    const image = join(refsDir, 'a.png');
    const unsupported = join(refsDir, 'b.bin');
    writeFileSync(image, Buffer.from('image'));
    writeFileSync(unsupported, Buffer.from('unsupported'));
    const { url, requests } = await listen();

    const explicit = await runCli(url, tempDir, ['video', '--ref', unsupported]);
    expect(explicit.code).toBe(2);
    expect(requests).toHaveLength(0);

    const packed = await runCli(url, tempDir, [
      'video',
      '--ref-dir',
      refsDir,
      '--allow-directory-inputs',
      '--out',
      join(tempDir, 'video.mp4'),
    ]);
    expect(packed.code).toBe(0);
    const args = requests[0]?.body.args as Record<string, unknown>;
    expect(args.references).toHaveLength(1);
  });

  it('parses recurse feature, source, and optional repository arguments', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-recurse-'));
    tempDirs.push(tempDir);
    const { url, requests } = await listen();
    const result = await runCli(url, tempDir, [
      'recurse',
      'skills',
      '--source',
      'antigravity',
      '--repo',
      'wetwareorg/web',
    ]);
    expect(result.code).toBe(0);
    expect(requests[0]?.body).toEqual({
      cmd: 'recurse',
      args: { feature: 'skills', source: 'antigravity', repo: 'wetwareorg/web' },
    });
    const withoutRepo = await runCli(url, tempDir, ['recurse', 'skills', '--source', 'prime-intellect']);
    expect(withoutRepo.code).toBe(0);
    expect(requests[1]?.body).toEqual({
      cmd: 'recurse',
      args: { feature: 'skills', source: 'prime-intellect' },
    });
    expect((await runCli(url, tempDir, ['recurse', 'skills', '--source', 'agora'])).code).toBe(0);
    expect(requests[2]?.body).toEqual({
      cmd: 'recurse',
      args: { feature: 'skills', source: 'agora' },
    });
    expect(await runCli(url, tempDir, ['recurse', 'skills'])).toMatchObject({ code: 2 });
    expect(await runCli(url, tempDir, ['recurse', 'skills', '--source', 'invalid'])).toMatchObject({ code: 2 });
    expect(requests).toHaveLength(3);
  });

  it('round-trips escaped and Unicode arguments, sends the token in a header, and saves file output', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-'));
    tempDirs.push(tempDir);
    const { url, requests } = await listen();
    const text = 'quotes " backslash \\ newline\n tab\t return\r control\u0001 Unicode café 𝑞';

    const plain = await runCli(url, tempDir, ['ask', text, '--session', 'terminal-1', '--channel', '1576533669923917885']);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toBe('plain reply');
    expect(plain.stderr).toBe('disco: Discord echo failed\n');
    expect(requests[0]?.authorization).toBe('Bearer cli-test-token');
    expect(requests[0]?.accept).toBe('text/plain');
    expect(requests[0]?.body).toEqual({
      cmd: 'ask',
      args: { text, session: 'terminal-1' },
      channel: '1576533669923917885',
    });

    const json = await runCli(url, tempDir, ['ask', 'json mode', '--json']);
    expect(json.code).toBe(0);
    expect(json.stdout).toBe('{"reply":"json reply"}');
    expect(requests[1]?.accept).toBe('application/json');

    const image = await runCli(url, tempDir, ['image', 'blue bird', '--style', 'anime']);
    expect(image.code).toBe(0);
    expect(image.stdout.trim()).toBe('Midjourney prompt (anime): a blue bird --niji --ar 16:9');
    expect(requests[2]?.accept).toBe('text/plain');
    expect(requests[2]?.body).toMatchObject({ cmd: 'image', args: { prompt: 'blue bird', style: 'anime' } });

    const outRejected = await runCli(url, tempDir, ['image', 'blue bird', '--out', join(tempDir, 'image.png')]);
    expect(outRejected.code).toBe(2);
    expect(outRejected.stderr).toContain('--out requires a file for video');
  });

  it('sends rubric names and targets as JSON arguments', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-rubric-'));
    tempDirs.push(tempDir);
    const { url, requests } = await listen();
    const scored = await runCli(url, tempDir, ['rubric', 'from-core', 'target text']);
    expect(scored.code).toBe(0);
    expect(requests[0]?.body).toEqual({ cmd: 'rubric', args: { name: 'from-core', target: 'target text' } });

    const listed = await runCli(url, tempDir, ['rubrics']);
    expect(listed.code).toBe(0);
    expect(requests[1]?.body).toEqual({ cmd: 'rubrics', args: {} });
  });

  it('sends news with an optional operation', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-news-'));
    tempDirs.push(tempDir);
    const { url, requests } = await listen();
    expect((await runCli(url, tempDir, ['news'])).code).toBe(0);
    expect(requests[0]?.body).toEqual({ cmd: 'news', args: {} });
    expect((await runCli(url, tempDir, ['news', 'poll'])).code).toBe(0);
    expect(requests[1]?.body).toEqual({ cmd: 'news', args: { op: 'poll' } });
    const rejected = await runCli(url, tempDir, ['news', 'delete']);
    expect(rejected.code).toBe(2);
    expect(rejected.stderr).toContain('unknown news operation');
  });

  it('sends explain, check and confirm arguments to the hook', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-analyze-'));
    tempDirs.push(tempDir);
    const { url, requests } = await listen();

    expect((await runCli(url, tempDir, ['explain', 'a GitHub PR'])).code).toBe(0);
    expect((await runCli(url, tempDir, ['check', 'a Linear issue'])).code).toBe(0);
    expect((await runCli(url, tempDir, ['confirm', 'a claim', '--depth', 'deep'])).code).toBe(0);

    expect(requests[0]?.body).toEqual({ cmd: 'explain', args: { target: 'a GitHub PR' } });
    expect(requests[1]?.body).toEqual({ cmd: 'check', args: { target: 'a Linear issue' } });
    expect(requests[2]?.body).toEqual({ cmd: 'confirm', args: { claim: 'a claim', depth: 'deep' } });
  });

  it('sends Linear operations and repeatable labels as structured arguments', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-linear-'));
    tempDirs.push(tempDir);
    const { url, requests } = await listen();

    const update = await runCli(url, tempDir, [
      'linear', 'update', 'wet-198',
      '--status', 'In Review',
      '--priority', 'high',
      '--add-label', 'bug, urgent',
      '--add-label', 'infra',
      '--remove-label', 'old "label"',
      '--project', 'none',
      '--cycle', 'none',
      '--due', 'none',
      '--estimate', 'none',
      '--parent', 'none',
    ]);
    expect(update.code).toBe(0);
    expect(requests[0]?.body).toEqual({
      cmd: 'linear',
      args: {
        op: 'update',
        issue: 'wet-198',
        status: 'In Review',
        priority: 'high',
        addLabels: ['bug, urgent', 'infra'],
        removeLabels: ['old "label"'],
        project: 'none',
        cycle: 'none',
        due: 'none',
        estimate: 'none',
        parent: 'none',
      },
    });

    const clearDescription = await runCli(url, tempDir, ['linear', 'update', 'wet-198', '--description', '']);
    expect(clearDescription.code).toBe(0);
    expect(requests[1]?.body).toEqual({
      cmd: 'linear',
      args: { op: 'update', issue: 'wet-198', description: '' },
    });

    const edited = await runCli(url, tempDir, [
      'linear', 'edit-comment', '--comment', 'https://linear.app/issue/WET-198#comment-abc', '--text', 'Updated',
    ]);
    expect(edited.code).toBe(0);
    expect(requests[2]?.body).toEqual({
      cmd: 'linear',
      args: { op: 'edit-comment', comment: 'https://linear.app/issue/WET-198#comment-abc', text: 'Updated' },
    });
  });

  it('writes parsed context with --md while printing the command output', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-md-'));
    tempDirs.push(tempDir);
    const { url, requests } = await listen();
    const markdownFile = join(tempDir, 'context.md');
    const result = await runCli(url, tempDir, ['explain', 'Explain https://example.com', '--md', markdownFile]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe('explained');
    expect(readFileSync(markdownFile, 'utf8')).toBe('# Parsed page');
    expect(requests[0]?.accept).toBe('application/json');
  });

  it('preserves successful explain and comment output when --md has no parsed context', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-md-missing-'));
    tempDirs.push(tempDir);
    const { url } = await listen();
    const markdownFile = join(tempDir, 'context.md');

    const explain = await runCli(url, tempDir, ['explain', 'question without a page', '--md', markdownFile]);
    expect(explain.code).toBe(0);
    expect(explain.stdout).toBe('explained');
    expect(explain.stderr).toContain('no parsed context to save');
    expect(existsSync(markdownFile)).toBe(false);

    const comment = await runCli(url, tempDir, ['comment', 'WET-198', 'Already done', '--md', markdownFile]);
    expect(comment.code).toBe(0);
    expect(comment.stdout).toBe('json reply');
    expect(comment.stderr).toContain('no parsed context to save');
    expect(existsSync(markdownFile)).toBe(false);
  });

  it('folds Linear operations into disco issue subcommands', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'disco-cli-issue-fold-'));
    tempDirs.push(tempDir);
    const { url, requests } = await listen();

    const created = await runCli(url, tempDir, ['issue', 'create', 'New bug', '--description', 'Details']);
    expect(created.code).toBe(0);
    expect(requests[0]?.body).toEqual({
      cmd: 'issue',
      args: { op: 'create', title: 'New bug', description: 'Details' },
    });

    const commented = await runCli(url, tempDir, ['issue', 'comment', 'WET-198', 'Folded comment']);
    expect(commented.code).toBe(0);
    expect(requests[1]?.body).toEqual({
      cmd: 'issue',
      args: { op: 'comment', issue: 'WET-198', text: 'Folded comment' },
    });

    const updated = await runCli(url, tempDir, [
      'issue', 'update', 'wet-198', '--status', 'In Review', '--add-label', 'infra',
    ]);
    expect(updated.code).toBe(0);
    expect(requests[2]?.body).toEqual({
      cmd: 'issue',
      args: { op: 'update', issue: 'wet-198', status: 'In Review', addLabels: ['infra'] },
    });
  });
});
