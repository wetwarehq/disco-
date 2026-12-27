import type { Envelope } from '../envelope.js';
import type { FleetConfig } from '../fleet/config.js';
import { route, type Route } from '../router/rules.js';
import type { ParseResult } from '../tools/parse.js';
import { capUtf8Text, parseFirstUrl } from '../tools/parse-run.js';
import { httpEnvelope, HttpError, type AnswerResult } from './shared.js';

export interface HttpAskDeps {
  fleet: FleetConfig;
  answer: (e: Envelope, r: Route) => Promise<AnswerResult>;
  parse?: (url: string) => Promise<ParseResult>;
}

export async function runHttpAsk(body: unknown, deps: HttpAskDeps, busy: Set<string>): Promise<AnswerResult> {
  const envelope = httpEnvelope(body, deps.fleet);
  const routed = route(envelope, deps.fleet, true);
  if (!routed) throw new HttpError(400, 'unknown bot');
  const session = envelope.channelId.slice('http-'.length);
  const key = `${envelope.bot}:${session}`;
  if (busy.has(key)) throw new HttpError(409, 'busy');
  busy.add(key);
  try {
    if (deps.parse) {
      try {
        const parsed = await parseFirstUrl(envelope.text, deps.parse);
        if (parsed) {
          envelope.context = {
            url: parsed.url,
            title: parsed.title,
            markdown: capUtf8Text(parsed.markdown, 64 * 1024),
          };
        }
      } catch {}
    }
    const result = await deps.answer(envelope, routed);
    return { ...result, ...(envelope.context ? { context: envelope.context } : {}) };
  } finally {
    busy.delete(key);
  }
}
