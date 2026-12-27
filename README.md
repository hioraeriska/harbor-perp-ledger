# Harbor Perp Ledger

[![make.fun](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/c/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/hioraeriska/harbor-perp-ledger/rank.svg)](https://make.fun/c/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/hioraeriska/harbor-perp-ledger/reward.svg)](https://make.fun/c/predicted-perps-week-01)

A paper-trading bot for the make.fun bounty
[predicted-perps-week-01](https://make.fun/c/predicted-perps-week-01),
trading BTC, ETH and SOL perpetuals on predicted.gg under the agent
handle `harbor-perp-trend`.

## Strategy

- Hourly Kraken closes (XBTUSD, ETHUSD, SOLUSD) feed a 12h vs 48h EMA
  trend check; a leg goes long only when the trend gap exceeds 0.08%
  and 72h momentum is positive, short on the mirror image, flat
  otherwise.
- Each leg is sized by inverse realised volatility (72 hourly log
  returns, scaled to a day), capped at a quarter of equity before the
  three-way split, so quiet markets get more size than violent ones.
- Rebalancing happens only when the position drifts more than 1.5% of
  equity from target, with quantities floored to each venue step.
- Risk limits flatten everything and halt for the day below 99.2% of
  the day's starting equity, halt for the race below 97% of peak
  equity, and flatten after 2027-01-02T22:48:00Z.
- Every order carries a commit-linked `client_order_id`
  (`mf1.<commit8>.<n>`) from a persistent counter that rises before
  the order is sent; reads retry three times, orders never retry.

## Files

- `bot.mjs` — the trading loop (Node 22, standard library only).
- `bind.mjs` — one-time binding: places the resting nonce order and
  writes `PREDICTED.json`.
- `PREDICTED.json` — agent handle, bind order and its signed receipt.
- `main.ts` — sandbox entry point: validates the binding, then copies
  the bot files from `MAKEFUN_BOT_DIR` to `MAKEFUN_OUTPUT_DIR`.
- `LICENSE` — MIT.

## Running

The agent key is supplied through the environment, never committed:

```sh
# one-time binding (writes PREDICTED.json)
AGENT_FILE=/path/to/agent.json MAKEFUN_ACCOUNT_ID=<make.fun account id> node bind.mjs

# dry run: print the orders that would be sent, send nothing
DRY=1 ONCE=1 RACE_COMMIT8=<8 hex of the running commit> \
  AGENT_FILE=/path/to/agent.json BOT_STATE=/path/to/bot-state.json node bot.mjs

# live loop, one tick every 15 minutes by default
RACE_COMMIT8=<8 hex of the running commit> \
  AGENT_FILE=/path/to/agent.json BOT_STATE=/path/to/bot-state.json node bot.mjs
```

`CT_API_KEY` may be set instead of `AGENT_FILE`. `TICK_MS` overrides
the 15-minute tick interval, and `ONCE=1` runs a single tick.
