import { pathToFileURL } from 'node:url';
import { loadRuntime } from './fleet/config.js';
import { issueCode } from './http/setup.js';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runtime = loadRuntime();
  const code = issueCode(runtime.setupCodeFile, 30 * 60_000);

  process.stdout.write(`${code}\nhttps://disco.getwetware.xyz/setup\n`);
}
