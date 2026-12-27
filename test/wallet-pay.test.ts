import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { verifyTypedData } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotClient } from '../src/discord/gateway.js';
import { parseFleet } from '../src/fleet/config.js';
import { evmAddressFromPrivateKey } from '../src/tools/wallet/keys.js';
import { PaymentService, formatPaymentRequest, formatPaymentResult, type PaymentOptions } from '../src/tools/wallet/payments.js';
import { WalletError } from '../src/tools/wallet/policy.js';
import { WalletStore } from '../src/tools/wallet/store.js';

const USER = '100000000000000001';
const DISCO = '200000000000000002';
const KEY = `0x${'11'.repeat(32)}`;
const PAY_TO = '0x88A177F34a005B25Cd52D76b1Cc1440E66069F9c';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const TX = `0x${'ab'.repeat(32)}`;
const URL_ = 'https://shop.example/code.txt';

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
const offer = (over: Record<string, unknown> = {}) => ({
  scheme: 'exact',
  network: 'eip155:8453',
  asset: USDC,
  amount: '15000',
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { name: 'USD Coin', version: '2' },
  ...over,
});

function shop(accepts: () => unknown[] = () => [offer()], paid?: () => Response | Promise<Response>) {
  const payments: { signature: `0x${string}`; authorization: Record<string, string> }[] = [];
  const fetchFn = vi.fn(async (_url: string, init: { headers: Headers }) => {
    const header = init.headers.get('PAYMENT-SIGNATURE');
    if (!header) {
      return new Response('{}', {
        status: 402,
        headers: { 'PAYMENT-REQUIRED': encode({ x402Version: 2, resource: { url: URL_ }, accepts: accepts() }) },
      });
    }
    payments.push(JSON.parse(Buffer.from(header, 'base64').toString()).payload);
    if (paid) return paid();
    return new Response('the goods', {
      headers: { 'PAYMENT-RESPONSE': encode({ success: true, transaction: TX, network: 'eip155:8453' }) },
    });
  });
  return { fetchFn, payments };
}

let dir: string;
let store: WalletStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wallet-pay-'));
  store = new WalletStore(join(dir, 'wallet.db'));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const service = (opts: PaymentOptions, allowed = [USER, DISCO]) =>
  new PaymentService(store, allowed, { evmKey: KEY, downloadDir: join(dir, 'files'), ...opts });

