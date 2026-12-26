function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function field(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '?';
}

function safe(value: string): string {
  return value.replace(/@/g, '@\u200b');
}

function urlSuffix(value: unknown): string {
  return typeof value === 'string' && value.trim() ? ` <${safe(value.trim())}>` : '';
}

function userLogin(payload: Record<string, unknown>, item: Record<string, unknown>): string {
  return safe(field(record(item.user)?.login ?? record(payload.sender)?.login));
}

function pullRequest(payload: Record<string, unknown>, action: unknown): string | null {
  const pull = record(payload.pull_request);
  if (!pull) return null;
  const repo = safe(field(record(payload.repository)?.full_name));
  const number = safe(field(payload.number ?? pull.number));
  const title = safe(field(pull.title));
  const url = urlSuffix(pull.html_url);
  if (action === 'opened' || action === 'reopened') {
    return `**${repo}#${number}** PR opened by ${userLogin(payload, pull)}: ${title}${url}`;
  }
  if (action === 'closed') {
    if (pull.merged === true) {
      return `**${repo}#${number}** merged by ${safe(field(record(pull.merged_by)?.login))}: ${title}${url}`;
    }
    return `**${repo}#${number}** closed: ${title}${url}`;
  }
  return null;
}

function issue(payload: Record<string, unknown>, action: unknown): string | null {
  if (action !== 'opened') return null;
  const item = record(payload.issue);
  if (!item) return null;
  const repo = safe(field(record(payload.repository)?.full_name));
  const number = safe(field(payload.number ?? item.number));
  return `**${repo}#${number}** issue opened by ${userLogin(payload, item)}: ${safe(field(item.title))}${urlSuffix(item.html_url)}`;
}

function workflow(payload: Record<string, unknown>, action: unknown): string | null {
  if (action !== 'completed') return null;
  const run = record(payload.workflow_run);
  if (!run || !['failure', 'timed_out', 'startup_failure'].includes(String(run.conclusion))) return null;
  const repo = safe(field(record(payload.repository)?.full_name));
  return `**${repo}** CI failed: ${safe(field(run.name))} on ${safe(field(run.head_branch))}${urlSuffix(run.html_url)}`;
}

export function formatGitHubEvent(event: string, payload: unknown): string | null {
  const data = record(payload);
  if (!data) return null;
  const action = data.action;
  if (event === 'pull_request') return pullRequest(data, action);
  if (event === 'issues') return issue(data, action);
  if (event === 'workflow_run') return workflow(data, action);
  return null;
}
