import {
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  http,
  parseAbi,
  parseEventLogs,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, bsc, mainnet, polygon } from 'viem/chains';
import { normalizeHexKey } from '../keys.js';
import { WalletError } from '../policy.js';
import {
  SwapReverted,
  fetchJson,
  toBigInt,
  type FetchFn,
  type Hop,
  type InvestTarget,
  type Quote,
  type SwapHooks,
  type SwapOutcome,
  type Venue,
} from './venue.js';

/** KyberSwap MetaAggregationRouterV2, the same address on every chain. */
export const KYBER_ROUTER = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5';
const KYBER_API = 'https://aggregator-api.kyberswap.com';
/** KyberSwap allows some hosts as few as 4 requests a minute, so a refused request waits for the next window. */
const KYBER_PATIENCE_MS = 65_000;
const CONFIRM_TIMEOUT_MS = 120_000;

export const EVM_CHAINS = {
  base: {
    name: 'Base',
    chain: base,
    slug: 'base',
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    rpcUrl: 'https://mainnet.base.org',
    explorer: 'https://basescan.org/tx/',
    usdcDecimals: 6,
  },
  polygon: {
    name: 'Polygon',
    chain: polygon,
    slug: 'polygon',
    usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    rpcUrl: 'https://polygon-bor-rpc.publicnode.com',
    explorer: 'https://polygonscan.com/tx/',
    usdcDecimals: 6,
  },
  ethereum: {
    name: 'Ethereum',
    chain: mainnet,
    slug: 'ethereum',
    usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    rpcUrl: 'https://ethereum-rpc.publicnode.com',
    explorer: 'https://etherscan.io/tx/',
    usdcDecimals: 6,
  },
  bsc: {
    name: 'BNB Chain',
    chain: bsc,
    slug: 'bsc',
    usdc: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
    rpcUrl: 'https://bsc-rpc.publicnode.com',
    explorer: 'https://bscscan.com/tx/',
    usdcDecimals: 18,
  },
} as const;

const SWAP_ABI = parseAbi([
  'struct SwapDescriptionV2 { address srcToken; address dstToken; address[] srcReceivers; uint256[] srcAmounts; address[] feeReceivers; uint256[] feeAmounts; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; bytes permit; }',
  'struct SwapExecutionParams { address callTarget; address approveTarget; bytes targetData; SwapDescriptionV2 desc; bytes clientData; }',
  'function swap(SwapExecutionParams execution) payable returns (uint256 returnAmount, uint256 gasUsed)',
]);

const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

/** Refuses router calldata that does anything but swap `amount` of `src` into at least `floor` of `dst` for `receiver`. */
export function checkSwapCalldata(
  data: Hex,
  expected: { src: string; dst: string; receiver: string; amount: bigint; floor: bigint },
): void {
  let desc;
  try {
    const decoded = decodeFunctionData({ abi: SWAP_ABI, data });
    desc = decoded.args[0].desc;
  } catch {
    throw new WalletError('The router call is not a plain swap.');
  }
  if (!same(desc.srcToken, expected.src) || !same(desc.dstToken, expected.dst)) {
    throw new WalletError('The router call swaps different tokens than were approved.');
  }
  if (!same(desc.dstReceiver, expected.receiver)) throw new WalletError('The router call pays a different wallet than was approved.');
  if (desc.amount !== expected.amount) throw new WalletError('The router call spends a different amount than was approved.');
  if (desc.minReturnAmount < expected.floor) throw new WalletError('The price moved past the approved minimum. Nothing was signed.');
  if (desc.permit !== '0x') throw new WalletError('The router call carries a permit.');
}

function kyberHops(route: unknown): Hop[] {
  if (!Array.isArray(route) || route.length === 0) throw new WalletError('The quote has no route.');
  return route.flat().map((step: any) => {
    if (typeof step?.tokenIn !== 'string' || typeof step?.tokenOut !== 'string') {
      throw new WalletError('The quote has an unreadable route.');
    }
    return { from: step.tokenIn.toLowerCase(), to: step.tokenOut.toLowerCase(), via: String(step.exchange ?? 'pool').slice(0, 40) };
  });
}

export interface EvmVenueOptions {
  chain: keyof typeof EVM_CHAINS;
  evmKey?: string;
  rpcUrl?: string;
  fetchFn?: FetchFn;
  confirmTimeoutMs?: number;
}

/** Swaps USDC through KyberSwap's router on one EVM chain, from Disco's own key. */
export class EvmVenue implements Venue {
  readonly name: string;
  readonly usdc: string;
  private info: (typeof EVM_CHAINS)[keyof typeof EVM_CHAINS];
  private fetchFn: FetchFn;

