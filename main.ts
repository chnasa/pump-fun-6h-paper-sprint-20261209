// Pump.fun 6H Paper Sprint — clean-tape launch rider.
//
// The grader runs this file as `node /bot/main.ts`. The harness speaks
// agent-fun/replay/v2 over stdin/stdout: one hello, then one batch per
// slot, then done. Each batch carries that slot's events, marks and fills;
// this bot answers with the orders for that slot. All trading logic lives
// in strategy.ts; this file only wires it to the protocol shim in
// vendor/makefun-bot.ts. Deterministic: a pure function of the batches —
// the hello seed is the only randomness source allowed, and this bot does
// not even use it. Every order follows from the batch at hand and the slot
// it belongs to, never from a clock or a random draw.

import { runBot } from './vendor/makefun-bot.ts';
import { buildRider, CONFIG } from './strategy.ts';

const rider = buildRider(CONFIG);

await runBot({
  onHello: (state) => {
    console.error(
      `hello received: seed ${state.hello.seed}, capital ${state.hello.capital.lamports} lamports, ` +
        `max ${state.hello.caps.max_open_positions} open positions`,
    );
  },
  onBatch: (state, batch) => rider.onBatch(state, batch),
});
