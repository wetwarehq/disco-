import { chunk, DISCORD_LIMIT } from './chunk.js';

/** Replies that would need more Discord messages than this are compacted to a preview plus an Activity. */
export const MAX_REPLY_MESSAGES = 3;
const PREVIEW_LIMIT = DISCORD_LIMIT - 240;

export function overflowsDiscord(text: string, maxMessages = MAX_REPLY_MESSAGES): boolean {
  return chunk(text).length > maxMessages;
}

export function compactReply(text: string, url: string): string {
  const preview = chunk(text, PREVIEW_LIMIT)[0] ?? '';
  return `${preview}\n\n…full reply (${text.length.toLocaleString('en-US')} chars) continues in the Activity: <${url}>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function replyPage(text: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Disco reply</title><style>body{margin:0;padding:16px;background:#111;color:#eee;font:15px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}</style></head><body><pre>${escapeHtml(text)}</pre></body></html>`;
}
