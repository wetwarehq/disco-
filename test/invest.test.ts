import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFleet } from '../src/fleet/config.js';
import { runInvestKey } from '../src/invest-key.js';
import { generateKeys } from '../src/keystore/seal.js';
import { createEmptyStore, openStore } from '../src/keystore/store.js';
import { applyPercent, compareDecimal, formatUsd, parseAmountSpec } from '../src/tools/invest/decimal.js';
import { InvestService, formatFromTo, parseFromTo, parseTradeExpression, toDiscordArgs, tradeToFromTo } from '../src/tools/invest/index.js';
import { InvestPolicyError, assertAuthorizedUser, assertVenueForMode, assertWithinSpendLimits } from '../src/tools/invest/policy.js';
import { InvestStore } from '../src/tools/invest/store.js';
import { CoinbaseAdapter, buildCoinbaseJwt } from '../src/tools/invest/venues/coinbase.js';
import { HyperliquidAdapter, encodeMsgpack } from '../src/tools/invest/venues/hyperliquid.js';
import { KrakenAdapter, buildKrakenSignature } from '../src/tools/invest/venues/kraken.js';
import { PhantomAdapter, signSerializedSolanaTx } from '../src/tools/invest/venues/phantom.js';
import { RainbowAdapter } from '../src/tools/invest/venues/rainbow.js';
import {
  DiscoAgentWallet,
  evmAddressFromPrivateKey,
  generateAgentWallet,
  keccak256,
  signEip1559Transaction,
} from '../src/tools/invest/wallet.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'disco-invest-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('decimal and --allow-% sizing', () => {
  it('parses fixed and percentage amounts accurately without floats', () => {
    expect(parseAmountSpec('25.50')).toEqual({ kind: 'fixed', value: '25.5' });
    expect(parseAmountSpec('50%')).toEqual({ kind: 'percent', percent: '50' });
    expect(parseAmountSpec('12.5%')).toEqual({ kind: 'percent', percent: '12.5' });
    expect(applyPercent('100', '33.33')).toBe('33.33');
    expect(applyPercent('0.3', '10')).toBe('0.03');
    expect(compareDecimal('50.00', '50')).toBe(0);
    expect(formatUsd('50')).toBe('$50.00');
  });

  it('rejects zero, negative, scientific notation, and >100% specs', () => {
    expect(() => parseAmountSpec('0')).toThrow();
    expect(() => parseAmountSpec('-5')).toThrow();
    expect(() => parseAmountSpec('1e5')).toThrow();
    expect(() => parseAmountSpec('101%')).toThrow();
    expect(() => parseAmountSpec('0%')).toThrow();
  });
});

