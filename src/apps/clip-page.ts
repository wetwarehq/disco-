function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function clipPage(clips: { label: string; url: string }[]): string {
  const figures = clips
    .map(
      (clip, index) =>
        `<figure><figcaption>${index + 1}. ${escapeHtml(clip.label)}</figcaption><video controls playsinline preload="metadata" src="${escapeHtml(clip.url)}"></video></figure>`,
    )
    .join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Disco video options</title><style>body{margin:0;padding:16px;background:#111;color:#fff;font:16px/1.4 system-ui,sans-serif;display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr))}figure{margin:0}figcaption{margin-bottom:8px}video{width:100%;max-height:80dvh;background:#000}</style></head><body>${figures}</body></html>`;
}
