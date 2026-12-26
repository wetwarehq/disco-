import type { Envelope } from '../envelope.js';
import type { FleetConfig } from '../fleet/config.js';
import { route, type Route } from '../router/rules.js';
import { httpEnvelope, HttpError, type AnswerResult } from './shared.js';

export interface HttpAskDeps {
  fleet: FleetConfig;
  answer: (e: Envelope, r: Route) => Promise<AnswerResult>;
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
    return await deps.answer(envelope, routed);
  } finally {
    busy.delete(key);
  }
}
