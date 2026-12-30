import { describe, expect, it } from 'vitest';
import { chunk, DISCORD_LIMIT } from '../src/discord/chunk.js';
import { compactReply, overflowsDiscord, replyPage } from '../src/discord/compact.js';

describe('reply compaction', () => {
  const long = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');

  it('flags replies that need more than three Discord messages', () => {
    expect(overflowsDiscord('short')).toBe(false);
    expect(overflowsDiscord(long)).toBe(true);
  });

  it('fits the preview and Activity link into one message', () => {
    const compact = compactReply(long, 'https://apps.example/a/disco-reply-1/');
    expect(compact.length).toBeLessThanOrEqual(DISCORD_LIMIT - 64);
    expect(chunk(compact)).toHaveLength(1);
    expect(compact).toContain('line 0 ');
    expect(compact).toContain('continues in the Activity: <https://apps.example/a/disco-reply-1/>');
  });

  it('keeps code fences balanced in the preview', () => {
    const fenced = `intro\n\`\`\`ts\n${'const a = 1;\n'.repeat(600)}\`\`\``;
    const compact = compactReply(fenced, 'https://apps.example/a/x/');
    expect((compact.match(/```/g) ?? []).length % 2).toBe(0);
  });

  it('escapes the full reply in the page', () => {
    expect(replyPage('<script>alert("x")</script>')).not.toContain('<script>alert');
  });
});
