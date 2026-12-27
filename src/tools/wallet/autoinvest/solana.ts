import { createHash } from 'node:crypto';
import { base58Encode, signSolanaMessage, solanaAddressFromPrivateKey } from '../keys.js';
import { WalletError } from '../policy.js';
import {
  SwapReverted,
  fetchJson,
  toBigInt,
  type FetchFn,
  type InvestTarget,
  type Quote,
  type SwapHooks,
  type SwapOutcome,
  type Venue,
} from './venue.js';

export const SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const JUPITER_API = 'https://lite-api.jup.ag/swap/v1';
const DEFAULT_RPC = 'https://api.mainnet-beta.solana.com';
/** The most SOL one swap may cost: network fee, priority fee and rent for a new token account. */
const MAX_FEE_LAMPORTS = 10_000_000n;
const MAX_PRIORITY_LAMPORTS = 2_000_000;
const CONFIRM_TIMEOUT_MS = 90_000;
/** Solana RPCs report at most 16 accounts per simulation; one is the wallet itself. */
const MAX_WATCHED = 15;
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58Decode(text: string): Buffer {
  let value = 0n;
  for (const char of text) {
    const digit = BASE58.indexOf(char);
    if (digit < 0) throw new WalletError('Not a base58 address.');
    value = value * 58n + BigInt(digit);
  }
  const hex = value === 0n ? '' : value.toString(16);
  const body = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  const zeros = text.length - text.replace(/^1+/, '').length;
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

function publicKey(address: string): Buffer {
  const bytes = base58Decode(address);
  if (bytes.length !== 32) throw new WalletError(`\`${address}\` is not a Solana address.`);
  return bytes;
}

const P = 2n ** 255n - 19n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const mod = (value: bigint) => ((value % P) + P) % P;

function power(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  for (let b = mod(base), e = exponent; e > 0n; e >>= 1n, b = mod(b * b)) if (e & 1n) result = mod(result * b);
  return result;
}

/** Whether 32 bytes are a point on ed25519; program-derived addresses must not be. */
export function isOnCurve(bytes: Uint8Array): boolean {
  const copy = Buffer.from(bytes);
  copy[31] = copy[31]! & 0x7f;
  const y = BigInt(`0x${Buffer.from(copy).reverse().toString('hex')}`);
  if (y >= P) return false;
  const u = mod(y * y - 1n);
  const v = mod(D * y * y + 1n);
  const x = mod(u * power(v, 3n) * power(u * power(v, 7n), (P - 5n) / 8n));
  const check = mod(v * x * x);
  return check === u || check === mod(-u);
}

/** The associated token account of `owner` for `mint`. */
export function associatedTokenAddress(owner: string, mint: string, tokenProgram: string): string {
  const seeds = [publicKey(owner), publicKey(tokenProgram), publicKey(mint)];
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = createHash('sha256')
      .update(Buffer.concat([...seeds, Buffer.from([bump]), publicKey(ATA_PROGRAM), Buffer.from('ProgramDerivedAddress')]))
      .digest();
    if (!isOnCurve(hash)) return base58Encode(hash);
  }
  throw new WalletError('No token account address could be derived.');
}

/** The only programs a swap may call directly: compute budget, token account creation and Jupiter itself. */
const SWAP_PROGRAMS = [
  'ComputeBudget111111111111111111111111111111',
  ATA_PROGRAM,
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4',
];

/**
 * Splits a serialized transaction into its signature slot and message, and refuses it unless `payer`
 * alone signs it and it calls only Jupiter's own programs. Simulating it then shows what it does:
 * those programs cannot behave differently once it is sent, beyond the price moving.
 */
