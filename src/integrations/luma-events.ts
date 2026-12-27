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

function guestLabel(data: Record<string, unknown>): string {
  const name = typeof data.user_name === 'string' && data.user_name.trim() ? data.user_name.trim() : '';
  const email = typeof data.user_email === 'string' && data.user_email.trim() ? data.user_email.trim() : '';
  if (name && email) return `${name} (${email})`;
  return name || email || '?';
}

/** Formats supported Luma webhook events without allowing Discord mention tokens. */
export function formatLumaEvent(payload: unknown): string | null {
  const envelope = record(payload);
  if (!envelope) return null;
  const type = typeof envelope.type === 'string' ? envelope.type : '';
  const data = record(envelope.data);
  if (!type || !data) return null;

  if (type === 'event.created') {
    return `**Luma event created:** ${safe(field(data.name))}${urlSuffix(data.url)}`;
  }

  if (type === 'event.updated') {
    return `**Luma event updated:** ${safe(field(data.name))}${urlSuffix(data.url)}`;
  }

  if (type === 'event.canceled') {
    return `**Luma event canceled:** ${safe(field(data.name))}${urlSuffix(data.url)}`;
  }

  if (type === 'guest.registered') {
    const event = record(data.event);
    const status = typeof data.approval_status === 'string' && data.approval_status.trim() ? ` (${data.approval_status.trim()})` : '';
    return `**Luma RSVP:** ${safe(guestLabel(data))} registered for **${safe(field(event?.name))}**${safe(status)}${urlSuffix(event?.url)}`;
  }

  if (type === 'guest.updated') {
    const event = record(data.event);
    const status = field(data.approval_status);
    return `**Luma guest updated:** ${safe(guestLabel(data))} → ${safe(status)} on **${safe(field(event?.name))}**${urlSuffix(event?.url)}`;
  }

  if (type === 'guest.refunded') {
    const event = record(data.event);
    return `**Luma guest refunded:** ${safe(guestLabel(data))} on **${safe(field(event?.name))}**${urlSuffix(event?.url)}`;
  }

  if (type === 'ticket.registered') {
    const event = record(data.event);
    return `**Luma ticket registered:** ${safe(guestLabel(data))} for **${safe(field(event?.name))}**${urlSuffix(event?.url)}`;
  }

  if (type === 'calendar.event.added') {
    return `**Luma calendar event added:** ${safe(field(data.name))}${urlSuffix(data.url)}`;
  }

  if (type === 'calendar.event.submitted') {
    return `**Luma calendar submission:** ${safe(field(data.name))} (pending approval)${urlSuffix(data.url)}`;
  }

  return null;
}
