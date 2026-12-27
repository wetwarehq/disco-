import { EVM_CHAINS } from './autoinvest/evm.js';
import { formatToken } from './autoinvest/index.js';
import { SOLANA_USDC } from './autoinvest/solana.js';
import { fetchJson, type FetchFn } from './autoinvest/venue.js';
import { evmAddressFromPrivateKey, solanaAddressFromPrivateKey } from './keys.js';
import { WalletError } from './policy.js';

export interface ChainToken {
  address: string;
  decimals: number;
}

export interface ChainConfig {
  /** Chain family; picks the adapter in `CHAIN_KINDS`. */
  kind: ChainKind;
  rpcUrl: string;
  /** Symbol of the chain's own coin, e.g. ETH. */
  coin: string;
  /** Tokens to show beside the coin, by symbol. */
  tokens?: Record<string, ChainToken>;
}

export interface ChainKeys {
  evmKey?: string;
  solanaKey?: string;
}

interface ChainAdapter {
  /** Null when Disco has no key for this chain family. */
  address(keys: ChainKeys): string | null;
  coinDecimals: number;
  coinBalance(rpc: Rpc, owner: string): Promise<bigint>;
  tokenBalance(rpc: Rpc, owner: string, token: ChainToken): Promise<bigint>;
  tokenAddress: RegExp;
}

type Rpc = (method: string, params: unknown[]) => Promise<any>;

function units(value: unknown): bigint {
  const valid =
    typeof value === 'string' ? /^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/.test(value) : Number.isSafeInteger(value) && Number(value) >= 0;
  if (!valid) throw new WalletError('The node sent an unreadable balance.');
  return BigInt(value as string | number);
}

const EVM: ChainAdapter = {
  address: ({ evmKey }) => (evmKey ? evmAddressFromPrivateKey(evmKey) : null),
  coinDecimals: 18,
  coinBalance: async (rpc, owner) => units(await rpc('eth_getBalance', [owner, 'latest'])),
  tokenBalance: async (rpc, owner, token) => {
    const data = `0x70a08231${owner.slice(2).toLowerCase().padStart(64, '0')}`;
    return units(await rpc('eth_call', [{ to: token.address, data }, 'latest']));
  },
  tokenAddress: /^0x[0-9a-fA-F]{40}$/,
};

const SOLANA: ChainAdapter = {
  address: ({ solanaKey }) => (solanaKey ? solanaAddressFromPrivateKey(solanaKey) : null),
  coinDecimals: 9,
  coinBalance: async (rpc, owner) => units((await rpc('getBalance', [owner, { commitment: 'confirmed' }]))?.value),
  tokenBalance: async (rpc, owner, token) => {
    const found = await rpc('getTokenAccountsByOwner', [
      owner,
      { mint: token.address },
      { encoding: 'jsonParsed', commitment: 'confirmed' },
    ]);
    if (!Array.isArray(found?.value)) throw new WalletError('The node sent an unreadable balance.');
    return (found.value as any[]).reduce(
      (sum, entry) => sum + units(entry?.account?.data?.parsed?.info?.tokenAmount?.amount),
      0n,
    );
  },
  tokenAddress: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
};

/** One adapter per chain family. A new family needs an entry here and its key in `ChainKeys`. */
export const CHAIN_KINDS = { evm: EVM, solana: SOLANA } satisfies Record<string, ChainAdapter>;
export type ChainKind = keyof typeof CHAIN_KINDS;

export const DEFAULT_CHAINS: Record<string, ChainConfig> = {
  base: {
    kind: 'evm',
    rpcUrl: EVM_CHAINS.base.rpcUrl,
    coin: 'ETH',
    tokens: { USDC: { address: EVM_CHAINS.base.usdc, decimals: 6 } },
  },
  polygon: {
    kind: 'evm',
    rpcUrl: EVM_CHAINS.polygon.rpcUrl,
    coin: 'POL',
    tokens: { USDC: { address: EVM_CHAINS.polygon.usdc, decimals: 6 } },
  },
  solana: {
    kind: 'solana',
    rpcUrl: 'https://api.mainnet-beta.solana.com',
    coin: 'SOL',
    tokens: { USDC: { address: SOLANA_USDC, decimals: 6 } },
  },
};

export interface ChainServiceOptions extends ChainKeys {
  /** Adds chains to `DEFAULT_CHAINS`, or replaces one of the same name. */
  chains?: Record<string, ChainConfig>;
  /** Overrides the RPC of a default chain that `chains` does not replace. */
  rpcUrls?: Record<string, string | undefined>;
  fetchFn?: FetchFn;
}

export class ChainService {
  private chains = new Map<string, ChainConfig>();

