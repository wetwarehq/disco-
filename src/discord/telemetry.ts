import type { Task } from '../router/task.js';

export interface TelemetryStep {
  emoji: string;
  verb: string;
}

/** The thinkingsheet: cognition gerunds rolled at random while a conversation turn is in flight. */
export const THINKING_SHEET: readonly string[] = [
  'Thinking', 'Pondering', 'Musing', 'Reflecting', 'Contemplating', 'Meditating', 'Mulling', 'Ruminating',
  'Deliberating', 'Cogitating', 'Puzzling', 'Considering', 'Reasoning', 'Calculating', 'Computing',
  'Processing', 'Analyzing', 'Hypothesizing', 'Speculating', 'Inferring', 'Deducing', 'Inducing',
  'Abducing', 'Connecting', 'Associating', 'Synthesizing', 'Distilling', 'Crystallizing', 'Conceptualizing',
  'Imagining', 'Envisioning', 'Visualizing', 'Ideating', 'Brainstorming', 'Daydreaming', 'Mapping',
  'Categorizing', 'Classifying', 'Comparing', 'Weighing', 'Evaluating', 'Assessing', 'Scrutinizing',
  'Examining', 'Investigating', 'Questioning', 'Doubting', 'Wondering', 'Interpreting', 'Comprehending',
  'Understanding', 'Grasping', 'Perceiving', 'Noticing', 'Attending', 'Focusing', 'Remembering',
  'Recalling', 'Recollecting', 'Learning', 'Studying', 'Generalizing', 'Abstracting', 'Extrapolating',
  'Interpolating', 'Estimating', 'Gauging', 'Judging', 'Deciding', 'Strategizing', 'Formulating',
  'Problem-solving', 'Troubleshooting', 'Intuiting', 'Realizing', 'Discerning', 'Introspecting',
  'Reconsidering', 'Clarifying', 'Unraveling', 'Decoding', 'Deciphering', 'Rationalizing', 'Theorizing',
  'Philosophizing', 'Brooding', 'Stewing', 'Percolating', 'Incubating',
];

/** High-visual-entropy sci-fi emoji, rolled independently of the gerund. */
export const SCIFI_EMOJI: readonly string[] = [
  '🛸', '🪐', '🌌', '🌠', '☄️', '🛰️', '🚀', '👽', '👾', '🤖', '🦾', '🦿', '🧬', '⚛️', '🔭', '🧿', '💠', '🔮', '🌀', '🪬', '🧪', '🦠', '🌋', '🌐', '🪩', '🎆', '🎇', '💫', '🌈', '🫧', '🪸', '🐙', '🦑', '🪼', '🔋', '💾', '🧲', '⚡', '🌃', '🏙️', '🌆', '🎛️', '🕹️', '📡', '🧊',
];

export const THINKING_ROLL_MS = 5000;

function pick<T>(list: readonly T[], random: () => number): T {
  const index = Math.min(Math.floor(random() * list.length), list.length - 1);
  return list[index]!;
}

export function rollThinking(random: () => number = Math.random): TelemetryStep {
  return {
    verb: pick(THINKING_SHEET, random),
    emoji: pick(SCIFI_EMOJI, random),
  };
}

export function isThinkingStep(step: TelemetryStep): boolean {
  return THINKING_SHEET.includes(step.verb) && SCIFI_EMOJI.includes(step.emoji);
}

