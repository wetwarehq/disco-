import { SlashCommandBuilder, type ApplicationCommandDataResolvable } from 'discord.js';
import type { Envelope } from '../envelope.js';
import type { VideoStyle } from '../tools/video.js';

export const COMMANDS = [
  new SlashCommandBuilder()
    .setName('ask')
    .setDescription('Ask Disco a question')
    .addStringOption((option) => option.setName('prompt').setDescription('What should Disco do?').setRequired(true))
    .addAttachmentOption((option) => option.setName('image').setDescription('An optional image for context')),
  new SlashCommandBuilder().setName('join').setDescription('Join your current voice channel'),
  new SlashCommandBuilder().setName('leave').setDescription('Leave the voice channel'),
  new SlashCommandBuilder()
    .setName('roll-images')
    .setDescription('Permute Midjourney prompts from text or an image')
    .addStringOption((option) => option.setName('text').setDescription('Visual subject or prompt'))
    .addAttachmentOption((option) => option.setName('image').setDescription('An optional image to describe'))
    .addIntegerOption((option) => option.setName('count').setDescription('Number of prompts').setMinValue(1).setMaxValue(8)),
  new SlashCommandBuilder()
    .setName('video')
    .setDescription('Generate a short video from a prompt')
    .addStringOption((option) => option.setName('prompt').setDescription('What should happen in the video?').setRequired(true))
    .addStringOption((option) =>
      option
        .setName('style')
        .setDescription('Video style')
        .addChoices(
          { name: 'Photoreal', value: 'photoreal' },
          { name: 'Pseudoreal', value: 'pseudoreal' },
          { name: 'Anime', value: 'anime' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('image')
    .setDescription('Generate an image from a prompt')
    .addStringOption((option) => option.setName('prompt').setDescription('What should the image show?').setRequired(true))
    .addStringOption((option) =>
      option
        .setName('style')
        .setDescription('Image style')
        .addChoices(
          { name: 'Photoreal', value: 'photoreal' },
          { name: 'Pseudoreal', value: 'pseudoreal' },
          { name: 'Anime', value: 'anime' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('issue')
    .setDescription('Create a Linear issue')
    .addStringOption((option) => option.setName('title').setDescription('Issue title').setRequired(true).setMaxLength(200))
    .addStringOption((option) => option.setName('description').setDescription('Issue description').setMaxLength(4000)),
  new SlashCommandBuilder()
    .setName('comment')
    .setDescription('Comment on a Linear issue')
    .addStringOption((option) => option.setName('issue').setDescription('Issue identifier, such as WET-198').setRequired(true))
    .addStringOption((option) => option.setName('text').setDescription('Comment text').setRequired(true).setMaxLength(4000)),
  new SlashCommandBuilder()
    .setName('research')
    .setDescription('Research a subject using arXiv and the web')
    .addStringOption((option) =>
      option.setName('subject').setDescription('What to research').setRequired(true).setMaxLength(500),
    )
    .addStringOption((option) => option.setName('issue').setDescription('Optionally add the report to a Linear issue'))
    .addStringOption((option) =>
      option
        .setName('depth')
        .setDescription('quick: abstracts only; deep (default): read top papers')
        .addChoices(
          { name: 'quick', value: 'quick' },
          { name: 'deep', value: 'deep' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('explain')
    .setDescription('Explain a target in plain language')
    .addStringOption((option) =>
      option.setName('target').setDescription('Text, Linear issue ID, GitHub PR or repository URL').setRequired(true).setMaxLength(2000),
    ),
  new SlashCommandBuilder()
    .setName('confirm')
    .setDescription('Check a claim against research sources')
    .addStringOption((option) => option.setName('claim').setDescription('Claim to check').setRequired(true).setMaxLength(1000))
    .addStringOption((option) =>
      option
        .setName('depth')
        .setDescription('quick (default) or deep')
        .addChoices(
          { name: 'quick', value: 'quick' },
          { name: 'deep', value: 'deep' },
        ),
    ),
  new SlashCommandBuilder()
    .setName('check')
    .setDescription('Check a target for concrete defects')
    .addStringOption((option) =>
      option.setName('target').setDescription('Text, Linear issue ID, GitHub PR or repository URL').setRequired(true).setMaxLength(2000),
    ),
  new SlashCommandBuilder()
    .setName('build')
    .setDescription('Build a repository change and open a pull request')
    .addStringOption((option) => option.setName('repo').setDescription('Allowed GitHub repository, owner/repo').setRequired(true))
    .addStringOption((option) => option.setName('task').setDescription('Change to make').setRequired(true).setMaxLength(4000)),
].map((command) => command.toJSON());

export async function registerCommands(commands: {
  create(def: ApplicationCommandDataResolvable): Promise<unknown>;
}): Promise<void> {
  for (const def of COMMANDS) {
    try {
      await commands.create(def);
    } catch (error) {
      console.log(
        JSON.stringify({
          t: new Date().toISOString(),
          msg: 'slash command registration failed',
          command: def.name,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
}

/** Drops Discord mention tokens and the punctuation that often follows them (`@disco, join`). */
export function stripMentions(raw: string): string {
  return raw.replace(/<@[!&]?\d+>[\s,:;.!-]*/g, ' ').trim();
}

export function rollCommand(rawContent: string): string | null {
  const content = stripMentions(rawContent);
  const match = /^roll-images\b\s*([\s\S]*)$/i.exec(content);
  return match?.[1] ?? null;
}

export function videoCommand(rawContent: string): { text: string; style?: VideoStyle } | null {
  const content = stripMentions(rawContent);
  const match = /^video\b\s*([\s\S]*)$/i.exec(content);
  if (!match) return null;
  const remainder = match[1] ?? '';
  const prefixed = /^(photoreal|pseudoreal|anime)\s*:\s*([\s\S]*)$/i.exec(remainder);
  if (!prefixed) return { text: remainder };
  return { text: prefixed[2] ?? '', style: prefixed[1]!.toLowerCase() as VideoStyle };
}

export function imageCommand(rawContent: string): { text: string; style?: VideoStyle } | null {
  const content = stripMentions(rawContent);
  const match = /^image\b\s*([\s\S]*)$/i.exec(content);
  if (!match) return null;
  const remainder = match[1] ?? '';
  const prefixed = /^(photoreal|pseudoreal|anime)\s*:\s*([\s\S]*)$/i.exec(remainder);
  if (!prefixed) return { text: remainder };
  return { text: prefixed[2] ?? '', style: prefixed[1]!.toLowerCase() as VideoStyle };
}

export function slashEnvelope(
  bot: string,
  interaction: {
    id: string;
    guildId: string | null;
    channelId: string;
    parentId: string | null;
    isThread: boolean;
    userId: string;
    userName: string;
    prompt: string;
    attachment?: { name: string; url: string; contentType?: string };
  },
): Envelope {
  return {
    id: `${bot}:slash:${interaction.id}`,
    bot,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    parentChannelId: interaction.isThread ? (interaction.parentId ?? interaction.channelId) : interaction.channelId,
    threadId: interaction.isThread ? interaction.channelId : null,
    userId: interaction.userId,
    userName: interaction.userName,
    text: interaction.prompt,
    attachments: interaction.attachment
      ? [
          {
            name: interaction.attachment.name,
            url: interaction.attachment.url,
            contentType: interaction.attachment.contentType,
          },
        ]
      : [],
    ...(interaction.guildId === null ? { ephemeral: true } : {}),
    hops: 0,
  };
}
