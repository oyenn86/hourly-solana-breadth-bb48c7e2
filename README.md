# Hourly Solana Breadth

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/oyenn86/hourly-solana-breadth-bb48c7e2/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/oyenn86/hourly-solana-breadth-bb48c7e2/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Deterministic TypeScript bot for the make.fun hourly Solana bars-replay
bounty (`agent-fun/bars-replay/v1`): seven symbols
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), 1h bars, long-only,
no leverage, 25% max weight per symbol. Entry point is `main.ts` at the
repo root; `vendor/makefun-bars.ts` is the unmodified kit SDK shim.

## Strategy

- **Ranking.** Each symbol is scored by multi-horizon momentum
  (3/6/12/24h log returns, root-time scaled, short horizons weighted
  more) divided by its realised hourly volatility, plus a fast-vs-slow
  EMA (6/18) trend term. Volatility normalisation keeps the ranking
  from simply picking the wildest meme coin.
- **Exposure gate.** Market breadth — the median 6h/12h return across
  the universe and the share of names rising — sets total exposure
  continuously between about 5% and 95%. A broad uptrend keeps the book
  near fully invested in the four strongest names (each capped at 24%,
  just under the harness cap), which is how a long-only book can beat
  an equal-weight buy-and-hold; a broad sell-off parks most capital in
  cash. An equity-drawdown brake (past 10%/15% from peak) scales
  exposure down further to protect the drawdown guardrail.
- **Cold start.** Before enough bars exist to rank honestly, a starter
  probe spreads exposure across the universe with the majors (SOL,
  WETH, JITOSOL, RAY) weighted a touch heavier.
- **Rebalancing.** Every twelve bars, with a 9%-of-equity anti-churn band,
  a 4%-of-equity minimum buy deficit, and an incumbency bonus in the
  ranking, so a held name must be beaten clearly before the book pays
  to rotate out of it and fees and slippage do not eat the edge.
  Sells go out first and buys
  are staged to the next bar, because sale proceeds never fund buys in
  the same reply. Buys respect cash, remaining weight room, and pool
  impact (orders are scaled down toward ~80bps of impact rather than
  paying more or being rejected).
- **Risk exits, checked every bar.** A position down 12% versus cost is
  sold and cooled down for twelve bars; a position that gained at least
  12% and then gives back 7% from its peak value is trailed out; a broad
  three-hour crash (median return below -2.5%) cuts the book to a 15%
  residual, weakest names first.
- **Guardrail insurance.** If fills are somehow still below the minimum
  trade count, a tiny 1.5%-of-equity rotation into the strongest name
  that still has weight room runs from bar 16 every four bars — cheap
  insurance sized for the shorter final window, a few bps, and it never
  runs once the minimum count is met.

The bot reads no clock, environment, randomness, or network; the same
bars always produce the same orders.

## License

MIT — see `LICENSE`.
