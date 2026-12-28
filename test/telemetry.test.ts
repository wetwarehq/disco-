import { describe, expect, it, vi } from 'vitest';
import { BotClient } from '../src/discord/gateway.js';
import {
  formatTelemetry,
  isThinkingStep,
  rollThinking,
  SCIFI_EMOJI,
  stepForTask,
  stepFromOutput,
  THINKING_SHEET,
  Telemeter,
  type EditableMessage,
  withThinkingReroll,
} from '../src/discord/telemetry.js';

describe('telemetry helpers', () => {
  it('formats <emoji> <verb: gerund>', () => {
    expect(formatTelemetry({ emoji: '📖', verb: 'Reading' })).toBe('📖 Reading');
    expect(formatTelemetry(stepForTask('engineering'))).toBe('🛠️ Building');
    expect(formatTelemetry(stepForTask('simulation'))).toBe('🌀 Simulating');
    expect(formatTelemetry(stepForTask('representation'))).toBe('🎨 Rendering');
    expect(formatTelemetry(stepForTask('planning'))).toBe('📐 Planning');
    const thinkingStep = stepForTask('conversation');
    expect(THINKING_SHEET).toContain(thinkingStep.verb);
    expect(SCIFI_EMOJI).toContain(thinkingStep.emoji);
  });

  it('rolls a verb and emoji independently', () => {
    expect(rollThinking(() => 0)).toEqual({ emoji: SCIFI_EMOJI[0], verb: THINKING_SHEET[0] });

    const randomValues = [0, 0.999999];
    const step = rollThinking(() => randomValues.shift()!);
    expect(step).toEqual({ emoji: SCIFI_EMOJI[SCIFI_EMOJI.length - 1], verb: THINKING_SHEET[0] });
    expect(formatTelemetry(step)).toBe(`${SCIFI_EMOJI[SCIFI_EMOJI.length - 1]} ${THINKING_SHEET[0]}`);

    expect(rollThinking(() => 1)).toEqual({
      emoji: SCIFI_EMOJI[SCIFI_EMOJI.length - 1],
      verb: THINKING_SHEET[THINKING_SHEET.length - 1],
    });
  });

  it('keeps thinkingsheet verbs and sci-fi emoji unique and formats entries', () => {
    expect(new Set(THINKING_SHEET).size).toBe(THINKING_SHEET.length);
    expect(THINKING_SHEET.every((verb) => verb.endsWith('ing'))).toBe(true);
    expect(new Set(SCIFI_EMOJI).size).toBe(SCIFI_EMOJI.length);
    for (const verb of THINKING_SHEET) {
      expect(formatTelemetry({ emoji: SCIFI_EMOJI[0]!, verb })).toBe(`${SCIFI_EMOJI[0]} ${verb}`);
    }
    for (const emoji of SCIFI_EMOJI) {
      expect(formatTelemetry({ emoji, verb: THINKING_SHEET[0]! })).toBe(`${emoji} ${THINKING_SHEET[0]}`);
    }
  });

  it('recognizes only matched thinkingsheet and sci-fi emoji pairs as thinking steps', () => {
    expect(isThinkingStep(rollThinking())).toBe(true);
    expect(isThinkingStep({ emoji: '🧠', verb: 'Thinking' })).toBe(false);
    expect(isThinkingStep({ emoji: '🧪', verb: 'Testing' })).toBe(false);
  });

  it('rerolls only during thinking steps and stops when requested', () => {
    vi.useFakeTimers();
    try {
      const onStatus = vi.fn();
      const reroll = withThinkingReroll(onStatus);

      reroll.onStatus(rollThinking());
      onStatus.mockClear();
      vi.advanceTimersByTime(5000);
      expect(onStatus).toHaveBeenCalledTimes(1);
      expect(isThinkingStep(onStatus.mock.calls[0]![0])).toBe(true);
      onStatus.mockClear();
      vi.advanceTimersByTime(5000);
      expect(onStatus).toHaveBeenCalledTimes(1);
      expect(isThinkingStep(onStatus.mock.calls[0]![0])).toBe(true);

      reroll.onStatus({ emoji: '🧪', verb: 'Testing' });
      onStatus.mockClear();
      vi.advanceTimersByTime(15000);
      expect(onStatus).not.toHaveBeenCalled();

      reroll.onStatus(rollThinking());
      onStatus.mockClear();
      vi.advanceTimersByTime(5000);
      expect(onStatus).toHaveBeenCalledTimes(1);
      expect(isThinkingStep(onStatus.mock.calls[0]![0])).toBe(true);

      reroll.stop();
      reroll.stop();
      onStatus.mockClear();
      vi.advanceTimersByTime(15000);
      expect(onStatus).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('infers gerund steps from harness output chunks', () => {
    expect(stepFromOutput('Running vitest run ...')).toEqual({ emoji: '🧪', verb: 'Testing' });
    expect(stepFromOutput('tsc --noEmit')).toEqual({ emoji: '🛠️', verb: 'Building' });
    expect(stepFromOutput('ripgrep src/')).toEqual({ emoji: '🔍', verb: 'Searching' });
    expect(stepFromOutput('plain log line')).toBeNull();
  });
});

describe('Telemeter', () => {
  it('edits the same Discord message in-place and replaces it with the final reply', async () => {
    const edits: string[] = [];
    let deleted = false;
    const msg: EditableMessage = {
      edit: vi.fn(async (payload) => {
        edits.push(payload.content);
      }),
      delete: vi.fn(async () => {
        deleted = true;
      }),
    };
    const sent: string[] = [];
    let clock = 10_000;
    const telemeter = new Telemeter(
      async (content) => {
        sent.push(content);
        return msg;
      },
      { minEditIntervalMs: 500, now: () => clock },
    );

    await telemeter.start({ emoji: '📖', verb: 'Reading' });
    expect(sent).toEqual(['📖 Reading']);

    // Deduplicates identical step
    telemeter.update({ emoji: '📖', verb: 'Reading' });
    expect(edits).toEqual([]);

    // Advances clock past throttle window and edits in-place
    clock += 600;
    telemeter.update({ emoji: '🛠️', verb: 'Building' });
    await vi.waitFor(() => expect(edits).toEqual(['🛠️ Building']));

    // Final in-place replacement
    const replaced = await telemeter.replace('All done!');
    expect(replaced).toBe(true);
    expect(edits).toEqual(['🛠️ Building', 'All done!']);
    expect(deleted).toBe(false);

    // Updates after close are ignored
    clock += 1000;
    telemeter.update({ emoji: '🧠', verb: 'Thinking' });
    expect(edits).toEqual(['🛠️ Building', 'All done!']);
  });

  it('deletes the telemetry message if clear() is called while start() is still pending', async () => {
    let resolveSend!: (m: EditableMessage) => void;
    const deleteFn = vi.fn(async () => {});
    const msg: EditableMessage = { edit: vi.fn(async () => {}), delete: deleteFn };
    const telemeter = new Telemeter(
      () => new Promise<EditableMessage>((resolve) => {
        resolveSend = resolve;
      }),
    );

    const startP = telemeter.start({ emoji: '📖', verb: 'Reading' });
    const clearP = telemeter.clear();
    resolveSend(msg);
    await Promise.all([startP, clearP]);
    expect(deleteFn).toHaveBeenCalledTimes(1);
  });

  it('degrades gracefully when send or edit fails', async () => {
    const telemeter = new Telemeter(async () => {
      throw new Error('Missing Access');
    });
    await telemeter.start({ emoji: '📖', verb: 'Reading' });
    telemeter.update({ emoji: '🧠', verb: 'Thinking' });
    await expect(telemeter.replace('final')).resolves.toBe(false);
  });

  it('replaces chunk 0 in-place during BotClient.deliver and sends remaining chunks', async () => {
    const bot = new BotClient(
      { name: 'disco', tokenEnv: 'DISCORD_TOKEN_DISCO', role: 'assistant', channels: [] },
      () => {},
    );
    const channelSend = vi.fn(async () => ({}));
    vi.spyOn(bot.client.channels, 'fetch').mockResolvedValue({
      isSendable: () => true,
      send: channelSend,
    } as never);

    const edited: string[] = [];
    const telemeter = new Telemeter(async () => ({
      edit: vi.fn(async (p) => {
        edited.push(p.content);
      }),
      delete: vi.fn(async () => {}),
    }));
    await telemeter.start({ emoji: '📖', verb: 'Reading' });

    const sentCounts: number[] = [];
    const longText = `${'a'.repeat(1500)}\n${'b'.repeat(1500)}`;
    await bot.deliver('444', 1, longText, 0, (n) => sentCounts.push(n), undefined, telemeter);

    expect(edited).toHaveLength(1);
    expect(edited[0]).toContain('aaaa');
    expect(channelSend).toHaveBeenCalledTimes(1);
    expect(sentCounts).toEqual([1, 2]);
  });
});
