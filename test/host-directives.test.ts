import { describe, expect, it, vi } from 'vitest';
import { executeHostDirectives, formatHostStatus, parseHostDirectives } from '../src/host/directives.js';
import { HostError, type HostRecord } from '../src/host/service.js';

const record = (extra: Partial<HostRecord> = {}): HostRecord =>
  ({ id: 'abc', command: 'uptime', keys: [], status: 'pending', ...extra }) as HostRecord;

describe('host directives', () => {
  it('parses run and status blocks and hides them from the reply', () => {
    const parsed = parseHostDirectives(
      'Requesting.\n```host\n[{"op":"run","command":" uptime ","keys":["A_KEY"]},{"op":"status","id":"abc"}]\n```\nDone.',
    );
    expect(parsed.directives).toEqual([
      { op: 'run', command: 'uptime', keys: ['A_KEY'] },
      { op: 'status', id: 'abc' },
    ]);
    expect(parsed.visible).toBe('Requesting.\nDone.');
    expect(parsed.malformed).toBe(0);
  });

  it('counts malformed blocks, caps the count and ignores quoted blocks', () => {
    expect(parseHostDirectives('```host\n{"op":"run"}\n```').malformed).toBe(1);
    expect(parseHostDirectives('```host\nnot json\n```').malformed).toBe(1);
    const many = JSON.stringify(Array.from({ length: 5 }, () => ({ op: 'run', command: 'id' })));
    expect(parseHostDirectives(`\`\`\`host\n${many}\n\`\`\``).directives).toHaveLength(3);
    const quoted = '````md\n```host\n{"op":"run","command":"id"}\n```\n````';
    expect(parseHostDirectives(quoted)).toEqual({ visible: quoted, directives: [], malformed: 0 });
  });

  it('requests commands and reports status without leaking unexpected errors', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(record())
      .mockRejectedValueOnce(new HostError('Key A_KEY is protected.'))
      .mockRejectedValueOnce(new Error('socket /run/x'));
    const done = record({
      status: 'done',
      result: { code: 0, signal: null, timedOut: false, truncated: false, output: 'up ``` 1 day' },
    } as Partial<HostRecord>);
    const outputs = await executeHostDirectives(
      { request, status: (id) => (id === 'abc' ? done : undefined) },
      [
        { op: 'run', command: 'uptime', keys: [] },
        { op: 'run', command: 'x', keys: ['A_KEY'] },
        { op: 'run', command: 'y', keys: [] },
        { op: 'status', id: 'abc' },
        { op: 'status', id: 'nope' },
      ],
      { channelId: '1' },
    );
    expect(request).toHaveBeenCalledWith('1', 'uptime', []);
    expect(outputs[0]).toContain('runs only after passkey approval');
    expect(outputs[1]).toBe('Host command refused: Key A_KEY is protected.');
    expect(outputs[2]).toBe('Host command request failed.');
    expect(outputs[3]).toContain('done (exit code 0)');
    expect(outputs[3]).not.toContain('up ``` 1');
    expect(outputs[3]).toBe(formatHostStatus(done));
    expect(outputs[4]).toContain('was not found');
  });
});
