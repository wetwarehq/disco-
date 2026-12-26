import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Envelope } from '../envelope.js';
import type { FleetConfig } from '../fleet/config.js';
import type { ImageInput, ImageResult } from '../tools/image.js';
import type { AnalyzeRunners } from '../tools/analyze.js';
import type { ParsedTextResult } from '../tools/parse-run.js';
import { ISSUE_ID, type LinearClient } from '../tools/linear.js';
import type { ResearchOptions } from '../tools/research.js';
import type { VideoInput, VideoResult } from '../tools/video.js';
import type { GitHubBuilds } from '../tools/build.js';
import { formatRubric, type RubricDef, type RubricResult } from '../tools/rubrics.js';
import { researchFileName } from '../discord/research-file.js';
import { runHttpAsk, type HttpAskDeps } from './ask.js';
import { authorized, HttpError, MAX_BODY, readJson, sendJson } from './shared.js';

type HookLinear = Pick<LinearClient, 'createIssue' | 'comment'>;
type HookBuilds = Pick<GitHubBuilds, 'start'>;
type HookImage = (input: ImageInput) => Promise<ImageResult>;
type HookVideo = (input: VideoInput) => Promise<VideoResult>;
type HookResearch = (subject: string, options?: ResearchOptions) => Promise<ParsedTextResult>;
type HookRubric = (name: string, target: string) => Promise<RubricResult | null>;
type HookFile = { attachment: Buffer; name: string };

export interface HookDeps {
  token?: string;
  research: HookResearch | null;
  analyze: AnalyzeRunners | null;
  linear: HookLinear | null;
  builds: HookBuilds | null;
  image: HookImage | null;
  video: HookVideo | null;
  canNotify: ((channelId: string) => Promise<boolean>) | null;
  rubric: HookRubric | null;
  listRubrics: (() => Promise<RubricDef[]>) | null;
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
  const value = requiredString(args, name, 64).toUpperCase();
  if (!ISSUE_ID.test(value)) throw new HttpError(400, `invalid ${name}`);
  return value;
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
    if (!deps.research || (issue && !deps.linear)) toolUnavailable(cmd);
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
        const comment = await deps.linear!.comment(issue, `${report.text}\n\n— requested via disco hook`);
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
      created = await deps.linear.createIssue({ teamKey, title, description });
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
      comment = await deps.linear.comment(issue, text);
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
      'rubric',
      'rubrics',
      'issue',
      'comment',
      'build',
      'image',
      'video',
    ].includes(cmd)
  ) {
    throw new HttpError(400, 'unknown command');
  }
  const exclusive =
    cmd === 'research' || cmd === 'confirm' || cmd === 'rubric' || cmd === 'image' || cmd === 'video';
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
    sendJson(res, outcome.status, { ok: true, cmd, ...outcome.fields, ...(echo ? { echo } : {}) });
  } finally {
    if (exclusive) busy.delete(key);
  }
}
