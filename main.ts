// Hourly Solana trading entry.
// Strategy in one breath: every 12 hourly bars, rank the universe by
// 48-hour momentum, keep only symbols also rising over 12 hours,
// hold the strongest two, sell exits first, then buy entries on the next bar
// once sale proceeds are back in cash. Deterministic: no randomness anywhere.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from "./vendor/makefun-bars.ts";

const LONG_WINDOW = 48;
const SHORT_WINDOW = 12;
const REBALANCE_EVERY = 12;
const MAX_HOLDINGS = 2;
const WIDE_SLIPPAGE_BPS = 10_000;

const closeBySeq = new Map<string, (bigint | null)[]>();
let firstTradeSeq = LONG_WINDOW;
let queuedEntries: string[] | null = null;

function holdingLimit(state: BarsState): number {
  const caps = state.hello.caps;
  return Math.min(MAX_HOLDINGS, caps.max_open_positions, caps.max_orders_per_bar);
}

function closeAt(symbol: string, seq: number): bigint | null {
  const series = closeBySeq.get(symbol);
  if (!series || seq < 0 || seq >= series.length) return null;
  return series[seq] ?? null;
}

function rising(symbol: string, seq: number, window: number): boolean {
  const latest = closeAt(symbol, seq);
  const earlier = closeAt(symbol, seq - window);
  return latest !== null && earlier !== null && latest > earlier;
}

interface Candidate {
  symbol: string;
  latest: bigint;
  baseline: bigint;
}

function rankedCandidates(state: BarsState, seq: number): Candidate[] {
  const found: Candidate[] = [];
  for (const { symbol } of state.hello.symbols) {
    const latest = closeAt(symbol, seq);
    const baseline = closeAt(symbol, seq - LONG_WINDOW);
    if (latest === null || baseline === null) continue;
    if (!rising(symbol, seq, LONG_WINDOW)) continue;
    if (!rising(symbol, seq, SHORT_WINDOW)) continue;
    found.push({ symbol, latest, baseline });
  }
  found.sort((left, right) => {
    const leftCross = left.latest * right.baseline;
    const rightCross = right.latest * left.baseline;
    if (leftCross === rightCross) return 0;
    return leftCross > rightCross ? -1 : 1;
  });
  return found;
}

function desiredHoldings(state: BarsState, seq: number): string[] {
  return rankedCandidates(state, seq)
    .slice(0, holdingLimit(state))
    .map((candidate) => candidate.symbol);
}

function entryOrders(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const room = holdingLimit(state) - state.positions.size;
  if (room <= 0) return [];
  const fresh = symbols
    .filter((symbol) => !state.positions.has(symbol))
    .filter((symbol) => state.close(symbol) !== null)
    .slice(0, room);
  if (fresh.length === 0) return [];
  const evenShare = state.cash / BigInt(fresh.length);
  const weightCap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  const notional = evenShare < weightCap ? evenShare : weightCap;
  if (notional <= 0n) return [];
  if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  return fresh.map((symbol) => ({
    side: "buy" as const,
    symbol,
    notional_quote_units: notional,
    max_slippage_bps: WIDE_SLIPPAGE_BPS,
  }));
}

function exitOrders(state: BarsState, wanted: readonly string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    if (wanted.includes(symbol)) continue;
    orders.push({
      side: "sell",
      symbol,
      qty: position.qty,
      max_slippage_bps: WIDE_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBars({
  onHello(state) {
    firstTradeSeq = Math.max(LONG_WINDOW, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closeBySeq.get(symbol) ?? [];
      series.push(state.close(symbol));
      closeBySeq.set(symbol, series);
    }
    if (queuedEntries !== null) {
      const orders = entryOrders(state, queuedEntries);
      queuedEntries = null;
      return orders;
    }
    if (batch.seq < firstTradeSeq) return [];
    firstTradeSeq = batch.seq + REBALANCE_EVERY;
    const wanted = desiredHoldings(state, batch.seq);
    const exits = exitOrders(state, wanted);
    if (exits.length === 0) return entryOrders(state, wanted);
    queuedEntries = wanted;
    return exits;
  },
});
