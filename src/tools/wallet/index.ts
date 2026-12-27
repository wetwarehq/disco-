import { AutoInvestService, type AutoInvestConfig } from './autoinvest/index.js';
import { ChainService, type ChainConfig } from './chains.js';
import { PaymentService, type PaymentOptions } from './payments.js';
import { WalletError, assertWalletUser } from './policy.js';
import { WalletStore } from './store.js';

export const WALLET_CHAIN = 'eip155:8453';
export const PAIRING_TTL_MS = 5 * 60 * 1000;
const RELAY_TIMEOUT_MS = 20_000;
const USER_DISCONNECTED = { code: 6000, message: 'User disconnected.' };

export interface WalletSession {
  topic: string;
  /** Unix seconds. */
  expiry: number;
  namespaces: Record<string, { accounts: string[] }>;
  peer: { metadata: { name: string } };
}

/** The part of WalletConnect's SignClient that Disco uses. */
export interface WalletClient {
  connect(params: {
    optionalNamespaces: Record<string, { chains: string[]; methods: string[]; events: string[] }>;
  }): Promise<{ uri?: string; approval: () => Promise<WalletSession> }>;
  disconnect(params: { topic: string; reason: { code: number; message: string } }): Promise<void>;
  session: { getAll(): WalletSession[] };
  on(event: 'session_delete' | 'session_expire', listener: (event: { topic: string }) => void): unknown;
}

export interface WalletInfo {
  address: string;
  walletName: string;
  expiresAt: number;
}

export interface WalletPairing {
  uri: string;
  linked: Promise<WalletInfo>;
}

