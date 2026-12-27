import { encodeFunctionData, parseAbi } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFleet } from '../src/fleet/config.js';
import { AUTO_USER, AutoInvestService, MAIN_PAYOUT, type AutoInvestConfig } from '../src/tools/wallet/autoinvest/index.js';
import { MessageFlags, type ButtonInteraction, type ChatInputCommandInteraction } from 'discord.js';
import { BotClient } from '../src/discord/gateway.js';
import { EvmVenue, KYBER_ROUTER, checkSwapCalldata } from '../src/tools/wallet/autoinvest/evm.js';
import {
  SOLANA_USDC,
  associatedTokenAddress,
  base58Decode,
  checkSimulation,
  parseSwapTransaction,
} from '../src/tools/wallet/autoinvest/solana.js';
import { SwapReverted, fetchJson, type FetchFn, type Quote, type Venue } from '../src/tools/wallet/autoinvest/venue.js';
import { base58Encode } from '../src/tools/wallet/keys.js';
import { WalletError } from '../src/tools/wallet/policy.js';
import { WalletStore } from '../src/tools/wallet/store.js';

const USER = '100000000000000001';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const WETH = '0x4200000000000000000000000000000000000006';
const MID = '0x00000000000000000000000000000000000000aa';
const TX = `0x${'ab'.repeat(32)}`;
const HOUR = 60 * 60 * 1000;

const config: AutoInvestConfig = {
  targets: {
    WETH: { chain: 'base', address: WETH, decimals: 18 },
    DCA: { chain: 'base', address: MID, decimals: 6, auto: { budgetUsd: 10, everyHours: 24 } },
  },
};

function venue(over: Partial<Venue> & { out?: () => bigint; hops?: Quote['hops']; impactBps?: number } = {}) {
  const out = over.out ?? (() => 1000n);
  const fake = {
    name: 'Base',
    usdc: USDC,
    explorer: (tx: string) => `https://basescan.org/tx/${tx}`,
    prepare: vi.fn(async () => {}),
    quote: vi.fn(async (target, _amount, slippageBps): Promise<Quote> => ({
      expectedOut: out(),
      minOut: (out() * BigInt(10_000 - slippageBps)) / 10_000n,
      hops: over.hops ?? [{ from: USDC.toLowerCase(), to: target.address.toLowerCase(), via: 'pool' }],
      impactBps: over.impactBps ?? 5,
      raw: null,
    })),
    swap: vi.fn(async (_target, _amount, _quote, _floor, hooks) => {
      hooks.signing();
      hooks.sent(TX);
      return { transaction: TX, received: 995n };
    }),
    ...over,
  } satisfies Venue;
  return fake;
}

let store: WalletStore;
beforeEach(() => {
  store = new WalletStore(':memory:');
});
afterEach(() => store.close());

const service = (base: Venue, allowed = [USER], extra: Partial<AutoInvestConfig> = {}) =>
  new AutoInvestService(store, allowed, { config: { ...config, ...extra }, venues: { base } });

