import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runHarness } from './agent/harness.js';
import { BotClient } from './discord/gateway.js';
import { loadFleet, loadRuntime } from './fleet/config.js';
import { ContextGate } from './fleet/worker.js';
import { Queue, type Job } from './queue/queue.js';
import { route } from './router/rules.js';

const rt = loadRuntime();
const fleet = loadFleet(process.env.FLEET_CONFIG ?? './fleet.json');
mkdirSync(rt.dataDir, { recursive: true });
const queue = new Queue(join(rt.dataDir, 'disco.db'));
const gate = new ContextGate(rt, fleet);
const stop = new AbortController();
const log = (msg: string, extra: object = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));

const speech = rt.openrouterApiKey
  ? {
      apiKey: rt.openrouterApiKey,
      sttModel: rt.sttModel,
      ttsModel: rt.ttsModel,
      ttsVoice: rt.ttsVoice,
      ttsUrl: rt.ttsUrl,
      ttsKey: rt.ttsKey,
      ttsUrlVoice: rt.ttsUrlVoice,
    }
  : null;
const bots = new Map(
  fleet.bots.map((b) => [
    b.name,
    new BotClient(b, (e, mentioned) => {
      if (!route(e, fleet, mentioned)) return;
      if (queue.enqueue(e)) pump();
    }, speech, (err) => log('voice error', { bot: b.name, error: err instanceof Error ? err.message : String(err) })),
  ]),
);

async function deliver(job: Job, text: string, from: number): Promise<void> {
  const e = job.envelope;
  await bots.get(e.bot)!.deliver(e.threadId ?? e.channelId, job.rowid, text, from, (n) => queue.markSent(job.rowid, n));
  queue.done(job.rowid);
}

async function run(job: Job): Promise<void> {
  const e = job.envelope;
  const bot = bots.get(e.bot)!;
  // Ingress already decided to answer; here the route only resolves bindings.
  const r = route(e, fleet, true)!;
  const typing = setInterval(() => void bot.typing(e.threadId ?? e.channelId).catch(() => {}), 8000);
  void bot.typing(e.threadId ?? e.channelId).catch(() => {});
  try {
    const prompt = await gate.prompt(e, r);
    const text = await runHarness(rt, r.harness, { workdir: r.workdir, session: r.session, model: r.model, prompt, signal: stop.signal });
    queue.setResponse(job.rowid, text);
    clearInterval(typing);
    if (e.voice) void bot.say(e.channelId, text);
    await deliver(job, text, 0);
  } catch (err) {
    clearInterval(typing);
    const message = err instanceof Error ? err.message : String(err);
    log('job failed', { id: e.id, error: message });
    queue.fail(job.rowid, message);
    await bot.deliver(e.threadId ?? e.channelId, job.rowid, 'That run failed. Check the daemon log for the reason.', 0, () => {}).catch(() => {});
  }
}

function pump(): void {
  if (stop.signal.aborted) return;
  for (let job = queue.claim(fleet.concurrency); job; job = queue.claim(fleet.concurrency)) {
    void run(job).finally(pump);
  }
}

await Promise.all([...bots.values()].map((b) => b.login()));
log('fleet online', { bots: [...bots.keys()] });

const { interrupted, resume } = queue.recover();
for (const j of interrupted) {
  const e = j.envelope;
  void bots.get(e.bot)?.deliver(e.threadId ?? e.channelId, j.rowid, 'I restarted while working on this, so that run was dropped. Send it again to retry.', 0, () => {}).catch(() => {});
}
for (const j of resume) void deliver(j, j.response ?? '', j.sent).catch((err) => queue.fail(j.rowid, String(err)));
pump();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    log('shutting down');
    stop.abort();
    void Promise.all([...bots.values()].map((b) => b.destroy())).finally(() => {
      queue.close();
      process.exit(0);
    });
  });
}
