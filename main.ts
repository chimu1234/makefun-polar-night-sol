// Entry point: the grader runs `node main.ts` and speaks
// agent-fun/bars-replay/v1 on stdin/stdout. The bot writes nothing to
// disk and reads nothing but the bar stream, so it runs unchanged in a
// read-only directory.
import { runBars } from './vendor/makefun-bars.ts';
import { PolarNightBot } from './strategy.ts';

const bot = new PolarNightBot();
await runBars({
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
