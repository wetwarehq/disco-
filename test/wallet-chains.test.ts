import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatInputCommandInteraction } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { BotClient } from '../src/discord/gateway.js';
import { parseFleet } from '../src/fleet/config.js';
import { ChainService, type ChainConfig } from '../src/tools/wallet/chains.js';
import { WalletService } from '../src/tools/wallet/index.js';
import { generateAgentWallet } from '../src/tools/wallet/keys.js';

const wallet = generateAgentWallet();
const keys = { evmKey: wallet.evmPrivateKeyHex, solanaKey: wallet.solanaPrivateKeyPkcs8B64 };
const arbitrum: ChainConfig = {
  kind: 'evm',
  rpcUrl: 'https://arb.example/rpc',
  coin: 'ETH',
  tokens: { USDC: { address: `0x${'a'.repeat(40)}`, decimals: 6 } },
};

function node(results: Record<string, unknown>, down: string[] = []) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (down.includes(new URL(url).hostname)) throw new Error('offline');
    const { method } = JSON.parse(String(init?.body)) as { method: string };
    return Response.json(method in results ? { result: results[method] } : { error: { message: 'secret detail' } });
  });
}

const account = (amount: string) => ({ account: { data: { parsed: { info: { tokenAmount: { amount } } } } } });
const healthy = {
  eth_getBalance: '0x16345785d8a0000',
  eth_call: `0x${(2_500_000).toString(16).padStart(64, '0')}`,
  getBalance: { value: 1_500_000_000 },
  getTokenAccountsByOwner: { value: [account('1000000'), account('250000')] },
};

describe('ChainService', () => {
  it('reads coins and tokens on every built-in chain', async () => {
    const chains = new ChainService({ ...keys, fetchFn: node(healthy) });
    expect(await chains.balances()).toBe(
      [
        '**base**: 0.1 ETH, 2.5 USDC',
        '**polygon**: 0.1 POL, 2.5 USDC',
        '**ethereum**: 0.1 ETH, 2.5 USDC',
        '**bsc**: 0.1 BNB, <0.00000001 USDC',
        '**solana**: 1.5 SOL, 1.25 USDC',
      ].join('\n'),
    );
  });

  it('adds a chain from config alone and queries its own node', async () => {
    const fetchFn = node(healthy);
    const chains = new ChainService({ ...keys, chains: { arbitrum }, fetchFn });
    expect(await chains.balances(' Arbitrum ')).toBe('**arbitrum**: 0.1 ETH, 2.5 USDC');
    expect(new Set(fetchFn.mock.calls.map(([url]) => url))).toEqual(new Set([arbitrum.rpcUrl]));
    const call = fetchFn.mock.calls.map(([, init]) => JSON.parse(String(init?.body))).find((body) => body.method === 'eth_call');
    expect(call.params[0]).toEqual({
      to: arbitrum.tokens!.USDC!.address,
      data: `0x70a08231${'0'.repeat(24)}${wallet.evmAddress.slice(2).toLowerCase()}`,
    });
    expect(chains.receive('arbitrum')).toEqual([{ chain: 'arbitrum', address: wallet.evmAddress }]);
  });

  it('keeps other chains when one node is down or sends garbage', async () => {
    const down = await new ChainService({ ...keys, fetchFn: node(healthy, ['mainnet.base.org']) }).balances();
    expect(down).toContain('**base**: unavailable. mainnet.base.org did not answer.');
    expect(down).toContain('**solana**: 1.5 SOL');
    const garbage = await new ChainService({ ...keys, fetchFn: node({ ...healthy, eth_call: '0x' }) }).balances('base');
    expect(garbage).toBe('**base**: unavailable. The node sent an unreadable balance.');
    const refused = await new ChainService({ ...keys, fetchFn: node({}) }).balances('solana');
    expect(refused).toContain('refused');
    expect(refused).not.toContain('secret detail');
  });

  it('does not show a tiny balance as zero', async () => {
    const read = (eth_getBalance: string) =>
      new ChainService({ ...keys, fetchFn: node({ ...healthy, eth_getBalance }) }).balances('base');
    expect(await read('0x3b9aca00')).toContain('<0.00000001 ETH');
    expect(await read('0x0')).toContain(' 0 ETH');
  });

  it('uses the autoinvest RPC override', async () => {
    const fetchFn = node(healthy);
    await new ChainService({ ...keys, rpcUrls: { base: 'https://mine.example' }, fetchFn }).balances('base');
    expect(fetchFn.mock.calls.every(([url]) => url === 'https://mine.example')).toBe(true);
  });

  it('lists only chains it has a key for, and names the chains it knows', () => {
    const evmOnly = new ChainService({ evmKey: keys.evmKey });
    expect(evmOnly.receive().map((entry) => entry.chain)).toEqual(['base', 'polygon', 'ethereum', 'bsc']);
    expect(() => evmOnly.receive('solana')).toThrow('no wallet key for solana');
    expect(() => evmOnly.receive('dogecoin')).toThrow('base, polygon, ethereum, bsc, solana');
    expect(() => new ChainService({}).receive()).toThrow('no wallet key');
  });
});

describe('integrations.wallet.chains', () => {
  const parse = (chains: unknown) =>
    parseFleet({ bots: [{ name: 'disco', tokenEnv: 'TOKEN' }], integrations: { wallet: { chains } } } as never);
  it('accepts a valid chain and rejects bad fields', () => {
    expect(parse({ arbitrum }).integrations?.wallet?.chains).toEqual({ arbitrum });
    expect(() => parse([])).toThrow('must be an object');
    expect(() => parse({ Arbitrum: arbitrum })).toThrow('lower-case');
    expect(() => parse({ arbitrum: { ...arbitrum, kind: 'toString' } })).toThrow('kind');
    expect(() => parse({ arbitrum: { ...arbitrum, rpcUrl: 'http://arb.example' } })).toThrow('rpcUrl');
    expect(() => parse({ arbitrum: { ...arbitrum, coin: '@everyone' } })).toThrow('coin');
    expect(() => parse({ arbitrum: { ...arbitrum, tokens: { USDC: { address: 'x', decimals: 6 } } } })).toThrow('USDC');
  });
});

describe('/wallet receive', () => {
  it('answers allowed users only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wallet-chains-'));
    const service = new WalletService({
      dbPath: join(dir, 'wallet.db'),
      allowedUsers: ['1'],
      createClient: async () => Promise.reject(new Error('unused')),
      payments: { evmKey: keys.evmKey } as never,
      solanaKey: keys.solanaKey,
    });
    const run = async (user: string) => {
      const bot = new BotClient({ name: 'disco', tokenEnv: 'TOKEN', role: '', channels: [] }, () => {});
      (bot as unknown as { wallet: WalletService }).wallet = service;
      const editReply = vi.fn(async (_payload: { content: string }) => {});
      const options = { getSubcommand: () => 'receive', getString: () => null };
      await (
        bot as unknown as { handleWalletCommand(i: ChatInputCommandInteraction): Promise<void> }
      ).handleWalletCommand({
        user: { id: user }, guildId: '1', options, deferReply: async () => {}, editReply,
      } as unknown as ChatInputCommandInteraction);
      return editReply.mock.calls[0]![0].content;
    };
    try {
      const reply = await run('1');
      expect(reply).toContain(`**base**: \`${wallet.evmAddress}\``);
      expect(reply).toContain(`**solana**: \`${wallet.solanaAddress}\``);
      expect(await run('2')).toContain('not authorized');
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
