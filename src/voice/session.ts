import { Readable } from 'node:stream';
import {
  AudioPlayerStatus,
  createAudioPlayer,
  createAudioResource,
  EndBehaviorType,
  entersState,
  joinVoiceChannel,
  StreamType,
  VoiceConnectionStatus,
  type VoiceConnection,
} from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import prism from 'prism-media';
import { addressed, downmixTo16kMono, level, speakable, upsample24kMonoTo48kStereo } from './audio.js';
import { synthesize, transcribe, warm, type SpeechConfig } from './speech.js';

const MIN_BYTES_16K = 16000 * 2 * 0.5;
const MAX_BYTES_48K = 48000 * 4 * 60;
const MIN_LEVEL = 0.008;

/** One bot in one voice channel: turns each utterance into text, and speaks replies. */
export class VoiceSession {
  private conn: VoiceConnection;
  private player = createAudioPlayer();
  private listening = new Set<string>();
  private speech = Promise.resolve();

  constructor(
    readonly channel: VoiceBasedChannel,
    private botName: string,
    private cfg: SpeechConfig,
    private onUtterance: (userId: string, userName: string, text: string) => void,
    private onError: (err: unknown) => void,
  ) {
    void warm(cfg);
    this.conn = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });
    this.conn.subscribe(this.player);
    this.conn.receiver.speaking.on('start', (userId) => this.listen(userId));
  }

  async ready(): Promise<void> {
    await entersState(this.conn, VoiceConnectionStatus.Ready, 20_000);
  }

  private listen(userId: string): void {
    const member = this.channel.members.get(userId);
    if (this.listening.has(userId) || !member || member.user.bot) return;
    this.listening.add(userId);
    const opus = this.conn.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: 900 } });
    const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    const parts: Buffer[] = [];
    let size = 0;
    decoder.on('data', (d: Buffer) => {
      if (size < MAX_BYTES_48K) parts.push(d);
      size += d.length;
    });
    const finish = () => {
      if (!this.listening.delete(userId)) return;
      const pcm = downmixTo16kMono(Buffer.concat(parts));
      if (pcm.length < MIN_BYTES_16K || level(pcm) < MIN_LEVEL) return;
      transcribe(this.cfg, pcm)
        .then((text) => {
          const humans = this.channel.members.filter((m) => !m.user.bot).size;
          if (text && addressed(text, this.botName, humans)) this.onUtterance(userId, member.user.username, text);
        })
        .catch(() => this.onError(new Error('voice transcription failed')));
    };
    decoder.once('end', finish);
    decoder.once('error', finish);
    opus.once('error', finish);
    opus.pipe(decoder);
  }

  /** Speaks replies one after another; a new reply never cuts off the previous one. */
  say(text: string, ephemeral = false): Promise<void> {
    const spoken = speakable(text);
    if (!spoken) return this.speech;
    this.speech = this.speech
      .then(async () => {
        const pcm = upsample24kMonoTo48kStereo(await synthesize(this.cfg, spoken));
        this.player.play(createAudioResource(Readable.from([pcm]), { inputType: StreamType.Raw }));
        await entersState(this.player, AudioPlayerStatus.Playing, 10_000);
        await entersState(this.player, AudioPlayerStatus.Idle, 120_000);
      })
      .catch((error) => {
        this.onError(ephemeral ? new Error('voice playback failed') : error);
      });
    return this.speech;
  }

  leave(): void {
    this.player.stop(true);
    if (this.conn.state.status !== VoiceConnectionStatus.Destroyed) this.conn.destroy();
  }
}
