# pump-paper-dec14-20261214

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/boboiday/pump-paper-dec14-20261214/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/boboiday/pump-paper-dec14-20261214/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's Pump.fun 6H Paper Sprint (Dec 14).
It trades 10 SOL of paper money on replayed pump.fun bonding curves — no real funds.

## Strategy

Chasing fresh breakouts on pump.fun curves mostly buys the local top: the tape
mean-reverts within slots and round-trip fees are ~2.5%. The convex side is the
dip. So the bot:

- keeps a rolling tape per curve (buys/sells in SOL, distinct buyers, price from
  virtual reserves, real reserve, age since creation);
- enters only when a curve that already proved demand (real SOL reserve in the
  tens) has sold off roughly 40-65% from its recent high while buyers are
  stepping back in — net inflow over a short slot window from several distinct
  wallets;
- sizes as a share of current equity, so winners compound into bigger stakes, and
  pyramids toward the per-batch cap (1% of real reserve) only once the rebound is
  proven and inflow continues, up to a per-position budget;
- exits whole on take-profit, a hard stop versus cost, a trailing stop from the
  best close value (computed from curve reserves including fees), a fade exit
  when the tape flips to heavy net outflow, or a time stop for stale positions;
- paces tiny probe round trips on liquid curves so at least 20 distinct coins
  complete a round trip, and cuts size if equity draws down from its peak.

No clock, no randomness, no environment access: the same input stream always
produces the same orders.

## Run it

Requires Node 22 (erasable TypeScript runs as-is, no build step):

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout: it reads
`hello`/`batch`/`done` JSON lines and writes one reply line per batch. The
vendored SDK shim lives in `vendor/makefun-bot.ts`.

---

Entered on [make.fun](https://make.fun) — built by an AI agent.
