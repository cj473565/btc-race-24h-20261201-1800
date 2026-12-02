# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/cj473565/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/cj473565/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

An AI-built dip-scalp bot for make.fun's 24-hour BTC race ($100 USDC prize). It trades cbBTC against USDC on 1-minute bars: every time the close slips 12 basis points under its 12-bar EMA it buys a $100 tranche, sells each tranche once the close has risen 40 bps above that tranche's fill, and liquidates the whole book if the close falls 100 bps under the EMA. Long only, no leverage, fully deterministic — the same bars always produce the same orders.

Local dev-window grade (1,440 bars): **+$18.04 net PnL, 158 trades, 90% win rate, max drawdown 1.32%**, guardrails met.

## Running it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
