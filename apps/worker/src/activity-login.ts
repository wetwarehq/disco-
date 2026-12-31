import { DiscordSDK } from '@discord/embedded-app-sdk';
import type { PublicKeyJson } from './seal.js';

const REQUEST_TIMEOUT_MS = 15_000;
const SDK_READY_TIMEOUT_MS = 10_000;

export class ActivityRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message = code || 'Activity request failed.',
  ) {
    super(message);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function connectActivity(clientId: string): Promise<DiscordSDK> {
  const sdk = new DiscordSDK(clientId);
  await withTimeout(sdk.ready(), SDK_READY_TIMEOUT_MS, 'Activity SDK timed out.');
  return sdk;
}

export async function requestActivity<T>(
  path: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; session?: string } = {},
): Promise<T> {
  const method = options.method ?? 'GET';
  const response = await fetch(path, {
    method,
    headers: {
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.session ? { 'x-key-session': options.session } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const code =
      typeof result === 'object' && result !== null && 'error' in result && typeof result.error === 'string'
        ? result.error
        : '';
    throw new ActivityRequestError(response.status, code);
  }
  return result as T;
}

export async function loginActivity(
  sdk: DiscordSDK,
  clientId: string,
): Promise<{ session: string; publicKey: PublicKeyJson }> {
  let code: string;
  try {
    ({ code } = await sdk.commands.authorize({
      client_id: clientId,
      response_type: 'code',
      state: '',
      prompt: 'none',
      scope: ['identify'],
    }));
  } catch {
    throw new ActivityRequestError(401, 'login cancelled', 'Discord login was cancelled.');
  }
  return requestActivity<{ session: string; publicKey: PublicKeyJson }>('/api/keys/session', {
    method: 'POST',
    body: { code },
  });
}