describe('autoinvest requests', () => {
  it('quotes an allowlisted ticker and buys it once approved', async () => {
    const base = venue();
    const invest = service(base);
    const run = await invest.request({ ticker: '$weth', budgetUsd: 5 }, USER);
    expect(run).toMatchObject({ status: 'pending', terms: { ticker: 'WETH', amount: 5_000_000, expectedOut: '1000', minOut: '990' } });
    expect(invest.formatRequest(run)).toContain('**Buy WETH with $5.00 on Base?**');
    expect(invest.formatRequest(run)).toContain('- USDC → WETH (pool)');
    expect(base.swap).not.toHaveBeenCalled();

    const result = await invest.approve(run.id, USER);
    expect(result.record).toMatchObject({ status: 'paid', transaction: TX, received: '995' });
    expect(vi.mocked(base.swap).mock.calls[0]![3]).toBe(990n);
    expect(vi.mocked(base.quote).mock.calls.at(-1)![2]).toBe(50);
    expect(invest.formatResult(result)).toContain(`<https://basescan.org/tx/${TX}>`);
    await expect(invest.approve(run.id, USER)).rejects.toThrow('already paid');
    expect(base.swap).toHaveBeenCalledOnce();
  });

  it('fails closed for unknown tickers, strangers and empty allowlists', async () => {
    const invest = service(venue());
    await expect(invest.request({ ticker: 'PEPE', budgetUsd: 5 }, USER)).rejects.toThrow('not on the allowlist');
    await expect(invest.request({ ticker: 'WETH', budgetUsd: 5 }, '999')).rejects.toThrow('not authorized');
    await expect(service(venue(), []).request({ ticker: 'WETH', budgetUsd: 5 }, USER)).rejects.toThrow('/wallet is off');
    const off = new AutoInvestService(store, [USER], { venues: { base: venue() } });
    await expect(off.request({ ticker: 'WETH', budgetUsd: 5 }, USER)).rejects.toThrow('Investing is off');
    expect(off.status()).toContain('Investing is off');
    expect(off.scheduled).toBe(false);
    expect(invest.scheduled).toBe(true);
    expect(invest.tickers()).toEqual(['WETH', 'DCA']);
  });

  it('refuses budgets over the cap, long routes and costly routes', async () => {
    await expect(service(venue()).request({ ticker: 'WETH', budgetUsd: 51 }, USER)).rejects.toThrow('cap per run');
    await expect(service(venue()).request({ ticker: 'WETH', budgetUsd: 0 }, USER)).rejects.toThrow('above zero');
    const hops = [
      { from: USDC, to: MID, via: 'a' },
      { from: MID, to: WETH, via: 'b' },
    ];
    await expect(service(venue({ hops })).request({ ticker: 'WETH', budgetUsd: 5, maxHops: 1 }, USER)).rejects.toThrow('2 hops, over the limit of 1');
    expect((await service(venue({ hops })).request({ ticker: 'WETH', budgetUsd: 5 }, USER)).terms.hops).toHaveLength(2);
    await expect(service(venue({ impactBps: 300 })).request({ ticker: 'WETH', budgetUsd: 5 }, USER)).rejects.toThrow('price impact');
    await expect(
      service(venue({ hops: [{ from: MID, to: WETH, via: 'a' }] })).request({ ticker: 'WETH', budgetUsd: 5 }, USER),
    ).rejects.toThrow('does not start from USDC');
  });

  it('signs nothing when the price moved past the approved minimum', async () => {
    let out = 1000n;
    const base = venue({ out: () => out });
    const invest = service(base);
    const run = await invest.request({ ticker: 'WETH', budgetUsd: 5 }, USER);
    out = 985n;
    const result = await invest.approve(run.id, USER);
    expect(result.record.status).toBe('failed');
    expect(result.detail).toContain('price moved');
    expect(base.swap).not.toHaveBeenCalled();
    expect(store.spentLastDay()).toBe(0);
  });

  it('marks a signed but unconfirmed swap uncertain, and a failed one as not bought', async () => {
    const lost = venue({
      swap: vi.fn(async (_t, _a, _q, _f, hooks) => {
        hooks.signing();
        hooks.sent(TX);
        throw new Error('timeout');
      }),
    });
    const invest = service(lost);
    const run = await invest.request({ ticker: 'WETH', budgetUsd: 30 }, USER);
    const result = await invest.approve(run.id, USER);
    expect(result.record).toMatchObject({ status: 'uncertain', transaction: TX });
    expect(invest.formatResult(result)).toContain('signed but not confirmed');
    expect(store.spentLastDay()).toBe(30_000_000);

    const reverted = service(
      venue({
        swap: vi.fn(async (_t, _a, _q, _f, hooks) => {
          hooks.signing();
          throw new SwapReverted(TX);
        }),
      }),
    );
    const second = await reverted.request({ ticker: 'WETH', budgetUsd: 5 }, USER);
    expect((await reverted.approve(second.id, USER)).record).toMatchObject({ status: 'failed', transaction: TX });

    const unsigned = service(venue({ swap: vi.fn(async () => Promise.reject(new WalletError('refused'))) }));
    const third = await unsigned.request({ ticker: 'WETH', budgetUsd: 5 }, USER);
    expect((await unsigned.approve(third.id, USER)).record).toMatchObject({ status: 'failed', transaction: null });
    expect(store.spentLastDay()).toBe(30_000_000);
  });

  it('shares the 24-hour cap with x402 payments, and can be cancelled', async () => {
    const invest = service(venue());
    const terms = { url: 'https://shop.example/a', network: 'eip155:8453', asset: USDC, payTo: MID, amount: 30_000_000, maxTimeoutSeconds: 300 };
    store.createPayment('p1', terms, USER, 60_000);
    expect(typeof store.claimPayment('p1', USER, 50_000_000)).toBe('object');
    const run = await invest.request({ ticker: 'WETH', budgetUsd: 25 }, USER);
    await expect(invest.approve(run.id, USER)).rejects.toThrow('24-hour cap');
    expect(invest.cancel(run.id, USER)).toBe(true);
    await expect(invest.approve(run.id, USER)).rejects.toThrow('already cancelled');
  });
});