export function withThinkingReroll(
  onStatus: (step: TelemetryStep) => void,
  intervalMs = THINKING_ROLL_MS,
  random: () => number = Math.random,
): { onStatus: (step: TelemetryStep) => void; stop: () => void } {
  let thinking = false;
  let stopped = false;
  const wrappedStatus = (step: TelemetryStep) => {
    thinking = isThinkingStep(step);
    onStatus(step);
  };
  const timer = setInterval(() => {
    if (!stopped && thinking) wrappedStatus(rollThinking(random));
  }, intervalMs);
  timer.unref();
  return {
    onStatus: wrappedStatus,
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}

export interface EditableMessage {
  edit(payload: { content: string; allowedMentions: { parse: [] } }): Promise<unknown>;
  delete(): Promise<unknown>;
}

export interface TelemeterOptions {
  minEditIntervalMs?: number;
  now?: () => number;
}

export function formatTelemetry(step: TelemetryStep): string {
  return `${step.emoji} ${step.verb}`;
}

export function stepForTask(task: Task): TelemetryStep {
  switch (task) {
    case 'simulation':
      return { emoji: '🌀', verb: 'Simulating' };
    case 'representation':
      return { emoji: '🎨', verb: 'Rendering' };
    case 'planning':
      return { emoji: '📐', verb: 'Planning' };
    case 'engineering':
      return { emoji: '🛠️', verb: 'Building' };
    case 'conversation':
      return rollThinking();
  }
}

export function stepFromOutput(chunk: string): TelemetryStep | null {
  if (/\b(?:vitest|pytest|jest|cargo test|npm test|pnpm test|testing)\b/i.test(chunk)) {
    return { emoji: '🧪', verb: 'Testing' };
  }
  if (/\b(?:tsc|webpack|vite|cargo build|compiling|building)\b/i.test(chunk)) {
    return { emoji: '🛠️', verb: 'Building' };
  }
  if (/\b(?:ripgrep|grep|searching|glob)\b/i.test(chunk)) {
    return { emoji: '🔍', verb: 'Searching' };
  }
  if (/\b(?:fetching|downloading|curl)\b/i.test(chunk)) {
    return { emoji: '🌐', verb: 'Fetching' };
  }
  if (/\b(?:writing|editing|patching)\b/i.test(chunk)) {
    return { emoji: '✍️', verb: 'Writing' };
  }
  return null;
}

/**
 * Background Discord message telemeter that edits a single status message in-place
 * with `<emoji> <verb: gerund>` updates, throttled and serialized to avoid rate limits.
 */
export class Telemeter {
  private message: EditableMessage | null = null;
  private startPromise: Promise<void> | null = null;
  private editPromise: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastRendered = '';
  private lastEditAt = 0;
  private pending: string | null = null;
  private closed = false;
  private readonly minEditIntervalMs: number;
  private readonly now: () => number;

  constructor(
    private readonly send: (content: string) => Promise<EditableMessage | null>,
    opts: TelemeterOptions = {},
  ) {
    this.minEditIntervalMs = opts.minEditIntervalMs ?? 1000;
    this.now = opts.now ?? (() => Date.now());
  }

  start(step: TelemetryStep): Promise<void> {
    if (this.startPromise) return this.startPromise;
    const initial = formatTelemetry(step);
    this.lastRendered = initial;
    this.startPromise = (async () => {
      try {
        const msg = await this.send(initial);
        if (this.closed) {
          await msg?.delete().catch(() => {});
          return;
        }
        this.message = msg;
        this.lastEditAt = this.now();
        if (this.pending && this.pending !== this.lastRendered) {
          this.scheduleFlush();
        }
      } catch {
        this.message = null;
      }
    })();
    return this.startPromise;
  }

  update(step: TelemetryStep): void {
    if (this.closed) return;
    const next = formatTelemetry(step);
    if (next === this.lastRendered && this.pending === null) return;
    if (next === this.pending) return;
    this.pending = next;
    if (!this.startPromise) {
      void this.start(step);
      return;
    }
    if (this.message) this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.closed || this.timer || !this.message || this.pending === null) return;
    const elapsed = this.now() - this.lastEditAt;
    const delay = Math.max(0, this.minEditIntervalMs - elapsed);
    if (delay === 0) {
      this.flush();
    } else {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, delay);
    }
  }

  private flush(): void {
    if (this.closed || !this.message || this.pending === null) return;
    const next = this.pending;
    this.pending = null;
    if (next === this.lastRendered) return;
    const msg = this.message;
    this.editPromise = this.editPromise.then(async () => {
      if (this.closed) return;
      try {
        await msg.edit({ content: next, allowedMentions: { parse: [] } });
        this.lastRendered = next;
        this.lastEditAt = this.now();
      } catch {
        // Ignore transient Discord edit errors; telemetry is best-effort.
      }
      if (!this.closed && this.pending !== null) {
        this.scheduleFlush();
      }
    });
  }

  /** Edits the telemetry message in-place with the final reply chunk. Returns true if replaced. */
  async replace(content: string): Promise<boolean> {
    this.closed = true;
    this.pending = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.startPromise?.catch(() => {});
    await this.editPromise.catch(() => {});
    if (!this.message) return false;
    try {
      await this.message.edit({ content, allowedMentions: { parse: [] } });
      this.message = null;
      return true;
    } catch {
      return false;
    }
  }

  /** Deletes the telemetry message without leaving a placeholder behind. */
  async clear(): Promise<void> {
    this.closed = true;
    this.pending = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.startPromise?.catch(() => {});
    await this.editPromise.catch(() => {});
    if (!this.message) return;
    const msg = this.message;
    this.message = null;
    await msg.delete().catch(() => {});
  }
}
