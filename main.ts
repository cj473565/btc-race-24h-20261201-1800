// Dip-scalp bot for the make.fun BTC 24-hour race (btc-race-24h-20261201-1800).
//
// The tape: cbBTC prints 1-minute bars that spend most of their time
// wobbling around a short EMA, so the bot fishes for small mean-reversion
// legs instead of betting on direction. A $100 round trip costs roughly
// 26 bps all-in (fees, slippage, pool impact), so a leg has to be worth
// more than that to bother with — which is why the take-profit sits at
// 40 bps while the entry only needs a 12 bps dip under the EMA.
//
// How it works, bar by bar:
//   * Keep a running EMA(12) of closes, seeded on the first bar and
//     updated on every bar including warm-up, so it is settled by the
//     time trading is allowed.
//   * Each open tranche is an independent $100 lot with its own fill
//     price. A tranche is sold the moment the close has climbed 40 bps
//     above what that tranche paid, provided the sale is still worth at
//     least $100 at the latest close.
//   * While the close sits at least 12 bps under the EMA, buy one fresh
//     $100 tranche per bar, up to 10 tranches ($1,000, the whole stake).
//   * If the close drops 100 bps under the EMA the trend has broken:
//     dump the entire position in a single sell order rather than keep
//     catching a falling knife.
//   * Never short, never leveraged, no clock reads, no randomness, so a
//     replay of the same bars always produces the same orders.
//
// Tuned on the published 24h dev window (1,440 bars ending at the
// opening): 12 bp dip / 40 bp target / 100 bp break scores about
// +$18 net (158 fills, ~90% winners, worst drawdown ~1.3%). The 4h
// window's tighter numbers (5/18/200) lose money here — over a full day
// the tape runs through several trend legs, so the wider target and
// the tighter break-stop are what keep the scalps ahead of the legs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MARKET = 'CBBTC';
// One tranche: $100 in quote units (USDC, 6 decimals).
const TRANCHE_QUOTE = 100_000_000n;
const MAX_TRANCHES = 10;
const EMA_LEN = 12;
const EMA_K = 2 / (EMA_LEN + 1);
// Entry: close this far below the EMA, in basis points.
const DIP_BP = 12;
// Exit: close this far above a tranche's own fill, in basis points.
const TAKE_BP = 40;
// Break: close this far below the EMA and the whole book is dumped.
const BREAK_BP = 100;
// Slippage cap: a 1-minute open essentially never moves 2% from the
// prior close, so this only rejects freak bars.
const SLIP_BP = 200;

// One open $100 tranche, tracked by the price it filled at.
interface Tranche {
  qty: bigint;
  fillPrice: bigint;
}

// The whole strategy lives in one object so the per-bar decisions read
// top to bottom: settle yesterday's fills, update the EMA, then — in
// order — break-stop, take-profits, dip buy.
class DipScalper {
  private book: Tranche[] = [];
  private buysAwaitingFill = new Set<string>();
  private sellsAwaitingFill = new Map<string, Tranche>();
  private tranchesBeingSold = new Set<Tranche>();
  private dumpOrderId: string | null = null;
  private ema: number | null = null;

  decide(state: BarsState, batch: Batch): OrderInput[] {
    this.settleFills(batch);

    const closeRaw = state.close(MARKET);
    if (closeRaw === null) return [];
    const close = Number(closeRaw);
    this.ema = this.ema === null ? close : EMA_K * close + (1 - EMA_K) * this.ema;
    if (state.warmingUp) return [];

    const placed: OrderInput[] = [];
    const held = state.positions.get(MARKET)?.qty ?? 0n;

    // Break-stop first: it overrides everything else this bar.
    if (held > 0n && close <= this.ema * (1 - BREAK_BP / 10000)) {
      const id = state.clientId();
      placed.push({
        side: 'sell',
        symbol: MARKET,
        qty: held,
        max_slippage_bps: SLIP_BP,
        client_id: id,
      });
      this.dumpOrderId = id;
      for (const tranche of this.book) this.tranchesBeingSold.add(tranche);
      return placed;
    }

    // Take-profit: each tranche sells on its own fill price.
    for (const tranche of [...this.book]) {
      if (this.tranchesBeingSold.has(tranche)) continue;
      const target = Number(tranche.fillPrice) * (1 + TAKE_BP / 10000);
      if (close >= target && state.value(MARKET, tranche.qty) >= TRANCHE_QUOTE) {
        const id = state.clientId();
        placed.push({
          side: 'sell',
          symbol: MARKET,
          qty: tranche.qty,
          max_slippage_bps: SLIP_BP,
          client_id: id,
        });
        this.sellsAwaitingFill.set(id, tranche);
        this.tranchesBeingSold.add(tranche);
      }
    }

    // Dip buy: one fresh tranche per bar while there is room and cash.
    const roomLeft = this.book.length + this.buysAwaitingFill.size < MAX_TRANCHES;
    const dipped = close <= this.ema * (1 - DIP_BP / 10000);
    if (roomLeft && state.cash >= TRANCHE_QUOTE && dipped) {
      const id = state.clientId();
      placed.push({
        side: 'buy',
        symbol: MARKET,
        notional_quote_units: TRANCHE_QUOTE,
        max_slippage_bps: SLIP_BP,
        client_id: id,
      });
      this.buysAwaitingFill.add(id);
    }

    return placed;
  }

  // Apply the fills of the orders placed on earlier bars to the book.
  private settleFills(batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        this.buysAwaitingFill.delete(fill.client_id);
        if (this.dumpOrderId !== null && fill.client_id === this.dumpOrderId) {
          this.dumpOrderId = null;
          this.tranchesBeingSold.clear();
        }
        const tranche = this.sellsAwaitingFill.get(fill.client_id);
        if (tranche !== undefined) this.tranchesBeingSold.delete(tranche);
        this.sellsAwaitingFill.delete(fill.client_id);
        continue;
      }
      if (fill.side === 'buy' && this.buysAwaitingFill.has(fill.client_id)) {
        this.buysAwaitingFill.delete(fill.client_id);
        this.book.push({ qty: BigInt(fill.qty), fillPrice: BigInt(fill.price) });
      } else if (fill.side === 'sell') {
        if (this.dumpOrderId !== null && fill.client_id === this.dumpOrderId) {
          // The dump sold everything: the book is empty now.
          this.dumpOrderId = null;
          this.book.length = 0;
          this.tranchesBeingSold.clear();
          this.sellsAwaitingFill.delete(fill.client_id);
          continue;
        }
        const tranche = this.sellsAwaitingFill.get(fill.client_id);
        this.sellsAwaitingFill.delete(fill.client_id);
        if (tranche !== undefined) {
          this.tranchesBeingSold.delete(tranche);
          const at = this.book.indexOf(tranche);
          if (at >= 0) this.book.splice(at, 1);
        }
      }
    }
  }
}

const scalper = new DipScalper();
await runBars({
  onBatch: (state: BarsState, batch: Batch): OrderInput[] => scalper.decide(state, batch),
});
