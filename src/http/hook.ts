import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Envelope } from '../envelope.js';
import {
  formatEnsembleRoom,
  formatEnsembleRoomList,
  type EnsembleManager,
} from '../ensemble/rooms.js';
import type { MemoryService, SearchMode } from '../memory/index.js';
import type { FleetConfig } from '../fleet/config.js';
import type { ThreadSheafService } from '../sheaf/index.js';
import type { UpdateLoopService } from '../updates/index.js';
import type { ImageInput, ImageResult, ImageStyle } from '../tools/image.js';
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
import {
  runEventsCommand,
  type EventsCommandInput,
  type EventsCommandResult,
} from '../tools/events.js';
import type { ResearchOptions } from '../tools/research.js';
import type { VideoInput, VideoOptionsResult } from '../tools/video.js';
import { HOOK_REQUESTER, type OptionScope, type OptionSet, type TasteService } from '../taste/index.js';
import type { OptionMedium } from '../taste/options.js';
import type { GitHubBuilds } from '../tools/build.js';
import { WalletError } from '../tools/wallet/policy.js';
import { formatUsdc } from '../tools/wallet/payments.js';
import type { InvestRecord, PaymentRecord } from '../tools/wallet/store.js';
import type { InvestRequest } from '../tools/wallet/autoinvest/index.js';
import { HostError, type HostRecord } from '../host/service.js';
import { isRecurseSource, type RecurseService, type RecurseThread } from '../tools/recurse.js';
import type { ImproveMode, ImproveService, ImproveThread } from '../tools/improve.js';
import type { BackgroundRsiService } from '../tools/background-rsi.js';
import { formatRubric, type RubricDef, type RubricResult } from '../tools/rubrics.js';
import { researchFileName } from '../discord/research-file.js';
import { investigateFileName } from '../tools/investigate.js';
import {
  formatGuildEmojiTable,
  formatReactionsTable,
  type GuildEmojiInfo,
  type ReactionInfo,
} from '../discord/emote.js';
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
type HookVideo = (input: VideoInput) => Promise<VideoOptionsResult>;
type HookOption = { label: string; prompt: string; bytes: Buffer; contentType: string };
type HookResearch = (subject: string, options?: ResearchOptions) => Promise<ParsedTextResult>;
type HookRubric = (name: string, target: string) => Promise<RubricResult | null>;
type HookFile = { attachment: Buffer; name: string };

export interface HookEmote {
  listGuildEmojis(guildId: string): Promise<GuildEmojiInfo[]>;
  createGuildEmoji(guildId: string, opts: { name: string; image: Buffer | string; reason?: string }): Promise<GuildEmojiInfo>;
  renameGuildEmoji(guildId: string, emojiRef: string, newName: string, reason?: string): Promise<GuildEmojiInfo>;
  deleteGuildEmoji(guildId: string, emojiRef: string, reason?: string): Promise<GuildEmojiInfo>;
  getMessageReactions(channelId: string, messageId?: string, includeUsers?: boolean): Promise<ReactionInfo[]>;
  reactToMessage(channelId: string, messageId: string | undefined, emojiInput: string): Promise<{ emoji: string; messageId: string }>;
  unreactFromMessage(channelId: string, messageId: string | undefined, emojiInput: string, userId?: string): Promise<{ emoji: string; messageId: string }>;
}