export function parseSwapTransaction(encoded: string, payer: string): { bytes: Buffer; message: Buffer } {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 1 + 64 + 40 || bytes[0] !== 1) throw new WalletError('The swap needs other signers than Disco.');
  const message = bytes.subarray(65);
  let at = message[0]! & 0x80 ? 1 : 0;
  if (at === 1 && message[0] !== 0x80) throw new WalletError('The swap uses an unknown transaction version.');
  const malformed = () => new WalletError('The swap transaction could not be read.');
  const byte = () => {
    if (at >= message.length) throw malformed();
    return message[at++]!;
  };
  const count = () => {
    let value = 0;
    for (let shift = 0; shift <= 14; shift += 7) {
      const next = byte();
      value |= (next & 0x7f) << shift;
      if (!(next & 0x80)) return value;
    }
    throw malformed();
  };
  const signers = byte();
  at += 2;
  const keys = Array.from({ length: count() }, () => {
    const key = message.subarray(at, at + 32);
    at += 32;
    if (key.length !== 32) throw malformed();
    return base58Encode(key);
  });
  if (signers !== 1 || keys[0] !== payer) throw new WalletError("The swap is not paid and signed by Disco's wallet alone.");
  at += 32;
  const instructions = count();
  if (instructions === 0) throw malformed();
  for (let index = 0; index < instructions; index += 1) {
    // A program must be one of the transaction's own keys, never one loaded from a lookup table.
    const program = keys[byte()];
    const accounts = count();
    at += accounts;
    const data = count();
    at += data;
    if (at > message.length) throw malformed();
    if (!program || !SWAP_PROGRAMS.includes(program)) {
      throw new WalletError(`The swap calls a program other than Jupiter (${program}). Nothing was signed.`);
    }
  }
  return { bytes, message };
}

interface TokenAccount {
  address: string;
  mint: string;
  amount: bigint;
}

type Simulated = { lamports: number; data?: { parsed?: { info?: Record<string, any> } } } | null;

/** Refuses a simulated swap that does anything to the wallet but trade `amount` USDC for at least `floor` of the target. */
export function checkSimulation(
  owner: string,
  target: { mint: string; account: string },
  before: { lamports: bigint; tokens: TokenAccount[] },
  after: { wallet: Simulated; tokens: Map<string, Simulated> },
  amount: bigint,
  floor: bigint,
): void {
  const info = (address: string) => after.tokens.get(address)?.data?.parsed?.info;
  const held = (address: string) => BigInt(info(address)?.tokenAmount?.amount ?? '0');
  let usdcSpent = 0n;
  for (const account of before.tokens) {
    const now = info(account.address);
    if (!now || now.owner !== owner || now.delegate || now.mint !== account.mint) {
      throw new WalletError("The swap would change who controls one of Disco's token accounts.");
    }
    const change = held(account.address) - account.amount;
    if (account.mint === SOLANA_USDC) usdcSpent -= change;
    else if (change < 0n) throw new WalletError('The swap would spend a token other than USDC.');
  }
  if (usdcSpent > amount) throw new WalletError('The swap would spend more USDC than was approved.');
  const made = info(target.account);
  if (!made || made.owner !== owner || made.mint !== target.mint || made.delegate) {
    throw new WalletError("The swap would not pay Disco's own token account.");
  }
  const start = before.tokens.find((account) => account.address === target.account)?.amount ?? 0n;
  if (held(target.account) - start < floor) throw new WalletError('The price moved past the approved minimum. Nothing was signed.');
  if (!after.wallet || BigInt(after.wallet.lamports) < before.lamports - MAX_FEE_LAMPORTS) {
    throw new WalletError('The swap would cost more SOL than a network fee.');
  }
}

export interface SolanaVenueOptions {
  solanaKey?: string;
  rpcUrl?: string;
  fetchFn?: FetchFn;
  confirmTimeoutMs?: number;
  pollMs?: number;
}

/** Swaps USDC through Jupiter on Solana, from Disco's own key. */
export class SolanaVenue implements Venue {
  readonly name = 'Solana';
  readonly usdc = SOLANA_USDC;
  private fetchFn: FetchFn;

