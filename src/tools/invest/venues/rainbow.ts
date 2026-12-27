import { compareDecimal, divDecimal, fromScaled, mulDecimal, normalizeDecimal, toScaled } from '../decimal.js';
import { sanitizeUntrusted } from '../policy.js';
import type { DiscoAgentWallet } from '../wallet.js';
import type { BalanceRow, OrderReceipt, QuotePreview, ResolvedTrade, VenueAdapter } from '../types.js';

export interface RainbowAdapterOptions {
  wallet: DiscoAgentWallet;
  rpcUrl?: string;
  chainId?: number;
  swapApiUrl?: string;
  swapApiKey?: string;
  connectOrigin?: string;
  fetchFn?: typeof fetch;
}

interface EvmToken {
  symbol: string;
  address: string;
  decimals: number;
}

// Default Base mainnet tokens (matches wetwarehq/wallet-connect default network)
const BASE_TOKENS: Record<string, EvmToken> = {
  ETH: { symbol: 'ETH', address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE', decimals: 18 },
  WETH: { symbol: 'WETH', address: '0x4200000000000000000000000000000000000006', decimals: 18 },
  USDC: { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
  USDBC: { symbol: 'USDBC', address: '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA', decimals: 6 },
  CBBTC: { symbol: 'CBBTC', address: '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf', decimals: 8 },
};

const NATIVE_ETH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

function resolveToken(symbolOrAddress: string): EvmToken {
  const upper = symbolOrAddress.toUpperCase();
  if (BASE_TOKENS[upper]) return BASE_TOKENS[upper]!;
  if (/^0x[0-9a-fA-F]{40}$/.test(symbolOrAddress)) {
    return { symbol: upper, address: symbolOrAddress, decimals: 18 };
  }
  throw new Error(
    `Unknown Rainbow/Base token "${symbolOrAddress}". Use ETH, WETH, USDC, CBBTC, or a 0x token contract address.`,
  );
}

function encodeBalanceOf(ownerAddress: string): string {
  const clean = ownerAddress.replace(/^0x/i, '').toLowerCase().padStart(64, '0');
  return `0x70a08231${clean}`;
}

export class RainbowAdapter implements VenueAdapter {
  readonly name = 'rainbow' as const;
  readonly mode = 'invest' as const;
  private readonly rpcUrl: string;
  private readonly chainId: number;
  private readonly swapApiUrl: string;
  private readonly connectOrigin: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: RainbowAdapterOptions) {
    this.rpcUrl = opts.rpcUrl ?? 'https://mainnet.base.org';
    this.chainId = opts.chainId ?? 8453;
    this.swapApiUrl = (opts.swapApiUrl ?? 'https://swap.p.rainbow.me/v1/quote').replace(/\/+$/, '');
    this.connectOrigin = (opts.connectOrigin ?? 'https://getwetware.xyz').replace(/\/+$/, '');
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  configured(): boolean {
    return this.opts.wallet.hasEvm();
  }

  private async rpc<T>(method: string, params: unknown[]): Promise<T> {
    const res = await this.fetchFn(this.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`EVM RPC ${method} failed (${res.status}): ${sanitizeUntrusted(text)}`);
    const parsed = JSON.parse(text) as { result?: T; error?: { message?: string } };
    if (parsed.error) throw new Error(`EVM RPC ${method}: ${sanitizeUntrusted(parsed.error.message ?? 'error')}`);
    return parsed.result as T;
  }

  async balances(): Promise<BalanceRow[]> {
    const owner = this.opts.wallet.evmAddress;
    if (!owner) throw new Error('DISCO_WALLET_EVM_KEY is not configured. Run `pnpm invest-key` to provision Disco wallet.');
    const rows: BalanceRow[] = [];
    const ethHex = await this.rpc<string>('eth_getBalance', [owner, 'latest']);
    const ethBal = fromScaled(BigInt(ethHex || '0x0'), 18);
    if (compareDecimal(ethBal, '0') > 0) {
      rows.push({ venue: this.name, asset: 'ETH', available: ethBal, total: ethBal });
    }
    for (const token of [BASE_TOKENS.USDC!, BASE_TOKENS.WETH!, BASE_TOKENS.CBBTC!]) {
      try {
        const hex = await this.rpc<string>('eth_call', [{ to: token.address, data: encodeBalanceOf(owner) }, 'latest']);
        const bal = fromScaled(BigInt(hex && hex !== '0x' ? hex : '0x0'), token.decimals);
        if (compareDecimal(bal, '0') > 0) {
          rows.push({
            venue: this.name,
            asset: token.symbol,
            available: bal,
            total: bal,
            ...(token.symbol === 'USDC' ? { usdValue: bal } : {}),
          });
        }
      } catch {
        // Ignore individual token RPC read failures so other balances still return
      }
    }
    return rows;
  }

  async quote(trade: ResolvedTrade): Promise<QuotePreview> {
    const owner = this.opts.wallet.evmAddress;
    if (!owner) throw new Error('DISCO_WALLET_EVM_KEY is not configured.');
    const isBuy = trade.side === 'buy' || trade.side === 'long';
    const sellToken = resolveToken(isBuy ? trade.quoteAsset : trade.asset);
    const buyToken = resolveToken(isBuy ? trade.asset : trade.quoteAsset);
    const sellAmountUnits = toScaled(trade.resolvedAmount, sellToken.decimals).toString();
    const params = new URLSearchParams({
      chainId: String(this.chainId),
      sellTokenAddress: sellToken.address,
      buyTokenAddress: buyToken.address,
      sellAmount: sellAmountUnits,
      fromAddress: owner,
      slippage: String((trade.slippageBps ?? 100) / 100),
    });
    const res = await this.fetchFn(`${this.swapApiUrl}?${params.toString()}`, {
      headers: {
        ...(this.opts.swapApiKey ? { Authorization: `Bearer ${this.opts.swapApiKey}` } : {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Rainbow swap quote failed (${res.status}): ${sanitizeUntrusted(text)}`);
    }
    const q = JSON.parse(text) as {
      buyAmount?: string;
      sellAmount?: string;
      to?: string;
      data?: string;
      value?: string;
      defaultGasLimit?: string;
      gas?: string;
      sellTokenValueInUsd?: string;
      buyTokenValueInUsd?: string;
      feePercentageBasisPoints?: number;
    };
    const buyAmount = fromScaled(BigInt(q.buyAmount ?? '0'), buyToken.decimals);
    if (compareDecimal(buyAmount, '0') <= 0) {
      throw new Error('Rainbow swap quote returned zero output amount.');
    }
    const estimatedUsd = normalizeDecimal(
      q.sellTokenValueInUsd ??
        q.buyTokenValueInUsd ??
        (sellToken.symbol === 'USDC' ? trade.resolvedAmount : buyToken.symbol === 'USDC' ? buyAmount : '0'),
    );
    if (compareDecimal(estimatedUsd, '0') <= 0) {
      throw new Error('Rainbow swap quote missing USD valuation; cannot verify spend limit.');
    }
    const estimatedPrice = isBuy
      ? divDecimal(trade.resolvedAmount, buyAmount, 8)
      : divDecimal(buyAmount, trade.resolvedAmount, 8);
    return {
      venue: this.name,
      mode: this.mode,
      side: trade.side,
      asset: trade.asset,
      quoteAsset: trade.quoteAsset,
      amountInput: trade.amountInput,
      resolvedAmount: trade.resolvedAmount,
      amountUnit: trade.amountUnit,
      estimatedPrice,
      estimatedUsd,
      estimatedOutput: buyAmount,
      routeSummary: `Rainbow Swap (chain ${this.chainId}): ${sellToken.symbol} -> ${buyToken.symbol}`,
      approvalUrl: `${this.connectOrigin}/connect`,
      rawPayload: {
        to: q.to,
        data: q.data,
        value: q.value ?? (sellToken.address === NATIVE_ETH ? sellAmountUnits : '0'),
        gasLimit: q.defaultGasLimit ?? q.gas ?? '300000',
      },
    };
  }

  async execute(_trade: ResolvedTrade, preview: QuotePreview, idempotencyKey: string): Promise<OrderReceipt> {
    const owner = this.opts.wallet.evmAddress;
    if (!owner) throw new Error('DISCO_WALLET_EVM_KEY is not configured.');
    const raw = preview.rawPayload ?? {};
    const to = typeof raw.to === 'string' ? raw.to : '';
    const data = typeof raw.data === 'string' ? raw.data : '';
    if (!to || !data) {
      throw new Error('Rainbow swap preview missing executable calldata (to/data).');
    }
    const [nonceHex, gasPriceHex] = await Promise.all([
      this.rpc<string>('eth_getTransactionCount', [owner, 'pending']),
      this.rpc<string>('eth_gasPrice', []),
    ]);
    const gasPrice = BigInt(gasPriceHex || '0x3b9aca00');
    const maxPriorityFeePerGas = gasPrice / 10n > 0n ? gasPrice / 10n : 1_000_000n;
    const maxFeePerGas = gasPrice * 2n;
    const signedTx = this.opts.wallet.signEip1559Tx({
      chainId: BigInt(this.chainId),
      nonce: BigInt(nonceHex || '0x0'),
      maxPriorityFeePerGas,
      maxFeePerGas,
      gasLimit: BigInt(String(raw.gasLimit ?? '300000')),
      to,
      value: BigInt(String(raw.value ?? '0')),
      data,
    });
    const txHash = await this.rpc<string>('eth_sendRawTransaction', [signedTx]);
    return {
      venue: this.name,
      orderId: txHash,
      idempotencyKey,
      status: 'submitted',
      txHash,
      explorerUrl: this.chainId === 8453 ? `https://basescan.org/tx/${txHash}` : undefined,
      message: `Broadcasted Rainbow swap tx ${txHash}`,
    };
  }

  async status(orderId: string, idempotencyKey: string): Promise<OrderReceipt> {
    if (!orderId) {
      return { venue: this.name, orderId: idempotencyKey, idempotencyKey, status: 'uncertain' };
    }
    const receipt = await this.rpc<{ status?: string } | null>('eth_getTransactionReceipt', [orderId]);
    if (!receipt) {
      return { venue: this.name, orderId, idempotencyKey, status: 'open', txHash: orderId };
    }
    return {
      venue: this.name,
      orderId,
      idempotencyKey,
      status: receipt.status === '0x1' ? 'filled' : 'rejected',
      txHash: orderId,
      explorerUrl: this.chainId === 8453 ? `https://basescan.org/tx/${orderId}` : undefined,
    };
  }
}

export { mulDecimal };
