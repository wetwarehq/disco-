import { crawl } from './parse.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const url = args[0];
  if (!url) {
    process.stdout.write(JSON.stringify({ error: 'URL is required' }));
    process.exitCode = 1;
    return;
  }
  let pages = 8;
  for (let index = 1; index < args.length; index += 1) {
    if (args[index] !== '--pages') continue;
    const value = Number(args[index + 1]);
    if (Number.isFinite(value)) pages = Math.max(1, Math.min(20, Math.floor(value)));
    index += 1;
  }
  try {
    const result = await crawl(url, { maxPages: pages });
    process.stdout.write(JSON.stringify({ ...result, pages: result.pages.map((page) => ({ ...page, markdown: '' })) }));
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    process.exitCode = 1;
  }
}

void main();
