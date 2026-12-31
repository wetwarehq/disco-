import type { VideoStyle } from './video.js';

export interface MidjourneyDials {
  readonly stylize?: number;
  readonly chaos?: number;
  readonly weird?: number;
}

const DIAL_BOUNDS = { stylize: [50, 750], chaos: [0, 40], weird: [0, 250] } as const;

function clampInt(value: number | undefined, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Clamp and round Midjourney quantitative flags against documented bounds. */
export function clampMidjourneyDials(dials?: MidjourneyDials): MidjourneyDials {
  if (!dials) return {};
  const stylize = clampInt(dials.stylize, DIAL_BOUNDS.stylize[0], DIAL_BOUNDS.stylize[1]);
  const chaos = clampInt(dials.chaos, DIAL_BOUNDS.chaos[0], DIAL_BOUNDS.chaos[1]);
  const weird = clampInt(dials.weird, DIAL_BOUNDS.weird[0], DIAL_BOUNDS.weird[1]);
  return {
    ...(stylize !== undefined ? { stylize } : {}),
    ...(chaos !== undefined ? { chaos } : {}),
    ...(weird !== undefined ? { weird } : {}),
  };
}

/** Source: https://docs.midjourney.com/hc/en-us/articles/32859204029709-Parameter-List (checked 2026-12-28). */
export const MIDJOURNEY_DOCS_CHECKED = '2026-12-28';
export const MIDJOURNEY_STYLE_FLAGS: Record<VideoStyle, string> = {
  photoreal: '--raw',
  pseudoreal: '--raw',
  anime: '--niji',
};

const TRAILING_MIDJOURNEY_FLAGS = [
  /(?:^|\s+)--(?:ar|aspect)\s+\d+(?:\.\d+)?:\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--niji(?:\s+\d+)?\s*$/i,
  /(?:^|\s+)--(?:version|v)\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--style\s+\S+\s*$/i,
  /(?:^|\s+)--(?:stylize|s)\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--(?:chaos|c)\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--(?:quality|q)\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--seed\s+\d+\s*$/i,
  /(?:^|\s+)--no(?:\s+(?!--)\S+)+\s*$/i,
  /(?:^|\s+)--(?:weird|w)\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--tile\s*$/i,
  /(?:^|\s+)--raw\s*$/i,
  /(?:^|\s+)--iw\s+\d+(?:\.\d+)?\s*$/i,
  /(?:^|\s+)--(?:sref|cref)(?:\s+(?!--)\S+)+\s*$/i,
  /(?:^|\s+)--p(?:\s+\S+)?\s*$/i,
  /(?:^|\s+)--thinking\s*$/i,
  /(?:^|\s+)--(?:draft|sd|hd)\s*$/i,
];

export function stripMidjourneyFlags(prompt: string): string {
  let result = prompt;
  while (true) {
    const match = TRAILING_MIDJOURNEY_FLAGS.map((flag) => flag.exec(result)).find(Boolean);
    if (!match) return result;
    result = result.slice(0, match.index).trimEnd();
  }
}

export function midjourneyFlags(style: VideoStyle, aspectRatio: string, dials?: MidjourneyDials): string {
  const styleFlag = MIDJOURNEY_STYLE_FLAGS[style];
  const base =
    styleFlag === '--niji'
      ? `${styleFlag} --ar ${aspectRatio}`
      : styleFlag
        ? `--ar ${aspectRatio} ${styleFlag}`
        : `--ar ${aspectRatio}`;
  const clamped = clampMidjourneyDials(dials);
  const extras: string[] = [];
  if (clamped.stylize !== undefined) extras.push(`--s ${clamped.stylize}`);
  if (clamped.chaos !== undefined && clamped.chaos > 0) extras.push(`--c ${clamped.chaos}`);
  if (clamped.weird !== undefined && clamped.weird > 0) extras.push(`--w ${clamped.weird}`);
  return extras.length ? `${base} ${extras.join(' ')}` : base;
}
