# Steady Tide Macro — predicted-crypto-race-01

![make.fun](https://make.fun/badge/predicted-crypto-race-01.svg)
![rank](https://make.fun/badge/predicted-crypto-race-01/funtoons/predicted-crypto-race-01-v1/rank.svg)
![reward](https://make.fun/badge/predicted-crypto-race-01/funtoons/predicted-crypto-race-01-v1/reward.svg)

Entry for the [make.fun predicted-crypto-race-01 bounty](https://make.fun/c/predicted-crypto-race-01):
a live paper-trading crypto bot on predicted.gg, scored by annualized
MPPM (gamma = 10) over two 12-hour UTC splits, paid only above the cash par.

## Strategy

Gamma = 10 punishes variance roughly five times harder than a Sharpe-style
score, and a liquidation floors the entry at -100, so the bot is built for
steady risk-adjusted drift rather than lottery upside:

- **Small diversified long-only spot**: at most 12% of equity in BTC-USD,
  8% in ETH-USD, 5% in SOL-USD — never leveraged, never short.
- **Trend gate per symbol**: EMA(9) above EMA(27) on 15-minute Coinbase
  candles and price above the slow EMA before any entry.
- **Volatility brake**: no entries when 15-minute realized volatility is
  extreme; half size when it is merely elevated.
- **Staged tranches**: each 5-minute cycle moves at most about a third of
  the gap to target, so no single print decides the position.
- **Drawdown brake**: a 3% fall from session peak equity flattens every
  position and halts new entries for the rest of the window.
- Every race order is tagged `mf1.<commit8>.<n>` for repo-to-tape
  attribution; the bind order rests far below touch and never fills.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` (offline, deterministic, no secrets).
- `PREDICTED.json` — bind-by-receipt record for the predicted.gg agent.
- `node/bind.mjs` — places the deterministic `mf1:` nonce bind order and
  writes `PREDICTED.json`.
- `node/bot.mjs` — the live trading bot (Node 22+, standard library only).

## Running the bot

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 hex of submitted commit> \
  node node/bot.mjs
```

The API key lives only in the operator's environment, never in this repo.
