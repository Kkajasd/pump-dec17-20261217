# pump-dec17-20261217

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Kkajasd/pump-dec17-20261217/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Kkajasd/pump-dec17-20261217/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Short-horizon momentum paper-trading bot for make.fun's Pump.fun 6H Paper Sprint (Dec 17). It buys bonding-curve coins only where a climb is already established (price up over a ~190-slot look-back and already up ~110 slots ago) with a live crowd of distinct buyers and one-sided order flow, sizes small breadth probes to round-trip at least 20 distinct coins, reserves real size for the strongest flow, takes one shot per coin (curve fees punish re-entry), and exits mechanically: take-profit, trailing stop, early break-loss cut, time stop and stale-coin rotation. Session risk brakes shrink size after a good run and stop new risk once equity is far enough up or down. Fully deterministic: no clock, no randomness; decisions depend only on batch event data.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout via the vendored shim in `vendor/makefun-bot.ts` (Node 22.18+, zero dependencies).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
