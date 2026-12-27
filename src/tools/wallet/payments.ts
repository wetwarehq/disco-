import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ExactEvmScheme } from '@x402/evm';
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client, x402HTTPClient } from '@x402/fetch';
import type { PaymentRequired, PaymentRequirements } from '@x402/fetch';
import { privateKeyToAccount } from 'viem/accounts';
import { publicFetch, validateUrl } from '../fetch-url.js';
import { normalizeHexKey } from './keys.js';
import { WalletError, assertWalletUser } from './policy.js';
import type { PaymentRecord, PaymentTerms, WalletStore } from './store.js';

const NETWORK = 'eip155:8453';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDC_UNITS = 1_000_000;
const DEFAULT_CAP_USD = 50;
/** Shorter than the 15 minutes Discord keeps an ephemeral reply editable. */
const APPROVAL_TTL_MS = 10 * 60 * 1000;
const MAX_AUTHORIZATION_SECONDS = 600;
const QUOTE_TIMEOUT_MS = 15_000;
const PAY_TIMEOUT_MS = 90_000;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;

export interface PaymentOptions {
  evmKey?: string;
  maxPaymentUsd?: number;
  maxDailyUsd?: number;
  /** Where paid files are kept, so a failed Discord upload does not lose one. */
  downloadDir?: string;
  fetchFn?: (url: string, init: { headers: Headers; signal: AbortSignal }) => Promise<Response>;
}

export interface PaymentResult {
  record: PaymentRecord;
  file: { bytes: Buffer; name: string; path: string | null } | null;
  detail: string | null;
}

function eligibleOffers(
  url: string,
  accepts: PaymentRequirements[],
): { terms: PaymentTerms; source: PaymentRequirements }[] {
  return accepts.flatMap((source) => {
    const method = source.extra?.assetTransferMethod;
    const amount = /^\d{1,15}$/.test(source.amount) ? Number(source.amount) : 0;
    if (
      source.scheme !== 'exact' ||
      source.network !== NETWORK ||
      source.asset.toLowerCase() !== USDC.toLowerCase() ||
      (method !== undefined && method !== 'eip3009') ||
      !/^0x[0-9a-fA-F]{40}$/.test(source.payTo) ||
      amount === 0 ||
      !(source.maxTimeoutSeconds > 0 && source.maxTimeoutSeconds <= MAX_AUTHORIZATION_SECONDS)
    ) {
      return [];
    }
    const { payTo, maxTimeoutSeconds } = source;
    return [{ source, terms: { url, network: NETWORK, asset: USDC, payTo, amount, maxTimeoutSeconds } }];
  });
}

function sameTerms(a: PaymentTerms, b: PaymentTerms): boolean {
  return (
    a.payTo.toLowerCase() === b.payTo.toLowerCase() &&
    a.amount === b.amount &&
    a.maxTimeoutSeconds === b.maxTimeoutSeconds
  );
}

function fileName(response: Response, url: string): string {
  const header = /filename="?([^";]+)/i.exec(response.headers.get('content-disposition') ?? '')?.[1];
  const raw = header ?? new URL(url).pathname.split('/').pop() ?? '';
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(-80) || 'download';
}

function settledTransaction(response: Response): string | null {
  try {
    const settled = decodePaymentResponseHeader(response.headers.get('PAYMENT-RESPONSE') ?? '');
    return settled.success === true && /^0x[0-9a-fA-F]{64}$/.test(settled.transaction) ? settled.transaction : null;
  } catch {
    return null;
  }
}

/** Pays x402 links in USDC on Base from Disco's own wallet, once a person approves the exact terms. */
export class PaymentService {
  readonly maxPayment: number;
  readonly maxDaily: number;
  private fetchFn: NonNullable<PaymentOptions['fetchFn']>;

  constructor(
    private store: WalletStore,
    private allowedUsers: string[],
    private opts: PaymentOptions = {},
  ) {
    this.maxPayment = Math.round((opts.maxPaymentUsd ?? DEFAULT_CAP_USD) * USDC_UNITS);
    this.maxDaily = Math.round((opts.maxDailyUsd ?? DEFAULT_CAP_USD) * USDC_UNITS);
    this.fetchFn = opts.fetchFn ?? ((url, init) => publicFetch(url, init, MAX_DOWNLOAD_BYTES));
  }

  /** Reads a link's price without paying and stores it for approval. */
  async request(rawUrl: string, requestedBy: string): Promise<PaymentRecord> {
    assertWalletUser(requestedBy, this.allowedUsers);
    this.signer();
    let parsed: URL;
    try {
      parsed = validateUrl(rawUrl.trim());
    } catch (error) {
      throw new WalletError(error instanceof Error ? error.message : 'invalid URL');
    }
    if (parsed.protocol !== 'https:') throw new WalletError('Only https links can be paid.');
    parsed.hash = '';
    const url = parsed.href;
    let response: Response;
    try {
      response = await this.fetchFn(url, { headers: new Headers(), signal: AbortSignal.timeout(QUOTE_TIMEOUT_MS) });
    } catch (error) {
      throw new WalletError(`That link could not be read: ${error instanceof Error ? error.message : 'request failed'}`);
    }
    if (response.status !== 402) {
      throw new WalletError(`That link did not ask for payment (HTTP ${response.status}).`);
    }
    const [offer] = eligibleOffers(url, this.readOffer(response).accepts).sort(
      (a, b) => a.terms.amount - b.terms.amount,
    );
    if (!offer) throw new WalletError('That link does not accept USDC on Base in a form Disco can pay.');
    if (offer.terms.amount > this.maxPayment) {
      throw new WalletError(
        `It costs ${formatUsdc(offer.terms.amount)}, over the ${formatUsdc(this.maxPayment)} per-payment cap.`,
      );
    }
    return this.store.createPayment(randomUUID(), offer.terms, requestedBy, APPROVAL_TTL_MS);
  }