describe('PaymentService', () => {
  it('signs the approved terms once and keeps the file', async () => {
    const { fetchFn, payments } = shop();
    const pay = service({ fetchFn });
    const request = await pay.request(URL_, USER);
    expect(payments).toEqual([]);
    expect(formatPaymentRequest(request)).toContain('Pay $0.015 to shop.example?');

    const result = await pay.approve(request.id, USER);
    expect(result.record).toMatchObject({ status: 'paid', transaction: TX });
    expect(result.file?.bytes.toString()).toBe('the goods');
    expect(readFileSync(result.file!.path!, 'utf8')).toBe('the goods');
    expect(statSync(result.file!.path!).mode & 0o777).toBe(0o600);
    expect(store.spentLastDay()).toBe(15000);

    expect(payments).toHaveLength(1);
    const { authorization, signature } = payments[0]!;
    expect(authorization).toMatchObject({ to: PAY_TO, value: '15000' });
    await expect(
      verifyTypedData({
        address: evmAddressFromPrivateKey(KEY) as `0x${string}`,
        domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC },
        types: {
          TransferWithAuthorization: [
            { name: 'from', type: 'address' },
            { name: 'to', type: 'address' },
            { name: 'value', type: 'uint256' },
            { name: 'validAfter', type: 'uint256' },
            { name: 'validBefore', type: 'uint256' },
            { name: 'nonce', type: 'bytes32' },
          ],
        },
        primaryType: 'TransferWithAuthorization',
        message: authorization as never,
        signature,
      }),
    ).resolves.toBe(true);

    await expect(pay.approve(request.id, USER)).rejects.toThrow('already paid');
    expect(payments).toHaveLength(1);
  });

  it('pays once when approved twice at the same time', async () => {
    const { fetchFn, payments } = shop();
    const pay = service({ fetchFn });
    const { id } = await pay.request(URL_, USER);
    const results = await Promise.allSettled([pay.approve(id, USER), pay.approve(id, USER)]);
    expect(results.map((entry) => entry.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(payments).toHaveLength(1);
  });

  it.each([
    ['price', { amount: '15001' }],
    ['payee', { payTo: `0x${'22'.repeat(20)}` }],
    ['transfer method', { extra: { assetTransferMethod: 'permit2' } }],
  ])('signs nothing when the %s changes after approval', async (_name, change) => {
    let current = offer();
    const { fetchFn, payments } = shop(() => [current]);
    const pay = service({ fetchFn });
    const { id } = await pay.request(URL_, USER);
    current = offer(change);
    const result = await pay.approve(id, USER);
    expect(result.record.status).toBe('failed');
    expect(result.detail).toContain('changed after approval');
    expect(formatPaymentResult(result)).toContain('no money moved');
    expect(payments).toEqual([]);
    expect(store.spentLastDay()).toBe(0);
  });

  it('does not count a payment that fails before signing', async () => {
    const { fetchFn, payments } = shop(() => [offer({ extra: {} })]);
    const pay = service({ fetchFn });
    const { id } = await pay.request(URL_, USER);
    expect((await pay.approve(id, USER)).record.status).toBe('failed');
    expect(payments).toEqual([]);
    expect(store.spentLastDay()).toBe(0);
  });

  it.each([
    ['a dropped connection', () => Promise.reject(new Error('socket hang up'))],
    ['a second 402', () => new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': encode({ x402Version: 2, accepts: [offer()] }) } })],
    ['a missing receipt', () => new Response('ok')],
    ['a failed receipt', () => new Response('no', { status: 402, headers: { 'PAYMENT-RESPONSE': encode({ success: false, transaction: '', network: 'eip155:8453' }) } })],
  ])('reports %s after signing as unconfirmed and never signs again', async (_name, paid) => {
    const { fetchFn, payments } = shop(undefined, paid);
    const pay = service({ fetchFn });
    const { id } = await pay.request(URL_, USER);
    const result = await pay.approve(id, USER);
    expect(result.record.status).toBe('uncertain');
    expect(formatPaymentResult(result)).toContain('not confirmed');
    await expect(pay.approve(id, USER)).rejects.toThrow('already uncertain');
    expect(payments).toHaveLength(1);
    expect(store.spentLastDay()).toBe(15000);
  });

  it('enforces the per-payment and 24-hour caps', async () => {
    const { fetchFn, payments } = shop();
    await expect(service({ fetchFn, maxPaymentUsd: 0.01 }).request(URL_, USER)).rejects.toThrow('per-payment cap');
    const pay = service({ fetchFn, maxDailyUsd: 0.02 });
    const first = await pay.request(URL_, USER);
    const second = await pay.request(URL_, USER);
    await pay.approve(first.id, USER);
    await expect(pay.approve(second.id, USER)).rejects.toThrow('24-hour cap');
    expect(payments).toHaveLength(1);
    const day = 24 * 60 * 60 * 1000;
    expect(store.spentLastDay(Date.now() + day)).toBe(15000);
    expect(store.spentLastDay(Date.now() + day + 11 * 60 * 1000)).toBe(0);
  });

  it('refuses expired, cancelled and unauthorized approvals', async () => {
    const { fetchFn, payments } = shop();
    const pay = service({ fetchFn });
    const cancelled = await pay.request(URL_, USER);
    expect(pay.cancel(cancelled.id, USER)).toBe(true);
    await expect(pay.approve(cancelled.id, USER)).rejects.toThrow('already cancelled');
    const request = await pay.request(URL_, USER);
    await expect(pay.approve(request.id, '3')).rejects.toThrow('not authorized');
    vi.useFakeTimers({ toFake: ['Date'], now: request.expiresAt + 1 });
    try {
      await expect(pay.approve(request.id, USER)).rejects.toThrow('expired');
    } finally {
      vi.useRealTimers();
    }
    expect(payments).toEqual([]);
  });

  it('refuses links it cannot or should not pay', async () => {
    const { fetchFn } = shop(() => [
      offer({ network: 'eip155:1' }),
      offer({ asset: `0x${'33'.repeat(20)}` }),
      offer({ scheme: 'upto' }),
      offer({ maxTimeoutSeconds: 86400 }),
    ]);
    const pay = service({ fetchFn });
    await expect(pay.request(URL_, USER)).rejects.toThrow('does not accept USDC on Base');
    await expect(pay.request('http://shop.example/', USER)).rejects.toThrow('Only https');
    await expect(pay.request('https://127.0.0.1/', USER)).rejects.toThrow('not public');
    await expect(pay.request('not a link', USER)).rejects.toBeInstanceOf(WalletError);
    const offline = async () => Promise.reject(new Error('getaddrinfo ENOTFOUND'));
    await expect(service({ fetchFn: offline }).request(URL_, USER)).rejects.toBeInstanceOf(WalletError);
    await expect(service({ fetchFn: async () => new Response('free') }).request(URL_, USER)).rejects.toThrow('HTTP 200');
    await expect(service({ fetchFn, evmKey: undefined }).request(URL_, USER)).rejects.toThrow('no Base wallet');
    await expect(service({ fetchFn }, []).request(URL_, USER)).rejects.toThrow('allowedUsers');
  });
});

describe('payment buttons', () => {
  const bot = (payments: PaymentService) => {
    const client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    (client as unknown as { wallet: unknown }).wallet = {
      payments,
      assertAllowed: (id: string) => {
        if (id !== USER) throw new Error('not authorized');
      },
    };
    return client as unknown as {
      client: { user: { id: string } | null; channels: { fetch: unknown } };
      requestPayment(channelId: string, url: string): Promise<{ id: string }>;
      handlePaymentButton(interaction: ButtonInteraction): Promise<void>;
    };
  };
  const click = (customId: string, userId = USER) => {
    const interaction = {
      customId,
      user: { id: userId },
      guildId: '1',
      reply: vi.fn(async () => {}),
      update: vi.fn(async () => {}),
      editReply: vi.fn(async (_payload: { content: string; files?: { name: string }[] }) => {}),
    };
    return { interaction, as: interaction as unknown as ButtonInteraction };
  };

  it("posts Disco's own request and pays when an allowed person approves", async () => {
    const { fetchFn, payments } = shop();
    const client = bot(service({ fetchFn }));
    const send = vi.fn(async (_message: { content: string }) => {});
    client.client = {
      user: { id: DISCO },
      channels: { fetch: async () => ({ isSendable: () => true, isDMBased: () => false, send }) },
    };
    const { id } = await client.requestPayment('5', URL_);
    expect(send.mock.calls[0]![0].content).toContain(`Requested by <@${DISCO}>`);
    expect(payments).toEqual([]);

    const stranger = click(`pay:approve:${id}`, '3');
    await client.handlePaymentButton(stranger.as);
    expect(stranger.interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
    expect(payments).toEqual([]);

    const owner = click(`pay:approve:${id}`);
    await client.handlePaymentButton(owner.as);
    const reply = owner.interaction.editReply.mock.calls[0]![0];
    expect(reply.content).toContain('Paid $0.015');
    expect(reply.files).toEqual([expect.objectContaining({ name: 'code.txt' })]);
  });

  it("refuses Disco's request when the bot is not listed", async () => {
    const { fetchFn } = shop();
    const client = bot(service({ fetchFn }, [USER]));
    const send = vi.fn();
    client.client = {
      user: { id: DISCO },
      channels: { fetch: async () => ({ isSendable: () => true, isDMBased: () => false, send }) },
    };
    await expect(client.requestPayment('5', URL_)).rejects.toThrow('not authorized');
    expect(send).not.toHaveBeenCalled();
  });

  it('still reports the payment when Discord rejects the file', async () => {
    const { fetchFn } = shop();
    const payments = service({ fetchFn });
    const { id } = await payments.request(URL_, USER);
    const { interaction, as } = click(`pay:approve:${id}`);
    interaction.editReply.mockRejectedValueOnce(new Error('Missing Permissions'));
    await bot(payments).handlePaymentButton(as);
    expect(interaction.editReply.mock.calls.at(-1)![0].content).toMatch(/Paid \$0\.015[\s\S]*could not be attached/);
    expect(readdirSync(join(dir, 'files'))).toHaveLength(1);
  });
});

describe('integrations.wallet caps', () => {
  it('must be positive numbers', () => {
    const bots = [{ name: 'disco', tokenEnv: 'TOKEN' }];
    expect(parseFleet({ bots, integrations: { wallet: { maxPaymentUsd: 5 } } }).integrations?.wallet).toEqual({ maxPaymentUsd: 5 });
    for (const maxDailyUsd of [0, -1, '5', Infinity]) {
      expect(() => parseFleet({ bots, integrations: { wallet: { maxDailyUsd } } })).toThrow('maxDailyUsd');
    }
  });
});
