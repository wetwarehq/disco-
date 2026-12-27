import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createAudioPlayer: vi.fn(),
  createAudioResource: vi.fn(),
  entersState: vi.fn(),
  joinVoiceChannel: vi.fn(),
  synthesize: vi.fn(),
  warm: vi.fn(),
}));

vi.mock('@discordjs/voice', () => ({
  AudioPlayerStatus: { Playing: 'playing', Idle: 'idle' },
  createAudioPlayer: mocks.createAudioPlayer,
  createAudioResource: mocks.createAudioResource,
  EndBehaviorType: { AfterSilence: 'after-silence' },
  entersState: mocks.entersState,
  joinVoiceChannel: mocks.joinVoiceChannel,
  StreamType: { Raw: 'raw' },
  VoiceConnectionStatus: { Ready: 'ready', Destroyed: 'destroyed' },
}));

vi.mock('../src/voice/speech.js', () => ({
  synthesize: mocks.synthesize,
  transcribe: vi.fn(),
  warm: mocks.warm,
}));

import { VoiceSession } from '../src/voice/session.js';

function session(onError: (error: unknown) => void): VoiceSession {
  return new VoiceSession(
    { id: 'channel', guild: { id: 'guild', voiceAdapterCreator: {} }, members: new Map() } as never,
    'disco',
    { apiKey: 'key', sttModel: 'stt', ttsModel: 'tts', ttsVoice: 'voice' },
    vi.fn(),
    onError,
  );
}

describe('VoiceSession playback errors', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.createAudioPlayer.mockReturnValue({ play: vi.fn(), stop: vi.fn() });
    mocks.joinVoiceChannel.mockReturnValue({
      subscribe: vi.fn(),
      receiver: { speaking: { on: vi.fn() }, subscribe: vi.fn() },
      state: { status: 'destroyed' },
      destroy: vi.fn(),
    });
    mocks.warm.mockResolvedValue(undefined);
  });

  it('reports a generic error for ephemeral playback failures', async () => {
    mocks.synthesize.mockRejectedValueOnce(new Error('provider echoed private text'));
    const onError = vi.fn();

    await session(onError).say('private response', true);

    expect(onError).toHaveBeenCalledOnce();
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('voice playback failed');
  });

  it('preserves the original error for normal playback failures', async () => {
    const upstreamError = new Error('provider error');
    mocks.synthesize.mockRejectedValueOnce(upstreamError);
    const onError = vi.fn();

    await session(onError).say('normal response');

    expect(onError).toHaveBeenCalledWith(upstreamError);
  });
});
