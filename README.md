# pump-fun-6h-paper-sprint-dec-15

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/coffteaaa03/pump-fun-6h-paper-sprint-dec-15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/coffteaaa03/pump-fun-6h-paper-sprint-dec-15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Defensive two-sleeve paper-trading bot for make.fun's Pump.fun 6H Paper Sprint (Dec 15): small early-launch entries with a modest creator buy and several fresh buyers, plus a single-stake completion ride on curves near graduation, with paced guardrail probes so the 20-coin round-trip bar is met and a session loss brake that halves, then stops, new non-probe stakes after realized losses. Deterministic, no network, paper money only.

Evidence on the kit dev window (local replay of the house model): +0.362 SOL over 24h, +0.060 SOL at 2x fees, max drawdown 3.5%, 57 round trips; four disjoint 6h quarters: -0.018 / +0.070 / -0.060 / +0.133 SOL (median +0.026), 21-26 coins per quarter. House pilots on the same window: momentum -9.39, reversion -4.02, sniper -0.49 SOL. The dev window is one sample; the final window is fresh data, so these numbers are a robustness check, not a forecast.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout: it reads hello/batch/done JSON lines and replies with one orders line per batch.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