describe('agent wallet crypto and invest-key CLI', () => {
  it('computes standard Ethereum Keccak-256 and derives known EVM address', () => {
    // Official Ethereum Keccak-256("") vector
    expect(keccak256(Buffer.alloc(0)).toString('hex')).toBe(
      'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
    );
    // Well-known Hardhat account #0 private key -> 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
    const priv = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    expect(evmAddressFromPrivateKey(priv)).toBe('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
    const signed = signEip1559Transaction(
      {
        chainId: 8453n,
        nonce: 0n,
        maxPriorityFeePerGas: 1_000_000n,
        maxFeePerGas: 2_000_000n,
        gasLimit: 21_000n,
        to: '0x000000000000000000000000000000000000dead',
        value: 1n,
        data: '0x',
      },
      priv,
    );
    expect(signed.startsWith('0x02')).toBe(true);
  });

  it('signs Solana transactions with Ed25519 and seals keys via runInvestKey', () => {
    const gen = generateAgentWallet();
    const wallet = new DiscoAgentWallet(gen.evmPrivateKeyHex, gen.solanaPrivateKeyPkcs8B64);
    expect(wallet.evmAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(wallet.solanaAddress).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

    // Construct a minimal 1-signature Solana tx buffer (1 + 64 + 16 message bytes)
    const fakeTx = Buffer.concat([Buffer.from([1]), Buffer.alloc(64), Buffer.from('solana-msg-bytes')]);
    const { signedTxBase64, signatureBase58 } = signSerializedSolanaTx(fakeTx.toString('base64'), wallet);
    expect(Buffer.from(signedTxBase64, 'base64').length).toBe(fakeTx.length);
    expect(signatureBase58.length).toBeGreaterThan(64);

    // Test runInvestKey sealing into keystore.sealed
    const dir = makeTempDir();
    const storePath = join(dir, 'keystore.sealed');
    const key = generateKeys();
    createEmptyStore(storePath, key.publicKey);
    let output = '';
    runInvestKey(['--store', storePath], (text) => {
      output += text;
    });
    expect(output).toContain('evm 0x');
    expect(output).toContain('solana ');
    // Refuses overwrite without --rotate
    expect(() => runInvestKey(['--store', storePath], () => {})).toThrow(/already exist/);
    const secrets = openStore(storePath, key.privateKey);
    expect(secrets.DISCO_WALLET_EVM_KEY).toMatch(/^0x[0-9a-f]{64}$/);
    expect(secrets.DISCO_WALLET_SOLANA_KEY).toBeTruthy();
  });
});

describe('policy, spend caps ($50 default), and SQLite approvals', () => {
  it('enforces fail-closed authz, mode-to-venue binding, and $50 per-trade/24h caps', () => {
    const cfg = { allowedUsers: ['123'], maxTradeUsd: '50', maxDailyUsd: '50', approvalTtlMs: 120_000 };
    expect(() => assertAuthorizedUser('123', { ...cfg, allowedUsers: [] })).toThrow(InvestPolicyError);
    expect(() => assertAuthorizedUser('999', cfg)).toThrow(InvestPolicyError);
    expect(() => assertVenueForMode('invest', 'kraken', cfg)).toThrow(InvestPolicyError);
    expect(() => assertVenueForMode('flip', 'coinbase', cfg)).toThrow(InvestPolicyError);
    expect(() => assertWithinSpendLimits('50.01', '0', cfg)).toThrow(/exceeds per-trade cap/);
    expect(() => assertWithinSpendLimits('20', '35', cfg)).toThrow(/exceeding daily cap/);
    expect(() => assertWithinSpendLimits('25', '25', cfg)).not.toThrow();
  });

  it('atomically claims approvals once, blocks replay, enforces expiry, and counts spend in 24h', () => {
    const dir = makeTempDir();
    const store = new InvestStore(join(dir, 'invest.db'));
    const cfg = { allowedUsers: ['u1'], maxTradeUsd: '50', maxDailyUsd: '50', approvalTtlMs: 60_000 };
    const now = 1_700_000_000_000;
    const rec = store.createApproval({
      preview: {
        venue: 'coinbase',
        mode: 'invest',
        side: 'buy',
        asset: 'BTC',
        quoteAsset: 'USDC',
        amountInput: '30',
        resolvedAmount: '30',
        amountUnit: 'quote',
        estimatedPrice: '100000',
        estimatedUsd: '30',
      },
      userId: 'u1',
      channelId: 'c1',
      ttlMs: 60_000,
      now,
    });
    // Wrong user cannot claim
    expect(store.claimApproval(rec.id, 'u2', cfg, now + 1000)).toMatchObject({ ok: false });
    // First valid claim succeeds
    const first = store.claimApproval(rec.id, 'u1', cfg, now + 1000);
    expect(first.ok).toBe(true);
    // Replay fails
    expect(store.claimApproval(rec.id, 'u1', cfg, now + 2000)).toMatchObject({ ok: false });
    // In-flight `executing` counts against rolling 24h spend ($30 used -> $25 order blocked)
    expect(store.rollingSpend24hUsd(now + 2000)).toBe('30');
    const second = store.createApproval({
      preview: {
        venue: 'coinbase',
        mode: 'invest',
        side: 'buy',
        asset: 'ETH',
        quoteAsset: 'USDC',
        amountInput: '25',
        resolvedAmount: '25',
        amountUnit: 'quote',
        estimatedPrice: '3000',
        estimatedUsd: '25',
      },
      userId: 'u1',
      channelId: 'c1',
      ttlMs: 60_000,
      now: now + 3000,
    });
    expect(store.claimApproval(second.id, 'u1', cfg, now + 4000)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('exceeding daily cap'),
    });
    // Expiry enforcement
    const expired = store.createApproval({
      preview: {
        venue: 'coinbase',
        mode: 'invest',
        side: 'buy',
        asset: 'ETH',
        quoteAsset: 'USDC',
        amountInput: '10',
        resolvedAmount: '10',
        amountUnit: 'quote',
        estimatedPrice: '3000',
        estimatedUsd: '10',
      },
      userId: 'u1',
      channelId: 'c1',
      ttlMs: 5_000,
      now,
    });
    expect(store.claimApproval(expired.id, 'u1', cfg, now + 10_000)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('expired'),
    });
    store.close();
  });
});

