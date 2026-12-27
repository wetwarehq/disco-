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

async function start(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  if (params.has('frame_id')) {
    try {
      const sdk = new DiscordSDK(window.DISCORD_CLIENT_ID);
      await sdk.ready();
      if (!sdk.channelId) {
        showMessage('No app published in this channel yet.');
        return;
      }
      const response = await fetch(`/api/channels/${encodeURIComponent(sdk.channelId)}`);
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
