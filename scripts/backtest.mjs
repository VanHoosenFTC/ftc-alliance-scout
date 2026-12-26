// npm run backtest -- --season <year> [--max-events <n>]: scores the rating model against npOPR on real matches.
// Wiring only; the logic is in src/backtest-cli.js.

import * as fs from "node:fs/promises";
import { runBacktest } from "../src/backtest-cli.js";

process.exitCode = await runBacktest({
  argv: process.argv.slice(2), fetch, fs, log: (s) => console.log(s), error: (s) => console.error(s),
});
