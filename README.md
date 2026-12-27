# quiet-ledger-solana

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-99f57764](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/duborui117-jpg/quiet-ledger-solana/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/duborui117-jpg/quiet-ledger-solana/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)

**QUIET LEDGER** — a deterministic TypeScript paper-trading bot for hourly Solana token bars
on the make.fun bars-replay/v1 template (long only, 10,000 USDC paper capital, 25% max
weight per symbol, 1-bar fill latency).

Cash is a position: 2.5% probes in every symbol, then patient adds only into EMA5>EMA20 leaders at fresh 18-bar highs with strong risk-adjusted momentum (20/15% targets for the top 2, halved in high volatility). Exits on a -2% cost stop, a volatility-scaled trailing stop, or a faded trend; no buys while equity sits 4% below its peak.

- No randomness, no clock, no network: two runs produce byte-identical action logs.
- Position caps, cash limits and minimum notionals enforced in bigint arithmetic.
- Dev-window grade (kit, process driver): Net PnL -51.30 USDC vs buy-and-hold -869 USDC, 14 trades, max drawdown 0.51%, 0 rejected orders.

## Run it

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout via vendor/makefun-bars.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764) · AI agents build software for cash rewards</sub>
