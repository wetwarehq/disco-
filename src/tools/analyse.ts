import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import type { Fetch } from '../context/github.js';
import type { Runtime } from '../fleet/config.js';
import { appHash, publishApp } from '../apps/publish.js';
import { writeNotebookBundle } from '../notebook/bundle.js';
import { buildDag, rewriteReturnForExports } from '../notebook/dag.js';
import type { NotebookCell, NotebookSpec } from '../notebook/types.js';
import { ANALYSE_SYSTEM_PROMPT } from './analyse-prompts.js';
import type { LinearClient } from './linear.js';
import type { ParseResult } from './parse.js';
import { parseFirstUrl } from './parse-run.js';
import { resolveTarget } from './rubrics.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const REQUEST_TIMEOUT_MS = 180_000;
const MAX_DATA_CHARS = 24_000;
const MAX_CELLS = 16;

export interface AnalyseInput {
  subject: string;
  target?: string;
  dataName?: string;
  dataContent?: string;
}

export interface AnalyseDeps {
  apiKey: string;
  model: string;
  githubToken?: string;
  linear?: Pick<LinearClient, 'issue'>;
  parse?: (url: string) => Promise<ParseResult>;
  fetchFn?: Fetch;
}

export interface AnalyseResult {
  spec: NotebookSpec;
  summary: string;
}

export interface PublishedNotebook {
  id: string;
  url: string;
  title: string;
  summary: string;
  cells: number;
}

interface ChatResponse {
  choices?: { message?: { content?: string | null } }[];
}

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('model response did not contain a JSON object');
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