describe('five venue adapters and InvestService orchestration', () => {
  it('signs Coinbase ES256 JWT and executes preview -> order with idempotency key', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const jwt = buildCoinbaseJwt('organizations/org/apiKeys/key', pem, 'GET', 'api.coinbase.com', '/api/v3/brokerage/accounts');
    expect(jwt.split('.').length).toBe(3);

    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/accounts')) {
        return new Response(
          JSON.stringify({ accounts: [{ currency: 'USDC', available_balance: { value: '80' }, hold: { value: '0' } }] }),
        );
      }
      if (url.includes('/products/BTC-USDC')) {
        return new Response(JSON.stringify({ price: '100000' }));
      }
      if (url.includes('/orders/preview')) {
        return new Response(JSON.stringify({ order_total: '40', commission_total: '0.2', base_size: '0.0004' }));
      }
      if (url.endsWith('/orders') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { client_order_id?: string };
        expect(body.client_order_id).toBeTruthy();
        return new Response(JSON.stringify({ success: true, success_response: { order_id: 'cb-ord-1' } }));
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const dir = makeTempDir();
    const coinbase = new CoinbaseAdapter({ apiKeyName: 'organizations/org/apiKeys/key', apiPrivateKey: pem, fetchFn });
    const svc = new InvestService({
      dbPath: join(dir, 'invest.db'),
      policy: { allowedUsers: ['u1'] },
      adapters: { coinbase },
    });

    // 50% of 80 USDC = 40 USDC (under $50 cap!)
    const approval = await svc.prepareTrade(
      { mode: 'invest', venue: 'coinbase', side: 'buy', asset: 'BTC', quoteAsset: 'USDC', amount: '50%' },
      { userId: 'u1', channelId: 'c1' },
    );
    expect(approval.resolvedAmount).toBe('40');
    expect(approval.estimatedUsd).toBe('40');

    const executed = await svc.approve(approval.id, 'u1');
    expect(executed.error).toBeUndefined();
    expect(executed.receipt?.orderId).toBe('cb-ord-1');
    expect(executed.record.status).toBe('completed');
    svc.close();
  });

  it('signs Kraken HMAC-SHA512 with monotonic nonces and validates previews', async () => {
    const secret = Buffer.from('test-kraken-secret-key').toString('base64');
    const sig = buildKrakenSignature('/0/private/Balance', '123456', 'nonce=123456', secret);
    expect(sig.length).toBeGreaterThan(20);

    const nonces: string[] = [];
    const fetchFn = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/0/public/Ticker')) {
        return new Response(JSON.stringify({ error: [], result: { SOLUSDC: { a: ['200'], b: ['199'], c: ['199.5'] } } }));
      }
      if (init?.body) {
        const params = new URLSearchParams(String(init.body));
        const nonce = params.get('nonce');
        if (nonce) nonces.push(nonce);
      }
      if (url.includes('/0/private/AddOrder')) {
        return new Response(JSON.stringify({ error: [], result: { txid: ['KRK-1'], descr: { order: 'sell 0.1 SOLUSDC' } } }));
      }
      return new Response(JSON.stringify({ error: [], result: {} }));
    }) as unknown as typeof fetch;

    const kraken = new KrakenAdapter({ apiKey: 'k1', apiSecret: secret, fetchFn });
    const quote = await kraken.quote({
      mode: 'flip',
      venue: 'kraken',
      side: 'sell',
      asset: 'SOL',
      quoteAsset: 'USDC',
      amountInput: '0.1',
      amountSpec: { kind: 'fixed', value: '0.1' },
      resolvedAmount: '0.1',
      amountUnit: 'base',
    });
    expect(quote.estimatedUsd).toBe('19.9');
    const receipt = await kraken.execute(
      {
        mode: 'flip',
        venue: 'kraken',
        side: 'sell',
        asset: 'SOL',
        quoteAsset: 'USDC',
        amountInput: '0.1',
        amountSpec: { kind: 'fixed', value: '0.1' },
        resolvedAmount: '0.1',
        amountUnit: 'base',
      },
      quote,
      'idem-1',
    );
    expect(receipt.orderId).toBe('KRK-1');
    expect(BigInt(nonces[1]!)).toBeGreaterThan(BigInt(nonces[0]!));
  });

  it('marks uncertain outcomes on timeout/network failure instead of blind retry', async () => {
    const dir = makeTempDir();
    const gen = generateAgentWallet();
    const wallet = new DiscoAgentWallet(gen.evmPrivateKeyHex, gen.solanaPrivateKeyPkcs8B64);
    const hlFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      if (url.endsWith('/info') && body.type === 'meta') {
        return new Response(JSON.stringify({ universe: [{ name: 'ETH' }] }));
      }
      if (url.endsWith('/info') && body.type === 'allMids') {
        return new Response(JSON.stringify({ ETH: '2500' }));
      }
      if (url.endsWith('/exchange')) {
        throw new Error('network timeout');
      }
      return new Response('{}');
    }) as unknown as typeof fetch;

    const hyperliquid = new HyperliquidAdapter({
      apiWalletPrivateKey: gen.evmPrivateKeyHex,
      accountAddress: wallet.evmAddress!,
      fetchFn: hlFetch,
    });
    const svc = new InvestService({
      dbPath: join(dir, 'invest.db'),
      policy: { allowedUsers: ['u1'] },
      wallet,
      adapters: { hyperliquid },
    });
    const approval = await svc.prepareTrade(
      { mode: 'invest', venue: 'hyperliquid', side: 'long', asset: 'ETH', quoteAsset: 'USDC', amount: '25' },
      { userId: 'u1', channelId: 'c1' },
    );
    const res = await svc.approve(approval.id, 'u1');
    expect(res.record.status).toBe('uncertain');
    expect(res.error).toContain('uncertain');
    // Still counted in 24h rolling spend so another $30 order cannot bypass the $50 cap
    expect(svc.limitsSummary().spent24hUsd).toBe('25');
    svc.close();
  });

  it('quotes and broadcasts Rainbow EVM and Phantom Solana flips with Disco agent wallet', async () => {
    const gen = generateAgentWallet();
    const wallet = new DiscoAgentWallet(gen.evmPrivateKeyHex, gen.solanaPrivateKeyPkcs8B64);

    const rainbowFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('swap.p.rainbow.me')) {
        return new Response(
          JSON.stringify({
            buyAmount: '10000000000000000', // 0.01 ETH
            sellTokenValueInUsd: '25',
            to: '0x0000000000000000000000000000000000001234',
            data: '0x1234',
            value: '0',
            defaultGasLimit: '250000',
          }),
        );
      }
      const rpc = JSON.parse(String(init?.body)) as { method: string };
      if (rpc.method === 'eth_getTransactionCount') return new Response(JSON.stringify({ result: '0x1' }));
      if (rpc.method === 'eth_gasPrice') return new Response(JSON.stringify({ result: '0x3b9aca00' }));
      if (rpc.method === 'eth_sendRawTransaction') return new Response(JSON.stringify({ result: '0xrainbowhash' }));
      return new Response(JSON.stringify({ result: '0x0' }));
    }) as unknown as typeof fetch;

    const rainbow = new RainbowAdapter({ wallet, fetchFn: rainbowFetch });
    const rTrade = {
      mode: 'invest' as const,
      venue: 'rainbow' as const,
      side: 'buy' as const,
      asset: 'ETH',
      quoteAsset: 'USDC',
      amountInput: '25',
      amountSpec: { kind: 'fixed' as const, value: '25' },
      resolvedAmount: '25',
      amountUnit: 'quote' as const,
    };
    const rQuote = await rainbow.quote(rTrade);
    expect(rQuote.estimatedUsd).toBe('25');
    const rReceipt = await rainbow.execute(rTrade, rQuote, 'r-idem');
    expect(rReceipt.txHash).toBe('0xrainbowhash');

    const fakeSolTx = Buffer.concat([Buffer.from([1]), Buffer.alloc(64), Buffer.from('jup-swap-msg')]).toString('base64');
    const phantomFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/quote?')) {
        return new Response(JSON.stringify({ outAmount: '20000000', swapUsdValue: '20' }));
      }
      if (url.endsWith('/swap')) {
        return new Response(JSON.stringify({ swapTransaction: fakeSolTx }));
      }
      const rpc = JSON.parse(String(init?.body)) as { method: string };
      if (rpc.method === 'sendTransaction') return new Response(JSON.stringify({ result: 'SolSig123' }));
      return new Response(JSON.stringify({ result: { value: 0 } }));
    }) as unknown as typeof fetch;

    const phantom = new PhantomAdapter({ wallet, fetchFn: phantomFetch });
    const pTrade = {
      mode: 'flip' as const,
      venue: 'phantom' as const,
      side: 'sell' as const,
      asset: 'SOL',
      quoteAsset: 'USDC',
      amountInput: '0.1',
      amountSpec: { kind: 'fixed' as const, value: '0.1' },
      resolvedAmount: '0.1',
      amountUnit: 'base' as const,
    };
    const pQuote = await phantom.quote(pTrade);
    expect(pQuote.estimatedUsd).toBe('20');
    const pReceipt = await phantom.execute(pTrade, pQuote, 'p-idem');
    expect(pReceipt.txHash).toBe('SolSig123');
  });

  it('validates integrations.invest in fleet.json', () => {
    const fleet = parseFleet({
      bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN_DISCO', role: '', channels: [] }],
      integrations: {
        invest: {
          allowedUsers: ['123456789012345678'],
          venues: ['coinbase', 'rainbow', 'hyperliquid', 'kraken', 'phantom'],
          maxTradeUsd: 50,
          maxDailyUsd: 50,
        },
      },
    });
    expect(fleet.integrations?.invest?.maxTradeUsd).toBe(50);
    expect(() =>
      parseFleet({
        bots: [{ name: 'disco', tokenEnv: 'DISCORD_TOKEN_DISCO', role: '', channels: [] }],
        integrations: { invest: { allowedUsers: ['not-digits'] } },
      }),
    ).toThrow(/allowedUsers/);
  });

  it('covers review fixes: limit order preservation, msgpack, USD quotes, spend window, and uncertain reconciliation', async () => {
    // MessagePack encoding for Hyperliquid actions
    const packed = encodeMsgpack({ type: 'cancel', cancels: [{ a: 1, o: 42 }] });
    expect(packed[0]).toBe(0x82); // fixmap(2)

    // Coinbase limit buy converts USDC budget to BTC base_size & rejects non-USD quotes
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    let submittedConfig: Record<string, unknown> | undefined;
    const cbFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/products/BTC-USDC')) return new Response(JSON.stringify({ price: '100000' }));
      if (url.includes('/orders/preview')) {
        const body = JSON.parse(String(init?.body)) as { order_configuration?: { limit_limit_gtc?: { base_size?: string } } };
        expect(body.order_configuration?.limit_limit_gtc?.base_size).toBe('0.00025');
        return new Response(JSON.stringify({ order_total: '25', base_size: '0.00025' }));
      }
      if (url.endsWith('/orders') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { order_configuration?: Record<string, unknown> };
        submittedConfig = body.order_configuration;
        return new Response(JSON.stringify({ success: true, success_response: { order_id: 'cb-lim-1' } }));
      }
      if (url.includes('/orders/historical/batch')) {
        return new Response(
          JSON.stringify({
            orders: [{ order_id: 'cb-reconciled', client_order_id: 'idem-x', status: 'CANCELLED', filled_size: '0.0001' }],
          }),
        );
      }
      return new Response('{}');
    }) as unknown as typeof fetch;

    const dir = makeTempDir();
    const coinbase = new CoinbaseAdapter({ apiKeyName: 'k', apiPrivateKey: pem, fetchFn: cbFetch });
    const svc = new InvestService({
      dbPath: join(dir, 'invest.db'),
      policy: { allowedUsers: ['u1'] },
      adapters: { coinbase },
    });
    // Rejects non-USD quote currency
    await expect(
      svc.prepareTrade(
        { mode: 'invest', venue: 'coinbase', side: 'buy', asset: 'ETH', quoteAsset: 'BTC', amount: '1' },
        { userId: 'u1', channelId: 'c1' },
      ),
    ).rejects.toThrow(/USD-pegged/);

    // Limit order preserves limitPrice through approve()
    const limApproval = await svc.prepareTrade(
      { mode: 'invest', venue: 'coinbase', side: 'buy', asset: 'BTC', quoteAsset: 'USDC', amount: '25', limitPrice: '100000' },
      { userId: 'u1', channelId: 'c1' },
    );
    await svc.approve(limApproval.id, 'u1');
    expect(submittedConfig).toEqual({ limit_limit_gtc: { base_size: '0.00025', limit_price: '100000' } });

    // Status checks on old orders do NOT renew 24h spend window (uses created_at)
    const oldTs = Date.now() - 25 * 60 * 60 * 1000;
    const oldRec = svc.store.createApproval({
      preview: limApproval.preview,
      userId: 'u1',
      channelId: 'c1',
      ttlMs: 60_000,
      now: oldTs,
    });
    svc.store.finishApproval(oldRec.id, 'completed', null, null, Date.now());
    // Only limApproval ($25) is within 24h, not oldRec
    expect(svc.limitsSummary().spent24hUsd).toBe('25');

    // Uncertain order with no externalId reconciles via idempotencyKey and keeps partial-fill spend
    const uncertainRec = svc.store.createApproval({
      preview: limApproval.preview,
      userId: 'u1',
      channelId: 'c1',
      ttlMs: 60_000,
    });
    svc.store.finishApproval(uncertainRec.id, 'uncertain', null, 'timeout');
    const reconciled = await coinbase.status('', 'idem-x');
    expect(reconciled.orderId).toBe('cb-reconciled');
    expect(reconciled.filledSize).toBe('0.0001');
    svc.close();
  });

  it('parses simplified { from, to } inputs and transforms directly to Discord args', () => {
    const buy = parseFromTo({ from: '$25 USDC', to: 'ETH' });
    expect(buy).toMatchObject({ from: 'USDC', to: 'ETH', amount: '25', side: 'buy', asset: 'ETH', quote: 'USDC' });
    expect(formatFromTo(buy.from, buy.to, buy.amount)).toBe('$25 USDC -> ETH');

    const discordArgs = toDiscordArgs({ from: '$25 USDC', to: 'ETH', mode: 'invest', venue: 'coinbase' });
    expect(discordArgs).toEqual({
      mode: 'invest',
      venue: 'coinbase',
      side: 'buy',
      asset: 'ETH',
      quoteAsset: 'USDC',
      amount: '25',
    });

    const bareDollar = parseFromTo({ from: '$20', to: '$BTC' });
    expect(bareDollar).toMatchObject({ from: 'USDC', to: 'BTC', amount: '20', side: 'buy', asset: 'BTC', quote: 'USDC' });

    const sellPct = parseFromTo({ from: '50% SOL', to: 'USDC' });
    expect(sellPct).toMatchObject({ from: 'SOL', to: 'USDC', amount: '50%', side: 'sell', asset: 'SOL', quote: 'USDC' });
    expect(formatFromTo(sellPct.from, sellPct.to, sellPct.amount)).toBe('50% SOL -> USDC');

    const swap = parseTradeExpression('FROM 100% ETH -> SOL');
    expect(swap).toMatchObject({ from: 'ETH', to: 'SOL', amount: '100%', side: 'swap', asset: 'ETH', quote: 'SOL' });

    const separateAmt = parseFromTo({ from: 'SOL', to: 'USD', amount: '25%' });
    expect(separateAmt).toMatchObject({ from: 'SOL', to: 'USD', amount: '25%', side: 'sell' });

    expect(tradeToFromTo('buy', 'ETH', 'USDC')).toEqual({ from: 'USDC', to: 'ETH' });
    expect(tradeToFromTo('sell', 'SOL', 'USDC')).toEqual({ from: 'SOL', to: 'USDC' });

    expect(() => parseFromTo({ from: '$25 USDC', to: 'USDC' })).toThrow(/same currency/);
    expect(() => parseFromTo({ from: '$25 USDC', to: 'ETH', side: 'sell' })).toThrow(/Conflicting side/);
    expect(() => parseFromTo({ from: '50% SOL', to: 'USDC', side: 'buy' })).toThrow(/Conflicting side/);
    expect(() => parseFromTo({ from: '$25 USDC', to: 'BTC', side: 'swap', venue: 'hyperliquid' })).toThrow(
      /perpetual orders/,
    );
    expect(parseFromTo({ from: '$25 USDT', to: 'USD' })).toMatchObject({
      side: 'sell',
      asset: 'USDT',
      quote: 'USD',
      amount: '25',
    });
    expect(parseFromTo({ from: '$25 USD', to: 'USDC' })).toMatchObject({
      side: 'buy',
      asset: 'USDC',
      quote: 'USD',
      amount: '25',
    });
    expect(() => parseTradeExpression('not a pair')).toThrow(/from -> to/);
  });
});
