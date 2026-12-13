# Quiet Tide — conservative dip-buying bot for Pump.fun 6h Free Paper Replay

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Richat1801/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Richat1801/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL), entered in the
[Pump.fun 6h Free Paper Replay bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
on [make.fun](https://make.fun). Paper money only — no real funds are traded.

## Strategy

Most pump.fun coins peak within minutes and round-trip toward zero, and the bonding curve
takes roughly 1.25% on each side, so chasing momentum mostly makes a bot the exit liquidity
for earlier buyers. Quiet Tide instead buys retracements:

- **Conviction lane** — coins that already proved demand (several SOL of real reserve, many
  distinct buyers, more buyers than sellers), retraced to about 40–70% of their peak price,
  with fresh buy flow again dominating sell flow. Sized at a few hundredths of a SOL against
  the 10 SOL paper bankroll.
- **Filler lane** — a looser version of the same setup at barely above the 0.01 SOL
  guardrail round-trip floor, enabled only when the pace of round trips is behind what the
  guardrail (at least 20 coins) needs inside a six-hour window.
- **Exits** — take-profit, trailing stop once a position has run, tight stop-loss,
  flow-flip exit when sellers retake control, creator-dump exit, and a time stop so the
  five position slots keep recycling. One trade per coin, ever.
- **Session risk** — stakes halve when the session is well up (protect a qualifying net PnL
  above zero) or well down (drawdown discipline over chasing).

The bot is fully deterministic (no clock, no environment, no randomness): every decision
derives from the harness `hello`/`batch` stream, so both grading executions agree exactly.

## Layout

- `main.ts` — the bot (Node 22, standard library only, no network).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` protocol shim.
- `.makefun/owner.json` — wallet claim file for this repository.

## License

MIT — see [LICENSE](LICENSE).
