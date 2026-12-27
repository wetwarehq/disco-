import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Envelope } from '../envelope.js';
import {
  formatEnsembleRoom,
  formatEnsembleRoomList,
  type EnsembleManager,
} from '../ensemble/rooms.js';
import type { FleetConfig } from '../fleet/config.js';
import type { ImageInput, ImageResult } from '../tools/image.js';
import type { AnalyzeRunners } from '../tools/analyze.js';
import type { AnalyseInput, PublishedNotebook } from '../tools/analyse.js';
import type { ParsedTextResult } from '../tools/parse-run.js';
import { ISSUE_ID, LinearResolveError, type IssueChanges, type LinearClient } from '../tools/linear.js';
import {
  LinearOps,
  formatCycles,
  formatDocs,
  formatIssue,
  formatProjects,
  formatRows,
  formatWriteResult,
} from '../tools/linear-ops.js';
import {
  LumaApiError,
  LumaClient,
  LumaResolveError,
  formatCalendarInfo,
  formatEventDetail,
  formatEventList,
  formatGuestList,
  parseEmailList,
  type LumaEventFilter,
  type LumaGuestListStatus,
  type LumaGuestStatus,
  type LumaVisibility,
} from '../tools/luma.js';
import type { ResearchOptions } from '../tools/research.js';
import type { VideoInput, VideoResult } from '../tools/video.js';
import type { GitHubBuilds } from '../tools/build.js';
import {
  InvestService,
  formatApprovalMarkdown,
  formatBalancesMarkdown,
  formatLimitsMarkdown,
  formatOrdersMarkdown,
  formatPositionsMarkdown,
  formatWalletMarkdown,
  toDiscordArgs,
} from '../tools/invest/index.js';
import type { InvestMode, TradeSide, VenueName } from '../tools/invest/types.js';
import type { RecurseService, RecurseSource, RecurseThread } from '../tools/recurse.js';
import { formatRubric, type RubricDef, type RubricResult } from '../tools/rubrics.js';
import { researchFileName } from '../discord/research-file.js';
import { runHttpAsk, type HttpAskDeps } from './ask.js';
import { authorized, HttpError, MAX_BODY, readJson, sendJson } from './shared.js';

type HookLinear = Pick<LinearClient, 'createIssue' | 'comment'>;
type HookBuilds = Pick<GitHubBuilds, 'start'>;
type HookRecurse = Pick<RecurseService, 'start' | 'preflight'>;
type HookRecurseThread = (
  channelId: string,
  name: string,
  header: string,
  spec: string,
) => Promise<RecurseThread>;
type HookImage = (input: ImageInput) => Promise<ImageResult>;
type HookVideo = (input: VideoInput) => Promise<VideoResult>;
type HookResearch = (subject: string, options?: ResearchOptions) => Promise<ParsedTextResult>;
type HookRubric = (name: string, target: string) => Promise<RubricResult | null>;
type HookFile = { attachment: Buffer; name: string };

export interface HookDeps {
  token?: string;
  research: HookResearch | null;
  analyze: AnalyzeRunners | null;
  analyse?: ((input: AnalyseInput) => Promise<PublishedNotebook>) | null;
  linear: HookLinear | null;
  linearOps?: LinearOps | null;
  builds: HookBuilds | null;
  invest?: InvestService | null;
  recurse: HookRecurse | null;
  openRecurseThread: HookRecurseThread | null;
  image: HookImage | null;
  video: HookVideo | null;
  canNotify: ((channelId: string) => Promise<boolean>) | null;
  rubric: HookRubric | null;
  listRubrics: (() => Promise<RubricDef[]>) | null;
  ensemble?: EnsembleManager | null;
  publishEnsembleSurface?: ((dir: string, roomId: string, channelId?: string) => Promise<{ id: string; url: string }>) | null;
  luma?: LumaClient | null;
  notify: ((channelId: string, content: string) => Promise<void>) | null;
  notifyFile: ((channelId: string, content: string, file: HookFile) => Promise<void>) | null;
}

interface HookOutcome {
  status: number;
  fields: Record<string, unknown>;
  primary: string;
  echo?: (channelId: string) => Promise<void>;
  media?: { bytes: Buffer; mime: string; filename: string };
}