  cancel(id: string, userId: string): boolean {
    assertWalletUser(userId, this.allowedUsers);
    return this.store.cancelPayment(id);
  }

  /** Signs at most one payment. Once signed, anything short of a confirmed settlement is `uncertain`. */
  async approve(id: string, userId: string): Promise<PaymentResult> {
    assertWalletUser(userId, this.allowedUsers);
    const account = this.signer();
    const claimed = this.store.claimPayment(id, userId, this.maxDaily);
    if (typeof claimed === 'string') throw new WalletError(claimed);
    const { terms } = claimed;

    let signed = false;
    const client = new x402Client((_version, accepts) => {
      const match = eligibleOffers(terms.url, accepts).find((offer) => sameTerms(offer.terms, terms));
      if (!match) throw new WalletError('The price or payee changed after approval.');
      return match.source;
    });
    client.register(
      NETWORK,
      new ExactEvmScheme({
        address: account.address,
        signTypedData: async (message) => {
          if (signed) throw new WalletError('This payment was already signed once.');
          signed = true;
          return account.signTypedData(message as Parameters<typeof account.signTypedData>[0]);
        },
      }),
    );
    client.setSpendControls({
      allowedAssets: [{ network: NETWORK, asset: USDC, maxAmountPerPayment: String(this.maxPayment) }],
    });

    const signal = AbortSignal.timeout(PAY_TIMEOUT_MS);
    const pay = wrapFetchWithPayment((input, init) => {
      const request = new Request(input, init);
      return this.fetchFn(request.url, { headers: request.headers, signal });
    }, client);

    let response: Response;
    try {
      response = await pay(terms.url);
    } catch (thrown) {
      const error = thrown instanceof Error && thrown.cause instanceof WalletError ? thrown.cause : thrown;
      return {
        record: this.store.finishPayment(id, signed ? 'uncertain' : 'failed', null),
        file: null,
        detail: error instanceof Error ? error.message.replace(/[`\n]/g, ' ').slice(0, 300) : null,
      };
    }
    const transaction = settledTransaction(response);
    const status = !signed ? 'failed' : transaction ? 'paid' : 'uncertain';
    return {
      record: this.store.finishPayment(id, status, transaction),
      file: response.ok ? await this.keepFile(id, response, terms.url) : null,
      detail: response.ok ? null : `The site answered HTTP ${response.status}.`,
    };
  }

  private signer() {
    if (!this.opts.evmKey) throw new WalletError('Disco has no Base wallet yet (DISCO_WALLET_EVM_KEY is not set).');
    return privateKeyToAccount(`0x${normalizeHexKey(this.opts.evmKey).toString('hex')}`);
  }

  private readOffer(response: Response): PaymentRequired {
    try {
      return new x402HTTPClient(new x402Client()).getPaymentRequiredResponse((name) => response.headers.get(name));
    } catch {
      throw new WalletError('That link asks for payment, but not with x402 v2.');
    }
  }

  private async keepFile(id: string, response: Response, url: string): Promise<PaymentResult['file']> {
    const bytes = Buffer.from(await response.arrayBuffer());
    const name = fileName(response, url);
    if (!this.opts.downloadDir) return { bytes, name, path: null };
    const path = join(this.opts.downloadDir, `${id}-${name}`);
    try {
      await mkdir(this.opts.downloadDir, { recursive: true, mode: 0o700 });
      await writeFile(path, bytes, { mode: 0o600 });
      return { bytes, name, path };
    } catch {
      return { bytes, name, path: null };
    }
  }
}

export function formatUsdc(units: number): string {
  return `$${(units / USDC_UNITS).toFixed(6).replace(/0{1,4}$/, '')}`;
}

export function formatPaymentRequest(record: PaymentRecord): string {
  const { terms } = record;
  const url = terms.url.replace(/`/g, '%60');
  return [
    `**Pay ${formatUsdc(terms.amount)} to ${new URL(terms.url).hostname}?**`,
    `Link: \`${url.length > 900 ? `${url.slice(0, 900)}…` : url}\``,
    `Pay to: \`${terms.payTo}\``,
    `From: Disco's wallet, USDC on Base. Requested by <@${record.requestedBy}>.`,
    `Expires <t:${Math.floor(record.expiresAt / 1000)}:R>.`,
  ].join('\n');
}

export function formatPaymentResult({ record, file, detail }: PaymentResult): string {
  const amount = formatUsdc(record.terms.amount);
  const host = new URL(record.terms.url).hostname;
  const headline =
    record.status === 'paid'
      ? `**Paid ${amount} to ${host}.**`
      : record.status === 'uncertain'
        ? `**The ${amount} payment to ${host} was signed but not confirmed.** It may still go through. Check Disco's wallet before paying again.`
        : '**Not paid.** Nothing was signed, so no money moved.';
  return [
    headline,
    ...(record.transaction ? [`<https://basescan.org/tx/${record.transaction}>`] : []),
    ...(detail ? [detail] : []),
    ...(file?.path ? [`Saved on the host as \`${file.path}\`.`] : []),
  ].join('\n');
}