  constructor(private opts: SolanaVenueOptions) {
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  explorer(transaction: string): string {
    return `https://solscan.io/tx/${transaction}`;
  }

  private owner(): string {
    if (!this.opts.solanaKey) throw new WalletError('Disco has no Solana wallet yet (DISCO_WALLET_SOLANA_KEY is not set).');
    return solanaAddressFromPrivateKey(this.opts.solanaKey);
  }

  private async rpc(method: string, params: unknown[]): Promise<any> {
    const answer = await fetchJson(this.fetchFn, this.opts.rpcUrl ?? DEFAULT_RPC, { jsonrpc: '2.0', id: 1, method, params });
    if (answer?.error) throw new WalletError(`Solana refused ${method}: ${String(answer.error.message ?? 'error').slice(0, 200)}`);
    return answer?.result;
  }

  private async tokens(owner: string): Promise<TokenAccount[]> {
    const lists = await Promise.all(
      TOKEN_PROGRAMS.map((programId) =>
        this.rpc('getTokenAccountsByOwner', [owner, { programId }, { encoding: 'jsonParsed', commitment: 'confirmed' }]),
      ),
    );
    return lists.flatMap((list) =>
      (list?.value ?? []).map((entry: any) => ({
        address: String(entry.pubkey),
        mint: String(entry.account?.data?.parsed?.info?.mint),
        amount: BigInt(entry.account?.data?.parsed?.info?.tokenAmount?.amount ?? '0'),
      })),
    );
  }

  private async lamports(owner: string): Promise<bigint> {
    return BigInt((await this.rpc('getBalance', [owner, { commitment: 'confirmed' }]))?.value ?? 0);
  }

  private async mint(target: InvestTarget): Promise<{ program: string; decimals: number }> {
    const account = (await this.rpc('getAccountInfo', [target.address, { encoding: 'jsonParsed' }]))?.value;
    const parsed = account?.data?.parsed;
    if (!account || !TOKEN_PROGRAMS.includes(account.owner) || parsed?.type !== 'mint') {
      throw new WalletError(`${target.ticker}'s address in fleet.json is not a Solana token.`);
    }
    return { program: account.owner, decimals: Number(parsed.info?.decimals) };
  }

  async prepare(target: InvestTarget, amount: bigint): Promise<void> {
    const owner = this.owner();
    const [{ decimals }, tokens, lamports] = await Promise.all([this.mint(target), this.tokens(owner), this.lamports(owner)]);
    if (decimals !== target.decimals) {
      throw new WalletError(`${target.ticker} has ${decimals} decimals on Solana, not the ${target.decimals} in fleet.json.`);
    }
    const usdc = tokens.filter((account) => account.mint === SOLANA_USDC).reduce((sum, account) => sum + account.amount, 0n);
    if (usdc < amount) throw new WalletError(`Disco's wallet \`${owner}\` holds too little USDC on Solana.`);
    if (lamports < MAX_FEE_LAMPORTS) throw new WalletError(`Disco's wallet \`${owner}\` needs at least 0.01 SOL for the network fee.`);
  }

  async quote(target: InvestTarget, amount: bigint, slippageBps: number): Promise<Quote> {
    const query = new URLSearchParams({
      inputMint: SOLANA_USDC,
      outputMint: target.address,
      amount: amount.toString(),
      slippageBps: String(slippageBps),
      swapMode: 'ExactIn',
      restrictIntermediateTokens: 'true',
    });
    const raw = await fetchJson(this.fetchFn, `${JUPITER_API}/quote?${query}`);
    if (!Array.isArray(raw?.routePlan) || raw.routePlan.length === 0) {
      throw new WalletError(`No route from USDC to ${target.ticker} on Solana.`);
    }
    if (raw.inputMint !== SOLANA_USDC || raw.outputMint !== target.address || raw.inAmount !== amount.toString() || raw.platformFee) {
      throw new WalletError('The quote is for a different swap than was asked.');
    }
    const impact = Number(raw.priceImpactPct);
    if (!Number.isFinite(impact)) throw new WalletError(`${target.ticker} has no price on Solana, so the route cannot be checked.`);
    return {
      expectedOut: toBigInt(raw.outAmount, 'amount'),
      minOut: toBigInt(raw.otherAmountThreshold, 'minimum'),
      hops: raw.routePlan.map((step: any) => ({
        from: String(step?.swapInfo?.inputMint),
        to: String(step?.swapInfo?.outputMint),
        via: String(step?.swapInfo?.label ?? 'pool').slice(0, 40),
      })),
      impactBps: Math.max(0, Math.round(impact * 10_000)),
      raw,
    };
  }

  async swap(target: InvestTarget, amount: bigint, quote: Quote, floor: bigint, hooks: SwapHooks): Promise<SwapOutcome> {
    const owner = this.owner();
    const built = await fetchJson(this.fetchFn, `${JUPITER_API}/swap`, {
      quoteResponse: quote.raw,
      userPublicKey: owner,
      wrapAndUnwrapSol: false,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: MAX_PRIORITY_LAMPORTS, priorityLevel: 'high' } },
    });
    if (typeof built?.swapTransaction !== 'string') throw new WalletError('Jupiter did not build the swap.');
    const { bytes, message } = parseSwapTransaction(built.swapTransaction, owner);

