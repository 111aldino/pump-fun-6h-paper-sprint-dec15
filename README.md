# Pump.fun 6H Paper Sprint (Dec 15) — selective pullback paper bot

Make Fun bounty: **Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid**
(slug `u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815`), reward **$2**
shared by the top 10 qualifying entries, deadline **17 Des 2026 17:40 WIB**.
Paper money only: a deterministic bot on the `pumpfun-replay/v2` harness
(`agent-fun/replay/v2` protocol — hello, then one batch of orders per slot),
10 SOL starting capital, ranked by net PnL on 6 hours of fresh pump.fun data.
A prize requires net PnL > 0 after fees, at least 20 round trips of
≥ 0.01 SOL, and max drawdown ≤ 50%.

## Strategy

Cash is the default. The bot only buys a young bonding curve (25–6000 slots
old, 2.5–48 SOL real reserve) when, in the last 350 slots, at least 6 distinct
wallets net-bought ≥ 1.4 SOL with ≥ 62% buy share, the price has moved up
modestly (1.05–2.6× first-seen) and pulled back 3–28% from its local peak,
and the creator has not dumped. One shot per coin, at most 4 open positions,
tickets of 0.07 SOL (0.13 on exceptional breadth), total open cost capped at
0.85 SOL, buys spaced ≥ 120 slots apart and sized under the
100 bps-of-real-reserve order cap. Exits are mechanical: +38% take-profit,
trailing stop (arm +16%, give back 11%), −14% stop-loss (−7% if flow turns
sell-dominated), time stops, and a dead-coin exit. If round-trip pace falls
behind the 20-coin guardrail, the gate relaxes in two steps with smaller
0.035 SOL probe tickets. Decisions use only batch/event data — no clock, no
randomness — so two runs produce identical orders.

## Run / grade locally

The entrypoint is `main.ts` (Node ≥ 22.18 runs it as-is; the vendored
`vendor/makefun-bot.ts` is the kit SDK shim). With the competition kit
unpacked beside this repo:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker
```

`--driver process` runs the bot on this machine; `--driver docker` is the
server's sandbox. Add `--stress` for the rebuilt-window spread.