describe('scheduled autoinvest', () => {
  it('buys each due target once per interval, and not while paused', async () => {
    const base = venue();
    const invest = service(base);
    const now = 1_000 * HOUR;
    const [first] = await invest.tick(now);
    expect(first!.record).toMatchObject({ status: 'paid', requestedBy: AUTO_USER, terms: { ticker: 'DCA', amount: 10_000_000 } });
    expect(await invest.tick(now + 23 * HOUR)).toEqual([]);
    invest.setPaused(true, USER);
    expect(await invest.tick(now + 25 * HOUR)).toEqual([]);
    expect(invest.status()).toContain('**paused**');
    invest.setPaused(false, USER);
    expect(await invest.tick(now + 25 * HOUR)).toHaveLength(1);
    expect(base.swap).toHaveBeenCalledTimes(2);
    expect(() => invest.setPaused(true, '999')).toThrow('not authorized');
    expect(await service(venue(), []).tick(now + 99 * HOUR)).toEqual([]);
  });

  it('halts a ticker after an unconfirmed swap until someone resumes it', async () => {
    const base = venue({
      swap: vi.fn(async (_t, _a, _q, _f, hooks) => {
        hooks.signing();
        throw new Error('timeout');
      }),
    });
    const invest = service(base);
    const [result] = await invest.tick(HOUR * 1000);
    expect(result!.record.status).toBe('uncertain');
    expect(invest.formatResult(result!)).toContain('Scheduled buying of DCA is paused');
    expect(invest).toMatchObject({ paused: false, held: true });
    expect(await invest.tick(HOUR * 2000)).toEqual([]);
    invest.setPaused(false, USER);
    expect(await invest.tick(HOUR * 2000)).toHaveLength(1);
  });

  it('reports a run that could not start and waits for the next interval', async () => {
    const base = venue({ prepare: vi.fn(async () => Promise.reject(new WalletError('too little USDC'))) });
    const invest = service(base);
    const [result] = await invest.tick(HOUR * 1000);
    expect(result).toMatchObject({ record: { status: 'failed' }, detail: 'too little USDC' });
    expect(await invest.tick(HOUR * 1000.5)).toEqual([]);
    expect(base.prepare).toHaveBeenCalledOnce();
    expect(await invest.tick(HOUR * 1001)).toEqual([]);
    expect(base.prepare).toHaveBeenCalledTimes(2);
  });
});

describe('autoinvest safety around restarts and pauses', () => {
  it('stops a sweep that is paused midway, and runs swaps one at a time', async () => {
    let active = 0;
    let most = 0;
    let invest: AutoInvestService;
    const base = venue({
      swap: vi.fn(async (_t, _a, _q, _f, hooks) => {
        hooks.signing();
        most = Math.max(most, (active += 1));
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        invest.setPaused(true, USER);
        return { transaction: TX, received: 1n };
      }),
    });
    const second = { chain: 'base' as const, address: '0x00000000000000000000000000000000000000bb', decimals: 6, auto: { budgetUsd: 1, everyHours: 1 } };
    invest = service(base, [USER], { targets: { ...config.targets, TWO: second } });
    const [a, b] = await Promise.all([invest.request({ ticker: 'WETH', budgetUsd: 1 }, USER), invest.request({ ticker: 'WETH', budgetUsd: 1 }, USER)]);
    invest.setPaused(true, USER);
    await Promise.all([invest.approve(a.id, USER), invest.approve(b.id, USER)]);
    expect(most).toBe(1);
    invest.setPaused(false, USER);
    expect(await invest.tick(HOUR * 1000)).toHaveLength(1);
  });

  it('treats a run cut off by a restart as unconfirmed and halts its schedule', async () => {
    const hang = venue({
      swap: vi.fn(async (_t, _a, _q, _f, hooks) => {
        hooks.signing();
        hooks.sent(TX);
        return new Promise<never>(() => {});
      }),
    });
    void service(hang).tick(HOUR * 1000);
    await vi.waitFor(() => expect(hang.swap).toHaveBeenCalled());
    const restarted = service(venue());
    expect(store.recentInvests()[0]).toMatchObject({ status: 'uncertain', transaction: TX });
    expect(await restarted.tick(HOUR * 2000)).toEqual([]);
    expect(store.spentLastDay()).toBe(10_000_000);
  });

  it('fails a run that a restart cut off before signing, without counting it as spent', async () => {
    const stuck = venue({ quote: vi.fn(() => new Promise<never>(() => {})) as never });
    const invest = service(stuck);
    const run = await service(venue()).request({ ticker: 'WETH', budgetUsd: 20 }, USER);
    void invest.approve(run.id, USER);
    await vi.waitFor(() => expect(stuck.quote).toHaveBeenCalled());
    expect(store.spentLastDay()).toBe(20_000_000);
    service(venue());
    expect(store.invest(run.id)).toMatchObject({ status: 'failed', transaction: null });
    expect(store.spentLastDay()).toBe(0);
  });

  it('does not sign a scheduled run that was paused while it waited its turn', async () => {
    let release = () => {};
    const base = venue();
    vi.mocked(base.swap).mockImplementationOnce(async (_t, _a, _q, _f, hooks) => {
      hooks.signing();
      await new Promise<void>((resolve) => (release = resolve));
      return { transaction: TX, received: 1n };
    });
    const invest = service(base);
    const manual = await invest.request({ ticker: 'WETH', budgetUsd: 1 }, USER);
    const first = invest.approve(manual.id, USER);
    await vi.waitFor(() => expect(base.swap).toHaveBeenCalledOnce());
    const sweep = invest.tick(HOUR * 1000);
    await new Promise((resolve) => setTimeout(resolve, 5));
    invest.setPaused(true, USER);
    release();
    await first;
    const [result] = await sweep;
    expect(result).toMatchObject({ record: { status: 'failed' }, detail: expect.stringContaining('paused') });
    expect(base.swap).toHaveBeenCalledOnce();
  });
});

