import { prettify } from './prettify.js';

export const DISCORD_LIMIT = 2000;

/** Formats DSLs, then splits on line boundaries where possible and keeps code fences balanced across chunks. */
export function chunk(text: string, limit = DISCORD_LIMIT): string[] {
  const out: string[] = [];
  const room = limit - 8;
  let cur = '';
  let fence: string | null = null;
  const flush = () => {
    if (!cur.trim()) return;
    out.push(fence ? `${cur}\n\`\`\`` : cur);
    cur = fence ? `${fence}` : '';
  };
  for (const raw of prettify(text).split('\n')) {
    let line = raw;
    while (line.length > room) {
      const take = Math.max(1, room - cur.length - 1);
      cur += (cur ? '\n' : '') + line.slice(0, take);
      line = line.slice(take);
      flush();
    }
    if (cur.length + line.length + 1 > room) flush();
    cur += (cur ? '\n' : '') + line;
    const m = /^\s*```(\S*)/.exec(raw);
    if (m) fence = fence ? null : `\`\`\`${m[1] ?? ''}`;
  }
  const prev = fence;
  fence = null;
  if (cur.trim() && cur !== prev) out.push(cur);
  return out;
}
