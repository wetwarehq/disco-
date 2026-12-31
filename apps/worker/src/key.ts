import { DiscordSDK } from '@discord/embedded-app-sdk';
import { seal, type PublicKeyJson } from './seal.js';

const dialog = document.querySelector<HTMLDialogElement>('#modal')!;
const form = document.querySelector<HTMLFormElement>('#form')!;
const nameInput = document.querySelector<HTMLInputElement>('#name')!;
const valueInput = document.querySelector<HTMLInputElement>('#value')!;
const replaceInput = document.querySelector<HTMLInputElement>('#replace')!;
const save = document.querySelector<HTMLButtonElement>('#save')!;
const status = document.querySelector<HTMLElement>('#status')!;
const clientId = document.querySelector<HTMLMetaElement>('meta[name="discord-client-id"]')!.content;

const REQUEST_TIMEOUT_MS = 15_000;
const SDK_READY_TIMEOUT_MS = 10_000;

const MESSAGES: Record<string, string> = {
  'not allowed': 'Your Discord account is not on the list of people who can add keys.',
  'not found': 'Adding keys is not set up on this server.',
  'session expired': 'Your session expired. Press Save to log in again.',
  'protected secret': 'That name is not allowed here. Use a name ending in _KEY, _TOKEN, _SECRET or _PASSWORD.',
  'invalid value': 'The key has a space, line break or unsupported character in it.',
  exists: 'A key with that name already exists. Tick Replace to change it.',
  'set in env': "That name is set in the server's environment file, which overrides keys saved here.",
  'too many logins': 'Too many login attempts. Wait a minute and try again.',
};

let sdk: DiscordSDK | null = null;
let login: { session: string; publicKey: PublicKeyJson } | null = null;

class RequestError extends Error {}

async function post<T>(path: string, body: unknown, session?: string): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(session ? { 'x-key-session': session } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const result = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) {
    if (response.status === 401) login = null;
    throw new RequestError(MESSAGES[result.error ?? ''] ?? 'The key was not saved. Try again.');
  }
  return result as T;
}

async function authenticate(): Promise<NonNullable<typeof login>> {
  if (login) return login;
  if (!sdk) throw new RequestError('Open this page from the Activity in Discord.');
  status.textContent = 'Waiting for Discord login…';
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
    throw new RequestError('Discord login was cancelled.');
  }
  login = await post<NonNullable<typeof login>>('/api/keys/session', { code });
  return login;
}

async function submit(): Promise<void> {
  const name = nameInput.value.trim().toUpperCase();
  const value = valueInput.value.trim();
  const { session, publicKey } = await authenticate();
  status.textContent = 'Encrypting and saving…';
  const result = await post<{ restart?: string }>(
    '/api/keys',
    { name, record: await seal(publicKey, name, value), overwrite: replaceInput.checked },
    session,
  );
  valueInput.value = '';
  nameInput.value = '';
  replaceInput.checked = false;
  status.textContent =
    result.restart === 'scheduled'
      ? `${name} is saved. Disco will restart to use it once no replies are running.`
      : `${name} is saved. Disco will use it after its next restart.`;
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  save.disabled = true;
  submit()
    .catch((error: unknown) => {
      status.textContent = error instanceof RequestError ? error.message : 'The key was not saved. Try again.';
    })
    .finally(() => {
      save.disabled = false;
    });
});

function close(): void {
  valueInput.value = '';
  window.location.assign(`/${window.location.search}`);
}
document.querySelector('#close')!.addEventListener('click', close);
dialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  close();
});

async function start(): Promise<void> {
  dialog.showModal();
  if (!new URLSearchParams(window.location.search).has('frame_id')) {
    status.textContent = 'Open this page from the Activity in Discord.';
    return;
  }
  const candidate = new DiscordSDK(clientId);
  await Promise.race([
    candidate.ready(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), SDK_READY_TIMEOUT_MS)),
  ]);
  sdk = candidate;
  save.disabled = false;
  status.textContent = '';
}

start().catch(() => {
  status.textContent = 'Unable to reach Discord. Close this and try again.';
});
