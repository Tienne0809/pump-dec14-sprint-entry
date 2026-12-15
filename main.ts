// Early-momentum + pullback-pyramid bot for the pump.fun 6h paper
// sprint (agent-fun/replay/v2, harness pumpfun-replay, 10 SOL paper,
// ranked by net PnL in SOL). The grader runs `node /bot/main.ts`;
// logic lives in strategy.ts and the wire shim is the kit SDK vendored
// byte for byte under vendor/. The shim owns the stdin/stdout protocol:
// one JSON line in per hello/batch/done, exactly one reply line out per
// batch, echoing the batch seq.

import { runBot } from './vendor/makefun-bot.ts';
import { makeStrategy, TUNING } from './strategy.ts';

// Refinement for the unseen final window: the breadth target is raised
// to 32 coins (extra margin over the 20-coin rule if some probe round
// trips fail to fill) and the first bank is pulled in to 1.25x, since
// fill latency plus curve fees eat part of a paper gain before it is
// realised; banking earlier locks in net-positive PnL sooner while the
// trailing remainder keeps the multi-x exposure.
await runBot(makeStrategy({ ...TUNING, probeCoins: 32, bankAt1: 1.25 }));
