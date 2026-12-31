import { DiscordSDK } from '@discord/embedded-app-sdk';

declare global {
  interface Window {
    DISCORD_CLIENT_ID: string;
  }
}

const status = document.querySelector<HTMLElement>('#status')!;
const iframe = document.querySelector<HTMLIFrameElement>('#app')!;
const passkeyPanel = document.querySelector<HTMLElement>('#passkey-panel')!;
const passkeyResults = document.querySelector<HTMLPreElement>('#passkey-results')!;
let passkeyLines: string[] = [];
let passkeyPanelGeneration = 0;

type PermissionsPolicyDocument = Document & {
  permissionsPolicy?: { allowsFeature(feature: string): boolean };
  featurePolicy?: { allowsFeature(feature: string): boolean };
};

function policyState(feature: string): 'allowed' | 'blocked' | 'unknown' {
  const policyDocument = document as PermissionsPolicyDocument;
  const policy = policyDocument.permissionsPolicy ?? policyDocument.featurePolicy;
  if (!policy) return 'unknown';
  try {
    return policy.allowsFeature(feature) ? 'allowed' : 'blocked';
  } catch {
    return 'blocked';
  }
}

function renderPasskeyResults(): void {
  passkeyResults.textContent = passkeyLines.join('\n');
}

function passkeyError(error: unknown): { name: string; message: string } {
  if (error && typeof error === 'object') {
    const details = error as { name?: unknown; message?: unknown };
    return {
      name: typeof details.name === 'string' ? details.name : 'Error',
      message: typeof details.message === 'string' ? details.message : String(error),
    };
  }
  return { name: 'Error', message: String(error) };
}

async function platformAuthenticatorStatus(): Promise<string> {
  if (
    typeof PublicKeyCredential === 'undefined' ||
    typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function'
  ) {
    return 'error NotSupportedError';
  }
  try {
    return (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()) ? 'yes' : 'no';
  } catch (error) {
    return `error ${passkeyError(error).name}`;
  }
}

async function runPasskeyCheck(
  label: string,
  attempt: (signal: AbortSignal) => Promise<Credential | null>,
): Promise<void> {
  const controller = new AbortController();
  let abortFired = false;
  const timer = window.setTimeout(() => {
    abortFired = true;
    controller.abort();
  }, 3000);
  try {
    await attempt(controller.signal);
    passkeyLines.push(`${label}: ${abortFired ? 'allowed (prompt opened)' : 'allowed (passkey returned)'}`);
  } catch (error) {
    passkeyLines.push(
      abortFired
        ? `${label}: allowed (prompt opened)`
        : `${label}: blocked: ${passkeyError(error).name}: ${passkeyError(error).message}`,
    );
  } finally {
    window.clearTimeout(timer);
    renderPasskeyResults();
  }
}

function randomChallenge(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(32));
}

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
    const key = document.querySelector<HTMLAnchorElement>('#key')!;
    key.href = `/key${window.location.search}`;
    key.hidden = false;
    const passkeyCheck = document.querySelector<HTMLButtonElement>('#passkey-check')!;
    passkeyCheck.hidden = false;
    const closePasskeyPanel = document.querySelector<HTMLButtonElement>('#passkey-close')!;
    closePasskeyPanel.addEventListener('click', () => {
      passkeyPanel.hidden = true;
    });
    passkeyCheck.addEventListener('click', () => {
      const generation = ++passkeyPanelGeneration;
      passkeyLines = [
        `origin: ${location.origin}   top frame: ${window.top === window}`,
        `user agent: ${navigator.userAgent}`,
        `PublicKeyCredential: ${typeof PublicKeyCredential === 'undefined' ? 'missing' : 'present'}`,
        `policy get: ${policyState('publickey-credentials-get')}   policy create: ${policyState('publickey-credentials-create')}`,
        'platform authenticator: checking…',
      ];
      renderPasskeyResults();
      passkeyPanel.hidden = false;
      void platformAuthenticatorStatus().then((result) => {
        if (generation !== passkeyPanelGeneration) return;
        passkeyLines[4] = `platform authenticator: ${result}`;
        renderPasskeyResults();
      });
    });
    document.querySelector<HTMLButtonElement>('#passkey-sign-in-here')!.addEventListener('click', () => {
      void runPasskeyCheck('sign-in here', (signal) =>
        navigator.credentials.get({
          publicKey: {
            challenge: randomChallenge(),
            rpId: location.hostname,
            allowCredentials: [],
            userVerification: 'preferred',
            timeout: 60000,
          },
          signal,
        }),
      );
    });
    document.querySelector<HTMLButtonElement>('#passkey-sign-in-host')!.addEventListener('click', () => {
      void runPasskeyCheck('sign-in for host.getwetware.xyz', (signal) =>
        navigator.credentials.get({
          publicKey: {
            challenge: randomChallenge(),
            rpId: 'host.getwetware.xyz',
            allowCredentials: [],
            userVerification: 'preferred',
            timeout: 60000,
          },
          signal,
        }),
      );
    });
    document.querySelector<HTMLButtonElement>('#passkey-setup-here')!.addEventListener('click', () => {
      void runPasskeyCheck('passkey setup here', (signal) =>
        navigator.credentials.create({
          publicKey: {
            challenge: randomChallenge(),
            rp: { name: 'Disco passkey check', id: location.hostname },
            user: {
              id: crypto.getRandomValues(new Uint8Array(16)),
              name: 'passkey-check',
              displayName: 'Passkey check',
            },
            pubKeyCredParams: [
              { type: 'public-key', alg: -7 },
              { type: 'public-key', alg: -257 },
            ],
            authenticatorSelection: { userVerification: 'preferred', residentKey: 'discouraged' },
            timeout: 60000,
          },
          signal,
        }),
      );
    });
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
