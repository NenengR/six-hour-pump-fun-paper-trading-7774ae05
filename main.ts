// Six-hour pump.fun paper trading sprint bot.
// A dip-reversion bot: it buys curves that fell hard off their recent high
// while buyers are still stepping in, and sells the whole position on
// take-profit, stop-loss, or staleness. All logic lives in strategy.ts;
// this file only wires the strategy into the harness.
import { runBot } from './vendor/makefun-bot.ts';
import { createDipBot, DEFAULT_CONFIG } from './strategy.ts';

await runBot({
  onBatch: createDipBot(DEFAULT_CONFIG),
});
