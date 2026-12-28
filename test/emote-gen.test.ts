import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Events, PermissionFlagsBits, type ChatInputCommandInteraction } from 'discord.js';
import sharp from 'sharp';
import { MAX_EMOJI_IMAGE_BYTES, normalizeEmojiSlug } from '../src/discord/emote.js';
import { BotClient } from '../src/discord/gateway.js';
import {
  DEFAULT_RECRAFT_MODEL,
  generateEmojis,
  pickLatestFastRecraftModel,
  resetRecraftModelCacheForTest,
  resizeEmojiBytes,
  resizePngInNode,
  resolveLatestRecraftModel,
  tulipEmojiPrompts,
} from '../src/tools/emote-gen.js';

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);

beforeEach(() => {
  resetRecraftModelCacheForTest();
});

describe('normalizeEmojiSlug', () => {
  it('normalizes slugs with hyphens, colons, spaces, and camelCase', () => {
    expect(normalizeEmojiSlug('disco-ball')).toEqual({ name: 'disco_ball', concept: 'disco ball' });
    expect(normalizeEmojiSlug(':happy_cat:')).toEqual({ name: 'happy_cat', concept: 'happy cat' });
    expect(normalizeEmojiSlug('wetwareButterfly')).toEqual({ name: 'wetwareButterfly', concept: 'wetware Butterfly' });
    expect(normalizeEmojiSlug('_a')).toEqual({ name: '_a', concept: 'a' });
    expect(normalizeEmojiSlug('a_')).toEqual({ name: 'a_', concept: 'a' });
    expect(() => normalizeEmojiSlug('a')).toThrow(/at least 2 letters or digits/);
  });

  it('derives a name from natural language and keeps the phrase as the concept', () => {
    expect(normalizeEmojiSlug('a happy disco ball!')).toEqual({ name: 'happy_disco_ball', concept: 'a happy disco ball!' });
    expect(normalizeEmojiSlug("Café au lait, s'il vous plaît")).toMatchObject({ name: 'Cafe_au_lait_sil_vous_plait' });
    const long = normalizeEmojiSlug('a tiny wetware butterfly dancing under a mirror ball at midnight');
    expect(long.name).toBe('tiny_wetware_butterfly_dancing');
    expect(long.concept).toBe('a tiny wetware butterfly dancing under a mirror ball at midnight');
    expect(normalizeEmojiSlug('a-team')).toEqual({ name: 'a_team', concept: 'a team' });
    expect(normalizeEmojiSlug('an-x')).toEqual({ name: 'an_x', concept: 'an x' });
    expect(normalizeEmojiSlug('a cat with a -_- face')).toEqual({ name: 'cat_with_a_face', concept: 'a cat with a -_- face' });
    expect(normalizeEmojiSlug('a-supercalifragilisticexpialidocious-thing').name).toBe('a_supercalifragilisticexpialidoc');
    expect(normalizeEmojiSlug('the-supercalifragilisticexpialidocious').name).toBe('the_supercalifragilisticexpialid');
    expect(normalizeEmojiSlug('き')).toEqual({ name: expect.stringMatching(/^emoji_[0-9a-f]{8}$/), concept: 'き' });
    expect(normalizeEmojiSlug('🔥').name).toBe(normalizeEmojiSlug(' :🔥: ').name);
    expect(normalizeEmojiSlug('🔥').name).not.toBe(normalizeEmojiSlug('き').name);
    expect(() => normalizeEmojiSlug('!')).toThrow(/at least 2 letters or digits/);
    for (const emoji of ['🇦🇺', '#️⃣', '*️⃣']) expect(normalizeEmojiSlug(emoji).name).toMatch(/^emoji_[0-9a-f]{8}$/);
    expect(() => normalizeEmojiSlug('！')).toThrow(/at least 2 letters or digits/);
    expect(() => normalizeEmojiSlug('…—')).toThrow(/at least 2 letters or digits/);
    expect(() => normalizeEmojiSlug('   ')).toThrow(/at least 2 letters or digits/);
  });
});

describe('resolveLatestRecraftModel', () => {
  it('picks the newest fast raster recraft text-to-image model and skips vector/remove-background', () => {
    const picked = pickLatestFastRecraftModel([
      {
        id: 'recraft/remove-background',
        created: 9999,
        architecture: { input_modalities: ['image'], output_modalities: ['image'] },
      },
      {
        id: 'recraft/recraft-v4.1-pro-vector',
        created: 9500,
        architecture: { input_modalities: ['text'], output_modalities: ['image'] },
        supported_parameters: { output_format: { values: ['svg'] } },
      },
      {
        id: 'recraft/recraft-v4.1-flash',
        created: 8000,
        architecture: { input_modalities: ['text'], output_modalities: ['image'] },
      },
      {
        id: 'recraft/recraft-v4.1-flash-v2',
        created: 9000,
        architecture: { input_modalities: ['text'], output_modalities: ['image'] },
      },
      {
        id: 'recraft/recraft-v4.1-pro',
        created: 9200,
        architecture: { input_modalities: ['text'], output_modalities: ['image'] },
      },
    ]);
    expect(picked).toBe('recraft/recraft-v4.1-flash-v2');
  });

  it('falls back to DEFAULT_RECRAFT_MODEL when the catalog request fails', async () => {
    const fetchFn = vi.fn(async () => new Response('err', { status: 503 })) as unknown as typeof fetch;
    await expect(resolveLatestRecraftModel({ fetchFn })).resolves.toBe(DEFAULT_RECRAFT_MODEL);
  });
});

