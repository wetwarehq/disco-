import type { PersonaConfig } from '../fleet/config.js';

export interface Delegation {
  persona: string;
  text: string;
}

const DIRECTIVE = /```delegate ([a-z0-9-]+)[ \t]*\n([\s\S]*?)```/g;

export function parseDelegations(text: string, personas: PersonaConfig[]): { visible: string; delegations: Delegation[] } {
  const known = new Map(personas.map((persona) => [persona.name, persona]));
  const delegations: Delegation[] = [];
  let matched = false;
  const visible = text.replace(DIRECTIVE, (_block, name: string, body: string) => {
    matched = true;
    const instruction = body.trim();
    const persona = known.get(name);
    if (!persona || !instruction || delegations.length >= 4) return '';
    delegations.push({ persona: name, text: instruction });
    const firstLine = instruction.split(/\r?\n/, 1)[0] ?? '';
    const summary = firstLine.length > 100 ? `${firstLine.slice(0, 99)}…` : firstLine;
    return `→ **${persona.displayName ?? persona.name}** is on it: ${summary}`;
  });
  if (!matched) return { visible: text, delegations };
  return { visible: visible.replace(/\n{3,}/g, '\n\n').trim(), delegations };
}
