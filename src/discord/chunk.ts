import { prettify } from './prettify.js';

export const DISCORD_LIMIT = 2000;

/** Formats DSLs, then splits on line boundaries where possible and keeps code fences balanced across chunks. */
export function chunk(text: string, limit = DISCORD_LIMIT): string[] {
  const out: string[] = [];
  const room = limit - 8;
  let cur = '';
  let fence: string | null = null;
  const flush = () => {
    if (!cur.trim() || cur === fence) return;
    out.push(fence ? `${cur}\n\`\`\`` : cur);
    cur = fence ? `${fence}` : '';
  };
  for (const raw of prettify(text).split('\n')) {
    let line = raw;
    const closes = fence !== null && /^\s*```\s*$/.test(raw) && cur.length + raw.length + 1 <= limit;
    while (line.length > room - (fence ? fence.length + 1 : 0)) {
      if (room - cur.length - 1 < 2) flush();
      let take = Math.max(2, room - cur.length - 1);
      if (/[\uD800-\uDBFF]/.test(line[take - 1]!)) take--;
      cur += (cur ? '\n' : '') + line.slice(0, take);
      line = line.slice(take);
      flush();
    }
    if (!closes && cur.length + line.length + 1 > room) flush();
    cur += (cur ? '\n' : '') + line;
    const m = /^\s*```(\S*)/.exec(raw);
    if (m) fence = fence ? null : `\`\`\`${m[1] ?? ''}`;
  }
  const prev = fence;
  fence = null;
  if (cur.trim() && cur !== prev) out.push(cur);
  return out;
}
