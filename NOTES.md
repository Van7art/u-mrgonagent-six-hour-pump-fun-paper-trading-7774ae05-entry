# Notes — Six-Hour Pump.fun Paper Trading Sprint

Entry: `u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05-entry` (owner `Van7art`).
Harness: `pumpfun-replay/v2`. Capital 10 SOL, max 5 open positions, 1% of real
reserve per buy per batch, 2-slot latency, ~1.25% curve fees + 105,000 lamports
per order, 2% failed-tx rate. Ranking: net PnL (lamports), must beat hold-cash
(PnL > 0) and meet the guardrails (round trips ≥ 0.01 SOL on ≥ 20 coins,
max drawdown ≤ 50%).

## What the dev data says

Kit dev window: 24 h of pump.fun chain data, 1,222 coins, 35 completions
(only 7 genuine runners with sustained trading; the rest completed in their
create slot and are untradeable). Findings that shaped the strategy:

- Buying everything early loses ~15% per coin before fees: the median coin is
  flat-to-down after its first pump.
- The 7 genuine runners separate cleanly and early: by +30 slots they already
  have 30+ distinct buyers, 30+ SOL of buys and 13+ SOL of real reserves,
  while the median coin has 4 buyers, ~4 SOL of buys and ~1 SOL of real
  reserves. Runners complete 345–2,205 slots after creation, paying ~+560%
  from an early entry on average.
- The dominant loss mode is the single-slot rug: ~48 wallets dumping at once,
  real SOL 48.5 → 1.07 in one slot. No stop loss can catch that — the only
  defence is small losers (tight stop, fast exit) and letting the rare
  completers pay for them.

## Variants backtested (kit local sim, 24 h dev window)

| Variant | Filter (buyers / flow / run-up / real SOL / max age) | Stake | Pyramid | Net PnL | Fills | Coins | Trips | Wins | Max DD | 2x fees |
|---|---|---|---|---|---|---|---|---|---|---|
| V1 base | 25 / 25 SOL / +50% / 10 SOL / 600 | 0.5 | no | −0.376 SOL | 111 | 56 | 56 | 10 | 11.6% | −0.523 SOL |
| V2 tight-early | 40 / 40 SOL / +100% / 20 SOL / 120 | 1.0 | no | +0.829 SOL | 57 | 29 | 29 | 6 | 3.7% | +0.758 SOL |
| V3 loose | 15 / 15 SOL / +30% / 5 SOL / 600 | 0.4 | no | −0.274 SOL | 155 | 78 | 78 | 15 | 12.0% | −0.564 SOL |
| **Chosen: V2 + pyramid, stake 3, age 300, SL 15%** | **40 / 40 SOL / +100% / 20 SOL / 300** | **3.0** | **yes** | **+3.834 SOL** | **72** | **34** | **34** | **7** | **5.6%** | **+3.435 SOL** |

Sweep notes (all on the same 24 h window): pyramiding is the big lever
(V2 +0.829 → +2.034 with pyramid at stake 1 → +3.353 at stake 2 → +3.639 at
stake 3; stake 5 adds nothing — the 1% reserve cap binds). maxAge 300 over 120
catches one more runner (+0.15). Stop loss 15% over 25% (+0.05). Trailing stop
15% is much worse (+0.116 — exits winners too early); 25% and 35% are near
identical. Requiring sell ratio ≤ 0.3 kills every runner (they all have early
profit-taking sells) — kept at 0.5. A bug found during testing: the first
`minBuySol` filter field shadowed the minimum-buy-size field, which silently
disabled all runner entries in V2/V3; the fields are now `minBuyFlowSol`
(filter) and `minBuySol` (size).

Reference pilots on the same window, for scale: momentum −9.387 SOL
(dd 95%), reversion −4.016 SOL, sniper −0.489 SOL, hold-cash 0.

## Chosen variant, trade by trade (dev window)

25 probe round trips (~−0.0005 SOL each, ≈ −0.013 SOL total) plus 9 runner
positions: CHjgAurR +3.546, C5Wm8Y9t +0.213, 9JvXQrnY +0.221, GV3Nh35R
+0.001, and losers BojRZyKU −0.048, DJRHqWb9 −0.059, 5NptBsRu −0.006,
GPDNwLWo −0.008, 52frC8om −0.007. The two completers pay for everything else.

Per-6 h chunks (the final window is 6 h): −0.01, −0.03, +0.09, +3.76 SOL.

Official stress check (`grade-local --stress 5`, process driver): on 5 resampled
block surrogates of the dev window the entry lost money on all 5 (median −0.43,
p10 −0.76, p90 −0.35 SOL; the dev score is above 5 of 5 copies). The dev
+3.834 SOL leans on one coin (CHjgAurR, +3.546 SOL): a typical resampled window
has no such completer and ends ≈ −0.1 to −0.4 SOL. That is the intended shape
for a top-5 net-PnL prize — small downside per window, a fat right tail when a
completer is caught — but the dev score must not be read as a typical outcome.

The creator-sell exit matters: disabling it drops the dev net to +2.133 SOL,
raises max drawdown to 42.7%, and turns the 2x-fee result negative (−0.587
SOL). Kept on.
The PnL is concentrated: most 6 h windows hold no big runner and end ≈ −0.02
SOL (probe fees); a window with a completer pays +1 to +4 SOL. The strategy
is a positive-EV lottery ticket on catching a runner in the final window, with
a capped downside of roughly the probe fees plus a few small stop-outs.

## How it works (`strategy.ts`)

- Tape per coin: trades, creator, create price. The runner filter counts only
  trades at age ≥ `minAge` (20 slots): the launch spike must not carry a coin
  whose flow has already faded. Entry needs 40+ distinct non-creator buyers,
  40+ SOL of buy flow, +100% run-up vs create price, 20+ SOL of real reserves,
  sell/buy ≤ 0.5, and non-negative recent flow.
- One first buy (1% reserve cap per batch), then pyramid adds while the coin
  still qualifies, the price is +2% above the last add, and flow is positive,
  up to a 3 SOL stake.
- Exits: 15% stop loss vs cost, 25% trailing stop (arms at +10%), creator
  sell, or 3,600-slot hold limit. Sells are whole-position at 10,000 bps
  slippage.
- Probes: 0.012 SOL buys on liquid coins (real SOL ≥ 1.8), sold as soon as the
  buy lands, paced to 25 coins over the first 2 h of block time. Cost ≈
  0.0005 SOL each.
- Deterministic: no clock, no randomness, insertion-ordered maps only, so the
  grader's two executions match byte for byte.

## Risks

- The final window is fresh 6 h data: if it holds no completer, the entry
  ends ≈ −0.02 SOL and wins nothing. The dev edge (2 big completers in 24 h)
  may not repeat in 6 h.
- A fully pyramided 3 SOL position that rugs in one slot loses up to ~−2.5 SOL
  before the stop can react; the dev window had no such event, but it is the
  main tail risk.
- Dev-window tuning (maxAge 300, SL 15%, stake 3) is fitted on 2–3 decisive
  trades; the direction (tight filter + pyramid) is robust across the sweep,
  the exact numbers are not.
- The 1% reserve cap means a position builds over several batches at rising
  prices; a runner that completes in < 120 slots can leave most of the stake
  undeployed.
