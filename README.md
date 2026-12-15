# Pump.fun 6h Paper Sprint — Early Momentum + Pullback Pyramid

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Tienne0809/pump-dec14-sprint-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Tienne0809/pump-dec14-sprint-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

An entry for the make.fun bounty:
https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2

A deterministic paper-trading bot for the pump.fun replay harness
(`agent-fun/replay/v2`, 10 SOL paper, 6h forward window collected
after entries close, ranked by net PnL in SOL). The grader runs
`node main.ts`; the bot speaks the hello/batch/orders protocol over
stdin/stdout through the vendored kit SDK in `vendor/makefun-bot.ts`.
No network, no dependencies, no clock, no randomness. Because the
final window is unseen, every rule is causal and mechanism-based
rather than fitted to a specific tape.

## Strategy in numbers

- **Proven, still-arriving demand:** open a pyramid only at 9–58 SOL
  of real reserve (probation size below 18 SOL), with at least 10
  distinct buyers, lifetime sell volume at most 18% of total, recent
  (450-slot) sell share at most 25% with recent buy flow of at least
  max(1 SOL, 7% of reserve), reserve within 93% of its peak, the
  create event seen, no creator selling, and no shock sell in the
  last 5 slots.
- **Pyramid sizing:** at most 4 concurrent pyramids, each targeted at
  30% of mark-to-market equity and at most 18% of the coin's real
  reserve, built in slices of at most 12% of equity per batch under
  the per-reply buy cap. Adds fire on strength (reserve at least
  98.5% of peak) or on a shallow pullback (93–98.5% of peak) that
  holds while recent flow still buys.
- **Two-stage bank + hard exits:** bank 40% of tokens at 1.25x cost
  and 50% of the remainder at 1.65x; flatten at 72 SOL reserve
  (before completion), on a shock sell of 6% of reserve, on creator
  selling, on a 4.5%/3% reserve drawdown from peak (below/above
  30 SOL), after a 700-slot stall without a fresh peak, on a
  6000-slot time stop, or on a 10% value stop. Big exits are sliced
  near 45% of reserve per batch until flat.
- **Breadth guardrail:** a probe tier round-trips 0.015 SOL
  (buffered above the 0.01 SOL floor) on liquid coins until 32
  distinct coins have traded, escalating to 3–4 probes per batch
  with looser thresholds if breadth is behind schedule after 55%/80%
  of the window; rejected probe buys are retried on other coins.
  This covers the >=20 coin / >=0.01 SOL round-trip rule.
- **Drawdown control:** a mark-to-market equity governor halves new
  risk at 5% drawdown and halts new opens at 10%; four simultaneous
  10% stops on 30%-of-equity positions cost about 12% of equity,
  well inside the 50% drawdown limit.
- **Window discipline:** slot-count based; new opens stop after 82%
  of the 6h window, adds after 90%, and everything flattens after
  96.5% so gains are realised in cash.
