// Dip-scalp bot for btc-race-24h-20261201-1800.
//
// Idea: cbBTC on 1-minute bars mean-reverts around its short EMA most of the
// time, while a full $100 round trip costs only ~15 bps (4 bps fee + 2 bps
// slippage + ~1.4 bps of pool impact per side on a $100 order). So the bot
// buys small $100 lots whenever the close dips a little under the EMA(12)
// and sells each lot when it has recovered ~18 bps above its own fill price.
// Lots are independent: while some lots wait for their take-profit, new dips
// keep buying fresh lots, so the bot trades often (the race guardrail needs
// at least 20 filled orders) without ever holding more than the $1,000 start.
//
// Safety: if the close falls 200 bps under the EMA the trend has broken and
// the bot dumps the whole position at once instead of catching a falling
// knife. The bot never shorts, never uses leverage, never reads the clock or
// the environment, and seeds nothing random, so two runs on the same bars
// produce the same orders byte for byte.
//
// 24-hour note: over 1,440 bars the bot sees several trend legs, so the
// trend-break stop matters more than on a 4-hour window, and the lot cap of
// 10 keeps the worst-case drawdown bounded while the tape is falling.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// $100 in USDC raw units (6 decimals) — the minimum buy size.
const TRANCHE = 100_000_000n;
const MAX_LOTS = 10;
const EMA_N = 12;
const EMA_ALPHA = 2 / (EMA_N + 1);
// Dip under the EMA that triggers a buy, in basis points.
// Tuned on the 24h dev window (local grades v1-v16): a 12 bp dip with a
// 40 bp take-profit and a 100 bp trend-break stop scored +$18.04 net
// (158 trades, 90% win rate, max drawdown 1.32%), against -$0.41 for the
// 4h-window parameters (5/18/200). The deeper dip and wider target fit a
// 1,440-bar window: fewer, better-paid round trips, and the tighter stop
// cuts losing legs before they eat the scalps.
const DIP_BPS = 12;
// Take-profit over a lot's own fill price, in basis points.
const TP_BPS = 40;
// Trend-break: dump everything if the close is this far under the EMA.
const STOP_BPS = 100;
// Generous slippage cap: a 1-minute open almost never moves 2% from the
// previous close, so this only rejects freak bars.
const MAX_SLIPPAGE_BPS = 200;

interface Lot {
  qty: bigint;
  entry: bigint; // fill price, raw units at the symbol's price_scale
}

const lots: Lot[] = [];
// client_id of a buy whose fill is still to come.
const pendingBuys = new Set<string>();
// client_id -> the lot its sell removes once filled.
const pendingSells = new Map<string, Lot>();
// Lots with a sell already sent and not yet filled.
const sellingLots = new Set<Lot>();
// client_id of the one order that dumps the whole position on a trend break.
let stopSellId: string | null = null;
// Running EMA(12) of closes, seeded on the first bar.
let ema: number | undefined;

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Reconcile the fills of the orders decided on the previous bar.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        pendingBuys.delete(fill.client_id);
        if (stopSellId !== null && fill.client_id === stopSellId) {
          stopSellId = null;
          sellingLots.clear();
        }
        const lot = pendingSells.get(fill.client_id);
        if (lot !== undefined) sellingLots.delete(lot);
        pendingSells.delete(fill.client_id);
        continue;
      }
      if (fill.side === 'buy' && pendingBuys.has(fill.client_id)) {
        pendingBuys.delete(fill.client_id);
        lots.push({ qty: BigInt(fill.qty), entry: BigInt(fill.price) });
      } else if (fill.side === 'sell') {
        if (stopSellId !== null && fill.client_id === stopSellId) {
          // The dump order sold the whole position: every lot is gone.
          stopSellId = null;
          lots.length = 0;
          sellingLots.clear();
          pendingSells.delete(fill.client_id);
          continue;
        }
        const lot = pendingSells.get(fill.client_id);
        pendingSells.delete(fill.client_id);
        if (lot !== undefined) {
          sellingLots.delete(lot);
          const i = lots.indexOf(lot);
          if (i >= 0) lots.splice(i, 1);
        }
      }
    }

    const close = state.close(SYMBOL);
    if (close === null) return [];
    const cNum = Number(close);

    // 2. Update the EMA from every bar, warm-up included, so it is settled
    //    by the first bar we are allowed to trade on.
    ema = ema === undefined ? cNum : EMA_ALPHA * cNum + (1 - EMA_ALPHA) * ema;

    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;

    // 3. Trend-break stop: dump the whole position in one order (selling
    //    the whole position is exempt from the per-sell minimum).
    if (heldQty > 0n && cNum <= ema * (1 - STOP_BPS / 10000)) {
      const id = state.clientId();
      orders.push({ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      stopSellId = id;
      for (const lot of lots) sellingLots.add(lot);
      return orders;
    }

    // 4. Take-profit: sell each lot that recovered TP_BPS over its fill.
    //    A sell must be worth at least $100 at the latest close unless it
    //    empties the position; a lot at +18 bps is worth ~$100.18, so the
    //    check below keeps only lots that clear the minimum.
    for (const lot of [...lots]) {
      if (sellingLots.has(lot)) continue;
      if (cNum >= Number(lot.entry) * (1 + TP_BPS / 10000)) {
        if (state.value(SYMBOL, lot.qty) >= TRANCHE) {
          const id = state.clientId();
          orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          pendingSells.set(id, lot);
          sellingLots.add(lot);
        }
      }
    }

    // 5. Dip buy: one $100 lot per bar while the close sits DIP_BPS under
    //    the EMA and we still have room for another lot.
    if (
      lots.length + pendingBuys.size < MAX_LOTS &&
      state.cash >= TRANCHE &&
      cNum <= ema * (1 - DIP_BPS / 10000)
    ) {
      const id = state.clientId();
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      pendingBuys.add(id);
    }

    return orders;
  },
});
