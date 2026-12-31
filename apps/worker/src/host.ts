type HostResult = {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  truncated: boolean;
  output: string;
  error?: string;
};

type HostRequest = {
  id: string;
  command: string;
  keys: string[];
  status: string;
  expiresAt: number;
  challenge: string;
  rpId: string;
  credentialIds: string[];
  result?: HostResult;
};

type EnrollmentStart = {
  rpId: string;
  challenge: string;
  credentialIds: string[];
  user: { id: string; name: string };
};

type Assertion = {
  credentialId: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
};

type ActionResponse = { status?: string; result?: HostResult; credentialIds?: string[] };

const modal = document.querySelector<HTMLDialogElement>('#modal')!;
const title = document.querySelector<HTMLElement>('#title')!;
const description = document.querySelector<HTMLElement>('#description')!;
const command = document.querySelector<HTMLElement>('#command')!;
const keys = document.querySelector<HTMLElement>('#keys')!;
const expires = document.querySelector<HTMLElement>('#expires')!;
const action = document.querySelector<HTMLButtonElement>('#action')!;
const statusEl = document.querySelector<HTMLElement>('#status')!;
const result = document.querySelector<HTMLElement>('#result')!;

function fromBase64url(value: string): ArrayBuffer {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0)).buffer as ArrayBuffer;
}

function toBase64url(value: ArrayBuffer | Uint8Array): string {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function requestJson<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(value.error ?? `Request failed (${response.status}).`);
  return value as T;
}

function showResult(value?: HostResult): void {
  if (!value) {
    result.hidden = true;
    result.textContent = '';
    return;
  }
  result.hidden = false;
  const exit = value.timedOut ? 'timed out' : value.signal ? `signal ${value.signal}` : `exit code ${value.code}`;
  result.textContent = `${value.error ? `${value.error}\n` : ''}${exit}${value.truncated ? ' (output truncated)' : ''}\n\n${value.output}`;
}

async function getAssertion(rpId: string, challenge: string, credentialIds: string[]): Promise<Assertion> {
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: fromBase64url(challenge),
      rpId,
      allowCredentials: credentialIds.map((id) => ({ type: 'public-key', id: fromBase64url(id) })),
      userVerification: 'required',
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!credential) throw new Error('No passkey was selected.');
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    credentialId: toBase64url(credential.rawId),
    authenticatorData: toBase64url(response.authenticatorData),
    clientDataJSON: toBase64url(response.clientDataJSON),
    signature: toBase64url(response.signature),
  };
}

function showHostResult(value?: HostResult): void {
  showResult(value);
  if (!value) return;
  const exit = value.timedOut ? 'Command timed out.' : value.signal ? `Command ended with signal ${value.signal}.` : `Command exited with code ${value.code}.`;
  statusEl.textContent = value.error ? `Command failed: ${value.error}` : exit;
}

async function showRequest(id: string): Promise<void> {
  title.textContent = 'Approve host command';
  try {
    const request = await requestJson<HostRequest>(`/api/host/requests/${id}`);
    command.textContent = request.command;
    keys.textContent = request.keys.length ? `Keys: ${request.keys.join(', ')}` : 'Keys: none';
    expires.textContent = `Expires ${new Date(request.expiresAt).toLocaleString()}.`;
    showHostResult(request.result);
    if (request.status !== 'pending') {
      action.disabled = true;
      action.textContent = request.status === 'running' ? 'Command is running…' : 'Request is no longer pending';
      if (!request.result) statusEl.textContent = `Request status: ${request.status}.`;
      return;
    }
    statusEl.textContent = 'Request status: pending.';
    if (request.credentialIds.length === 0) {
      action.disabled = true;
      statusEl.textContent = 'No passkey set up yet — press Set up passkey on the Discord card.';
      return;
    }
    action.disabled = false;
    action.textContent = 'Approve with passkey';
    action.addEventListener(
      'click',
      () => {
        action.disabled = true;
        statusEl.textContent = 'Waiting for your passkey…';
        void getAssertion(request.rpId, request.challenge, request.credentialIds)
          .then((assertion) =>
            requestJson<ActionResponse>(`/api/host/requests/${id}/approve`, 'POST', assertion),
          )
          .then((approval) => {
            action.textContent = 'Request completed';
            showHostResult(approval.result);
          })
          .catch((error: unknown) => {
            action.disabled = false;
            statusEl.textContent = error instanceof Error ? error.message : 'Passkey approval failed.';
          });
      },
    );
  } catch (error) {
      statusEl.textContent = error instanceof Error ? error.message : 'Could not load this request.';
  }
}

