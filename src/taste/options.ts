export type OptionCount = 2 | 4;
export type OptionMedium = 'image' | 'video' | 'emote';

export interface OptionDraft {
  label: string;
  prompt: string;
}

const MAX_LABEL = 60;

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function cleanLabel(value: unknown, position: number): string {
  const label = typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').replace(/[*_`~|<>[\]\\]/g, '').trim() : '';
  return label ? label.slice(0, MAX_LABEL).trim() : `Option ${position}`;
}

/** What the producer must vary between the options of one set. */
export function varyByTraits(count: OptionCount): string {
  return count === 4
    ? 'Write exactly 4 options for the same subject. Choose two visual traits that matter most here (for example framing, lighting, palette or mood), give each trait two contrasting values, and use every combination once. Keep everything else identical. Label each option with its two values, in at most 60 characters.'
    : 'Write exactly 2 options for the same subject. Choose the one visual trait that matters most here (for example framing, lighting, palette or mood) and give each option a contrasting value. Keep everything else identical. Label each option with its value, in at most 60 characters.';
}

export function varyByNarrative(count: OptionCount): string {
  return `Write exactly ${count} options. Each one tells a different story from the same request: change what happens, who drives it, or how it ends, not just the camera or colours. Keep the subject the user asked for and any detail they fixed. Label each option with its story, in at most 60 characters.`;
}

/** Reads `options: [{label, prompt}]`, dropping entries `clean` rejects and duplicate prompts. */
export function parseDrafts(value: unknown, count: OptionCount, clean: (prompt: unknown) => string): OptionDraft[] {
  const drafts: OptionDraft[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    if (drafts.length === count) break;
    const { label, prompt: raw } = record(entry);
    let prompt: string;
    try {
      prompt = clean(raw);
    } catch {
      continue;
    }
    if (drafts.some((draft) => draft.prompt === prompt)) continue;
    drafts.push({ label: cleanLabel(label, drafts.length + 1), prompt });
  }
  if (drafts.length < 2) throw new Error('producer returned fewer than 2 distinct options');
  return drafts;
}

/** Shuffled so a position never predicts which variation it holds. */
export function shuffle<T>(items: readonly T[], random: () => number = Math.random): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Renders every draft, retrying stragglers once if any worked; throws only when all of them failed. */
export async function renderDrafts<D, R>(drafts: readonly D[], render: (draft: D) => Promise<R>): Promise<R[]> {
  const results = await Promise.allSettled(drafts.map(render));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed && results.every((result) => result.status === 'rejected')) throw failed.reason;
  const settled = await Promise.allSettled(
    results.map((result, index) => (result.status === 'fulfilled' ? result.value : render(drafts[index]!))),
  );
  return settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
}

export type Limiter = <T>(run: () => Promise<T>) => Promise<T>;

export function createLimiter(max: number): Limiter {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (run) => {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}
