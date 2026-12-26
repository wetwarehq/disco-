import type { Envelope } from '../envelope.js';
import type { Task } from './task.js';

export type Effort = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const EFFORTS: readonly Effort[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const BASE_EFFORT: Record<Task, Effort> = {
  conversation: 'low',
  engineering: 'medium',
  representation: 'medium',
  planning: 'high',
  simulation: 'high',
};

const UP_SWITCH =
  /\b(?:ultra|ultrathink|think (?:hard|harder|deeply)|max(?:imum)? effort|deep[- ]dive|rigorous(?:ly)?|prove)\b/i;
const DOWN_SWITCH =
  /\b(?:quickly|quick (?:question|answer|take|one)|briefly|be brief|in brief|tl;?dr|one[- ]liner?|short answer)\b|^\s*quick\s*[:,]/i;
const STACK_TRACE = /\n\s+at \S+|Traceback \(most recent call last\)/;

export function effortOf(e: Pick<Envelope, 'text' | 'voice'>, task: Task): Effort {
  if (e.voice) return 'low';
  if (UP_SWITCH.test(e.text)) return 'max';
  if (DOWN_SWITCH.test(e.text)) return 'low';

  const base = BASE_EFFORT[task];
  const conversationBump =
    task === 'conversation' && (e.text.length > 280 || (e.text.match(/\?/g)?.length ?? 0) >= 2);
  if (e.text.length > 600 || e.text.includes('```') || STACK_TRACE.test(e.text) || conversationBump) {
    const next = Math.min(EFFORTS.indexOf(base) + 1, EFFORTS.indexOf('xhigh'));
    return EFFORTS[next]!;
  }
  return base;
}

export function capEffort(e: Effort, max: Effort): Effort {
  return EFFORTS[Math.min(EFFORTS.indexOf(e), EFFORTS.indexOf(max))]!;
}