async function approvalChallenge(credential: { id: string; publicKey: string }): Promise<string> {
  const payload = JSON.stringify({ v: 1, enroll: credential.id, publicKey: credential.publicKey });
  return toBase64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload)));
}

async function enroll(token: string): Promise<void> {
  title.textContent = 'Set up a host passkey';
  description.textContent = 'Create a passkey to approve root host commands.';
  action.textContent = 'Set up passkey';
  action.disabled = false;
  action.addEventListener(
    'click',
      () => {
      action.disabled = true;
      statusEl.textContent = 'Waiting for your authenticator…';
      void createPasskey(token)
        .then(() => {
          action.textContent = 'Passkey enrolled';
          statusEl.textContent = 'The host passkey is ready.';
        })
        .catch((error: unknown) => {
          action.disabled = false;
          statusEl.textContent = error instanceof Error ? error.message : 'Passkey setup failed.';
        });
      },
  );
}

async function createPasskey(token: string): Promise<void> {
  const setup = await requestJson<EnrollmentStart>('/api/host/enroll/start', 'POST', { token });
  const created = (await navigator.credentials.create({
    publicKey: {
      rp: { id: setup.rpId, name: 'wetware host' },
      user: {
        id: fromBase64url(setup.user.id),
        name: setup.user.name,
        displayName: setup.user.name,
      },
      challenge: fromBase64url(setup.challenge),
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -8 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      attestation: 'none',
      excludeCredentials: setup.credentialIds.map((id) => ({ type: 'public-key', id: fromBase64url(id) })),
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!created) throw new Error('No passkey was created.');
  const response = created.response as AuthenticatorAttestationResponse & {
    getAuthenticatorData?: () => ArrayBuffer;
    getPublicKey?: () => ArrayBuffer | null;
    getPublicKeyAlgorithm?: () => number;
  };
  const publicKey = response.getPublicKey?.();
  const authenticatorData = response.getAuthenticatorData?.();
  const algorithm = response.getPublicKeyAlgorithm?.();
  if (!publicKey || !authenticatorData || typeof algorithm !== 'number') {
    throw new Error('This browser did not return the passkey public key.');
  }
  const credential = {
    id: toBase64url(created.rawId),
    publicKey: toBase64url(publicKey),
    alg: algorithm,
    clientDataJSON: toBase64url(response.clientDataJSON),
    authenticatorData: toBase64url(authenticatorData),
    challenge: setup.challenge,
  };
  const approval =
    setup.credentialIds.length > 0
      ? await getAssertion(setup.rpId, await approvalChallenge(credential), setup.credentialIds)
      : undefined;
  await requestJson<ActionResponse>('/api/host/enroll', 'POST', {
    token,
    credential,
    ...(approval ? { approval } : {}),
  });
}

modal.showModal();
if (window.location.pathname === '/host/enroll') {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('t');
  history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  if (token) {
    void enroll(token).catch((error: unknown) => {
      statusEl.textContent = error instanceof Error ? error.message : 'Passkey setup failed.';
    });
  } else {
    statusEl.textContent = 'Open the passkey setup link from the Discord card.';
  }
} else {
  const id = window.location.pathname.split('/').at(-1) ?? '';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    void showRequest(id);
  } else {
    statusEl.textContent = 'Invalid host request.';
  }
}