class HookError extends HttpError {
  constructor(status: number, readonly body: Record<string, unknown>) {
    super(status, typeof body.error === 'string' ? body.error : 'request failed');
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function requiredString(args: Record<string, unknown>, name: string, max: number): string {
  const value = args[name];
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, `${name} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, name: string, max: number): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) {
    throw new HttpError(400, `${name} must be a string of at most ${max} characters`);
  }
  return value;
}

function issueId(args: Record<string, unknown>, name: string): string {
  const value = requiredString(args, name, 64).trim().toUpperCase();
  if (!ISSUE_ID.test(value)) throw new HttpError(400, `invalid ${name}`);
  return value;
}

function optionalClearable(args: Record<string, unknown>, name: string, max: number): string | null | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > max) throw new HttpError(400, `${name} must be a string or null`);
  return value.trim().toLowerCase() === 'none' ? null : value;
}

function hookNumber(value: unknown, name: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || (typeof value === 'string' && value.trim().toLowerCase() === 'none')) return null;
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isInteger(number)) throw new HttpError(400, `${name} must be an integer or none`);
  return number;
}

function hookLabels(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  const labels = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(labels) || labels.length > 50 || labels.some((label) => typeof label !== 'string' || !label.trim())) {
    throw new HttpError(400, `${name} must be an array or comma-separated string of label names`);
  }
  return labels.map((label) => (label as string).trim());
}

function hookPriority(value: unknown): IssueChanges['priority'] | undefined {
  if (value === undefined) return undefined;
  const values = { none: 0, urgent: 1, high: 2, medium: 3, low: 4 } as const;
  if (typeof value === 'string' && value.toLowerCase() in values) {
    return values[value.toLowerCase() as keyof typeof values];
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4) {
    return value as IssueChanges['priority'];
  }
  throw new HttpError(400, 'priority must be none, urgent, high, medium, low, or 0-4');
}

function hookDue(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new HttpError(400, 'due must be YYYY-MM-DD or none');
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, 'due must be YYYY-MM-DD or none');
  }
  return value;
}

function validateLinearArgs(operation: string, args: Record<string, unknown>): void {
  const allowed: Record<string, string[]> = {
    view: ['op', 'issue'],
    search: ['op', 'query', 'team', 'status', 'assignee', 'label'],
    update: [
      'op', 'issue', 'status', 'assignee', 'priority', 'addLabels', 'removeLabels',
      'title', 'description', 'project', 'cycle', 'due', 'estimate', 'parent',
    ],
    'edit-comment': ['op', 'comment', 'text'],
    archive: ['op', 'issue'],
    unarchive: ['op', 'issue'],
    projects: ['op'],
    cycles: ['op', 'team'],
    docs: ['op', 'query'],
  };
  const keys = allowed[operation];
  if (!keys) throw new HttpError(400, 'unknown linear op');
  const unexpected = Object.keys(args).find((key) => !keys.includes(key));
  if (unexpected) throw new HttpError(400, `unknown linear argument: ${unexpected}`);
}

function logFailure(label: string, error: unknown): void {
  console.error(label, error instanceof Error ? error.message : String(error));
}

function toolFailed(cmd: string, error: unknown): never {
  logFailure(`http /hook ${cmd} failed:`, error);
  throw new HttpError(502, `${cmd} failed`);
}

function toolUnavailable(cmd: string): never {
  throw new HttpError(503, `${cmd} unavailable`);
}

function parseStyle(value: string | undefined, name: string): 'photoreal' | 'pseudoreal' | 'anime' | undefined {
  if (value === undefined) return undefined;
  if (value === 'photoreal' || value === 'pseudoreal' || value === 'anime') return value;
  throw new HttpError(400, `invalid ${name}`);
}

function imageMime(extension: string): string {
  const normalized = extension.toLowerCase();
  if (!/^[a-z0-9]{1,8}$/.test(normalized)) throw new HttpError(502, 'image failed');
  return normalized === 'jpg' ? 'image/jpeg' : `image/${normalized}`;
}

function mediaFilename(cmd: 'image' | 'video', extension: string): string {
  const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\.\d{3}Z$/, '');
  return `disco-${cmd}-${timestamp}-${randomBytes(2).toString('hex')}.${extension}`;
}

function echoText(deps: HookDeps, channelId: string, content: string): Promise<void> {
  if (!deps.notify) throw new Error('Discord notification unavailable');
  return deps.notify(channelId, content);
}

function echoFile(deps: HookDeps, channelId: string, content: string, file: HookFile): Promise<void> {
  if (!deps.notifyFile) throw new Error('Discord file notification unavailable');
  return deps.notifyFile(channelId, content, file);
}

async function runCommand(
  cmd: string,
  args: Record<string, unknown>,
  channel: string | undefined,
  deps: HookDeps,
  askDeps: HttpAskDeps,
  busy: Set<string>,
): Promise<HookOutcome> {
  if (cmd === 'ask') {
    let answer;
    try {
      answer = await runHttpAsk(args, askDeps, busy);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return toolFailed(cmd, error);
    }
    const text = requiredString(args, 'text', 8000);
    return {
      status: 200,
      fields: {
        reply: answer.text,
        ...(answer.app ? { app: answer.app } : {}),
        ...(answer.context ? { context_md: answer.context.markdown } : {}),
      },
      primary: answer.text,
      ...(channel
        ? {
            echo: (channelId: string) =>
              echoText(
                deps,
                channelId,
                `**ask (hook):** ${text.slice(0, 150)}\n\n${answer.text}${answer.app ? `\n\nApp: ${answer.app.url}` : ''}`,
              ),
          }
        : {}),
    };
  }

  if (cmd === 'research') {
    const subject = requiredString(args, 'subject', 500);
    const rawDepth = args.depth;
    if (rawDepth !== undefined && rawDepth !== 'quick' && rawDepth !== 'deep') {
      throw new HttpError(400, 'depth must be quick or deep');
    }
    const depth = rawDepth === 'quick' ? 'quick' : 'deep';
    const issue = args.issue === undefined ? undefined : issueId(args, 'issue');
    if (!deps.research || (issue && !deps.linear && !deps.linearOps)) toolUnavailable(cmd);
    let report: ParsedTextResult;
    try {
      report = await deps.research(subject, { depth });
    } catch (error) {
      return toolFailed(cmd, error);
    }
    const fields: Record<string, unknown> = {
      report: report.text,
      ...(report.context ? { context_md: report.context.markdown } : {}),
    };
    if (issue) {
      try {
        const comment = deps.linearOps
          ? await deps.linearOps.comment({ name: 'hook' }, issue, report.text)
          : await deps.linear!.comment(issue, `${report.text}\n\n— requested via disco hook`);
        fields.linear = { url: comment.url };
      } catch (error) {
        logFailure('http /hook research Linear comment failed:', error);
        fields.linearError = 'Linear comment failed';
      }
    }
    return {
      status: 200,
      fields,
      primary: report.text,
      ...(channel
        ? {
            echo: (channelId: string) =>
              echoFile(deps, channelId, `**Research (hook):** ${subject.slice(0, 150)}`, {
                attachment: Buffer.from(report.text, 'utf8'),
                name: researchFileName(subject),
              }),
          }
        : {}),
    };
  }

  if (cmd === 'explain' || cmd === 'check') {
    const target = requiredString(args, 'target', 2000);
    const analyze = deps.analyze;
    if (!analyze) toolUnavailable(cmd);
    let output: ParsedTextResult;
    try {
      output = cmd === 'explain' ? await analyze.explain(target) : await analyze.check(target);
    } catch (error) {
      return toolFailed(cmd, error);
    }
    return {
      status: 200,
      fields: { output: output.text, ...(output.context ? { context_md: output.context.markdown } : {}) },
      primary: output.text,
      ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, output.text) } : {}),
    };
  }

  if (cmd === 'confirm') {
    const claim = requiredString(args, 'claim', 1000);
    const rawDepth = args.depth;
    if (rawDepth !== undefined && rawDepth !== 'quick' && rawDepth !== 'deep') {
      throw new HttpError(400, 'depth must be quick or deep');
    }
    const analyze = deps.analyze;
    if (!analyze) toolUnavailable(cmd);
    const depth = rawDepth === 'deep' ? 'deep' : 'quick';
    let output: ParsedTextResult;
    try {
      output = await analyze.confirm(claim, { depth });
    } catch (error) {
      return toolFailed(cmd, error);
    }
    return {
      status: 200,
      fields: { output: output.text, ...(output.context ? { context_md: output.context.markdown } : {}) },
      primary: output.text,
      ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, output.text) } : {}),
    };
  }

  if (cmd === 'rubric') {
    const name = args.name;
    const target = args.target;
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) {
      throw new HttpError(400, 'invalid rubric name');
    }
    if (typeof target !== 'string' || !target.trim()) throw new HttpError(400, 'target must be non-empty');
    if (!deps.rubric) toolUnavailable(cmd);
    let result: RubricResult | null;
    try {
      result = await deps.rubric(name, target);
    } catch (error) {
      return toolFailed(cmd, error);
    }
    if (!result) throw new HookError(404, { error: 'unknown rubric' });
    const markdown = formatRubric(result);
    return {
      status: 200,
      fields: {
        name: result.name,
        score: result.overall,
        weakest: result.weakest,
        scores: result.scores,
        markdown,
        ...(result.context ? { context_md: result.context.markdown } : {}),
      },
      primary: markdown,
      ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, markdown) } : {}),
    };
  }

  if (cmd === 'rubrics') {
    if (Object.keys(args).length > 0) throw new HttpError(400, 'rubrics takes no arguments');
    if (!deps.listRubrics) toolUnavailable(cmd);
    let rubrics: RubricDef[];
    try {
      rubrics = await deps.listRubrics();
    } catch (error) {
      return toolFailed(cmd, error);
    }
    const primary = rubrics.map((rubric) => rubric.name).join('\n');
    return {
      status: 200,
      fields: { rubrics },
      primary,
      ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
    };
  }

  if (cmd === 'issue') {
    const title = requiredString(args, 'title', 200);
    const description = optionalString(args, 'description', 4000) ?? '';
    const teamKey = askDeps.fleet.defaults.linearTeam;
    if (!deps.linear || !teamKey) toolUnavailable(cmd);
    let created: { identifier: string; url: string };
    try {
      created = deps.linearOps
        ? await deps.linearOps.createIssue({ name: 'hook' }, { teamKey, title, description })
        : await deps.linear.createIssue({ teamKey, title, description });
    } catch (error) {
      return toolFailed(cmd, error);
    }
    return {
      status: 200,
      fields: { identifier: created.identifier, url: created.url },
      primary: `${created.identifier} ${created.url}`,
      ...(channel
        ? { echo: (channelId: string) => echoText(deps, channelId, `<${created.url}>`) }
        : {}),
    };
  }

  if (cmd === 'comment') {
    const issue = issueId(args, 'issue');
    const text = requiredString(args, 'text', 4000);
    if (!deps.linear) toolUnavailable(cmd);
    let comment: { url: string };
    try {
      comment = deps.linearOps
        ? await deps.linearOps.comment({ name: 'hook' }, issue, text)
        : await deps.linear.comment(issue, text);
    } catch (error) {
      return toolFailed(cmd, error);
    }
    return {
      status: 200,
      fields: { url: comment.url },
      primary: comment.url,
      ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, `<${comment.url}>`) } : {}),
    };
  }

  if (cmd === 'linear') {
    const linear = deps.linearOps;
    if (!linear) toolUnavailable(cmd);
    const operation = requiredString(args, 'op', 32);
    validateLinearArgs(operation, args);
    let fields: Record<string, unknown>;
    let primary: string;
    try {
      if (operation === 'view') {
        const issue = issueId(args, 'issue');
        const result = await linear.view(issue);
        fields = { issue: result };
        primary = formatIssue(result);
      } else if (operation === 'search') {
        const query = optionalString(args, 'query', 500);
        const team = optionalString(args, 'team', 64);
        const status = optionalString(args, 'status', 200);
        const assignee = optionalString(args, 'assignee', 200);
        const label = optionalString(args, 'label', 200);
        const result = await linear.search({
          ...(query !== undefined ? { term: query } : {}),
          ...(team !== undefined ? { team } : {}),
          ...(status !== undefined ? { state: status } : {}),
          ...(assignee !== undefined ? { assignee } : {}),
          ...(label !== undefined ? { label } : {}),
        });
        fields = { issues: result };
        primary = formatRows(result);
      } else if (operation === 'update') {
        const issue = issueId(args, 'issue');
        const changes: IssueChanges = {};
        const status = optionalString(args, 'status', 200);
        const assignee = optionalClearable(args, 'assignee', 200);
        const priority = hookPriority(args.priority);
        const addLabels = hookLabels(args.addLabels, 'addLabels');
        const removeLabels = hookLabels(args.removeLabels, 'removeLabels');
        const title = optionalString(args, 'title', 200);
        const description = optionalString(args, 'description', 4000);
        const project = optionalClearable(args, 'project', 200);
        const cycle = hookNumber(args.cycle, 'cycle');
        const due = hookDue(optionalClearable(args, 'due', 32));
        const estimate = hookNumber(args.estimate, 'estimate');
        const parentValue = optionalClearable(args, 'parent', 64);
        if (status !== undefined) changes.state = status;
        if (assignee !== undefined) changes.assignee = assignee;
        if (priority !== undefined) changes.priority = priority;
        if (addLabels !== undefined) changes.addLabels = addLabels;
        if (removeLabels !== undefined) changes.removeLabels = removeLabels;
        if (title !== undefined) changes.title = title;
        if (description !== undefined) changes.description = description;
        if (project !== undefined) changes.project = project;
        if (cycle !== undefined) changes.cycle = cycle;
        if (due !== undefined) changes.dueDate = due;
        if (estimate !== undefined) changes.estimate = estimate;
        if (parentValue !== undefined) {
          changes.parent = parentValue === null ? null : issueId({ parent: parentValue }, 'parent');
        }
        const hasChanges = Object.entries(changes).some(([key, value]) =>
          value !== undefined &&
          (!['addLabels', 'removeLabels'].includes(key) || (Array.isArray(value) && value.length > 0)),
        );
        if (!hasChanges) throw new HttpError(400, 'nothing to change');
        const result = await linear.update({ name: 'hook' }, issue, changes);
        fields = result;
        primary = formatWriteResult(result);
      } else if (operation === 'edit-comment') {
        const ref = requiredString(args, 'comment', 2000);
        const text = requiredString(args, 'text', 4000);
        const result = await linear.editComment({ name: 'hook' }, ref, text);
        fields = result;
        primary = `Comment edited: ${result.url}`;
      } else if (operation === 'archive' || operation === 'unarchive') {
        const issue = issueId(args, 'issue');
        const result = operation === 'archive'
          ? await linear.archive({ name: 'hook' }, issue)
          : await linear.unarchive({ name: 'hook' }, issue);
        fields = result;
        primary = formatWriteResult(result);
      } else if (operation === 'projects') {
        const result = await linear.projects();
        fields = { projects: result };
        primary = formatProjects(result);
      } else if (operation === 'cycles') {
        const team = optionalString(args, 'team', 64) ?? askDeps.fleet.defaults.linearTeam;
        if (!team) throw new HttpError(400, 'team is required to list cycles');
        const result = await linear.cycles(team);
        fields = { cycles: result };
        primary = formatCycles(result);
      } else if (operation === 'docs') {
        const query = optionalString(args, 'query', 500);
        const result = await linear.docs(query);
        fields = { documents: result };
        primary = formatDocs(result);
      } else {
        throw new HttpError(400, 'unknown linear op');
      }
    } catch (error) {
      if (error instanceof HttpError || error instanceof HookError) throw error;
      if (error instanceof LinearResolveError) throw new HookError(400, { error: error.message });
      return toolFailed('linear', error);
    }
    return {
      status: 200,
      fields,
      primary,
      ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
    };
  }

  if (cmd === 'recurse') {
    const feature = requiredString(args, 'feature', 500);
    const source = requiredString(args, 'source', 32);
    if (source !== 'antigravity' && source !== 'prime-intellect') {
      throw new HttpError(400, 'source must be antigravity or prime-intellect');
    }
    const repo = optionalString(args, 'repo', 200)?.trim() || undefined;
    const channelId = channel ?? askDeps.fleet.integrations?.github?.eventsChannelId;
    if (!channelId || !/^\d{17,20}$/.test(channelId)) {
      throw new HttpError(400, 'channel is required for recurse');
    }
    let reachable = false;
    try {
      reachable = deps.canNotify ? await deps.canNotify(channelId) : false;
    } catch {}
    if (!reachable) throw new HookError(400, { error: 'channel not reachable' });
    if (!deps.recurse || !deps.openRecurseThread) toolUnavailable(cmd);
    const preflight = deps.recurse.preflight(repo);
    if (preflight?.status === 'busy') throw new HttpError(409, 'busy');
    if (preflight?.status === 'unconfigured') toolUnavailable(cmd);
    if (preflight?.status === 'disallowed') {
      throw new HookError(400, { error: 'repository not allowed', allowed: preflight.allowed });
    }
    const bot = askDeps.fleet.bots[0]!.name;
    const envelope: Envelope = {
      id: `hook:recurse:${randomUUID()}`,
      bot,
      guildId: null,
      channelId,
      parentChannelId: channelId,
      threadId: null,
      userId: 'hook',
      userName: 'hook',
      text: feature,
      attachments: [],
      hops: 0,
    };
    let started;
    try {
      started = await deps.recurse.start(
        { feature, source: source as RecurseSource, repo, username: 'hook', channelId, envelope },
        (name, header, spec) => deps.openRecurseThread!(channelId, name, header, spec),
      );
    } catch (error) {
      return toolFailed(cmd, error);
    }
    if (started.status === 'busy') throw new HttpError(409, 'busy');
    if (started.status === 'unconfigured') toolUnavailable(cmd);
    if (started.status === 'disallowed') {
      throw new HookError(400, { error: 'repository not allowed', allowed: started.allowed });
    }
    if (started.status !== 'started') throw new HttpError(400, 'invalid recurse request');
    return {
      status: 202,
      fields: { status: 'started', channel: channelId },
      primary: `started ${channelId}`,
    };
  }

  if (cmd === 'build') {
    const repo = requiredString(args, 'repo', 200);
    const task = requiredString(args, 'task', 4000);
    const channelId = channel ?? askDeps.fleet.integrations?.github?.eventsChannelId;
    if (!channelId || !/^\d{17,20}$/.test(channelId)) {
      throw new HttpError(400, 'channel is required for build');
    }
    let reachable = false;
    try {
      reachable = deps.canNotify ? await deps.canNotify(channelId) : false;
    } catch {}
    if (!reachable) throw new HookError(400, { error: 'channel not reachable' });
    if (!deps.builds) toolUnavailable(cmd);
    const bot = askDeps.fleet.bots[0]!.name;
    const envelope: Envelope = {
      id: `hook:build:${randomUUID()}`,
      bot,
      guildId: null,
      channelId,
      parentChannelId: channelId,
      threadId: null,
      userId: 'hook',
      userName: 'hook',
      text: task,
      attachments: [],
      hops: 0,
    };
    let started;
    try {
      started = await deps.builds.start({ repo, task, username: 'hook', channelId, envelope }, async () => {});
    } catch (error) {
      return toolFailed(cmd, error);
    }
    if (started.status === 'busy') throw new HttpError(409, 'busy');
    if (started.status === 'unconfigured') toolUnavailable(cmd);
    if (started.status === 'disallowed') {
      throw new HookError(400, { error: 'repository not allowed', allowed: started.allowed });
    }
    return {
      status: 202,
      fields: { status: 'started', channel: channelId },
      primary: `started ${channelId}`,
    };
  }

  if (cmd === 'image') {
    const prompt = requiredString(args, 'prompt', 8000);
    const style = parseStyle(optionalString(args, 'style', 32), 'style');
    if (!deps.image) toolUnavailable(cmd);
    let result: ImageResult;
    try {
      const input: ImageInput = { text: prompt, ...(style ? { style } : {}) };
      result = await deps.image(input);
    } catch (error) {
      return toolFailed(cmd, error);
    }
    const extension = result.extension.toLowerCase();
    const mime = imageMime(extension);
    const filename = mediaFilename('image', extension);
    return {
      status: 200,
      fields: {
        prompt: result.prompt,
        model: result.model,
        extension,
        mime,
        base64: result.bytes.toString('base64'),
      },
      primary: `Prompt: ${result.prompt} · Model: ${result.model}`,
      media: { bytes: result.bytes, mime, filename },
      ...(channel
        ? {
            echo: (channelId: string) =>
              echoFile(deps, channelId, `Prompt: ${result.prompt} · Model: ${result.model}`, {
                attachment: result.bytes,
                name: filename,
              }),
          }
        : {}),
    };
  }

  if (cmd === 'video') {
    const prompt = requiredString(args, 'prompt', 8000);
    const style = parseStyle(optionalString(args, 'style', 32), 'style');
    if (!deps.video) toolUnavailable(cmd);
    let result: VideoResult;
    try {
      const input: VideoInput = { text: prompt, ...(style ? { style } : {}) };
      result = await deps.video(input);
    } catch (error) {
      return toolFailed(cmd, error);
    }
    const filename = mediaFilename('video', 'mp4');
    return {
      status: 200,
      fields: {
        prompt: result.prompt,
        model: result.model,
        duration: result.duration,
        mime: 'video/mp4',
        base64: result.bytes.toString('base64'),
      },
      primary: `Prompt: ${result.prompt} · Model: ${result.model}`,
      media: { bytes: result.bytes, mime: 'video/mp4', filename },
      ...(channel
        ? {
            echo: (channelId: string) =>
              echoFile(deps, channelId, `Prompt: ${result.prompt} · Model: ${result.model}`, {
                attachment: result.bytes,
                name: filename,
              }),
          }
        : {}),
    };
  }

  if (cmd === 'analyse') {
    const subject = requiredString(args, 'subject', 4000);
    const target = optionalString(args, 'target', 1000);
    const dataName = optionalString(args, 'data_name', 200);
    const dataContent = optionalString(args, 'data_content', 256 * 1024);
    if (!deps.analyse) toolUnavailable(cmd);
    let notebook: PublishedNotebook;
    try {
      notebook = await deps.analyse({
        subject,
        ...(target ? { target } : {}),
        ...(dataName ? { dataName } : {}),
        ...(dataContent ? { dataContent } : {}),
      });
    } catch (error) {
      return toolFailed(cmd, error);
    }
    const primary = `${notebook.title} — ${notebook.summary}\n${notebook.url}`;
    return {
      status: 200,
      fields: {
        id: notebook.id,
        url: notebook.url,
        title: notebook.title,
        summary: notebook.summary,
        cells: notebook.cells,
      },
      primary,
      ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
    };
  }

  if (cmd === 'invest' || cmd === 'flip') {
    if (!deps.invest) throw new HttpError(503, `${cmd} is not configured`);
    const mode = cmd as InvestMode;
    const op = requiredString(args, 'op', 32).trim().toLowerCase();
    const venue = optionalString(args, 'venue', 32)?.trim().toLowerCase() as VenueName | undefined;
    if (op === 'wallet') {
      const info = deps.invest.walletInfo();
      return { status: 200, fields: { wallet: info }, primary: formatWalletMarkdown(info) };
    }
    if (op === 'limits') {
      const summary = deps.invest.limitsSummary();
      return { status: 200, fields: { limits: summary }, primary: formatLimitsMarkdown(summary) };
    }
    if (op === 'balances') {
      const res = await deps.invest.balances(mode, venue);
      return { status: 200, fields: res, primary: formatBalancesMarkdown(mode, res.rows, res.errors) };
    }
    if (op === 'positions') {
      const res = await deps.invest.positions(mode, venue);
      return { status: 200, fields: res, primary: formatPositionsMarkdown(res.rows, res.errors) };
    }
    if (op === 'orders') {
      const res = await deps.invest.orders(mode, venue);
      return { status: 200, fields: res, primary: formatOrdersMarkdown(res.rows, res.errors) };
    }
    if (op === 'quote') {
      const v = requiredString(args, 'venue', 32).trim().toLowerCase() as VenueName;
      const fromOpt = optionalString(args, 'from', 64)?.trim();
      const toOpt = optionalString(args, 'to', 64)?.trim();
      const limitPrice = optionalString(args, 'limitPrice', 64)?.trim();
      if (fromOpt || toOpt) {
        if (!fromOpt || !toOpt) {
          throw new HttpError(400, 'quote requires both "from" and "to"');
        }
        let req;
        try {
          req = toDiscordArgs({
            from: fromOpt,
            to: toOpt,
            amount: optionalString(args, 'amount', 64)?.trim(),
            side: optionalString(args, 'side', 16)?.trim().toLowerCase() as TradeSide | undefined,
            mode,
            venue: v,
            ...(limitPrice ? { limitPrice } : {}),
          });
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        const record = await deps.invest.prepareTrade(req, {
          userId: 'hook',
          channelId: channel ?? 'hook',
          readOnlyPreview: true,
        });
        return { status: 200, fields: { approval: record }, primary: formatApprovalMarkdown(record) };
      }
      const asset = requiredString(args, 'asset', 64).trim();
      const amount = requiredString(args, 'amount', 64).trim();
      const side = (optionalString(args, 'side', 16)?.trim().toLowerCase() ?? (mode === 'flip' ? 'sell' : 'buy')) as TradeSide;
      const quoteAsset = optionalString(args, 'quote', 64)?.trim() ?? 'USDC';
      const record = await deps.invest.prepareTrade(
        { mode, venue: v, side, asset, quoteAsset, amount, ...(limitPrice ? { limitPrice } : {}) },
        { userId: 'hook', channelId: channel ?? 'hook', readOnlyPreview: true },
      );
      return { status: 200, fields: { approval: record }, primary: formatApprovalMarkdown(record) };
    }
    if (op === 'status') {
      const id = requiredString(args, 'id', 64).trim();
      const res = await deps.invest.checkStatus(id);
      return { status: 200, fields: res, primary: formatApprovalMarkdown(res.record) };
    }
    throw new HttpError(400, `unsupported ${cmd} op "${op}" (allowed: wallet, limits, balances, positions, orders, quote, status)`);
  }

  if (cmd === 'event') {
    if (!deps.luma) throw new HttpError(503, 'luma is not configured');
    const op = requiredString(args, 'op', 32).trim().toLowerCase();
    try {
      if (op === 'list') {
        const filterRaw = optionalString(args, 'filter', 16)?.trim().toLowerCase() ?? 'upcoming';
        if (filterRaw !== 'upcoming' && filterRaw !== 'past' && filterRaw !== 'all') {
          throw new HttpError(400, 'filter must be upcoming, past, or all');
        }
        const limitRaw = args.limit;
        const limit =
          limitRaw === undefined
            ? 15
            : typeof limitRaw === 'number' && Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 50
              ? limitRaw
              : (() => {
                  throw new HttpError(400, 'limit must be an integer between 1 and 50');
                })();
        const cursor = optionalString(args, 'cursor', 200)?.trim() || undefined;
        const result = await deps.luma.listEvents({ filter: filterRaw as LumaEventFilter, limit, cursor });
        const label =
          filterRaw === 'past' ? 'Past events' : filterRaw === 'all' ? 'All events' : 'Upcoming events';
        const footer = result.hasMore && result.nextCursor ? `\n\n_More events available — pass \`cursor: ${result.nextCursor}\`._` : '';
        const primary = `${formatEventList(result.entries, label)}${footer}`;
        return {
          status: 200,
          fields: {
            events: result.entries,
            hasMore: result.hasMore,
            ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
            output: primary,
          },
          primary,
          ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
        };
      }
      if (op === 'view') {
        const ref = requiredString(args, 'event', 300);
        const event = await deps.luma.getEvent(ref);
        const primary = formatEventDetail(event);
        return {
          status: 200,
          fields: { event, output: primary },
          primary,
          ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
        };
      }
      if (op === 'calendar') {
        const calendar = await deps.luma.getCalendar();
        const primary = formatCalendarInfo(calendar);
        return {
          status: 200,
          fields: { calendar, output: primary },
          primary,
          ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
        };
      }
      if (op === 'create') {
        const visibility = optionalString(args, 'visibility', 24)?.trim().toLowerCase();
        if (visibility && visibility !== 'public' && visibility !== 'members-only' && visibility !== 'private') {
          throw new HttpError(400, 'visibility must be public, members-only, or private');
        }
        const capacityRaw = args.capacity;
        const maxCapacity =
          capacityRaw === undefined
            ? undefined
            : typeof capacityRaw === 'number' && Number.isInteger(capacityRaw) && capacityRaw >= 1
              ? capacityRaw
              : (() => {
                  throw new HttpError(400, 'capacity must be a positive integer');
                })();
        const event = await deps.luma.createEvent({
          name: requiredString(args, 'name', 200),
          startAt: requiredString(args, 'start', 64),
          endAt: optionalString(args, 'end', 64),
          timezone: optionalString(args, 'timezone', 64),
          location: optionalString(args, 'location', 300),
          meetingUrl: optionalString(args, 'meetingUrl', 300),
          description: optionalString(args, 'description', 4000),
          visibility: visibility as LumaVisibility | undefined,
          maxCapacity,
        });
        const primary = `Created Luma event:\n\n${formatEventDetail(event)}`;
        return {
          status: 200,
          fields: { event, output: primary },
          primary,
          ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
        };
      }
      if (op === 'update') {
        const ref = requiredString(args, 'event', 300);
        const visibility = optionalString(args, 'visibility', 24)?.trim().toLowerCase();
        if (visibility && visibility !== 'public' && visibility !== 'members-only' && visibility !== 'private') {
          throw new HttpError(400, 'visibility must be public, members-only, or private');
        }
        const capacityRaw = args.capacity;
        const maxCapacity =
          capacityRaw === undefined
            ? undefined
            : typeof capacityRaw === 'number' && Number.isInteger(capacityRaw) && capacityRaw >= 1
              ? capacityRaw
              : (() => {
                  throw new HttpError(400, 'capacity must be a positive integer');
                })();
        const event = await deps.luma.updateEvent(ref, {
          name: optionalString(args, 'name', 200),
          startAt: optionalString(args, 'start', 64),
          endAt: optionalString(args, 'end', 64),
          timezone: optionalString(args, 'timezone', 64),
          location: optionalString(args, 'location', 300),
          meetingUrl: optionalString(args, 'meetingUrl', 300),
          description: optionalString(args, 'description', 4000),
          visibility: visibility as LumaVisibility | undefined,
          maxCapacity,
        });
        const primary = `Updated Luma event:\n\n${formatEventDetail(event)}`;
        return {
          status: 200,
          fields: { event, output: primary },
          primary,
          ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
        };
      }
      if (op === 'guests') {
        const ref = requiredString(args, 'event', 300);
        const status = optionalString(args, 'status', 32)?.trim().toLowerCase();
        if (
          status &&
          !['approved', 'pending_approval', 'waitlist', 'invited', 'declined', 'session'].includes(status)
        ) {
          throw new HttpError(400, 'invalid guest status filter');
        }
        const limitRaw = args.limit;
        const limit =
          limitRaw === undefined
            ? 25
            : typeof limitRaw === 'number' && Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 50
              ? limitRaw
              : (() => {
                  throw new HttpError(400, 'limit must be an integer between 1 and 50');
                })();
        const cursor = optionalString(args, 'cursor', 200)?.trim() || undefined;
        const result = await deps.luma.listGuests(ref, { status: status as LumaGuestListStatus | undefined, limit, cursor });
        const footer = result.hasMore && result.nextCursor ? `\n\n_More guests available — pass \`cursor: ${result.nextCursor}\`._` : '';
        const primary = `${formatGuestList(result.entries, result.eventId)}${footer}`;
        return {
          status: 200,
          fields: {
            eventId: result.eventId,
            guests: result.entries,
            hasMore: result.hasMore,
            ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
            output: primary,
          },
          primary,
          ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
        };
      }
      if (op === 'invite') {
        const ref = requiredString(args, 'event', 300);
        const guests = parseEmailList(requiredString(args, 'emails', 1000));
        const message = optionalString(args, 'message', 200);
        const result = await deps.luma.inviteGuests(ref, guests, { message });
        const primary = `Sent ${result.invited} Luma invite(s) for \`${result.eventId}\`${result.skipped.length ? ` (${result.skipped.length} skipped)` : ''}.`;
        return {
          status: 200,
          fields: { ...result, output: primary },
          primary,
          ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
        };
      }
      if (op === 'add-guest') {
        const ref = requiredString(args, 'event', 300);
        const email = parseEmailList(requiredString(args, 'email', 254))[0]!.email;
        const name = optionalString(args, 'name', 120);
        const status = optionalString(args, 'status', 32)?.trim().toLowerCase();
        if (status && status !== 'approved' && status !== 'pending_approval' && status !== 'waitlist') {
          throw new HttpError(400, 'status must be approved, pending_approval, or waitlist');
        }
        const result = await deps.luma.addGuests(ref, [{ email, name }], {
          approvalStatus: status as 'approved' | 'pending_approval' | 'waitlist' | undefined,
        });
        const primary = `Added ${email.replace(/@/g, '@\u200b')} to \`${result.eventId}\`${result.skipped.length ? ` (${result.skipped.length} skipped)` : ''}.`;
        return {
          status: 200,
          fields: { ...result, output: primary },
          primary,
          ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
        };
      }
      if (op === 'guest-status') {
        const ref = requiredString(args, 'event', 300);
        const guest = requiredString(args, 'guest', 254);
        const status = requiredString(args, 'status', 32).trim().toLowerCase();
        if (status !== 'approved' && status !== 'declined' && status !== 'pending_approval' && status !== 'waitlist') {
          throw new HttpError(400, 'status must be approved, declined, pending_approval, or waitlist');
        }
        const message = optionalString(args, 'message', 500);
        const result = await deps.luma.updateGuestStatus(ref, guest, status as LumaGuestStatus, { message });
        const primary = `Updated guest \`${result.guest.replace(/@/g, '@\u200b')}\` on \`${result.eventId}\` → **${result.status}**.`;
        return {
          status: 200,
          fields: { ...result, output: primary },
          primary,
          ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
        };
      }
      throw new HttpError(400, `unknown event op: ${op}`);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error instanceof LumaResolveError) throw new HttpError(400, error.message);
      if (error instanceof LumaApiError) throw new HttpError(error.status >= 400 && error.status < 500 ? error.status : 502, error.message);
      return toolFailed(cmd, error);
    }
  }

  if (cmd === 'ensemble') {
    if (!deps.ensemble) throw new HttpError(503, 'ensemble is not configured');
    const op = requiredString(args, 'op', 32).trim().toLowerCase();
    if (op === 'start') {
      const topic = optionalString(args, 'topic', 300);
      const roomId = optionalString(args, 'room', 64);
      const createdBy = optionalString(args, 'actor', 64) ?? 'hook';
      const room = deps.ensemble.create({
        channelId: channel ?? 'hook',
        topic,
        createdBy,
        ...(roomId ? { roomId } : {}),
      });
      const primary = formatEnsembleRoom(room);
      return {
        status: 200,
        fields: { room, output: primary },
        primary,
        ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
      };
    }
    if (op === 'list') {
      const rooms = deps.ensemble.list(false);
      const primary = formatEnsembleRoomList(rooms);
      return { status: 200, fields: { rooms, output: primary }, primary };
    }
    const roomId = requiredString(args, 'room', 64).trim();
    if (op === 'status') {
      const room = deps.ensemble.get(roomId);
      if (!room) throw new HttpError(404, `ensemble room "${roomId}" not found`);
      const primary = formatEnsembleRoom(room);
      return { status: 200, fields: { room, output: primary }, primary };
    }
    if (op === 'stop') {
      const room = deps.ensemble.close(roomId);
      if (!room) throw new HttpError(404, `ensemble room "${roomId}" not found`);
      const primary = `Closed ensemble room \`${room.id}\`.`;
      return {
        status: 200,
        fields: { room, output: primary },
        primary,
        ...(channel ? { echo: (channelId: string) => echoText(deps, channelId, primary) } : {}),
      };
    }
    if (op === 'pad-read') {
      try {
        const snap = await deps.ensemble.readPad(roomId);
        return { status: 200, fields: { snapshot: snap, output: snap.text }, primary: snap.text };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    if (op === 'pad-append') {
      const text = requiredString(args, 'text', 4000);
      const actor = optionalString(args, 'actor', 64) ?? 'hook';
      try {
        const snap = await deps.ensemble.appendPad(roomId, text, actor);
        const primary = `Appended to pad ${snap.docId} (rev ${snap.revision}).`;
        return { status: 200, fields: { snapshot: snap, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    if (op === 'tunnel') {
      const rawPort = args.port;
      const port = typeof rawPort === 'number' ? rawPort : Number(rawPort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new HttpError(400, 'port must be an integer between 1 and 65535');
      }
      try {
        const { room, tunnel } = await deps.ensemble.openTunnel(roomId, port);
        const primary = `Opened bore tunnel for \`${room.id}\`: ${tunnel.url}`;
        return { status: 200, fields: { room, tunnel, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    if (op === 'terminal') {
      try {
        const { room, session } = await deps.ensemble.openTerminal(roomId);
        const primary = `Started sshx terminal for \`${room.id}\`: ${session.url}`;
        return { status: 200, fields: { room, session, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    if (op === 'workspace') {
      try {
        const { room, workspace } = await deps.ensemble.provisionWorkspace(roomId);
        const primary = `Provisioned ${workspace.backend} workspace for \`${room.id}\`: ${workspace.id}`;
        return { status: 200, fields: { room, workspace, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    if (op === 'surface') {
      if (!deps.publishEnsembleSurface) throw new HttpError(503, 'activity publishing is not configured');
      const title = optionalString(args, 'title', 120);
      try {
        const result = await deps.ensemble.publishSurface(
          roomId,
          (dir, r) => deps.publishEnsembleSurface!(dir, r.id, channel),
          { title },
        );
        const primary = `Published Percival + JAX.js surface for \`${result.room.id}\`: ${result.url}`;
        return { status: 200, fields: { ...result, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    throw new HttpError(400, `unknown ensemble op "${op}"`);
  }

  throw new HttpError(400, 'unknown command');
}

function accepts(req: IncomingMessage, type: string): boolean {
  const header = req.headers.accept;
  return typeof header === 'string' && header.split(',').some((part) => part.trim().split(';', 1)[0] === type);
}

function hookBody(value: unknown): { cmd: string; args: Record<string, unknown>; channel?: string } {
  const body = record(value);
  if (!body || typeof body.cmd !== 'string' || !body.cmd.trim()) throw new HttpError(400, 'invalid body');
  const args = body.args === undefined ? {} : record(body.args);
  if (!args) throw new HttpError(400, 'args must be an object');
  if (body.channel !== undefined && (typeof body.channel !== 'string' || !/^\d{17,20}$/.test(body.channel))) {
    throw new HttpError(400, 'invalid channel');
  }
  return { cmd: body.cmd.trim(), args, ...(typeof body.channel === 'string' ? { channel: body.channel } : {}) };
}

export async function handleHookRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: HookDeps | undefined,
  askDeps: HttpAskDeps,
  busy: Set<string>,
): Promise<void> {
  if (!deps?.token) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  if (!authorized(req, deps.token)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }

  const { cmd, args, channel } = hookBody(await readJson(req, MAX_BODY));
  if (
    ![
      'ask',
      'research',
      'explain',
      'check',
      'confirm',
      'analyse',
      'rubric',
      'rubrics',
      'issue',
      'comment',
      'linear',
      'build',
      'invest',
      'flip',
      'event',
      'recurse',
      'ensemble',
      'image',
      'video',
    ].includes(cmd)
  ) {
    throw new HttpError(400, 'unknown command');
  }
  const exclusive =
    cmd === 'research' || cmd === 'recurse' || cmd === 'confirm' || cmd === 'rubric' || cmd === 'image' || cmd === 'video';
  const key = `hook:${cmd}`;
  if (exclusive && busy.has(key)) {
    sendJson(res, 409, { error: 'busy' });
    return;
  }
  if (exclusive) busy.add(key);
  try {
    let outcome: HookOutcome;
    try {
      outcome = await runCommand(cmd, args, channel, deps, askDeps, busy);
    } catch (error) {
      if (error instanceof HookError) {
        sendJson(res, error.status, error.body);
        return;
      }
      throw error;
    }
    let echo: 'sent' | 'failed' | undefined;
    if (channel && cmd !== 'build' && outcome.echo) {
      try {
        await outcome.echo(channel);
        echo = 'sent';
      } catch (error) {
        logFailure('http /hook echo failed:', error);
        echo = 'failed';
      }
    }
    if (outcome.media && accepts(req, 'application/octet-stream')) {
      res.writeHead(outcome.status, {
        'content-type': outcome.media.mime,
        'content-disposition': `attachment; filename="${outcome.media.filename}"`,
        ...(echo ? { 'x-disco-echo': echo } : {}),
      });
      res.end(outcome.media.bytes);
      return;
    }
    if (accepts(req, 'text/plain')) {
      res.writeHead(outcome.status, {
        'content-type': 'text/plain; charset=utf-8',
        ...(echo ? { 'x-disco-echo': echo } : {}),
      });
      res.end(outcome.primary);
      return;
    }
    sendJson(res, outcome.status, {
      ok: true,
      cmd,
      ...outcome.fields,
      ...(cmd === 'linear' ? { primary: outcome.primary } : {}),
      ...(echo ? { echo } : {}),
    });
  } finally {
    if (exclusive) busy.delete(key);
  }
}