describe('/wallet invest', () => {
  const bot = (invest: AutoInvestService) => {
    const client = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
    (client as unknown as { wallet: unknown }).wallet = {
      autoinvest: invest,
      assertAllowed: (id: string) => {
        if (id !== USER) throw new Error('not authorized');
      },
    };
    return client as unknown as {
      handleWalletCommand(interaction: ChatInputCommandInteraction): Promise<void>;
      handleInvestButton(interaction: ButtonInteraction): Promise<void>;
    };
  };
  const slash = (options: { ticker?: string; usd?: number }) => {
    const interaction = {
      user: { id: USER },
      guildId: '1',
      options: {
        getSubcommand: () => 'invest',
        getString: () => options.ticker ?? null,
        getNumber: () => options.usd ?? null,
      },
      deferReply: vi.fn(async () => {}),
      editReply: vi.fn(async (_payload: { content: string; components: { components: { data: { custom_id: string } }[] }[] }) => {}),
    };
    return { interaction, as: interaction as unknown as ChatInputCommandInteraction };
  };
  const ids = (payload: { components: { components: { data: { custom_id: string } }[] }[] }) =>
    payload.components.flatMap((row) => row.components.map((button) => button.data.custom_id));

  it('shows status with a pause button when empty, and a buy card with a ticker and amount', async () => {
    const client = bot(service(venue()));
    const status = slash({});
    await client.handleWalletCommand(status.as);
    const shown = status.interaction.editReply.mock.calls[0]![0];
    expect(shown.content).toContain('**Invest**');
    expect(ids(shown)).toEqual(['invest:pause']);

    const half = slash({ ticker: 'WETH' });
    await client.handleWalletCommand(half.as);
    expect(half.interaction.editReply.mock.calls[0]![0].content).toContain('Add `usd`');

    const buy = slash({ ticker: 'WETH', usd: 5 });
    await client.handleWalletCommand(buy.as);
    const card = buy.interaction.editReply.mock.calls[0]![0];
    expect(card.content).toContain('**Buy WETH with $5.00 on Base?**');
    expect(ids(card)).toEqual([expect.stringMatching(/^invest:approve:/), expect.stringMatching(/^invest:cancel:/)]);
  });

  it('pauses and resumes scheduled buying from the status button, for allowed people only', async () => {
    const invest = service(venue());
    const client = bot(invest);
    const click = (customId: string, userId = USER) => {
      const interaction = { customId, user: { id: userId }, guildId: '1', reply: vi.fn(async () => {}), update: vi.fn(async (_p: never) => {}) };
      return { interaction, as: interaction as unknown as ButtonInteraction };
    };
    const stranger = click('invest:pause', '3');
    await client.handleInvestButton(stranger.as);
    expect(stranger.interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
    expect(invest.paused).toBe(false);

    const pause = click('invest:pause');
    await client.handleInvestButton(pause.as);
    expect(invest.paused).toBe(true);
    expect(ids(pause.interaction.update.mock.calls[0]![0])).toEqual(['invest:resume']);
    await client.handleInvestButton(click('invest:resume').as);
    expect(invest.paused).toBe(false);
  });
});

describe('/wallet retrieve', () => {
  const PAYOUT = MAIN_PAYOUT;
  const seller = (over: Record<string, unknown> = {}) => ({
    ...venue(),
    holding: vi.fn(async () => 2000n),
    quoteSell: vi.fn(async (target: { address: string }, _tokens: bigint, slippageBps: number): Promise<Quote> => ({
      expectedOut: 4_000_000n,
      minOut: (4_000_000n * BigInt(10_000 - slippageBps)) / 10_000n,
      hops: [{ from: target.address.toLowerCase(), to: USDC.toLowerCase(), via: 'pool' }],
      impactBps: 5,
      raw: null,
    })),
    sell: vi.fn(async (_target, _tokens, _quote, _floor, _payout, hooks) => {
      hooks.signing();
      hooks.sent(TX);
      return { transaction: TX, received: 3_990_000n };
    }),
    ...over,
  });

  it('sells the whole holding to the payout wallet once approved, outside the spend cap', async () => {
    const base = seller();
    const invest = service(base, [USER], { payoutAddresses: [PAYOUT] });
    const run = await invest.requestRetrieve('weth', USER);
    expect(run.terms).toMatchObject({ amount: 0, expectedOut: '4000000', minOut: '3960000', sell: { tokens: '2000', payout: PAYOUT } });
    const card = invest.formatRequest(run);
    expect(card).toContain('**Sell ');
    expect(card).toContain('Expected: $4.00 USDC, at least $3.96.');
    expect(card).toContain(`Paid to: \`${PAYOUT}\``);
    expect(card).toContain('- WETH → USDC (pool)');
    expect(base.sell).not.toHaveBeenCalled();

    const result = await invest.approve(run.id, USER);
    expect(result.record).toMatchObject({ status: 'paid', transaction: TX, received: '3990000' });
    const call = vi.mocked(base.sell).mock.calls[0]!;
    expect([call[1], call[3], call[4]]).toEqual([2000n, 3_960_000n, PAYOUT]);
    expect(base.swap).not.toHaveBeenCalled();
    expect(invest.formatResult(result)).toContain(`for $3.99 USDC, paid to \`${PAYOUT}\``);
    expect(invest.status()).toContain('sold for $3.99');
    expect(store.spentLastDay()).toBe(0);
    await expect(invest.approve(run.id, USER)).rejects.toThrow('already paid');
  });

  it('shows a minimum it can keep and ignores the spend cap', async () => {
    const odd = { quoteSell: async () => ({ expectedOut: 4_000_000n, minOut: 3_966_000n, hops: [{ from: WETH, to: USDC, via: 'a' }], impactBps: 0, raw: null }) };
    const invest = service(seller(odd));
    const run = await invest.requestRetrieve('WETH', USER);
    expect(invest.formatRequest(run)).toContain('at least $3.96.');
    const store = new WalletStore(':memory:');
    const sale = store.createInvest('sale', run.terms, USER, 60_000);
    expect(store.claimInvest(sale.id, USER, 0)).toMatchObject({ status: 'paying' });
    const buy = store.createInvest('buy', { ...run.terms, amount: 1, sell: undefined }, USER, 60_000);
    expect(store.claimInvest(buy.id, USER, 0)).toContain('24-hour cap');
  });

  it('fails closed without a listed payout wallet, a holding, a selling venue or authorization', async () => {
    expect((await service(seller()).requestRetrieve('WETH', USER)).terms.sell?.payout).toBe(MAIN_PAYOUT);
    await expect(service(venue(), [USER], { payoutAddresses: [PAYOUT] }).requestRetrieve('WETH', USER)).rejects.toThrow('not available on Base');
    const on = (over: Record<string, unknown> = {}) => service(seller(over), [USER], { payoutAddresses: [PAYOUT] });
    await expect(on({ holding: async () => 0n }).requestRetrieve('WETH', USER)).rejects.toThrow('holds no WETH');
    await expect(on().requestRetrieve('PEPE', USER)).rejects.toThrow('not on the allowlist');
    await expect(on().requestRetrieve('WETH', '999')).rejects.toThrow('not authorized');
    await expect(on().requestRetrieve('WETH', USER, MID)).rejects.toThrow('not an allowed payout wallet');
    const two = service(seller(), [USER], { payoutAddresses: [PAYOUT, MID.toUpperCase().replace('0X', '0x')] });
    expect((await two.requestRetrieve('WETH', USER, ` ${MID} `)).terms.sell?.payout.toLowerCase()).toBe(MID);
    expect((await two.requestRetrieve('WETH', USER)).terms.sell?.payout).toBe(PAYOUT);
    const backwards = { quoteSell: async () => ({ expectedOut: 1n, minOut: 1n, hops: [{ from: USDC, to: WETH, via: 'a' }], impactBps: 0, raw: null }) };
    await expect(on(backwards).requestRetrieve('WETH', USER)).rejects.toThrow('does not start from WETH');
  });

  it('signs nothing when the payout wallet, the holding or the price changed after the quote', async () => {
    const base = seller();
    const run = await service(base, [USER], { payoutAddresses: [MID] }).requestRetrieve('WETH', USER, MID);
    const moved = await service(base, [USER]).approve(run.id, USER);
    expect(moved).toMatchObject({ record: { status: 'failed' }, detail: expect.stringContaining('not an allowed payout wallet') });

    const less = seller();
    const invest = service(less, [USER], { payoutAddresses: [PAYOUT] });
    const second = await invest.requestRetrieve('WETH', USER);
    less.holding.mockResolvedValue(1999n);
    expect((await invest.approve(second.id, USER)).detail).toContain('no longer holds');

    const cheap = seller();
    const third = await service(cheap, [USER], { payoutAddresses: [PAYOUT] }).requestRetrieve('WETH', USER);
    cheap.quoteSell.mockImplementation(async () => ({ expectedOut: 3_000_000n, minOut: 2_970_000n, hops: [{ from: WETH.toLowerCase(), to: USDC.toLowerCase(), via: 'pool' }], impactBps: 5, raw: null }));
    expect((await service(cheap, [USER], { payoutAddresses: [PAYOUT] }).approve(third.id, USER)).detail).toContain('price moved');
    expect(base.sell).not.toHaveBeenCalled();
    expect(less.sell).not.toHaveBeenCalled();
    expect(cheap.sell).not.toHaveBeenCalled();
  });

  it('marks a signed but unconfirmed sale uncertain', async () => {
    const base = seller({
      sell: vi.fn(async (_t, _n, _q, _f, _p, hooks) => {
        hooks.signing();
        throw new Error('timeout');
      }),
    });
    const invest = service(base, [USER], { payoutAddresses: [PAYOUT] });
    const result = await invest.approve((await invest.requestRetrieve('WETH', USER)).id, USER);
    expect(result.record.status).toBe('uncertain');
    expect(invest.formatResult(result)).toContain('signed but not confirmed');
  });

  it('quotes a BNB Chain sale in USDC millionths and rejects a bad payout address', async () => {
    const usdc = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d';
    const fetchFn = vi.fn(async (url: string) => {
      const amountIn = new URL(url).searchParams.get('amountIn');
      const routeSummary = {
        tokenIn: WETH, tokenOut: usdc, amountIn, amountOut: '4999999999999999999', amountInUsd: '5', amountOutUsd: '4.99',
        route: [[{ tokenIn: WETH, tokenOut: usdc, exchange: 'pancake' }]],
      };
      return new Response(JSON.stringify({ data: { routeSummary, routerAddress: KYBER_ROUTER } }));
    });
    const bnb = new EvmVenue({ chain: 'bsc', evmKey: `0x${'11'.repeat(32)}`, fetchFn });
    const quote = await bnb.quoteSell({ ticker: 'X', chain: 'bsc', address: WETH, decimals: 18 }, 7n, 100);
    expect(new URL(fetchFn.mock.calls[0]![0]).searchParams.get('tokenIn')).toBe(WETH);
    expect(quote).toMatchObject({ expectedOut: 4_999_999n, minOut: 4_949_999n });
    const parse = (payoutAddress: unknown) => parseFleet({ bots: [{ name: 'disco', tokenEnv: 'TOKEN' }], integrations: { wallet: { autoinvest: { payoutAddresses: payoutAddress } } } });
    expect(parse([PAYOUT]).integrations?.wallet?.autoinvest?.payoutAddresses).toEqual([PAYOUT]);
    expect(() => parse(['0x123'])).toThrow('payoutAddresses');
    expect(() => parse(PAYOUT)).toThrow('payoutAddresses');
  });
});

describe('BNB Chain USDC', () => {
  it('is quoted in its own 18 decimals', async () => {
    const usdc = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d';
    const fetchFn = vi.fn(async (url: string) => {
      const amountIn = new URL(url).searchParams.get('amountIn');
      const routeSummary = {
        tokenIn: usdc, tokenOut: WETH, amountIn, amountOut: '1000', amountInUsd: '5', amountOutUsd: '4.99',
        route: [[{ tokenIn: usdc, tokenOut: WETH, exchange: 'pancake' }]],
      };
      return new Response(JSON.stringify({ data: { routeSummary, routerAddress: KYBER_ROUTER } }));
    });
    const bnb = new EvmVenue({ chain: 'bsc', evmKey: `0x${'11'.repeat(32)}`, fetchFn });
    const quote = await bnb.quote({ ticker: 'X', chain: 'bsc', address: WETH, decimals: 18 }, 5_000_000n, 100);
    expect(new URL(fetchFn.mock.calls[0]![0]).searchParams.get('amountIn')).toBe('5000000000000000000');
    expect(quote).toMatchObject({ expectedOut: 1000n, minOut: 990n, impactBps: 20 });
  });
});

describe('router calldata check', () => {
  const abi = parseAbi([
    'struct SwapDescriptionV2 { address srcToken; address dstToken; address[] srcReceivers; uint256[] srcAmounts; address[] feeReceivers; uint256[] feeAmounts; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; bytes permit; }',
    'struct SwapExecutionParams { address callTarget; address approveTarget; bytes targetData; SwapDescriptionV2 desc; bytes clientData; }',
    'function swap(SwapExecutionParams execution) payable returns (uint256 returnAmount, uint256 gasUsed)',
  ]);
  const owner = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';
  const data = (over: Record<string, unknown> = {}) =>
    encodeFunctionData({
      abi,
      functionName: 'swap',
      args: [
        {
          callTarget: MID,
          approveTarget: MID,
          targetData: '0x',
          clientData: '0x',
          desc: {
            srcToken: USDC,
            dstToken: WETH,
            srcReceivers: [],
            srcAmounts: [],
            feeReceivers: [],
            feeAmounts: [],
            dstReceiver: owner,
            amount: 5_000_000n,
            minReturnAmount: 990n,
            flags: 0n,
            permit: '0x',
            ...over,
          } as never,
        },
      ],
    });
  const expected = { src: USDC, dst: WETH, receiver: owner, amount: 5_000_000n, floor: 990n };

  it('accepts only the approved swap', () => {
    expect(() => checkSwapCalldata(data(), expected)).not.toThrow();
    expect(() => checkSwapCalldata(data({ dstReceiver: MID }), expected)).toThrow('pays a different wallet');
    expect(() => checkSwapCalldata(data({ amount: 6_000_000n }), expected)).toThrow('different amount');
    expect(() => checkSwapCalldata(data({ minReturnAmount: 989n }), expected)).toThrow('price moved');
    expect(() => checkSwapCalldata(data({ dstToken: MID }), expected)).toThrow('different tokens');
    expect(() => checkSwapCalldata(data({ permit: '0x01' }), expected)).toThrow('permit');
    expect(() => checkSwapCalldata('0xa9059cbb', expected)).toThrow('not a plain swap');
  });
});

describe('solana swap checks', () => {
  const owner = 'AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2';
  const usdcAccount = 'ESDXSfcVfDhPFDNqH7qMXVcC5fEiVpcQcqxuNjKYjx9m';
  const mint = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
  const target = { mint, account: associatedTokenAddress(owner, mint, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') };

  it('derives associated token accounts', () => {
    expect(associatedTokenAddress(owner, SOLANA_USDC, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')).toBe(usdcAccount);
    expect(base58Encode(base58Decode(owner))).toBe(owner);
  });

  it('accepts only transactions that Disco alone pays and signs', () => {
    const key = base58Decode(owner);
    const jupiter = base58Decode('JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4');
    const message = (signers: number, payer: Buffer, program = jupiter) =>
      Buffer.concat([
        Buffer.from([0x80, signers, 0, 1, 2]),
        payer,
        program,
        Buffer.alloc(32),
        Buffer.from([1, 1, 1, 0, 2, 9, 9, 0]),
      ]);
    const tx = (count: number, body: Buffer) => Buffer.concat([Buffer.from([count]), Buffer.alloc(64 * count), body]).toString('base64');
    expect(parseSwapTransaction(tx(1, message(1, key)), owner).message[0]).toBe(0x80);
    expect(() => parseSwapTransaction(tx(1, message(1, Buffer.alloc(32, 7))), owner)).toThrow("Disco's wallet alone");
    expect(() => parseSwapTransaction(tx(1, message(2, key)), owner)).toThrow("Disco's wallet alone");
    expect(() => parseSwapTransaction(tx(2, message(1, key)), owner)).toThrow('other signers');
    expect(() => parseSwapTransaction(tx(1, message(1, key, Buffer.alloc(32, 7))), owner)).toThrow('other than Jupiter');
    expect(() => parseSwapTransaction(tx(1, message(1, key).subarray(0, 80)), owner)).toThrow('could not be read');
  });

  it('refuses simulated swaps that do more than the approved trade', () => {
    const other = { address: 'Other1111111111111111111111111111111111111', mint: 'OtherMint', amount: 50n };
    const before = { lamports: 1_000_000_000n, tokens: [{ address: usdcAccount, mint: SOLANA_USDC, amount: 9_000_000n }, other] };
    const account = (tokenMint: string, amount: string, over: Record<string, unknown> = {}) => ({
      lamports: 2_039_280,
      data: { parsed: { info: { mint: tokenMint, owner, tokenAmount: { amount }, ...over } } },
    });
    const after = (over: Record<string, unknown> = {}, lamports = 997_000_000) => ({
      wallet: { lamports },
      tokens: new Map<string, any>([
        [usdcAccount, account(SOLANA_USDC, '4000000')],
        [other.address, account('OtherMint', '50')],
        [target.account, account(mint, '1000')],
        ...Object.entries(over),
      ]),
    });
    const check = (state: ReturnType<typeof after>, floor = 990n) => checkSimulation(owner, target, before, state, 5_000_000n, floor);
    expect(() => check(after())).not.toThrow();
    expect(() => check(after(), 1001n)).toThrow('price moved');
    expect(() => check(after({ [usdcAccount]: account(SOLANA_USDC, '3999999') }))).toThrow('more USDC');
    expect(() => check(after({ [other.address]: account('OtherMint', '49') }))).toThrow('other than USDC');
    expect(() => check(after({ [other.address]: account('OtherMint', '50', { delegate: 'x' }) }))).toThrow('controls');
    expect(() => check(after({ [usdcAccount]: account(SOLANA_USDC, '4000000', { owner: 'thief' }) }))).toThrow('controls');
    expect(() => check(after({ [target.account]: account(mint, '1000', { owner: 'thief' }) }))).toThrow('own token account');
    expect(() => check(after({}, 900_000_000))).toThrow('more SOL');
  });
});

describe('integrations.wallet.autoinvest', () => {
  const bots = [{ name: 'disco', tokenEnv: 'TOKEN' }];
  const parse = (autoinvest: unknown, wallet: Record<string, unknown> = {}) =>
    parseFleet({ bots, integrations: { wallet: { ...wallet, autoinvest } } });

  it('accepts targets on the three chains and rejects malformed ones', () => {
    const targets = {
      WETH: { chain: 'base', address: WETH, decimals: 18, auto: { budgetUsd: 5, everyHours: 24 } },
      JUP: { chain: 'solana', address: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', decimals: 6 },
    };
    expect(parse({ targets, maxHops: 2, channel: '123' }).integrations?.wallet?.autoinvest?.targets).toEqual(targets);
    expect(() => parse({ targets: { weth: targets.WETH } })).toThrow('upper-case ticker');
    expect(() => parse({ targets: { USDC: targets.WETH } })).toThrow('other than USDC');
    expect(() => parse({ targets: { X: { ...targets.WETH, chain: 'tron' } } })).toThrow('chain');
    expect(() => parse({ targets: { X: { ...targets.JUP, address: WETH } } })).toThrow('address');
    expect(() => parse({ targets: { X: { ...targets.WETH, decimals: 1.5 } } })).toThrow('decimals');
    expect(() => parse({ targets: { X: { ...targets.WETH, auto: { budgetUsd: 51, everyHours: 24 } } } })).toThrow('auto');
    expect(() => parse({ targets: { X: { ...targets.WETH, auto: { budgetUsd: 5, everyHours: 0 } } } })).toThrow('auto');
    expect(() => parse({ maxHops: 9 })).toThrow('maxHops');
    expect(() => parse({ rpcUrls: { base: 'http://plain.example' } })).toThrow('rpcUrls');
    expect(() => parse([])).toThrow('must be an object');
  });
});

describe('fetchJson rate limits', () => {
  const limited = (after: string) => new Response('', { status: 429, headers: { 'x-ratelimit-reset-after': after } });

  it('waits out HTTP 429 for as long as the server asks, then answers', async () => {
    vi.useFakeTimers();
    try {
      const fetchFn = vi.fn<FetchFn>().mockResolvedValueOnce(limited('60')).mockResolvedValueOnce(new Response('{"ok":1}'));
      const answer = fetchJson(fetchFn, 'https://api.example/x', undefined, {}, 65_000);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(answer).resolves.toEqual({ ok: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up without waiting when the wait is longer than its patience', async () => {
    const fetchFn = vi.fn<FetchFn>().mockResolvedValue(limited('60'));
    await expect(fetchJson(fetchFn, 'https://api.example/x', undefined, {}, 30_000)).rejects.toThrow(/rate limiting Disco/);
    await expect(fetchJson(fetchFn, 'https://api.example/x')).rejects.toThrow(/rate limiting Disco/);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