export interface WalletServiceOptions {
  dbPath: string;
  allowedUsers?: string[];
  createClient: (storage: WalletStore) => Promise<WalletClient>;
  payments?: PaymentOptions;
  autoinvest?: AutoInvestConfig;
  solanaKey?: string;
  chains?: Record<string, ChainConfig>;
  relayTimeoutMs?: number;
  pairingTtlMs?: number;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new WalletError(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function describeSession(session: WalletSession): WalletInfo | null {
  const account = Object.values(session.namespaces)
    .flatMap((namespace) => namespace.accounts)
    .find((entry) => entry.startsWith(`${WALLET_CHAIN}:`));
  const address = account?.slice(WALLET_CHAIN.length + 1) ?? '';
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
  const walletName = session.peer.metadata.name.replace(/[^\p{L}\p{N} .-]/gu, '').trim().slice(0, 40) || 'Wallet';
  return { address, walletName, expiresAt: session.expiry * 1000 };
}

export class WalletService {
  readonly store: WalletStore;
  readonly payments: PaymentService;
  readonly autoinvest: AutoInvestService;
  readonly chains: ChainService;
  private client: Promise<WalletClient> | null = null;
  private pending = new Map<string, symbol>();
  private relayTimeoutMs: number;
  private pairingTtlMs: number;

  constructor(private opts: WalletServiceOptions) {
    this.store = new WalletStore(opts.dbPath);
    this.payments = new PaymentService(this.store, opts.allowedUsers ?? [], opts.payments);
    this.autoinvest = new AutoInvestService(this.store, opts.allowedUsers ?? [], {
      config: opts.autoinvest,
      evmKey: opts.payments?.evmKey,
      solanaKey: opts.solanaKey,
      maxPaymentUsd: opts.payments?.maxPaymentUsd,
      maxDailyUsd: opts.payments?.maxDailyUsd,
    });
    this.chains = new ChainService({
      chains: opts.chains,
      rpcUrls: opts.autoinvest?.rpcUrls,
      evmKey: opts.payments?.evmKey,
      solanaKey: opts.solanaKey,
    });
    this.relayTimeoutMs = opts.relayTimeoutMs ?? RELAY_TIMEOUT_MS;
    this.pairingTtlMs = opts.pairingTtlMs ?? PAIRING_TTL_MS;
  }

  assertAllowed(userId: string): void {
    assertWalletUser(userId, this.opts.allowedUsers ?? []);
  }

  /** Reconnects to the relay when links exist, so wallet-side disconnects are noticed. */
  async restore(): Promise<void> {
    if (this.store.links().length > 0) await this.getClient();
  }

  async connect(userId: string): Promise<WalletPairing> {
    this.assertAllowed(userId);
    const attempt = Symbol('pairing');
    this.pending.set(userId, attempt);
    try {
      const client = await this.getClient();
      if (this.currentSession(client, userId)) {
        throw new WalletError('A wallet is already linked. Run `/wallet disconnect` first.');
      }
      const { uri, approval } = await withTimeout(
        client.connect({
          optionalNamespaces: {
            eip155: {
              chains: [WALLET_CHAIN],
              methods: ['personal_sign'],
              events: ['accountsChanged', 'chainChanged'],
            },
          },
        }),
        this.relayTimeoutMs,
        'WalletConnect did not respond. Try again.',
      );
      if (!uri) throw new WalletError('WalletConnect did not return a pairing link. Try again.');
      return { uri, linked: this.finishPairing(client, userId, attempt, approval()) };
    } catch (error) {
      if (this.pending.get(userId) === attempt) this.pending.delete(userId);
      throw error;
    }
  }

  async status(userId: string): Promise<WalletInfo | null> {
    if (!this.store.link(userId)) return null;
    const session = this.currentSession(await this.getClient(), userId);
    if (!session) return null;
    const info = describeSession(session);
    if (!info) {
      throw new WalletError('Your wallet no longer shares an account on Base. Run `/wallet disconnect` and link it again.');
    }
    return info;
  }

  /** Always forgets the link locally; `notified` is false when the wallet could not be told. */
  async disconnect(userId: string): Promise<{ removed: boolean; notified: boolean }> {
    const cancelled = this.pending.delete(userId);
    const link = this.store.link(userId);
    if (!link) return { removed: cancelled, notified: true };
    // Start the client first: startup ends every session that has no link, which would race this disconnect.
    const client = await this.getClient().catch(() => null);
    this.store.removeLink(link.topic);
    return { removed: true, notified: client !== null && (await this.endSession(client, link.topic)) };
  }

  close(): void {
    this.store.close();
  }

  private getClient(): Promise<WalletClient> {
    if (!this.client) {
      const starting = this.startClient();
      this.client = starting;
      starting.catch(() => {
        if (this.client === starting) this.client = null;
      });
    }
    return withTimeout(this.client, this.relayTimeoutMs, 'WalletConnect did not respond. Try again.');
  }

  private async startClient(): Promise<WalletClient> {
    const client = await this.opts.createClient(this.store);
    client.on('session_delete', ({ topic }) => this.store.removeLink(topic));
    client.on('session_expire', ({ topic }) => this.store.removeLink(topic));
    // A session without a link was approved after its pairing was dropped, or failed to disconnect earlier.
    const linked = new Set(this.store.links().map((link) => link.topic));
    for (const session of client.session.getAll()) {
      if (!linked.has(session.topic)) void this.endSession(client, session.topic);
    }
    return client;
  }

  private currentSession(client: WalletClient, userId: string): WalletSession | null {
    const link = this.store.link(userId);
    if (!link) return null;
    const session = client.session.getAll().find((entry) => entry.topic === link.topic);
    if (session && session.expiry * 1000 > Date.now()) return session;
    this.store.removeLink(link.topic);
    return null;
  }

  private async finishPairing(
    client: WalletClient,
    userId: string,
    attempt: symbol,
    approval: Promise<WalletSession>,
  ): Promise<WalletInfo> {
    let settled = false;
    approval.then(
      (session) => {
        if (settled) void this.endSession(client, session.topic);
      },
      () => {},
    );
    try {
      const session = await withTimeout(approval, this.pairingTtlMs, 'The pairing link expired.');
      if (this.pending.get(userId) !== attempt) {
        await this.endSession(client, session.topic);
        throw new WalletError('This pairing was cancelled or replaced by a newer one.');
      }
      const info = describeSession(session);
      if (!info) {
        await this.endSession(client, session.topic);
        throw new WalletError('That wallet did not share an account on Base.');
      }
      this.store.saveLink(userId, session.topic);
      return info;
    } catch (error) {
      if (error instanceof WalletError) throw error;
      throw new WalletError('The pairing was declined or expired.');
    } finally {
      settled = true;
      if (this.pending.get(userId) === attempt) this.pending.delete(userId);
    }
  }

  private async endSession(client: WalletClient, topic: string): Promise<boolean> {
    try {
      await withTimeout(
        client.disconnect({ topic, reason: USER_DISCONNECTED }),
        this.relayTimeoutMs,
        'WalletConnect did not respond.',
      );
      return true;
    } catch {
      return false;
    }
  }
}

export function formatWalletInfo(info: WalletInfo): string {
  return [
    `**${info.walletName}** linked`,
    `Address: \`${info.address}\``,
    'Network: Base',
    `Link expires: <t:${Math.floor(info.expiresAt / 1000)}:R>`,
  ].join('\n');
}
