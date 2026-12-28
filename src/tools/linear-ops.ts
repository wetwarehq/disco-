import { LinearResolveError, type IssueChanges, type IssueRow, type IssueView, type LinearClient } from './linear.js';

export interface LinearActor {
  name: string;
  discordId?: string;
}

export interface LinearOpsOptions {
  users?: Record<string, string>;
  eventsChannelId?: string;
  notify?: (channelId: string, content: string) => Promise<void>;
  log?: (message: string, extra: object) => void;
}

export function formatIssue(view: IssueView): string {
  const lines = [
    `**${view.identifier} — ${view.title}**`,
    `<${view.url}>`,
    `Status: ${view.state} · Assignee: ${view.assignee ?? 'none'} · Priority: ${view.priority}`,
    `Labels: ${view.labels.length ? view.labels.join(', ') : 'none'} · Project: ${view.project ?? 'none'} · Cycle: ${view.cycle ?? 'none'}`,
    `Due: ${view.dueDate ?? 'none'} · Estimate: ${view.estimate ?? 'none'} · Parent: ${view.parent ?? 'none'} · Archived: ${view.archived ? 'yes' : 'no'}`,
  ];
  if (view.description) lines.push('', view.description);
  if (view.children.length) {
    lines.push('', 'Children:', ...view.children.map((child) => `• **${child.identifier}** ${child.title} — ${child.state}`));
  }
  if (view.comments.length) {
    lines.push(
      '',
      'Comments:',
      ...view.comments.map((comment) => `• ${comment.author} (${comment.createdAt}): ${comment.body} <${comment.url}>`),
    );
  }
  if (view.attachments.length) {
    lines.push('', 'Attachments:', ...view.attachments.map((attachment) => `• ${attachment.title}: <${attachment.url}>`));
  }
  return lines.join('\n');
}

export function formatRows(rows: IssueRow[]): string {
  return rows.map((row) => {
    const assignee = row.assignee ? ` · ${row.assignee}` : '';
    return `**${row.identifier}** ${row.title} · ${row.state}${assignee} · ${row.priority} <${row.url}>`;
  }).join('\n') || 'No issues found.';
}

export function formatProjects(projects: Awaited<ReturnType<LinearClient['projects']>>): string {
  return projects.map((project) =>
    `**${project.name}** · ${project.state} · ${Math.round(project.progress * 100)}% · ${project.lead ?? 'no lead'} · target ${project.targetDate ?? 'none'} <${project.url}>`,
  ).join('\n') || 'No projects found.';
}

export function formatCycles(cycles: Awaited<ReturnType<LinearClient['cycles']>>): string {
  return cycles.map((cycle) =>
    `**Cycle ${cycle.number}**${cycle.name ? ` — ${cycle.name}` : ''} · ${cycle.startsAt}–${cycle.endsAt} · ${cycle.active ? 'active' : `${Math.round(cycle.progress * 100)}% complete`}${cycle.url ? ` <${cycle.url}>` : ''}`,
  ).join('\n') || 'No upcoming cycles found.';
}

export function formatDocs(docs: Awaited<ReturnType<LinearClient['docs']>>): string {
  return docs.map((doc) =>
    `**${doc.title}** · ${doc.project ?? 'workspace'} · updated ${doc.updatedAt} <${doc.url}>`,
  ).join('\n') || 'No documents found.';
}

export function formatWriteResult(result: { identifier: string; url: string; summary: string[]; auditFailed?: boolean }): string {
  return `**${result.identifier}**: ${result.summary.join(', ')} <${result.url}>${result.auditFailed ? ' (audit comment failed)' : ''}`;
}

function signature(actor: LinearActor): string {
  return `— ${actor.name}${actor.discordId ? ` (discord:${actor.discordId})` : ''} via disco`;
}

function logFailure(options: LinearOpsOptions, message: string, error: unknown): void {
  const errorText = error instanceof Error ? error.message : String(error);
  (options.log ?? ((text, extra) => console.error(text, extra)))(message, { error: errorText });
}