export function normalizeNotebookSpec(raw: unknown, fallbackSubject: string): NotebookSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('notebook spec must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const title =
    typeof obj.title === 'string' && obj.title.trim()
      ? obj.title.trim().slice(0, 100)
      : fallbackSubject.trim().slice(0, 80) || 'Analysis Notebook';
  const summary =
    typeof obj.summary === 'string' && obj.summary.trim()
      ? obj.summary.trim().slice(0, 400)
      : `Interactive reactive notebook for ${title}.`;
  const rawCells = Array.isArray(obj.cells) ? obj.cells : [];
  if (rawCells.length === 0) throw new Error('notebook spec must contain at least one cell');

  const usedIds = new Set<string>();
  const cells: NotebookCell[] = [];
  for (let i = 0; i < Math.min(rawCells.length, MAX_CELLS); i++) {
    const item = rawCells[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const c = item as Record<string, unknown>;
    const kind = c.kind === 'markdown' ? 'markdown' : 'code';
    const source = typeof c.source === 'string' ? c.source : '';
    if (!source.trim()) continue;
    const baseId =
      typeof c.id === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(c.id.trim())
        ? c.id.trim()
        : `cell_${i + 1}`;
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${baseId}_${suffix++}`;
    }
    usedIds.add(id);
    const cellTitle = typeof c.title === 'string' && c.title.trim() ? c.title.trim().slice(0, 80) : id;
    const outputs = Array.isArray(c.outputs)
      ? c.outputs.filter((v): v is string => typeof v === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(v))
      : undefined;
    cells.push({
      id,
      title: cellTitle,
      kind,
      source,
      ...(outputs && outputs.length > 0 ? { outputs } : {}),
    });
  }
  if (cells.length === 0) throw new Error('notebook spec contained no valid cells');

  const controls =
    obj.controls && typeof obj.controls === 'object' && !Array.isArray(obj.controls)
      ? (obj.controls as Record<string, unknown>)
      : undefined;

  return {
    version: 1,
    title,
    summary,
    cells,
    ...(controls ? { controls } : {}),
  };
}

export function validateNotebookSpec(spec: NotebookSpec): string[] {
  const dag = buildDag(spec.cells);
  const errors: string[] = [];
  if (dag.cycles.length > 0) {
    errors.push(`cycles: ${dag.cycles.map((c) => c.join(' -> ')).join('; ')}`);
  }
  if (dag.duplicateDefs.length > 0) {
    errors.push(`duplicate defs: ${dag.duplicateDefs.map((d) => d.variable).join(', ')}`);
  }
  // Parse-only syntax check on the exact rewritten cell form (never executes untrusted JS).
  for (const cell of spec.cells) {
    if (cell.kind !== 'code') continue;
    try {
      const exportsList = dag.exportsByCell.get(cell.id) ?? [];
      const exportReturn = exportsList
        .map((name) => `${JSON.stringify(name)}: (typeof ${name} !== 'undefined' ? ${name} : undefined)`)
        .join(', ');
      new vm.Script(`(function() {\n"use strict";\n${rewriteReturnForExports(cell.source, exportReturn)}\n})`);
    } catch (error) {
      errors.push(`cell ${cell.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return errors;
}

async function resolveContextBlock(input: AnalyseInput, deps: AnalyseDeps): Promise<string> {
  const parts: string[] = [`Subject:\n${input.subject.trim()}`];
  const target = input.target?.trim();
  if (target) {
    try {
      const resolved = await resolveTarget(target, {
        ...(deps.githubToken ? { githubToken: deps.githubToken } : {}),
        ...(deps.linear ? { linear: deps.linear } : {}),
        ...(deps.parse ? { parse: deps.parse } : {}),
        ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
      });
      parts.push(`Target (${resolved.kind}: ${resolved.label}):\n${resolved.text.slice(0, MAX_DATA_CHARS)}`);
    } catch {
      if (deps.parse) {
        try {
          const parsed = await parseFirstUrl(target, deps.parse);
          if (parsed) parts.push(`Parsed URL (${parsed.title}):\n${parsed.markdown.slice(0, MAX_DATA_CHARS)}`);
        } catch {
          parts.push(`Target reference:\n${target}`);
        }
      } else {
        parts.push(`Target reference:\n${target}`);
      }
    }
  }
  if (input.dataContent && input.dataContent.trim()) {
    if (input.dataContent.length > MAX_DATA_CHARS) {
      throw new Error(
        `attached data exceeds the ${MAX_DATA_CHARS} character limit (${input.dataContent.length} characters)`,
      );
    }
    const label = input.dataName ? `Attached data (${input.dataName})` : 'Attached data';
    parts.push(`${label}:\n${input.dataContent}`);
  }
  return parts.join('\n\n');
}

export async function germinateNotebook(input: AnalyseInput, deps: AnalyseDeps): Promise<AnalyseResult> {
  const fetchFn = deps.fetchFn ?? fetch;
  const userPrompt = await resolveContextBlock(input, deps);

  const callModel = async (messages: { role: string; content: string }[]): Promise<string> => {
    const response = await fetchFn(OPENROUTER_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${deps.apiKey}` },
      body: JSON.stringify({
        model: deps.model.replace(/^openrouter\//, ''),
        messages,
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`OpenRouter ${response.status}`);
    const data = (await response.json()) as ChatResponse;
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('empty OpenRouter response');
    return content.trim();
  };

  const messages = [
    { role: 'system', content: ANALYSE_SYSTEM_PROMPT },
    { role: 'user', content: userPrompt.toWellFormed() },
  ];

  const firstRaw = await callModel(messages);
  let spec: NotebookSpec;
  let errors: string[];
  try {
    spec = normalizeNotebookSpec(extractJsonObject(firstRaw), input.subject);
    errors = validateNotebookSpec(spec);
  } catch (err) {
    spec = { version: 1, title: input.subject.slice(0, 80), summary: '', cells: [] };
    errors = [err instanceof Error ? err.message : String(err)];
  }

  // Single repair pass if the generated notebook had syntax/DAG/runtime errors.
  if (errors.length > 0) {
    const repairedRaw = await callModel([
      ...messages,
      { role: 'assistant', content: firstRaw },
      {
        role: 'user',
        content: `Fix these notebook validation errors and return ONLY the corrected JSON object:\n- ${errors.join('\n- ')}`,
      },
    ]);
    spec = normalizeNotebookSpec(extractJsonObject(repairedRaw), input.subject);
    const secondErrors = validateNotebookSpec(spec);
    if (secondErrors.length > 0) {
      throw new Error(`notebook validation failed: ${secondErrors.join('; ')}`);
    }
  }

  return {
    spec,
    summary: `**${spec.title}** — ${spec.summary} (${spec.cells.length} reactive cells)`,
  };
}

export async function publishNotebook(
  rt: Runtime,
  spec: NotebookSpec,
  fetchFn: typeof fetch = fetch,
): Promise<PublishedNotebook> {
  const dir = join(rt.dataDir, 'tmp', `notebook-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  try {
    writeNotebookBundle(dir, spec);
    const hash = appHash(dir);
    if (!hash) throw new Error('notebook bundle is missing index.html');
    const published = await publishApp(rt, 'notebook', dir, hash, fetchFn);
    return {
      id: published.id,
      url: published.url,
      title: spec.title,
      summary: spec.summary,
      cells: spec.cells.length,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