  constructor(private opts: ChainServiceOptions) {
    for (const [name, chain] of Object.entries(DEFAULT_CHAINS)) {
      this.chains.set(name, { ...chain, rpcUrl: opts.rpcUrls?.[name] ?? chain.rpcUrl });
    }
    for (const [name, chain] of Object.entries(opts.chains ?? {})) this.chains.set(name, chain);
  }

  /** Disco's receiving address on one chain, or on every chain it has a key for. */
  receive(name?: string | null): { chain: string; address: string }[] {
    return this.owned(name).map(({ chain, address }) => ({ chain, address }));
  }

  /** One line per chain; a chain whose node fails is reported without hiding the others. */
  async balances(name?: string | null): Promise<string> {
    const lines = await Promise.all(
      this.owned(name).map(async ({ chain, address, config }) => {
        try {
          return `**${chain}**: ${(await this.read(config, address)).join(', ')}`;
        } catch (error) {
          return `**${chain}**: unavailable. ${error instanceof WalletError ? error.message : 'The balance could not be read.'}`;
        }
      }),
    );
    return lines.join('\n');
  }

  private owned(name?: string | null): { chain: string; address: string; config: ChainConfig }[] {
    const wanted = name?.trim().toLowerCase();
    if (wanted && !this.chains.has(wanted)) {
      throw new WalletError(`Unknown chain. Use one of: ${[...this.chains.keys()].join(', ')}.`);
    }
    const found = [...this.chains]
      .filter(([chain]) => !wanted || chain === wanted)
      .flatMap(([chain, config]) => {
        const address = CHAIN_KINDS[config.kind].address(this.opts);
        return address ? [{ chain, address, config }] : [];
      });
    if (found.length === 0) throw new WalletError(`Disco has no wallet key for ${wanted ?? 'any chain'} yet.`);
    return found;
  }

  private read(config: ChainConfig, owner: string): Promise<string[]> {
    const adapter: ChainAdapter = CHAIN_KINDS[config.kind];
    const rpc: Rpc = async (method, params) => {
      const answer = await fetchJson(this.opts.fetchFn ?? fetch, config.rpcUrl, { jsonrpc: '2.0', id: 1, method, params });
      if (answer?.error || answer?.result === undefined) throw new WalletError(`The node refused ${method}.`);
      return answer.result;
    };
    const show = (amount: bigint, decimals: number, symbol: string) => {
      const text = formatToken(amount.toString(), decimals);
      return `${amount > 0n && text === '0' ? '<0.00000001' : text} ${symbol}`;
    };
    return Promise.all([
      adapter.coinBalance(rpc, owner).then((amount) => show(amount, adapter.coinDecimals, config.coin)),
      ...Object.entries(config.tokens ?? {}).map(([symbol, token]) =>
        adapter.tokenBalance(rpc, owner, token).then((amount) => show(amount, token.decimals, symbol)),
      ),
    ]);
  }
}

export function validateChains(config: unknown): void {
  if (config === undefined) return;
  const at = 'fleet: "integrations.wallet.chains';
  const isObject = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const isSymbol = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9.]{1,12}$/.test(value);
  if (!isObject(config)) throw new Error(`${at}" must be an object`);
  for (const [name, chain] of Object.entries(config)) {
    const here = `${at}.${name}`;
    if (!/^[a-z0-9-]{1,20}$/.test(name)) throw new Error(`${here}" must be a lower-case chain name`);
    if (!isObject(chain) || typeof chain.kind !== 'string' || !Object.hasOwn(CHAIN_KINDS, chain.kind)) {
      throw new Error(`${here}.kind" must be one of: ${Object.keys(CHAIN_KINDS).join(', ')}`);
    }
    if (typeof chain.rpcUrl !== 'string' || !/^https:\/\/\S+$/.test(chain.rpcUrl) || !URL.canParse(chain.rpcUrl)) {
      throw new Error(`${here}.rpcUrl" must be an https URL`);
    }
    if (!isSymbol(chain.coin)) throw new Error(`${here}.coin" must be a symbol of up to 12 letters or digits`);
    if (chain.tokens === undefined) continue;
    if (!isObject(chain.tokens)) throw new Error(`${here}.tokens" must be an object`);
    const { tokenAddress } = CHAIN_KINDS[chain.kind as ChainKind];
    for (const [symbol, token] of Object.entries(chain.tokens)) {
      const valid =
        isSymbol(symbol) &&
        isObject(token) &&
        typeof token.address === 'string' &&
        tokenAddress.test(token.address) &&
        Number.isInteger(token.decimals) &&
        Number(token.decimals) >= 0 &&
        Number(token.decimals) <= 36;
      if (!valid) throw new Error(`${here}.tokens.${symbol}" needs a ${chain.kind} token address and decimals from 0 to 36`);
    }
  }
}
