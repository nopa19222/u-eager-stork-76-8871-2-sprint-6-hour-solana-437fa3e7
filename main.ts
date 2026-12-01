// Entry point for the sprint bot: wire the hello/batch/orders protocol to
// the early-momentum sniper strategy in strategy.ts.
import { runBot } from './vendor/makefun-bot.ts';
import { SniperStrategy } from './strategy.ts';

const strategy = new SniperStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.decide(state, batch);
  },
  onDone(state, done) {
    // Diagnostics only: stdout carries replies, so this goes to stderr.
    console.error(`done: reason=${done.reason} cash=${state.cash} positions=${state.positions.size}`);
  },
});