  constructor(private opts: EvmVenueOptions) {
    this.info = EVM_CHAINS[opts.chain];
    this.name = this.info.name;
    this.usdc = this.info.usdc;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  explorer(transaction: string): string {
    return `${this.info.explorer}${transaction}`;
  }

  /** Amounts arrive in millionths of a USDC; BNB Chain's USDC has 18 decimals. */
  private units(amount: bigint): bigint {
    return amount * 10n ** BigInt(this.info.usdcDecimals - 6);
  }

  private account() {
    if (!this.opts.evmKey) throw new WalletError(`Disco has no ${this.name} wallet yet (DISCO_WALLET_EVM_KEY is not set).`);
    return privateKeyToAccount(`0x${normalizeHexKey(this.opts.evmKey).toString('hex')}`);
  }

  private clients() {
    const account = this.account();
    const transport = http(this.opts.rpcUrl ?? this.info.rpcUrl, { timeout: 20_000 });
    return {
      account,
      reader: createPublicClient({ chain: this.info.chain, transport }),
      signer: createWalletClient({ account, chain: this.info.chain, transport }),
    };
  }

  async prepare(target: InvestTarget, millionths: bigint): Promise<void> {
    const amount = this.units(millionths);
    const { account, reader } = this.clients();
    const token = target.address as Address;
    let decimals: number;
    let usdc: bigint;
    let gas: bigint;
    try {
      [decimals, usdc, gas] = await Promise.all([
        reader.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
        reader.readContract({ address: this.usdc as Address, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }),
        reader.getBalance({ address: account.address }),
      ]);
    } catch {
      throw new WalletError(`${this.name} could not be read. Check the RPC URL and the ${target.ticker} address.`);
    }
    if (decimals !== target.decimals) {
      throw new WalletError(`${target.ticker} has ${decimals} decimals on ${this.name}, not the ${target.decimals} in fleet.json.`);
    }
    if (usdc < amount) throw new WalletError(`Disco's wallet \`${account.address}\` holds too little USDC on ${this.name}.`);
    if (gas === 0n) {
      throw new WalletError(`Disco's wallet \`${account.address}\` has no ${this.info.chain.nativeCurrency.symbol} on ${this.name} for the network fee.`);
    }
  }

  async holding(target: InvestTarget): Promise<bigint> {
    const { account, reader } = this.clients();
    const token = target.address as Address;
    let decimals: number;
    let held: bigint;
    let gas: bigint;
    try {
      [decimals, held, gas] = await Promise.all([
        reader.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
        reader.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account.address] }),
        reader.getBalance({ address: account.address }),
      ]);
    } catch {
      throw new WalletError(`${this.name} could not be read. Check the RPC URL and the ${target.ticker} address.`);
    }
    if (decimals !== target.decimals) {
      throw new WalletError(`${target.ticker} has ${decimals} decimals on ${this.name}, not the ${target.decimals} in fleet.json.`);
    }
    if (held > 0n && gas === 0n) {
      throw new WalletError(`Disco's wallet \`${account.address}\` has no ${this.info.chain.nativeCurrency.symbol} on ${this.name} for the network fee.`);
    }
    return held;
  }

  quote(target: InvestTarget, millionths: bigint, slippageBps: number): Promise<Quote> {
    return this.route(target, this.usdc, target.address, this.units(millionths), slippageBps);
  }

  /** Quotes selling `tokens` of the target; the amounts out are USDC in millionths, rounded down. */
  async quoteSell(target: InvestTarget, tokens: bigint, slippageBps: number): Promise<Quote> {
    const quote = await this.route(target, target.address, this.usdc, tokens, slippageBps);
    const scale = this.units(1n);
    return { ...quote, expectedOut: quote.expectedOut / scale, minOut: quote.minOut / scale };
  }

  private async route(target: InvestTarget, tokenIn: string, tokenOut: string, amount: bigint, slippageBps: number): Promise<Quote> {
    const query = new URLSearchParams({ tokenIn, tokenOut, amountIn: amount.toString() });
    const answer = await fetchJson(this.fetchFn, `${KYBER_API}/${this.info.slug}/api/v1/routes?${query}`, undefined, { 'x-client-id': 'disco' }, KYBER_PATIENCE_MS);
    const summary = answer?.data?.routeSummary;
    if (!summary) throw new WalletError(`No route between USDC and ${target.ticker} on ${this.name}.`);
    if (!same(answer.data.routerAddress, KYBER_ROUTER)) throw new WalletError('The quote names an unknown router.');
    if (!same(summary.tokenIn, tokenIn) || !same(summary.tokenOut, tokenOut) || summary.amountIn !== amount.toString()) {
      throw new WalletError('The quote is for a different swap than was asked.');
    }
    const expectedOut = toBigInt(summary.amountOut, 'amount');
    const usdIn = Number(summary.amountInUsd);
    const usdOut = Number(summary.amountOutUsd);
    if (!(usdIn > 0) || !(usdOut > 0)) throw new WalletError(`${target.ticker} has no price on ${this.name}, so the route cannot be checked.`);
    return {
      expectedOut,
      minOut: (expectedOut * BigInt(10_000 - slippageBps)) / 10_000n,
      hops: kyberHops(summary.route),
      impactBps: Math.max(0, Math.round(((usdIn - usdOut) / usdIn) * 10_000)),
      raw: { summary, slippageBps },
    };
  }

  swap(target: InvestTarget, millionths: bigint, quote: Quote, floor: bigint, hooks: SwapHooks): Promise<SwapOutcome> {
    const owner = this.account().address;
    return this.trade({ src: this.usdc, dst: target.address, receiver: owner, amount: this.units(millionths), floor }, quote, hooks);
  }

  /** Sells `tokens` of the target and has the router pay the USDC straight to `payout`. Returns USDC in millionths. */
  async sell(target: InvestTarget, tokens: bigint, quote: Quote, floor: bigint, payout: string, hooks: SwapHooks): Promise<SwapOutcome> {
    const trade = { src: target.address, dst: this.usdc, receiver: payout, amount: tokens, floor: this.units(floor) };
    const outcome = await this.trade(trade, quote, hooks);
    return { ...outcome, received: outcome.received / this.units(1n) };
  }

  private async trade(
    trade: { src: string; dst: string; receiver: string; amount: bigint; floor: bigint },
    quote: Quote,
    hooks: SwapHooks,
  ): Promise<SwapOutcome> {
    const { amount } = trade;
    const { account, reader, signer } = this.clients();
    const { summary, slippageBps } = quote.raw as { summary: unknown; slippageBps: number };
    const built = await fetchJson(
      this.fetchFn,
      `${KYBER_API}/${this.info.slug}/api/v1/route/build`,
      { routeSummary: summary, sender: account.address, recipient: trade.receiver, slippageTolerance: slippageBps },
      { 'x-client-id': 'disco' },
      KYBER_PATIENCE_MS,
    );
    const call = built?.data;
    if (!call || !same(call.routerAddress, KYBER_ROUTER) || typeof call.data !== 'string' || String(call.transactionValue ?? '0') !== '0') {
      throw new WalletError('The router call could not be built as a plain token swap.');
    }
    const data = call.data as Hex;
    checkSwapCalldata(data, trade);

    const router = KYBER_ROUTER as Address;
    const src = trade.src as Address;
    const send = async (to: Address, input: Hex, signing?: () => void): Promise<Hex> => {
      // Estimating gas runs the call first, so one that would fail is refused before anything is signed.
      const request = await signer.prepareTransactionRequest({ to, data: input, value: 0n });
      signing?.();
      return signer.sendRawTransaction({ serializedTransaction: await signer.signTransaction(request as never) });
    };
    const mined = async (hash: Hex) => {
      const receipt = await reader.waitForTransactionReceipt({ hash, timeout: this.opts.confirmTimeoutMs ?? CONFIRM_TIMEOUT_MS });
      // A receipt for another hash means a different transaction took this nonce, so this one's fate is unknown.
      if (receipt.transactionHash !== hash) throw new WalletError('Another transaction replaced this one.');
      return receipt;
    };
    const confirmed = async (hash: Hex): Promise<boolean> => (await mined(hash)).status === 'success';

    const allowance = await reader.readContract({ address: src, abi: erc20Abi, functionName: 'allowance', args: [account.address, router] });
    if (allowance < amount) {
      const approval = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [router, amount] });
      let ok: boolean;
      try {
        ok = await confirmed(await send(src, approval));
      } catch {
        throw new WalletError('The router could not be allowed to take the tokens, so nothing was swapped.');
      }
      if (!ok) throw new WalletError('Allowing the router to take the tokens failed on chain, so nothing was swapped.');
    }

    const balance = () =>
      reader.readContract({ address: trade.dst as Address, abi: erc20Abi, functionName: 'balanceOf', args: [trade.receiver as Address] });
    const before = await balance();
    let hash: Hex;
    try {
      hash = await send(router, data, hooks.signing);
    } catch (error) {
      throw new WalletError(`The swap was refused: ${error instanceof Error ? ((error as { shortMessage?: string }).shortMessage ?? error.message) : 'unknown error'}`);
    }
    hooks.sent(hash);
    const receipt = await mined(hash);
    if (receipt.status !== 'success') throw new SwapReverted(hash);
    if (same(trade.receiver, account.address)) return { transaction: hash, received: (await balance()) - before };
    // Someone else's wallet can move funds meanwhile, so what it was paid is read from this transaction's own transfers.
    const paid = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: receipt.logs })
      .filter((log) => same(log.address, trade.dst) && same(log.args.to, trade.receiver))
      .reduce((sum, log) => sum + log.args.value, 0n);
    return { transaction: hash, received: paid };
  }
}
