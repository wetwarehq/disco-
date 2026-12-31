import { seal, type PublicKeyJson } from './seal.js';

const dialog = document.querySelector<HTMLDialogElement>('#modal')!;
const form = document.querySelector<HTMLFormElement>('#form')!;
const nameInput = document.querySelector<HTMLInputElement>('#name')!;
const valueInput = document.querySelector<HTMLInputElement>('#value')!;
const replaceInput = document.querySelector<HTMLInputElement>('#replace')!;
const save = document.querySelector<HTMLButtonElement>('#save')!;
const status = document.querySelector<HTMLElement>('#status')!;

const REQUEST_TIMEOUT_MS = 15_000;
const CLOSE_OPCODE = 2;
const REOPEN = 'Close the Activity, open it again and press 🔑.';

const MESSAGES: Record<string, string> = {
  'not allowed': 'Your Discord account is not on the list of people who can add keys.',
  'not found': 'Adding keys is not set up on this server.',
  'session expired': `Your session expired. ${REOPEN}`,
  'protected secret': 'That name is not allowed here. Use a name ending in _KEY, _TOKEN, _SECRET or _PASSWORD.',
  'invalid value': 'The key has a space, line break or unsupported character in it.',
  exists: 'A key with that name already exists. Tick Replace to change it.',
  'set in env': "That name is set in the server's environment file, which overrides keys saved here.",
  'invalid code': `Discord login failed. ${REOPEN}`,
  'too many logins': 'Too many login attempts. Wait a minute and try again.',
};

let code: string | null = null;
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
  if (!code) throw new RequestError(REOPEN);
  const once = code;
  code = null;
  login = await post<NonNullable<typeof login>>('/api/keys/session', { code: once });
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

// Discord answers one handshake per launch, so this page cannot return to the published app.
function close(): void {
  valueInput.value = '';
  save.disabled = true;
  status.textContent = 'You can close the Activity now.';
  window.parent.postMessage([CLOSE_OPCODE, { code: 1000, message: 'closed', nonce: crypto.randomUUID() }], '*');
}
document.querySelector('#close')!.addEventListener('click', close);
dialog.addEventListener('cancel', (event) => {
  event.preventDefault();
  close();
});

dialog.showModal();
code = new URLSearchParams(window.location.hash.slice(1)).get('code');
history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
if (code) {
  save.disabled = false;
  status.textContent = '';
} else {
  status.textContent = 'Open this from the 🔑 button in the Activity in Discord.';
}
