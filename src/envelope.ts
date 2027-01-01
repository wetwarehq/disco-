import type { ReplyChain } from './discord/reply-chain.js';
import type { Task } from './router/task.js';

export interface Attachment {
  name: string;
  url: string;
  contentType?: string;
}

/** The single record every ingress emits; everything downstream reads only this. */
export interface Envelope {
  id: string;
  bot: string;
  persona?: string;
  guildId: string | null;
  channelId: string;
  /** Parent channel when the message is in a thread, else the channel itself. */
  parentChannelId: string;
  threadId: string | null;
  /** Originating Discord message ID when triggered by a message. */
  messageId?: string;
  userId: string;
  userName: string;
  text: string;
  attachments: Attachment[];
  context?: { url: string; title: string; markdown: string };
  /** Compactable Discord reply-chain ancestry (oldest -> direct replied-to message). */
  replyChain?: ReplyChain;
  /** Spoken in a voice channel: the reply is also read aloud. */
  voice?: boolean;
  /** This turn exists only in memory and is discarded after the reply. */
  ephemeral?: boolean;
  /** True when the message originates from a Discord private thread. */
  privateThread?: boolean;
  /** Automatic /explore turn; queued instances can be cancelled by /stop. */
  explore?: boolean;
  /** Shared [agent]ensemble room ID propagated across delegated personas. */
  ensembleRoomId?: string;
  /** Explicit task override (e.g. /simulate boxes simulation turns). */
  task?: Task;
  /** Number of bot/persona handoffs that produced this envelope. */
  hops: number;
  /** H2A epoch captured at ingress. Delegations inherit it and do not bump the scope. */
  steerEpoch?: number;
}

export const MAX_HOPS = 3;

/** One job at a time per lane. */
export function laneOf(e: Pick<Envelope, 'bot' | 'persona' | 'channelId' | 'threadId'>): string {
  return e.persona === undefined
    ? `${e.bot}:${e.channelId}:${e.threadId ?? '-'}`
    : `${e.bot}:${e.persona}:${e.channelId}:${e.threadId ?? '-'}`;
}

/** A handoff is a new envelope for another bot, never a channel message. */
export function handoff(e: Envelope, toBot: string, text: string): Envelope | null {
  if (e.ephemeral || e.hops + 1 > MAX_HOPS) return null;
  const { task: _task, ...rest } = e;
  return { ...rest, id: `${e.id}>${toBot}#${e.hops + 1}`, bot: toBot, text, attachments: [], hops: e.hops + 1 };
}

/** A delegated job is a separate lane for one specialist persona. */
export function delegate(e: Envelope, persona: string, text: string, seq: number): Envelope | null {
  if (e.ephemeral || e.persona !== undefined || e.hops + 1 > MAX_HOPS) return null;
  const { task: _task, ...rest } = e;
  return {
    ...rest,
    id: `${e.id}>${persona}#${e.hops + 1}.${seq}`,
    persona,
    text,
    attachments: [],
    voice: false,
    hops: e.hops + 1,
    steerEpoch: e.steerEpoch,
  };
}
