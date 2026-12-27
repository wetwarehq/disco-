import { compareDecimal, divDecimal, fromScaled, normalizeDecimal, toScaled } from '../decimal.js';
import { sanitizeUntrusted } from '../policy.js';
import { base58Encode, type DiscoAgentWallet } from '../wallet.js';
import type { BalanceRow, OrderReceipt, QuotePreview, ResolvedTrade, VenueAdapter } from '../types.js';

export interface PhantomAdapterOptions {
  wallet: DiscoAgentWallet;
  rpcUrl?: string;
  jupiterBaseUrl?: string;
  connectOrigin?: string;
  fetchFn?: typeof fetch;
}

interface SolToken {
  symbol: string;
  mint: string;
  decimals: number;
}

const SOLANA_TOKENS: Record<string, SolToken> = {
  SOL: { symbol: 'SOL', mint: 'So11111111111111111111111111111111111111112', decimals: 9 },
  USDC: { symbol: 'USDC', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
  USDT: { symbol: 'USDT', mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
  BONK: { symbol: 'BONK', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', decimals: 5 },
  JUP: { symbol: 'JUP', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', decimals: 6 },
  WIF: { symbol: 'WIF', mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', decimals: 6 },
};

const MINT_TO_SYMBOL = new Map(Object.values(SOLANA_TOKENS).map((t) => [t.mint, t.symbol]));

function resolveSolToken(symbolOrMint: string): SolToken {
  const upper = symbolOrMint.toUpperCase();
  if (SOLANA_TOKENS[upper]) return SOLANA_TOKENS[upper]!;
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(symbolOrMint)) {
    return { symbol: symbolOrMint.slice(0, 6), mint: symbolOrMint, decimals: 6 };
  }
  throw new Error(
    `Unknown Solana/Phantom token "${symbolOrMint}". Use SOL, USDC, USDT, BONK, JUP, WIF, or a base58 mint address.`,
  );
}

/**
 * Signs a serialized Solana transaction (legacy or v0 versioned) by decoding the compact-u16
 * signature count, signing the trailing message bytes with Ed25519, and inserting the signature
 * into slot 0 (fee payer / user signer).
 */
export function signSerializedSolanaTx(serializedTxBase64: string, wallet: DiscoAgentWallet): {
  signedTxBase64: string;
  signatureBase58: string;
} {
  const raw = Buffer.from(serializedTxBase64, 'base64');
  if (raw.length < 66) throw new Error('Invalid serialized Solana transaction');
  // Decode compact-u16 signature count (1 byte for counts < 128)
  const sigCount = raw[0]!;
  const sigSectionLen = 1 + sigCount * 64;
  if (sigCount < 1 || raw.length <= sigSectionLen) {
    throw new Error('Malformed Solana transaction signature header');
  }
  const message = raw.subarray(sigSectionLen);
  const sig = wallet.signSolana(message);
  const signed = Buffer.from(raw);
  sig.copy(signed, 1);
  return {
    signedTxBase64: signed.toString('base64'),
    signatureBase58: base58Encode(sig),
  };
}

export class PhantomAdapter implements VenueAdapter {
  readonly name = 'phantom' as const;
  readonly mode = 'flip' as const;
  private readonly rpcUrl: string;
  private readonly jupiterBaseUrl: string;
  private readonly connectOrigin: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: PhantomAdapterOptions) {
    this.rpcUrl = opts.rpcUrl ?? 'https://api.mainnet-beta.solana.com';
    this.jupiterBaseUrl = (opts.jupiterBaseUrl ?? 'https://lite-api.jup.ag/swap/v1').replace(/\/+$/, '');
    this.connectOrigin = (opts.connectOrigin ?? 'https://getwetware.xyz').replace(/\/+$/, '');
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  configured(): boolean {
    return this.opts.wallet.hasSolana();
  }

  private async rpc<T>(method: string, params: unknown[]): Promise<T> {
    const res = await this.fetchFn(this.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Solana RPC ${method} failed (${res.status}): ${sanitizeUntrusted(text)}`);
    const parsed = JSON.parse(text) as { result?: T; error?: { message?: string } };
    if (parsed.error) throw new Error(`Solana RPC ${method}: ${sanitizeUntrusted(parsed.error.message ?? 'error')}`);
    return parsed.result as T;
  }

  async balances(): Promise<BalanceRow[]> {
    const owner = this.opts.wallet.solanaAddress;
    if (!owner) {
      throw new Error('DISCO_WALLET_SOLANA_KEY is not configured. Run `pnpm invest-key` to provision Disco wallet.');
    }
    const rows: BalanceRow[] = [];
    const solRes = await this.rpc<{ value?: number }>('getBalance', [owner]);
    const solBal = fromScaled(BigInt(solRes?.value ?? 0), 9);
    if (compareDecimal(solBal, '0') > 0) {
      rows.push({ venue: this.name, asset: 'SOL', available: solBal, total: solBal });
    }
    try {
      const tokenRes = await this.rpc<{
        value?: Array<{
          account?: {
            data?: {
              parsed?: {
                info?: {
                  mint?: string;
                  tokenAmount?: { uiAmountString?: string };
                };
              };
            };
          };
        }>;
      }>('getTokenAccountsByOwner', [
        owner,
        { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
        { encoding: 'jsonParsed' },
      ]);
      for (const acc of tokenRes?.value ?? []) {
        const info = acc.account?.data?.parsed?.info;
        const amt = normalizeDecimal(info?.tokenAmount?.uiAmountString ?? '0');
        if (!info?.mint || compareDecimal(amt, '0') <= 0) continue;
        const symbol = MINT_TO_SYMBOL.get(info.mint) ?? info.mint.slice(0, 6);
        rows.push({
          venue: this.name,
          asset: symbol,
          available: amt,
          total: amt,
          ...(symbol === 'USDC' || symbol === 'USDT' ? { usdValue: amt } : {}),
        });
      }
    } catch {
      // Return SOL balance even if SPL scan fails
    }
    return rows;
  }

  async quote(trade: ResolvedTrade): Promise<QuotePreview> {
    const isBuy = trade.side === 'buy' || trade.side === 'long';
    const inToken = resolveSolToken(isBuy ? trade.quoteAsset : trade.asset);
    const outToken = resolveSolToken(isBuy ? trade.asset : trade.quoteAsset);
    const inUnits = toScaled(trade.resolvedAmount, inToken.decimals).toString();
    const params = new URLSearchParams({
      inputMint: inToken.mint,
      outputMint: outToken.mint,
      amount: inUnits,
      slippageBps: String(trade.slippageBps ?? 100),
    });
    const res = await this.fetchFn(`${this.jupiterBaseUrl}/quote?${params.toString()}`);
    const text = await res.text();
    if (!res.ok) throw new Error(`Jupiter quote failed (${res.status}): ${sanitizeUntrusted(text)}`);
    const quoteResponse = JSON.parse(text) as {
      outAmount?: string;
      swapUsdValue?: string;
      priceImpactPct?: string;
    };
    const outAmount = fromScaled(BigInt(quoteResponse.outAmount ?? '0'), outToken.decimals);
    if (compareDecimal(outAmount, '0') <= 0) {
      throw new Error('Jupiter quote returned zero output.');
    }
    const estimatedUsd = normalizeDecimal(
      quoteResponse.swapUsdValue ??
        (inToken.symbol === 'USDC' || inToken.symbol === 'USDT'
          ? trade.resolvedAmount
          : outToken.symbol === 'USDC' || outToken.symbol === 'USDT'
            ? outAmount
            : '0'),
    );
    if (compareDecimal(estimatedUsd, '0') <= 0) {
      throw new Error('Jupiter quote missing USD valuation; cannot verify spend limit.');
    }
    const estimatedPrice = isBuy
      ? divDecimal(trade.resolvedAmount, outAmount, 8)
      : divDecimal(outAmount, trade.resolvedAmount, 8);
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
      estimatedOutput: outAmount,
      routeSummary: `Phantom/Jupiter: ${inToken.symbol} -> ${outToken.symbol}`,
      approvalUrl: `${this.connectOrigin}/connect`,
      rawPayload: { quoteResponse },
    };
  }

  async execute(_trade: ResolvedTrade, preview: QuotePreview, idempotencyKey: string): Promise<OrderReceipt> {
    const owner = this.opts.wallet.solanaAddress;
    if (!owner) throw new Error('DISCO_WALLET_SOLANA_KEY is not configured.');
    const quoteResponse = preview.rawPayload?.quoteResponse;
    if (!quoteResponse) throw new Error('Phantom swap preview missing Jupiter quoteResponse.');
    const swapRes = await this.fetchFn(`${this.jupiterBaseUrl}/swap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        quoteResponse,
        userPublicKey: owner,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
      }),
    });
    const swapText = await swapRes.text();
    if (!swapRes.ok) {
      throw new Error(`Jupiter /swap failed (${swapRes.status}): ${sanitizeUntrusted(swapText)}`);
    }
    const { swapTransaction } = JSON.parse(swapText) as { swapTransaction?: string };
    if (!swapTransaction) throw new Error('Jupiter /swap did not return swapTransaction.');
    const { signedTxBase64, signatureBase58 } = signSerializedSolanaTx(swapTransaction, this.opts.wallet);
    const rpcSig = await this.rpc<string>('sendTransaction', [
      signedTxBase64,
      { encoding: 'base64', skipPreflight: false, maxRetries: 2 },
    ]);
    const txHash = rpcSig || signatureBase58;
    return {
      venue: this.name,
      orderId: txHash,
      idempotencyKey,
      status: 'submitted',
      txHash,
      explorerUrl: `https://solscan.io/tx/${txHash}`,
      message: `Broadcasted Solana flip tx ${txHash}`,
    };
  }

  async status(orderId: string, idempotencyKey: string): Promise<OrderReceipt> {
    if (!orderId) {
      return { venue: this.name, orderId: idempotencyKey, idempotencyKey, status: 'uncertain' };
    }
    const res = await this.rpc<{
      value?: Array<{ confirmationStatus?: string; err?: unknown } | null>;
    }>('getSignatureStatuses', [[orderId]]);
    const info = res?.value?.[0];
    if (!info) {
      return { venue: this.name, orderId, idempotencyKey, status: 'open', txHash: orderId };
    }
    const mapped: OrderReceipt['status'] = info.err
      ? 'rejected'
      : info.confirmationStatus === 'finalized' || info.confirmationStatus === 'confirmed'
        ? 'filled'
        : 'open';
    return {
      venue: this.name,
      orderId,
      idempotencyKey,
      status: mapped,
      txHash: orderId,
      explorerUrl: `https://solscan.io/tx/${orderId}`,
    };
  }
}