    const [{ program }, tokens, lamports] = await Promise.all([this.mint(target), this.tokens(owner), this.lamports(owner)]);
    const account = associatedTokenAddress(owner, target.address, program);
    const watched = [...new Set([...tokens.map((token) => token.address), account])];
    if (watched.length > MAX_WATCHED) {
      throw new WalletError(`Disco's Solana wallet holds over ${MAX_WATCHED} token accounts, too many to check a swap against.`);
    }
    const simulated = (
      await this.rpc('simulateTransaction', [
        bytes.toString('base64'),
        { encoding: 'base64', sigVerify: false, commitment: 'confirmed', accounts: { encoding: 'jsonParsed', addresses: [owner, ...watched] } },
      ])
    )?.value;
    if (!simulated || simulated.err || !Array.isArray(simulated.accounts) || simulated.accounts.length !== watched.length + 1) {
      throw new WalletError('The swap failed when it was tried out, so nothing was signed.');
    }
    const [wallet, ...rest] = simulated.accounts as Simulated[];
    checkSimulation(
      owner,
      { mint: target.address, account },
      { lamports, tokens },
      { wallet: wallet ?? null, tokens: new Map(watched.map((address, index) => [address, rest[index] ?? null])) },
      amount,
      floor,
    );

    const held = async () => (await this.tokens(owner)).find((token) => token.address === account)?.amount ?? 0n;
    const before = tokens.find((token) => token.address === account)?.amount ?? 0n;
    hooks.signing();
    const signature = signSolanaMessage(message, this.opts.solanaKey!);
    signature.copy(bytes, 1);
    const transaction = base58Encode(signature);
    hooks.sent(transaction);
    await this.rpc('sendTransaction', [bytes.toString('base64'), { encoding: 'base64', skipPreflight: true, maxRetries: 5 }]);
    const deadline = Date.now() + (this.opts.confirmTimeoutMs ?? CONFIRM_TIMEOUT_MS);
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, this.opts.pollMs ?? 2000));
      const status = (await this.rpc('getSignatureStatuses', [[transaction]]).catch(() => null))?.value?.[0];
      if (!status) continue;
      // An error seen before confirmation can still be undone by a fork, so it is not final yet.
      if (status.confirmationStatus !== 'confirmed' && status.confirmationStatus !== 'finalized') continue;
      if (status.err) throw new SwapReverted(transaction);
      return { transaction, received: (await held()) - before };
    }
    throw new WalletError('Solana did not confirm the swap in time.');
  }
}
