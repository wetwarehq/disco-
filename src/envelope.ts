export interface Attachment {
  name: string;
  url: string;
  contentType?: string;
}

/** The single record every ingress emits; everything downstream reads only this. */
export interface Envelope {
  id: string;
  bot: string;
  guildId: string | null;
  channelId: string;
  /** Parent channel when the message is in a thread, else the channel itself. */
  parentChannelId: string;
  threadId: string | null;
  userId: string;
  userName: string;
  text: string;
  attachments: Attachment[];
  /** Spoken in a voice channel: the reply is also read aloud. */
  voice?: boolean;
  /** Number of bot-to-bot handoffs that produced this envelope. */
  hops: number;
}

export const MAX_HOPS = 3;

/** One job at a time per lane. */
export function laneOf(e: Pick<Envelope, 'bot' | 'channelId' | 'threadId'>): string {
  return `${e.bot}:${e.channelId}:${e.threadId ?? '-'}`;
}

/** A handoff is a new envelope for another bot, never a channel message. */
export function handoff(e: Envelope, toBot: string, text: string): Envelope | null {
  if (e.hops + 1 > MAX_HOPS) return null;
  return { ...e, id: `${e.id}>${toBot}#${e.hops + 1}`, bot: toBot, text, attachments: [], hops: e.hops + 1 };
}
