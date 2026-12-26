import { ISSUE_ID } from '../tools/linear.js';

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function field(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : '?';
}

function safe(value: string): string {
  return value.replace(/@/g, '@\u200b');
}

function urlSuffix(value: unknown): string {
  return typeof value === 'string' && value.trim() ? ` <${safe(value.trim())}>` : '';
}

function eventUrl(event: Record<string, unknown>, data: Record<string, unknown>): unknown {
  return typeof event.url === 'string' && event.url.trim() ? event.url : data.url;
}

function commentIssueIdentifier(issue: Record<string, unknown> | null, url: unknown): string {
  const identifier = field(issue?.identifier);
  if (identifier !== '?') return identifier;
  if (typeof url !== 'string') return '?';
  const parsed = url.match(/\/issue\/([^/?#]+)\//)?.[1];
  return parsed && ISSUE_ID.test(parsed) ? parsed : '?';
}

function commentBody(value: unknown): string {
  const raw = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  const chars = Array.from(raw);
  let result = '';
  for (const char of chars) {
    const neutralized = char === '@' ? '@\u200b' : char;
    if (result.length + neutralized.length > 300) return `${result}…`;
    result += neutralized;
  }
  return result || '?';
}

/** Formats supported Linear webhook events without allowing Discord mention tokens. */
export function formatLinearEvent(payload: unknown): string | null {
  const event = record(payload);
  if (!event) return null;
  const data = record(event.data);
  if (!data) return null;
  const url = eventUrl(event, data);

  if (event.type === 'Issue' && event.action === 'create') {
    return `**${safe(field(data.identifier))}** created by ${safe(field(record(event.actor)?.name))}: ${safe(field(data.title))}${urlSuffix(url)}`;
  }

  if (event.type === 'Issue' && event.action === 'update') {
    const updatedFrom = record(event.updatedFrom);
    if (!updatedFrom || !Object.prototype.hasOwnProperty.call(updatedFrom, 'stateId')) return null;
    const state = record(data.state);
    return `**${safe(field(data.identifier))}** → ${safe(field(state?.name))}: ${safe(field(data.title))}${urlSuffix(url)}`;
  }

  if (event.type === 'Comment' && event.action === 'create') {
    const issue = record(data.issue);
    return `**${safe(commentIssueIdentifier(issue, url))}** comment by ${safe(field(record(event.actor)?.name))}: ${commentBody(data.body)}${urlSuffix(url)}`;
  }

  return null;
}