export interface HookDeps {
  token?: string;
  research: HookResearch | null;
  investigate?: HookResearch | null;
  analyze: AnalyzeRunners | null;
  analyse?: ((input: AnalyseInput) => Promise<PublishedNotebook>) | null;
  linear: HookLinear | null;
  linearOps?: LinearOps | null;
  builds: HookBuilds | null;
  requestPayment?: ((channelId: string, url: string) => Promise<PaymentRecord>) | null;
  requestInvest?: ((channelId: string, request: InvestRequest) => Promise<InvestRecord>) | null;
  requestHost?: ((channelId: string, command: string, keys: string[]) => Promise<HostRecord>) | null;
  hostStatus?: ((id: string) => HostRecord | undefined) | null;
  recurse: HookRecurse | null;
  openRecurseThread: HookRecurseThread | null;
  improve?: Pick<ImproveService, 'run' | 'preflight'> | null;
  rsi?: Pick<BackgroundRsiService, 'status'> | null;
  openImproveThread?:
    | ((channelId: string, name: string, header: string, spec: string, mlir: string) => Promise<ImproveThread>)
    | null;
  image: HookImage | null;
  video: HookVideo | null;
  taste?: TasteService | null;
  optionScope?: ((channelId: string) => Promise<OptionScope>) | null;
  postOptions?: ((channelId: string, set: OptionSet, options: HookOption[]) => Promise<void>) | null;
  canNotify: ((channelId: string) => Promise<boolean>) | null;
  rubric: HookRubric | null;
  listRubrics: (() => Promise<RubricDef[]>) | null;
  ensemble?: EnsembleManager | null;
  memory?: MemoryService | null;
  sheaf?: ThreadSheafService | null;
  updates?: UpdateLoopService | null;
  publishEnsembleSurface?: ((dir: string, roomId: string, channelId?: string) => Promise<{ id: string; url: string }>) | null;
  luma?: LumaClient | null;
  events?: ((input: EventsCommandInput) => Promise<EventsCommandResult>) | null;
  emote?: HookEmote | null;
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

function parseImageStyle(value: string | undefined): ImageStyle | undefined {
  if (value === undefined) return undefined;
  if (value === 'real') return 'photoreal';
  if (value === 'photoreal' || value === 'anime') return value;
  throw new HttpError(400, 'invalid style');
}

function mediaFilename(cmd: 'video', extension: string): string {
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

function reserveOptions(cmd: OptionMedium, deps: HookDeps): TasteService {
  if (!deps.taste) toolUnavailable(cmd);
  if (!deps.taste.reserve(HOOK_REQUESTER, deps.taste.count(cmd))) {
    throw new HttpError(429, 'daily render limit reached');
  }
  return deps.taste;
}

/** Option 1 also fills the top-level fields, which older clients read. */
async function optionsOutcome(
  deps: HookDeps,
  taste: TasteService,
  medium: 'image' | 'video',
  request: string,
  result: { style: string; model: string },
  options: HookOption[],
  fields: Record<string, unknown>,
  channel: string | undefined,
): Promise<HookOutcome> {
  const hidden: OptionScope = { guildId: null, persist: false };
  const scope = channel
    ? ((await deps.optionScope?.(channel).catch(() => hidden)) ?? hidden)
    : { guildId: null, persist: true };
  const set = taste.open({
    medium,
    request,
    requesterId: HOOK_REQUESTER,
    ...scope,
    model: result.model,
    style: result.style,
    options: options.map(({ label, prompt }) => ({ label, prompt })),
  });
  return {
    status: 200,
    fields: {
      ...fields,
      prompt: options[0]!.prompt,
      set: set.id,
      options: options.map((option, index) => ({
        option: index + 1,
        label: option.label,
        prompt: option.prompt,
        mime: option.contentType,
        base64: option.bytes.toString('base64'),
      })),
    },
    primary: [
      `set ${set.id}`,
      ...options.map((option, index) => `${index + 1}. ${option.label}\n${option.prompt}`),
    ].join('\n'),
    echo: (channelId) => {
      if (!deps.postOptions) throw new Error('Discord notification unavailable');
      return deps.postOptions(channelId, set, options);
    },
  };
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

  if (cmd === 'research' || cmd === 'investigate') {
    const runner = cmd === 'investigate' ? deps.investigate : deps.research;
    const subject = requiredString(args, 'subject', 500);
    const rawDepth = args.depth;
    if (rawDepth !== undefined && rawDepth !== 'quick' && rawDepth !== 'deep') {
      throw new HttpError(400, 'depth must be quick or deep');
    }
    const depth = rawDepth === 'quick' ? 'quick' : 'deep';
    const issue = args.issue === undefined ? undefined : issueId(args, 'issue');
    if (!runner || (issue && !deps.linear && !deps.linearOps)) toolUnavailable(cmd);
    let report: ParsedTextResult;
    try {
      report = await runner(subject, { depth });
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
        logFailure(`http /hook ${cmd} Linear comment failed:`, error);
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
              echoFile(deps, channelId, `**${cmd === 'investigate' ? 'Investigation' : 'Research'} (hook):** ${subject.slice(0, 150)}`, {
                attachment: Buffer.from(report.text, 'utf8'),
                name: cmd === 'investigate' ? investigateFileName(subject) : researchFileName(subject),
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
    const op = args.op === undefined ? 'create' : requiredString(args, 'op', 32);
    if (op === 'create') {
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
    if (op === 'comment') {
      const issue = issueId(args, 'issue');
      const text = requiredString(args, 'text', 4000);
      if (!deps.linear && !deps.linearOps) toolUnavailable(cmd);
      let comment: { url: string };
      try {
        comment = deps.linearOps
          ? await deps.linearOps.comment({ name: 'hook' }, issue, text)
          : await deps.linear!.comment(issue, text);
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

  if (cmd === 'linear' || cmd === 'issue') {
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
    if (!isRecurseSource(source)) {
      throw new HttpError(400, 'source must be antigravity, prime-intellect, or agora');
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
        { feature, source, repo, username: 'hook', channelId, envelope },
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

  if (cmd === 'improve') {
    const rawOp = optionalString(args, 'op', 32)?.trim();
    if (rawOp !== undefined) {
      if (rawOp !== 'status' && rawOp !== 'loss') {
        throw new HttpError(400, 'op must be status or loss');
      }
      const repo = optionalString(args, 'repo', 200)?.trim() || undefined;
      if (!deps.rsi) toolUnavailable(cmd);
      const status = deps.rsi.status(repo);
      if (rawOp === 'status') {
        return {
          status: 200,
          fields: status,
          primary: JSON.stringify(status),
        };
      }
      const fields = {
        repo: repo ?? status.lastSnapshot?.repo,
        loss: status.lastSnapshot?.loss ?? null,
        abstraction: status.abstraction,
      };
      return {
        status: 200,
        fields,
        primary: JSON.stringify(fields),
      };
    }
    const goal = optionalString(args, 'goal', 2000)?.trim() || undefined;
    const rawMode = optionalString(args, 'mode', 32)?.trim() || 'introspect';
    if (rawMode !== 'introspect' && rawMode !== 'apply') {
      throw new HttpError(400, 'mode must be introspect or apply');
    }
    const mode: ImproveMode = rawMode;
    const repo = optionalString(args, 'repo', 200)?.trim() || undefined;
    const pathPrefix = optionalString(args, 'path', 200)?.trim() || undefined;
    const dialect = optionalString(args, 'dialect', 32)?.trim() || undefined;
    if (!deps.improve) toolUnavailable(cmd);

    const preflight = deps.improve.preflight(repo, mode);
    if (preflight?.status === 'busy') throw new HttpError(409, 'busy');
    if (preflight?.status === 'unconfigured') toolUnavailable(cmd);
    if (preflight?.status === 'disallowed') {
      throw new HookError(400, { error: 'repository not allowed', allowed: preflight.allowed });
    }

    const bot = askDeps.fleet.bots[0]!.name;
    const channelId = channel ?? askDeps.fleet.integrations?.github?.eventsChannelId ?? '';
    if (mode === 'apply') {
      if (!channelId || !/^\d{17,20}$/.test(channelId)) {
        throw new HttpError(400, 'channel is required for improve apply');
      }
      let reachable = false;
      try {
        reachable = deps.canNotify ? await deps.canNotify(channelId) : false;
      } catch {}
      if (!reachable) throw new HookError(400, { error: 'channel not reachable' });
      if (!deps.openImproveThread) toolUnavailable(cmd);
    }

    const envelope: Envelope = {
      id: `hook:improve:${randomUUID()}`,
      bot,
      guildId: null,
      channelId: channelId || 'hook',
      parentChannelId: channelId || 'hook',
      threadId: null,
      userId: 'hook',
      userName: 'hook',
      text: goal ?? 'introspect',
      attachments: [],
      hops: 0,
    };

    let result;
    try {
      result = await deps.improve.run(
        {
          ...(goal ? { goal } : {}),
          ...(repo ? { repo } : {}),
          mode,
          ...(pathPrefix ? { pathPrefix } : {}),
          ...(dialect ? { dialect } : {}),
          username: 'hook',
          channelId: channelId || 'hook',
          envelope,
        },
        mode === 'apply'
          ? (name, header, spec, mlir) => deps.openImproveThread!(channelId, name, header, spec, mlir)
          : undefined,
      );
    } catch (error) {
      return toolFailed(cmd, error);
    }

    if (result.status === 'ok') {
      return {
        status: 200,
        fields: {
          mode: result.mode,
          repo: result.repo,
          dahRoot: result.dahRoot,
          stats: result.stats,
          cycles: result.cycles,
          taintFindings: result.taintFindings,
          report: result.report,
          mlir: result.mlir,
        },
        primary: result.report,
      };
    }
    if (result.status === 'started') {
      return {
        status: 202,
        fields: { status: 'started', channel: channelId },
        primary: `started ${channelId}`,
      };
    }
    if (result.status === 'busy') throw new HttpError(409, 'busy');
    if (result.status === 'unconfigured') toolUnavailable(cmd);
    if (result.status === 'disallowed') {
      throw new HookError(400, { error: 'repository not allowed', allowed: result.allowed });
    }
    throw new HttpError(400, result.status === 'invalid' ? result.error : 'invalid improve request');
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
    const style = parseImageStyle(optionalString(args, 'style', 32));
    if (!deps.image) toolUnavailable(cmd);
    const taste = reserveOptions(cmd, deps);
    let result: ImageResult;
    try {
      const input: ImageInput = { text: prompt, ...(style ? { style } : {}) };
      result = await deps.image(input);
    } catch (error) {
      return toolFailed(cmd, error);
    }
    return optionsOutcome(deps, taste, cmd, prompt, result, result.options, { style: result.style }, channel);
  }

  if (cmd === 'video') {
    const prompt = requiredString(args, 'prompt', 8000);
    const style = parseStyle(optionalString(args, 'style', 32), 'style');
    if (!deps.video) toolUnavailable(cmd);
    const taste = reserveOptions(cmd, deps);
    let result: VideoOptionsResult;
    try {
      const input: VideoInput = { text: prompt, ...(style ? { style } : {}) };
      result = await deps.video(input);
    } catch (error) {
      return toolFailed(cmd, error);
    }
    const options = result.options.map((option) => ({ ...option, contentType: 'video/mp4' }));
    const first = options[0]!;
    return {
      ...(await optionsOutcome(deps, taste, cmd, prompt, result, options, {
        model: result.model,
        duration: result.duration,
        mime: first.contentType,
        base64: first.bytes.toString('base64'),
      }, channel)),
      media: { bytes: first.bytes, mime: first.contentType, filename: mediaFilename('video', 'mp4') },
    };
  }

  if (cmd === 'choose') {
    const id = requiredString(args, 'set', 32).trim();
    const option = requiredString(args, 'option', 8).trim().toLowerCase();
    if (!/^([1-4]|none)$/.test(option)) throw new HttpError(400, 'option must be 1-4 or none');
    if (!deps.taste) toolUnavailable(cmd);
    const position = option === 'none' ? null : Number(option);
    const picked = deps.taste.pick(id, HOOK_REQUESTER, position);
    if (picked.status !== 'ok') {
      const [status, message] = {
        missing: [404, 'unknown option set'],
        forbidden: [403, 'this set was not made through the hook'],
        picked: [409, 'already picked from this set'],
        'bad-option': [400, 'this set has no such option'],
      }[picked.status] as [number, string];
      throw new HttpError(status, message);
    }
    const chosen = picked.set.options.find((entry) => entry.position === position);
    return {
      status: 200,
      fields: { set: id, option: position, ...(chosen ? { prompt: chosen.prompt } : {}) },
      primary: chosen ? chosen.prompt : 'picked none',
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

  if (cmd === 'wallet') {
    const op = requiredString(args, 'op', 32).trim().toLowerCase();
    if (op === 'invest' || op === 'autoinvest') {
      if (!deps.requestInvest) throw new HttpError(503, 'wallet is not configured');
      const ticker = requiredString(args, 'ticker', 12).trim();
      const budgetUsd = Number(args.budget_usd);
      const maxHops = args.max_hops === undefined ? undefined : Number(args.max_hops);
      if (!(budgetUsd > 0)) throw new HttpError(400, 'wallet invest requires budget_usd above zero');
      if (maxHops !== undefined && !Number.isInteger(maxHops)) throw new HttpError(400, 'max_hops must be an integer');
      if (!channel) throw new HttpError(400, 'wallet invest requires a channel, where someone must approve it');
      let run: InvestRecord;
      try {
        run = await deps.requestInvest(channel, { ticker, budgetUsd, maxHops });
      } catch (error) {
        if (error instanceof WalletError) throw new HttpError(400, error.message);
        throw error;
      }
      const primary = `Waiting for approval in Discord: ${formatUsdc(run.terms.amount)} into ${run.terms.ticker}.`;
      return { status: 202, fields: { run: { id: run.id, status: run.status, terms: run.terms }, output: primary }, primary };
    }
    if (op !== 'pay') throw new HttpError(400, `unsupported wallet op "${op}" (allowed: pay, invest)`);
    if (!deps.requestPayment) throw new HttpError(503, 'wallet is not configured');
    const url = requiredString(args, 'url', 1000).trim();
    if (!channel) throw new HttpError(400, 'wallet pay requires a channel, where someone must approve it');
    let payment: PaymentRecord;
    try {
      payment = await deps.requestPayment(channel, url);
    } catch (error) {
      if (error instanceof WalletError) throw new HttpError(400, error.message);
      throw error;
    }
    const primary = `Waiting for approval in Discord: ${formatUsdc(payment.terms.amount)} to ${new URL(payment.terms.url).hostname}.`;
    return {
      status: 202,
      fields: { payment: { id: payment.id, status: payment.status, terms: payment.terms }, output: primary },
      primary,
    };
  }

  if (cmd === 'host') {
    const op = requiredString(args, 'op', 32).trim().toLowerCase();
    if (op === 'run') {
      if (!deps.requestHost) throw new HttpError(503, 'host commands are not configured');
      const command = requiredString(args, 'command', 1500).trim();
      let keys: string[] = [];
      if (args.keys !== undefined) {
        if (typeof args.keys === 'string') {
          keys = args.keys.split(',').map((key) => key.trim()).filter(Boolean);
        } else if (Array.isArray(args.keys) && args.keys.every((key) => typeof key === 'string')) {
          keys = args.keys.map((key) => key.trim()).filter(Boolean);
        } else {
          throw new HttpError(400, 'keys must be an array of strings or a comma-separated string');
        }
      }
      if (!channel) throw new HttpError(400, 'host run requires a channel, where someone must approve it');
      let request: HostRecord;
      try {
        request = await deps.requestHost(channel, command, keys);
      } catch (error) {
        if (error instanceof HostError) throw new HttpError(400, error.message);
        throw error;
      }
      const primary = `Waiting for approval in Discord: ${request.id}`;
      return {
        status: 202,
        fields: {
          request: { id: request.id, status: request.status, expiresAt: request.expiresAt },
          output: primary,
        },
        primary,
      };
    }
    if (op === 'status') {
      if (!deps.hostStatus) throw new HttpError(503, 'host commands are not configured');
      const id = requiredString(args, 'id', 100).trim();
      const request = deps.hostStatus(id);
      if (!request) throw new HookError(404, { error: 'host request not found' });
      const exitState = request.result
        ? request.result.error
          ? `error: ${request.result.error}`
          : request.result.timedOut
            ? 'timed out'
            : request.result.signal
              ? `signal ${request.result.signal}`
              : `exit code ${request.result.code}`
        : undefined;
      const primary = request.result
        ? `Host command ${request.id}: ${request.status} (${exitState}).\n${request.result.output}`
        : `Host command ${request.id}: ${request.status}.`;
      return {
        status: 200,
        fields: {
          request: {
            id: request.id,
            command: request.command,
            keys: request.keys,
            requestedBy: request.requestedBy,
            status: request.status,
            createdAt: request.createdAt,
            expiresAt: request.expiresAt,
            ...(request.approvedBy ? { approvedBy: request.approvedBy } : {}),
            ...(request.result ? { result: request.result } : {}),
          },
        },
        primary,
      };
    }
    throw new HttpError(400, `unsupported host op "${op}" (allowed: run, status)`);
  }

  if (cmd === 'events') {
    if (!deps.luma && !deps.events) throw new HttpError(503, 'luma is not configured');
    const context = optionalString(args, 'context', 4000)?.trim() || undefined;
    const people = optionalString(args, 'people', 2000)?.trim() || undefined;
    const location = optionalString(args, 'location', 500)?.trim() || undefined;
    const time = optionalString(args, 'time', 200)?.trim() || undefined;
    const allowAutoRetrieve =
      args.allowAutoRetrieve === undefined
        ? true
        : typeof args.allowAutoRetrieve === 'boolean'
          ? args.allowAutoRetrieve
          : (() => {
              throw new HttpError(400, 'allowAutoRetrieve must be a boolean');
            })();
    const scrape =
      args.scrape === undefined
        ? true
        : typeof args.scrape === 'boolean'
          ? args.scrape
          : (() => {
              throw new HttpError(400, 'scrape must be a boolean');
            })();
    const memorySnippets: string[] = [];
    if (allowAutoRetrieve && deps.memory && channel) {
      try {
        const hits = deps.memory.search([`channel:${channel}`], {
          query: context ?? 'event meetup salon dinner',
          mode: 'hybrid',
          limit: 5,
          includeRelated: true,
        });
        for (const hit of hits) {
          if (hit.text.trim()) memorySnippets.push(hit.text.trim().slice(0, 300));
        }
      } catch {
        // Best-effort auto-retrieve.
      }
    }
    try {
      const input: EventsCommandInput = {
        ...(context ? { context } : {}),
        ...(people ? { people } : {}),
        ...(location ? { location } : {}),
        ...(time ? { time } : {}),
        allowAutoRetrieve,
        scrape,
        allowWrites: true,
        ...(memorySnippets.length > 0 ? { memorySnippets } : {}),
      };
      const result = deps.events
        ? await deps.events(input)
        : await runEventsCommand(input, { luma: deps.luma! });
      return {
        status: 200,
        fields: {
          action: result.action,
          plan: result.plan,
          people: result.people,
          ...(result.event ? { event: result.event } : {}),
          ...(result.events ? { events: result.events } : {}),
          ...(result.guests ? { guests: result.guests } : {}),
          ...(result.invited !== undefined ? { invited: result.invited } : {}),
          ...(result.skipped ? { skipped: result.skipped } : {}),
          output: result.output,
        },
        primary: result.output,
        ...(channel && !result.ephemeral ? { echo: (channelId: string) => echoText(deps, channelId, result.output) } : {}),
      };
    } catch (error) {
      if (error instanceof LumaResolveError) throw new HttpError(400, error.message);
      if (error instanceof LumaApiError) {
        throw new HttpError(error.status >= 400 && error.status < 500 ? error.status : 502, error.message);
      }
      throw error;
    }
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

  if (cmd === 'memory') {
    if (!deps.memory) throw new HttpError(503, 'memory is not configured');
    const op = typeof args.op === 'string' && args.op.trim() ? args.op.trim().toLowerCase() : 'stats';
    const namespace = typeof args.namespace === 'string' && args.namespace.trim() ? args.namespace.trim() : undefined;
    try {
      if (op === 'add') {
        if (!namespace) throw new HttpError(400, 'memory add requires namespace');
        const content = typeof args.content === 'string' ? args.content.trim() : '';
        if (!content) throw new HttpError(400, 'memory add requires content');
        const dreaming =
          args.dreaming === 'instant' || args.dreaming === 'dynamic' ? args.dreaming : undefined;
        const result = await deps.memory.add(namespace, {
          content,
          ...(typeof args.id === 'string' && args.id.trim() ? { id: args.id.trim() } : {}),
          ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
          ...(dreaming ? { dreaming } : {}),
        });
        const primary = `Added document \`${result.docId}\` to \`${result.namespace}\` (root \`${result.root.slice(0, 12)}\`, extracted ${result.extractedCount}).`;
        return { status: 200, fields: { ...result, output: primary }, primary };
      }
      if (op === 'search') {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) throw new HttpError(400, 'memory search requires query');
        const namespaces = Array.isArray(args.namespaces)
          ? args.namespaces.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          : namespace
            ? [namespace]
            : deps.memory.listNamespaces();
        const mode: SearchMode =
          args.mode === 'memories' || args.mode === 'chunks' || args.mode === 'hybrid' ? args.mode : 'hybrid';
        const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 10;
        const results = deps.memory.search(namespaces, {
          query,
          mode,
          limit,
          includeRelated: Boolean(args.includeRelated),
        });
        const primary = results.length
          ? results.map((r) => `- [${r.kind}] (${r.vid.slice(0, 10)}) ${r.text}`).join('\n')
          : 'No matching memories.';
        return { status: 200, fields: { results, output: primary }, primary };
      }
      if (op === 'profile') {
        if (!namespace) throw new HttpError(400, 'memory profile requires namespace');
        const prof = deps.memory.profile(namespace);
        const lines = [
          `**Profile** \`${prof.namespace}\` (root \`${prof.root.slice(0, 12)}\`)`,
          ...(prof.static.length ? ['**Static:**', ...prof.static.map((m) => `- ${m.memory}`)] : []),
          ...(prof.dynamic.length ? ['**Dynamic:**', ...prof.dynamic.map((m) => `- ${m.memory}`)] : []),
        ];
        const primary = lines.join('\n');
        return { status: 200, fields: { profile: prof, output: primary }, primary };
      }
      if (op === 'forget') {
        if (!namespace) throw new HttpError(400, 'memory forget requires namespace');
        if (Array.isArray(args.ids) && args.ids.length > 0) {
          const ids = args.ids.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
          const res = deps.memory.forget(namespace, ids, typeof args.reason === 'string' ? args.reason : 'hook_forget');
          const primary = `Forgot ${res.count} memory(ies) in \`${res.namespace}\` (root \`${res.root.slice(0, 12)}\`).`;
          return { status: 200, fields: { ...res, output: primary }, primary };
        }
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) throw new HttpError(400, 'memory forget requires ids or query');
        const dryRun = args.dryRun !== false;
        const res = deps.memory.forgetMatching(namespace, query, { dryRun });
        const primary = dryRun
          ? `Dry-run matched ${res.count} memory(ies) in \`${res.namespace}\`.`
          : `Forgot ${res.count} memory(ies) in \`${res.namespace}\` (root \`${res.root.slice(0, 12)}\`).`;
        return { status: 200, fields: { ...res, dryRun, output: primary }, primary };
      }
      if (op === 'merge') {
        const target = typeof args.target === 'string' ? args.target.trim() : '';
        const source = typeof args.source === 'string' ? args.source.trim() : '';
        if (!target || !source) throw new HttpError(400, 'memory merge requires target and source');
        const res = deps.memory.merge(target, source);
        const primary = `Joined \`${source}\` into \`${target}\` (root \`${res.nextRoot.slice(0, 12)}\`).`;
        return {
          status: 200,
          fields: {
            target,
            source,
            previousRoot: res.previousRoot,
            deltaRoot: res.deltaRoot,
            root: res.nextRoot,
            output: primary,
          },
          primary,
        };
      }
      if (op === 'stats' || op === 'root') {
        const stats = deps.memory.stats(namespace);
        const primary = namespace
          ? `Namespace \`${namespace}\`: root \`${(stats.root ?? '').slice(0, 16)}\`, docs=${stats.documents}, memories=${stats.memories}, edges=${stats.edges}, steps=${stats.steps}`
          : `Memory namespaces=${stats.namespaces}, docs=${stats.documents}, memories=${stats.memories}, edges=${stats.edges}, steps=${stats.steps}`;
        return { status: 200, fields: { stats, output: primary }, primary };
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return toolFailed(cmd, error);
    }
    throw new HttpError(400, `unknown memory op "${op}"`);
  }

  if (cmd === 'news') {
    if (!deps.updates) throw new HttpError(503, 'news is not configured');
    const op = (optionalString(args, 'op', 32) ?? 'report').trim().toLowerCase();
    if (op === 'report') {
      const limit = args.limit;
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 25)) {
        throw new HttpError(400, 'limit must be an integer between 1 and 25');
      }
      const report = await deps.updates.news(limit === undefined ? {} : { limit });
      return {
        status: 200,
        fields: { items: report.items, summary: report.summary, root: report.root, output: report.markdown },
        primary: report.markdown,
      };
    }
    if (op === 'poll') {
      const result = await deps.updates.tick(true);
      const primary = `Polled ${result.polled} feed(s), ${result.added} new update(s).`;
      return { status: 200, fields: { ...result, output: primary }, primary };
    }
    if (op === 'status') {
      const status = deps.updates.status();
      const primary = [
        '| Feed | Last read | Failures | Last error |',
        '| --- | --- | --- | --- |',
        ...status.feeds.map(
          (feed) =>
            `| ${feed.id} | ${feed.cursor?.lastOkAt ? new Date(feed.cursor.lastOkAt).toISOString() : 'never'} | ${feed.cursor?.failures ?? 0} | ${(feed.cursor?.lastError ?? '').replace(/[|\r\n]/g, ' ')} |`,
        ),
        '',
        `root=${status.root.slice(0, 12)}`,
      ].join('\n');
      return { status: 200, fields: { ...status, output: primary }, primary };
    }
    throw new HttpError(400, `unknown news op "${op}" (allowed: report, poll, status)`);
  }

  if (cmd === 'threads') {
    if (!deps.sheaf) throw new HttpError(503, 'thread context is not configured');
    const op = requiredString(args, 'op', 32).trim().toLowerCase();
    if (op === 'inspect') {
      const thread = requiredString(args, 'thread', 128).trim();
      const guild = optionalString(args, 'guild', 32);
      const stalk = deps.sheaf.inspect(thread, guild);
      if (!stalk) throw new HttpError(404, `thread "${thread}" not found`);
      const summary = {
        threadKey: stalk.threadKey,
        threadId: stalk.threadId,
        guildId: stalk.guildId,
        parentChannelId: stalk.parentChannelId,
        rootHex: stalk.rootHex,
        atoms: stalk.atoms.length,
        nomenclature: stalk.nomenclature,
        updatedAt: stalk.updatedAt,
      };
      const primary = `Thread ${stalk.threadId}: ${stalk.atoms.length} atoms, ${stalk.nomenclature.length} symbols, root=${stalk.rootHex.slice(0, 12)}`;
      return { status: 200, fields: { thread: summary, output: primary }, primary };
    }
    if (op === 'unlink') {
      const a = requiredString(args, 'a', 128).trim();
      const b = requiredString(args, 'b', 128).trim();
      const guild = optionalString(args, 'guild', 32);
      const ok = deps.sheaf.unlink(a, b, guild);
      if (!ok) {
        throw new HttpError(400, 'cannot unlink threads (provide guild when unlinking unindexed thread IDs)');
      }
      const primary = `Unlinked threads ${a} and ${b}.`;
      return { status: 200, fields: { unlinked: true, output: primary }, primary };
    }
    if (op === 'prune') {
      const pruned = deps.sheaf.prune();
      const primary = `Pruned ${pruned} expired thread entries.`;
      return { status: 200, fields: { pruned, output: primary }, primary };
    }
    throw new HttpError(400, `unknown threads op "${op}" (allowed: inspect, unlink, prune)`);
  }

  if (cmd === 'emote') {
    if (!deps.emote) throw new HttpError(503, 'emote is not configured');
    const op = requiredString(args, 'op', 32).trim().toLowerCase();
    const snowflake = (value: string | undefined, label: string): string => {
      if (!value || !/^\d{17,22}$/.test(value.trim())) {
        throw new HttpError(400, `${label} must be a Discord snowflake ID`);
      }
      return value.trim();
    };
    if (op === 'list') {
      const guildId = snowflake(optionalString(args, 'guild', 32), 'guild');
      try {
        const emojis = await deps.emote.listGuildEmojis(guildId);
        const primary = formatGuildEmojiTable(emojis);
        return { status: 200, fields: { emojis, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    if (op === 'create') {
      const guildId = snowflake(optionalString(args, 'guild', 32), 'guild');
      const name = requiredString(args, 'name', 64);
      const url = requiredString(args, 'url', 2048);
      try {
        const emoji = await deps.emote.createGuildEmoji(guildId, { name, image: url, reason: 'Created via /hook emote' });
        const primary = `Created emoji ${emoji.format} (\`:${emoji.name}:\`, ID \`${emoji.id}\`).`;
        return { status: 200, fields: { emoji, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    if (op === 'rename') {
      const guildId = snowflake(optionalString(args, 'guild', 32), 'guild');
      const emojiRef = requiredString(args, 'emoji', 128);
      const name = requiredString(args, 'name', 64);
      try {
        const emoji = await deps.emote.renameGuildEmoji(guildId, emojiRef, name, 'Renamed via /hook emote');
        const primary = `Renamed emoji to ${emoji.format} (\`:${emoji.name}:\`, ID \`${emoji.id}\`).`;
        return { status: 200, fields: { emoji, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    if (op === 'delete') {
      const guildId = snowflake(optionalString(args, 'guild', 32), 'guild');
      const emojiRef = requiredString(args, 'emoji', 128);
      try {
        const emoji = await deps.emote.deleteGuildEmoji(guildId, emojiRef, 'Deleted via /hook emote');
        const primary = `Deleted emoji \`:${emoji.name}:\` (ID \`${emoji.id}\`).`;
        return { status: 200, fields: { emoji, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    if (op === 'react') {
      const channelId = snowflake(optionalString(args, 'channel', 32) ?? channel, 'channel');
      const emojiInput = requiredString(args, 'emoji', 128);
      const messageId = optionalString(args, 'message', 32);
      try {
        const result = await deps.emote.reactToMessage(channelId, messageId, emojiInput);
        const primary = `Reacted with ${result.emoji} on message \`${result.messageId}\`.`;
        return { status: 200, fields: { ...result, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    if (op === 'unreact') {
      const channelId = snowflake(optionalString(args, 'channel', 32) ?? channel, 'channel');
      const emojiInput = requiredString(args, 'emoji', 128);
      const messageId = optionalString(args, 'message', 32);
      const userId = optionalString(args, 'user', 32);
      try {
        const result = await deps.emote.unreactFromMessage(channelId, messageId, emojiInput, userId);
        const primary = `Removed reaction ${result.emoji} from message \`${result.messageId}\`.`;
        return { status: 200, fields: { ...result, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    if (op === 'reactions') {
      const channelId = snowflake(optionalString(args, 'channel', 32) ?? channel, 'channel');
      const messageId = optionalString(args, 'message', 32);
      try {
        const reactions = await deps.emote.getMessageReactions(channelId, messageId, true);
        const primary = formatReactionsTable(reactions);
        return { status: 200, fields: { reactions, output: primary }, primary };
      } catch (error) {
        return toolFailed(cmd, error);
      }
    }
    throw new HttpError(400, `unknown emote op "${op}"`);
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
      'investigate',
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
      'events',
      'event',
      'recurse',
      'improve',
      'ensemble',
      'memory',
      'threads',
      'news',
      'emote',
      'wallet',
      'host',
      'image',
      'video',
      'choose',
    ].includes(cmd)
  ) {
    throw new HttpError(400, 'unknown command');
  }
  const exclusive =
    cmd === 'research' ||
    cmd === 'investigate' ||
    cmd === 'recurse' ||
    cmd === 'improve' ||
    cmd === 'confirm' ||
    cmd === 'rubric' ||
    cmd === 'image' ||
    cmd === 'video';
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