export class LinearOps {
  constructor(
    readonly client: LinearClient,
    private options: LinearOpsOptions = {},
  ) {}

  view(identifier: string): Promise<IssueView> {
    return this.client.view(identifier);
  }

  search(query: Parameters<LinearClient['search']>[0]): Promise<IssueRow[]> {
    return this.client.search(query);
  }

  projects(limit?: number): ReturnType<LinearClient['projects']> {
    return this.client.projects(limit);
  }

  cycles(teamKey: string): ReturnType<LinearClient['cycles']> {
    return this.client.cycles(teamKey);
  }

  docs(term?: string, limit?: number): ReturnType<LinearClient['docs']> {
    return this.client.docs(term, limit);
  }

  async update(
    actor: LinearActor,
    identifier: string,
    changes: IssueChanges,
  ): Promise<{ identifier: string; url: string; summary: string[]; auditFailed?: boolean }> {
    const resolvedChanges = { ...changes };
    if (typeof resolvedChanges.assignee === 'string' && resolvedChanges.assignee.toLowerCase() === 'me') {
      resolvedChanges.assignee = await this.resolveMe(actor);
    }
    const result = await this.client.update(identifier, resolvedChanges);
    return this.audit(actor, result, result.summary);
  }

  async archive(actor: LinearActor, identifier: string): Promise<{ identifier: string; url: string; summary: string[]; auditFailed?: boolean }> {
    const result = await this.client.archive(identifier);
    return this.audit(actor, result, ['archived']);
  }

  async unarchive(actor: LinearActor, identifier: string): Promise<{ identifier: string; url: string; summary: string[]; auditFailed?: boolean }> {
    const result = await this.client.unarchive(identifier);
    return this.audit(actor, result, ['unarchived']);
  }

  async comment(actor: LinearActor, identifier: string, body: string, parent?: string): Promise<{ url: string }> {
    const signed = `${body}\n\n${signature(actor)}`;
    return parent ? this.client.comment(identifier, signed, parent) : this.client.comment(identifier, signed);
  }

  createIssue(
    actor: LinearActor,
    input: { teamKey: string; title: string; description: string },
  ): Promise<{ identifier: string; url: string }> {
    return this.client.createIssue({ ...input, description: `${input.description}\n\n${signature(actor)}` });
  }

  async editComment(actor: LinearActor, ref: string, body: string): Promise<{ url: string }> {
    const result = await this.client.editComment(ref, `${body}\n\n${signature(actor)}`);
    const identifier = result.url.match(/\/issue\/([A-Z][A-Z0-9]*-\d+)(?:[/?#]|$)/i)?.[1]?.toUpperCase();
    if (this.options.eventsChannelId && this.options.notify) {
      const content = `**${identifier ?? 'Linear'}** comment edited by ${actor.name}: ${result.url}`;
      try {
        await this.options.notify(this.options.eventsChannelId, content);
      } catch (error) {
        logFailure(this.options, 'Linear comment edit notification failed', error);
      }
    }
    return result;
  }

  private async resolveMe(actor: LinearActor): Promise<string> {
    const configured = actor.discordId ? this.options.users?.[actor.discordId] : undefined;
    if (configured) {
      return `id:${(await this.client.resolveUser(configured)).id}`;
    }
    const byName = await this.client.userForDiscord(actor.name);
    if (byName) return `id:${byName.id}`;
    if (!actor.discordId) return `id:${await this.client.viewerId()}`;
    throw new LinearResolveError("I don't know your Linear account; name the person instead.");
  }

  private async audit(
    actor: LinearActor,
    result: { identifier: string; url: string },
    summary: string[],
  ): Promise<{ identifier: string; url: string; summary: string[]; auditFailed?: boolean }> {
    const body = `${summary.map((line) => `- ${line}`).join('\n')}\n\n${signature(actor)}`;
    try {
      await this.client.comment(result.identifier, body);
      return { ...result, summary };
    } catch (error) {
      logFailure(this.options, 'Linear audit comment failed', error);
      return { ...result, summary, auditFailed: true };
    }
  }
}
