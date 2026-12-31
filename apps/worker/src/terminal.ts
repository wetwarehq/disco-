import { ActivityRequestError, connectActivity, loginActivity, requestActivity } from './activity-login.js';

type TerminalSnapshot = { id: string; name: string; text: string; updatedAt: string };
type TerminalResponse = { sessions: TerminalSnapshot[] };

const dialog = document.querySelector<HTMLDialogElement>('#modal')!;
const select = document.querySelector<HTMLSelectElement>('#session')!;
const output = document.querySelector<HTMLPreElement>('#output')!;
const status = document.querySelector<HTMLElement>('#status')!;
const clientId = document.querySelector<HTMLMetaElement>('meta[name="discord-client-id"]')!.content;

let sdk: Awaited<ReturnType<typeof connectActivity>> | null = null;
let session: string | null = null;
let snapshots: TerminalSnapshot[] = [];
let polling = false;

function render(): void {
  if (snapshots.length === 0) {
    select.replaceChildren();
    select.disabled = true;
    output.textContent = '';
    status.textContent = 'No terminals running in this channel';
    return;
  }
  const selectedId = select.value;
  const nameCounts = new Map<string, number>();
  for (const snapshot of snapshots) nameCounts.set(snapshot.name, (nameCounts.get(snapshot.name) ?? 0) + 1);
  select.replaceChildren(
    ...snapshots.map((snapshot) => {
      const option = document.createElement('option');
      option.value = snapshot.id;
      const label = snapshot.id.split('/')[0] ?? '';
      option.textContent =
        nameCounts.get(snapshot.name)! > 1 ? `${snapshot.name} (${label.slice(0, 6)})` : snapshot.name;
      return option;
    }),
  );
  const active = snapshots.find((snapshot) => snapshot.id === selectedId) ?? snapshots[0]!;
  select.value = active.id;
  select.disabled = false;
  output.textContent = active.text;
  output.scrollTop = output.scrollHeight;
  status.textContent = '';
}

async function poll(): Promise<void> {
  if (!dialog.open || document.hidden || polling || !session || !sdk) return;
  if (!sdk.channelId) {
    snapshots = [];
    render();
    return;
  }
  polling = true;
  try {
    const response = await requestActivity<TerminalResponse>(
      `/api/terminals?channel=${encodeURIComponent(sdk.channelId)}`,
      { session },
    );
    snapshots = Array.isArray(response.sessions) ? response.sessions : [];
    render();
  } catch (error) {
    status.textContent =
      error instanceof ActivityRequestError && error.status === 401
        ? 'Your Activity login expired. Close and reopen this page.'
        : 'Unable to load terminal snapshots. Try again.';
  } finally {
    polling = false;
  }
}

select.addEventListener('change', render);

function close(): void {
  window.location.assign(`/${window.location.search}`);
}

document.querySelector<HTMLButtonElement>('#close')!.addEventListener('click', close);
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
  try {
    sdk = await connectActivity(clientId);
    status.textContent = 'Waiting for Discord login…';
    ({ session } = await loginActivity(sdk, clientId));
    if (!sdk.channelId) {
      render();
      return;
    }
    await poll();
    window.setInterval(() => void poll(), 1000);
  } catch {
    status.textContent = 'Unable to reach Discord. Close this and try again.';
  }
}

void start();
