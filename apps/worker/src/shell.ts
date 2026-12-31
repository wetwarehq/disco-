import { DiscordSDK } from '@discord/embedded-app-sdk';

declare global {
  interface Window {
    DISCORD_CLIENT_ID: string;
  }
}

const status = document.querySelector<HTMLElement>('#status')!;
const iframe = document.querySelector<HTMLIFrameElement>('#app')!;

function showMessage(message: string): void {
  status.textContent = message;
  status.hidden = false;
  iframe.hidden = true;
}

function showApp(id: string, context?: { channelId?: string | null; instanceId?: string | null }): void {
  if (!/^[a-z0-9-]{1,80}$/.test(id)) {
    showMessage('Invalid app id.');
    return;
  }
  const query = new URLSearchParams();
  if (context?.channelId) query.set('channelId', context.channelId);
  if (context?.instanceId) query.set('instanceId', context.instanceId);
  const qs = query.toString();
  iframe.src = `/a/${encodeURIComponent(id)}/${qs ? `?${qs}` : ''}`;
  iframe.hidden = false;
  status.hidden = true;
}

const SDK_READY_TIMEOUT_MS = 10_000;
const CHANNEL_FETCH_TIMEOUT_MS = 8_000;
const AUTHORIZE_TIMEOUT_MS = 60_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function start(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  if (params.has('frame_id')) {
    const sdk = new DiscordSDK(window.DISCORD_CLIENT_ID);
    // The SDK drops a READY frame it cannot parse (a null avatar), so the frame itself also counts.
    const readyFrame = new Promise<void>((resolve) => {
      window.addEventListener('message', (event) => {
        const data: unknown = event.data;
        if (Array.isArray(data) && (data[1] as { evt?: unknown } | null)?.evt === 'READY') resolve();
      });
    });
    const ready = withTimeout(Promise.race([sdk.ready(), readyFrame]), SDK_READY_TIMEOUT_MS, 'Activity SDK timed out.');
    ready.catch(() => {});
    // Discord answers one handshake per Activity launch, so the login code is requested here.
    // The form is a full navigation, which unloads the published app before anything is typed.
    const key = document.querySelector<HTMLAnchorElement>('#key')!;
    key.href = `/key${window.location.search}`;
    key.hidden = false;
    const notice = document.querySelector<HTMLElement>('#notice')!;
    let opening = false;
    key.addEventListener('click', (event) => {
      event.preventDefault();
      if (opening) return;
      opening = true;
      notice.textContent = 'Logging in with Discord…';
      notice.hidden = false;
      ready
        .then(() =>
          withTimeout(
            sdk.commands.authorize({
              client_id: window.DISCORD_CLIENT_ID,
              response_type: 'code',
              state: '',
              prompt: 'none',
              scope: ['identify'],
            }),
            AUTHORIZE_TIMEOUT_MS,
            'Discord did not answer.',
          ),
        )
        .then(({ code }) => window.location.assign(`/key${window.location.search}#code=${encodeURIComponent(code)}`))
        .catch((error: unknown) => {
          opening = false;
          const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
          const detail = [code, message].filter((part) => typeof part === 'string' || typeof part === 'number').join(': ');
          notice.textContent = `Discord login failed${detail ? ` (${detail})` : ''}. Press 🔑 to try again.`;
        });
    });
    try {
      await ready;
      if (!sdk.channelId) {
        showMessage('No app published in this channel yet.');
        return;
      }
      const response = await fetch(`/api/channels/${encodeURIComponent(sdk.channelId)}`, {
        signal: AbortSignal.timeout(CHANNEL_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        showMessage('No app published in this channel yet.');
        return;
      }
      const result: unknown = await response.json();
      if (typeof result !== 'object' || result === null || !('app' in result) || typeof result.app !== 'string') {
        showMessage('No app published in this channel yet.');
        return;
      }
      showApp(result.app, { channelId: sdk.channelId, instanceId: sdk.instanceId });
      return;
    } catch {
      showMessage('Unable to load this Activity. Try opening it in your browser.');
      return;
    }
  }

  const app = params.get('app');
  if (app) {
    showApp(app);
  } else {
    showMessage('Open an app in Discord or visit this page with ?app=<id>.');
  }
}

void start();
