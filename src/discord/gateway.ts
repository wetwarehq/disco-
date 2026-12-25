import { Client, Events, GatewayIntentBits, Partials, type Message } from 'discord.js';
import type { Envelope } from '../envelope.js';
import type { BotConfig } from '../fleet/config.js';
import { chunk } from './chunk.js';

export function toEnvelope(bot: string, m: Message): Envelope {
  const thread = m.channel.isThread() ? m.channel : null;
  return {
    id: `${bot}:${m.id}`,
    bot,
    guildId: m.guildId,
    channelId: m.channelId,
    parentChannelId: thread?.parentId ?? m.channelId,
    threadId: thread?.id ?? null,
    userId: m.author.id,
    userName: m.author.username,
    text: m.cleanContent,
    attachments: [...m.attachments.values()].map((a) => ({ name: a.name, url: a.url, contentType: a.contentType ?? undefined })),
    hops: 0,
  };
}

/** One Gateway connection per bot identity. */
export class BotClient {
  readonly client: Client;

  constructor(
    readonly bot: BotConfig,
    private onMessage: (e: Envelope, mentioned: boolean) => void,
  ) {
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
      partials: [Partials.Channel],
    });
    this.client.on(Events.MessageCreate, (m) => {
      // Bots never trigger each other through channel messages; handoffs go through the queue.
      if (m.author.bot || m.system) return;
      const me = this.client.user;
      this.onMessage(toEnvelope(bot.name, m), me ? m.mentions.has(me, { ignoreEveryone: true, ignoreRoles: true }) : false);
    });
  }

  async login(): Promise<void> {
    const token = process.env[this.bot.tokenEnv];
    if (!token) throw new Error(`missing env ${this.bot.tokenEnv} for bot "${this.bot.name}"`);
    await this.client.login(token);
  }

  async typing(channelId: string): Promise<void> {
    const ch = await this.client.channels.fetch(channelId);
    if (ch?.isSendable()) await ch.sendTyping();
  }

  /** Sends chunks from `from` on. The nonce makes a retried chunk a no-op on Discord's side. */
  async deliver(channelId: string, rowid: number, text: string, from: number, onSent: (n: number) => void): Promise<void> {
    const ch = await this.client.channels.fetch(channelId);
    if (!ch?.isSendable()) throw new Error(`channel ${channelId} is not sendable`);
    const parts = chunk(text);
    for (let i = from; i < parts.length; i++) {
      await ch.send({ content: parts[i]!, nonce: `${rowid}-${i}`, enforceNonce: true, allowedMentions: { parse: [] } });
      onSent(i + 1);
    }
  }

  destroy(): Promise<void> {
    return this.client.destroy();
  }
}
