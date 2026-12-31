import { ActivityRequestError, connectActivity, loginActivity, requestActivity } from './activity-login.js';
import { seal } from './seal.js';

const dialog = document.querySelector<HTMLDialogElement>('#modal')!;
const form = document.querySelector<HTMLFormElement>('#form')!;
const nameInput = document.querySelector<HTMLInputElement>('#name')!;
const valueInput = document.querySelector<HTMLInputElement>('#value')!;
const save = document.querySelector<HTMLButtonElement>('#save')!;
const status = document.querySelector<HTMLElement>('#status')!;
const clientId = document.querySelector<HTMLMetaElement>('meta[name="discord-client-id"]')!.content;

const MESSAGES: Record<string, string> = {
  'not allowed': 'Your Discord account is not on the list of people who can add keys.',
  'not found': 'Adding keys is not set up on this server.',
  'session expired': 'Your session expired. Press Save to log in again.',
  'protected secret': 'That name is not allowed here. Use a name ending in _KEY, _TOKEN, _SECRET or _PASSWORD.',
  'invalid value': 'The key has a space, line break or unsupported character in it.',
  exists: 'A key with that name already exists. It was not changed.',
  'too many logins': 'Too many login attempts. Wait a minute and try again.',
  'discord login failed': 'Discord login could not be confirmed. Close this and try again.',
};

let sdk: Awaited<ReturnType<typeof connectActivity>> | null = null;
let login: { session: string; publicKey: import('./seal.js').PublicKeyJson } | null = null;

async function authenticate(): Promise<NonNullable<typeof login>> {
  if (login) return login;
  if (!sdk) throw new ActivityRequestError(400, 'not in activity', 'Open this page from the Activity in Discord.');
  status.textContent = 'Waiting for Discord login…';
  login = await loginActivity(sdk, clientId);
  return login;
}

async function submit(): Promise<void> {
  const name = nameInput.value.trim().toUpperCase();
  const value = valueInput.value.trim();
  const { session, publicKey } = await authenticate();
  status.textContent = 'Encrypting and saving…';
  await requestActivity('/api/keys', {
    method: 'POST',
    body: { name, record: await seal(publicKey, name, value) },
    session,
  });
  valueInput.value = '';
  nameInput.value = '';
  status.textContent = `${name} is saved. Disco will use it after its next restart.`;
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  save.disabled = true;
  submit()
    .catch((error: unknown) => {
      if (error instanceof ActivityRequestError && error.status === 401) login = null;
      status.textContent =
        error instanceof ActivityRequestError
          ? MESSAGES[error.code] ?? error.message
          : 'The key was not saved. Try again.';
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
  sdk = await connectActivity(clientId);
  save.disabled = false;
  status.textContent = '';
}

start().catch(() => {
  status.textContent = 'Unable to reach Discord. Close this and try again.';
});
