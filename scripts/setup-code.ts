import { loadRuntime } from '../src/fleet/config.js';
import { issueCode } from '../src/http/setup.js';

const runtime = loadRuntime();
const code = issueCode(runtime.setupCodeFile, 30 * 60_000);

process.stdout.write(`${code}\nhttps://disco.getwetware.xyz/setup\n`);