describe('tulipEmojiPrompts & generateEmojis', () => {
  it('falls back to a deterministic emoji prompt if tulip chat fails', async () => {
    const fetchFn = vi.fn(async () => new Response('bad', { status: 500 })) as unknown as typeof fetch;
    const drafts = await tulipEmojiPrompts('disco_ball', 'disco ball', { apiKey: 'k', fetchFn, count: 4 });
    expect(new Set(drafts.map((draft) => draft.prompt)).size).toBe(4);
    for (const { prompt } of drafts) {
      expect(prompt).toContain('disco ball');
      expect(prompt).toContain('Discord custom emoji');
    }
  });

  it('runs tulip -> recraft/latest -> resize and reports stages', async () => {
    const stages: string[] = [];
    const requests: Array<{ url: string; body?: unknown }> = [];
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith('/images/models')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'recraft/recraft-v4.2-flash',
                created: 1800000000,
                architecture: { input_modalities: ['text'], output_modalities: ['image'] },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/chat/completions')) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    options: [
                      { label: 'chrome', prompt: 'sparkling chrome disco ball sticker icon' },
                      { label: 'gold', prompt: 'sparkling gold disco ball sticker icon' },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/images')) {
        return new Response(
          JSON.stringify({ data: [{ b64_json: PNG_HEADER.toString('base64') }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected url ${url}`);
    }) as unknown as typeof fetch;

    const result = await generateEmojis(
      { slug: 'disco-ball', onStage: (s) => stages.push(s) },
      {
        apiKey: 'test-key',
        count: 2,
        fetchFn,
        resizeFn: async (bytes, contentType) => ({ bytes, contentType }),
      },
    );

    expect(stages).toEqual(['tulip', 'imagen']);
    expect(result.name).toBe('disco_ball');
    expect(result.model).toBe('recraft/recraft-v4.2-flash');
    expect(result.options.map((option) => option.label).sort()).toEqual(['chrome', 'gold']);
    for (const option of result.options) {
      expect(option.contentType).toBe('image/png');
      expect(option.bytes.equals(PNG_HEADER)).toBe(true);
    }
    const imageReq = requests.find((r) => r.url.endsWith('/images'));
    expect(imageReq?.body).toMatchObject({
      model: 'recraft/recraft-v4.2-flash',
      aspect_ratio: '1:1',
      n: 1,
      output_format: 'png',
      response_format: 'b64_json',
    });
  });

  it('resizes oversized PNGs through the pure-Node fast path', async () => {
    // Build a valid 512x512 RGB PNG with non-repeating bytes (>256 KB)
    const size = 512;
    const raw = Buffer.alloc(size * (size * 3 + 1));
    let state = 0x12345678;
    for (let y = 0; y < size; y++) {
      const row = y * (size * 3 + 1);
      raw[row] = 0;
      for (let x = 0; x < size * 3; x++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        raw[row + 1 + x] = state >>> 24;
      }
    }
    const chunk = (type: string, data: Buffer) => {
      const out = Buffer.alloc(12 + data.length);
      out.writeUInt32BE(data.length, 0);
      out.write(type, 4, 4, 'ascii');
      data.copy(out, 8);
      out.writeUInt32BE(0, 8 + data.length);
      return out;
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const bigPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw, { level: 1 })),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    expect(bigPng.length).toBeGreaterThan(MAX_EMOJI_IMAGE_BYTES);

    const direct = resizePngInNode(bigPng, 128);
    expect(direct).not.toBeNull();
    expect(direct!.readUInt32BE(16)).toBe(128);
    expect(direct!.readUInt32BE(20)).toBe(128);
    expect(direct!.length).toBeLessThanOrEqual(MAX_EMOJI_IMAGE_BYTES);

    const resized = await resizeEmojiBytes(bigPng, 'image/png');
    expect(resized.contentType).toBe('image/png');
    expect(resized.bytes.length).toBeLessThanOrEqual(MAX_EMOJI_IMAGE_BYTES);
    expect(resized.bytes.readUInt32BE(16)).toBe(128);
    expect(resized.bytes.readUInt32BE(20)).toBe(128);
  });

  it('resizes oversized WebP images to a Discord-sized PNG', async () => {
    const size = 1024;
    const webp = await sharp(randomBytes(size * size * 3), {
      raw: { width: size, height: size, channels: 3 },
    })
      .webp({ lossless: true })
      .toBuffer();
    expect(webp.length).toBeGreaterThan(256 * 1024);

    const resized = await resizeEmojiBytes(webp, 'image/webp');
    expect(resized.contentType).toBe('image/png');
    expect(resized.bytes.length).toBeLessThanOrEqual(MAX_EMOJI_IMAGE_BYTES);
    const metadata = await sharp(resized.bytes).metadata();
    expect(metadata.width).toBe(128);
    expect(metadata.height).toBe(128);
  });
});

describe('/emote name:<slug> slash command', () => {
  it('shows options for /emote name:<slug> and creates only the picked emoji, once', async () => {
    const generateEmote = vi.fn(async (input: { slug: string; onStage?: (s: 'tulip' | 'imagen') => void }) => {
      input.onStage?.('tulip');
      input.onStage?.('imagen');
      return {
        name: 'disco_ball',
        concept: 'disco ball',
        model: 'recraft/recraft-v4.1-flash-v2',
        options: ['chrome', 'gold'].map((label) => ({ label, prompt: label, bytes: PNG_HEADER, contentType: 'image/png' })),
      };
    });
    const bot = new BotClient(
      {
        name: 'disco',
        tokenEnv: 'DISCORD_TOKEN_DISCO',
        role: 'assistant',
        channels: [],
      },
      () => {},
      null,
      () => {},
      undefined,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      true,
      null,
      null,
      null,
      null,
      () => false,
      null,
      null,
      null,
      null,
      null,
      null,
      generateEmote,
    );
    const createEmoji = vi.fn(async () => ({
      id: '555555555555555555',
      name: 'disco_ball',
      animated: false,
      available: true,
      managed: false,
      imageURL: () => 'https://cdn.discordapp.com/emojis/555555555555555555.png',
      toString: (): string => '<:disco_ball:555555555555555555>',
    }));
    vi.spyOn(bot.client.guilds, 'fetch').mockResolvedValue({
      emojis: { create: createEmoji },
    } as never);
    vi.spyOn(bot.client.channels, 'fetch').mockResolvedValue({
      guildId: '222222222222222222',
      isDMBased: () => false,
      isVoiceBased: () => false,
    } as never);

    const deferReply = vi.fn(async () => {});
    const editReply = vi.fn(async (_payload: { components?: { toJSON(): { components: { custom_id: string }[] } }[] }) => {});
    const interaction = {
      isModalSubmit: () => false,
      isButton: () => false,
      isChatInputCommand: () => true,
      commandName: 'emote',
      guildId: '222222222222222222',
      channelId: '444444444444444444',
      user: { id: '999', username: 'mc' },
      memberPermissions: { has: (p: bigint) => p === PermissionFlagsBits.CreateGuildExpressions },
      appPermissions: { has: () => true },
      options: {
        getSubcommand: () => null,
        getString: (name: string) => (name === 'name' ? 'disco-ball' : null),
      },
      deferReply,
      editReply,
      reply: vi.fn(async () => {}),
    } as unknown as ChatInputCommandInteraction;

    bot.client.emit(Events.InteractionCreate, interaction);
    await vi.waitFor(() => expect(editReply.mock.calls.at(-1)?.[0].components).toHaveLength(1));
    expect(createEmoji).not.toHaveBeenCalled();
    const ids = editReply.mock.calls.at(-1)![0].components![0]!.toJSON().components.map((button) => button.custom_id);
    expect(ids).toHaveLength(3);

    const press = (customId: string, userId: string) => {
      const button = {
        isModalSubmit: () => false,
        isButton: () => true,
        customId,
        guildId: '222222222222222222',
        user: { id: userId, username: 'mc' },
        memberPermissions: { has: () => true },
        deferUpdate: vi.fn(async () => {}),
        editReply: vi.fn(async () => {}),
        followUp: vi.fn(async (_payload: { content: string }) => {}),
        reply: vi.fn(async (_payload: { content: string }) => {}),
      };
      bot.client.emit(Events.InteractionCreate, button as never);
      return button;
    };
    const stranger = press(ids[0]!, '111');
    await vi.waitFor(() => expect(stranger.reply).toHaveBeenCalledTimes(1));

    createEmoji.mockRejectedValueOnce(new Error('no emoji slots'));
    const failed = press(ids[1]!, '999');
    await vi.waitFor(() => expect(failed.followUp.mock.calls[0]?.[0].content).toContain('no emoji slots'));

    await new Promise((resolve) => setImmediate(resolve));
    const picked = press(ids[1]!, '999');
    press(ids[1]!, '999');
    await vi.waitFor(() =>
      expect(picked.followUp.mock.calls[0]?.[0].content).toContain('<:disco_ball:555555555555555555>'),
    );
    expect(createEmoji).toHaveBeenCalledTimes(2);
    expect(picked.editReply).toHaveBeenCalledWith({ components: [] });
    const again = press(ids[0]!, '999');
    await vi.waitFor(() => expect(again.reply.mock.calls[0]?.[0].content).toContain('already picked'));
    expect(deferReply).toHaveBeenCalledTimes(1);
    expect(generateEmote).toHaveBeenCalledWith(expect.objectContaining({ slug: 'disco-ball' }));
  });
});
