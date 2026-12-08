# MIDS Cloudflare Worker

MIDS is a read-only Telegram and HTTP market-intelligence layer backed by CA Trader and Upstox. It does not place broker orders. Users execute trades manually.

## Source and deployment

- Worker source: `mids/worker.js`
- Wrangler configuration: `mids/wrangler.toml`
- Production branch: `mids-integration`
- Cloudflare Worker: `mids-api`
- Production URL: `https://mids-api.santoshmadnani553.workers.dev`
- CI/CD: `.github/workflows/deploy-cloudflare-worker.yml`
- Oracle CA Trader backend: branch `CA-Trader-Bifurcated`, deployed independently

Pushing a validated change to `mids-integration` runs Worker validation and deploys through Wrangler. The deployment uses GitHub Actions secrets; credentials must never be committed.

The production Worker binds `MIDS_KV`:
- Namespace ID remains in `mids/wrangler.toml`.
- KV stores the Telegram chat ID, short-lived de-duplication keys, diagnostic events and research journal.
- Diagnostics are retained for 14 days; daily Gemini research reviews are retained for 90 days.

## Production schedules (UTC cron; displayed in IST)

Cloudflare cron weekdays use 1=Sunday and 2–6=Monday–Friday.

- `0 2,3 * * 2-6`: scheduled reports at 07:30 and 08:30 IST.
- `*/15 4-10 * * 2-6`: send a compact live levels bulletin for NIFTY, BANKNIFTY and SENSEX every 15 minutes; an in-code NSE session gate restricts delivery to 09:15–15:30 IST on active exchange days.\n- `*/2 3-10 * * 2-6`: scan for new high-conviction setups every two minutes; an in-code NSE session gate restricts the scanner to 09:15–15:30 IST on active exchange days.
- `45 9 * * 2-6`: daily recommendation outcome report at 15:15 IST for all three indices.\n- `0 12 * * 2-6`: daily Gemini research review at 17:30 IST, after the regular session.

The live levels bulletin and high-conviction scanner evaluate NIFTY, BANKNIFTY and SENSEX. The levels bulletin is informational and does not depend on a setup passing the high-conviction alert filters. It is options-buying-only and will not alert on an underlying-only recommendation. Duplicate active plans are suppressed and the Worker applies a maximum of 10 new alerts per day.

## Telegram commands

- `/start`, `/help` — usage instructions
- `/status` — Worker configuration and feature status (presence only; never exposes secret values)
- `/quote NIFTY` — formatted index quote\n- `/levels NIFTY` — concise spot, daily pivots, 15m/1H confirmed swing levels, range-compression/pattern context, six-timeframe SMA confluence, conditional triggers and invalidation levels
- `/options NIFTY` — option-chain summary
- `/setup NIFTY` — official scalp/intraday/swing plan report
- `/analysis NIFTY` — full market report with an automatically generated PNG summary card
- `/selftest NIFTY`
- A scheduled post-close canary checks the complete report structure, chunk limits, PNG render and real Telegram delivery, then sends a short PASS/FAIL status and records diagnostics — runs the same data, report, chart-render and Telegram-delivery path and confirms whether the image arrived
- `/diagnostics` — recent pipeline stage logs and errors
- `/learning` — latest daily Gemini research review
- `/news NIFTY` — latest relevant news
- `/setups NIFTY` — readable recorded setup history\n- `/today` — today’s model recommendations for NIFTY, BANKNIFTY and SENSEX, including recorded T1/T2/T3/SL outcomes and ₹20,000 indicative capital results
- `/backtest NIFTY` — concise historical backtest summary

Supported index symbols are NIFTY, BANKNIFTY and SENSEX.

## Reports and analysis

When the CA Trader exchange calendar says the session is closed, `/analysis` includes:
- Next-session direction and gap probabilities, walk-forward validation, historical gap-refill rates, first-hour behaviour and conditional opening plan.
- Delayed global markets and macro inputs where the feed supplies them.
- Daily support/resistance, completed-candle SMA and RSI data.
- Candlestick/chart patterns and the connected technical-analysis pack where returned.
- News and catalysts with source and publication time.
- Four independent Gemini reviewer roles: trend/price action, momentum/volatility, derivatives, and macro/events; plus a chief-strategist summary.
- Data-quality notes that distinguish missing inputs from neutral signals.

During regular market hours the report requests the 5-minute technical pack and current option chain as well as the official plans. The full report includes a separate live decision summary with 15m/1H structure, swing triggers, invalidation levels and six-timeframe crossover votes. Quote freshness is labelled in human-readable terms and explicitly does not claim that a recent timestamp proves a live tick. It does not manufacture option premiums or strike levels. The image is a PNG chart rendered from the same verified report data and uploaded as a file to Telegram; if the image service is unavailable, the text remains available and the failure is logged.

### High-conviction live alerts

A plan is eligible only when all the following are true:
1. It is an active BUY/SELL plan in the scalp, intraday or swing horizon.
2. A verified Upstox option symbol, live LTP, entry zone, stop and both targets are present.
3. Absolute score clears the plan gate by at least 20 points.
4. Every supplied higher timeframe confirms the same direction.
5. Backtest has at least 50 filled signals, at least 60% T1-before-stop hit rate and at least +0.05R expectancy (net expectancy is preferred when supplied).
6. The measured time-of-day/volatility context does not have a sufficiently large negative historical bucket.

Only newly changed plan signatures are sent. A maximum of 10 new alerts is enforced per IST date. A missing metric means the plan is withheld, not guessed. The live scan logs each cycle, suppressed reasons, qualifying count and Telegram/image delivery.

## Gemini research and model learning

Gemini is used in two separate ways:
- On-demand report reviewers examine the supplied technical, derivatives, macro/news and risk evidence. They can challenge a setup but cannot override the official plan engine.
- A daily post-close research committee reviews the latest issued recommendations and backtest output. It records evidence, uncertainty, and testable hypotheses in KV and sends a daily digest.

Gemini does **not** change live model weights or alert thresholds. The existing Oracle-side weekly `scripts/auto_improve.py` grades realized outcomes and runs a chronological holdout-gated tuner. Candidate changes must beat the defaults on unseen data after costs before they can be considered for production. Daily Gemini proposals should be converted into explicit replay experiments before any configuration change.

## Diagnostics and self-testing

Every report run records stage-level success/failure and duration for market session, quote, official plans, historical candles, technical pack, pre-market forecast, global prices, option chain, Gemini and image rendering. Telegram text/photo delivery is logged separately.

- `/diagnostics` returns the newest stored diagnostic events.
- Authenticated `GET /api/diagnostics?limit=20` returns structured diagnostic records.
- Authenticated `GET /api/learning` returns the latest research journal.
- `/selftest NIFTY` uses the full report path; the result says whether a PNG was successfully delivered.

Diagnostics include timestamps, status and error messages, not bot/API secrets. Logs expire automatically.

## Pre-market evidence and interpretation safeguards

The pre-market data is obtained from the official CA Trader `pre_market` action. It uses Upstox daily/hourly candles, India VIX history, delayed Yahoo Finance global data, a next-session model, walk-forward validation, historical gap/refill study and first-hour descriptive statistics.

- Gap-up probability and next-session higher-close probability are separate outputs.
- Gap-refill percentage is a historical descriptive baseline, not a calibrated ML probability.
- Indicative opening anchors and close analogues are historical estimates, not live quotes or guaranteed targets.
- GIFT Nifty, live FII/DII flows and market-wide breadth remain unavailable unless explicitly supplied by a connected source.
- Pre-market CALL/PUT guidance is conditional on the first 15-minute range and VWAP; option strike, premium entry, stop and targets are not executable until the live option chain is available.
- Historical hit rates, sample counts and walk-forward accuracy are displayed as evidence, not promises.

## HTTP endpoints

Protected GET endpoints require the Production `MIDS_ADMIN_SECRET` in the `x-mids-admin` header. Never append this secret to a URL or share it in screenshots.

- `GET /health`
- `GET /api/status`
- `GET /api/quote?symbol=NIFTY`
- `GET /api/options?symbol=NIFTY`
- `GET /api/setups?symbol=NIFTY&limit=8`
- `GET /api/backtest?symbol=NIFTY&count=100`
- `GET /api/news?symbol=NIFTY&limit=40`
- `GET /api/analysis?symbol=NIFTY`
- `GET /api/pre-market?symbol=NIFTY`
- `GET /api/diagnostics?limit=20`
- `GET /api/learning`

Telegram webhook: `POST /telegram/webhook`, verified with `x-telegram-bot-api-secret-token` and the Production `TELEGRAM_WEBHOOK_SECRET`.

## Required runtime configuration

Cloudflare Worker secrets:
- `CA_MCP_TOKEN`
- `GEMINI_API_KEY`
- `MIDS_ADMIN_SECRET`
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`

KV binding:
- Variable name: `MIDS_KV`
- Namespace ID is retained in `mids/wrangler.toml`.

GitHub Actions secrets:
- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

Optional variable:
- `MIDS_LIVE_ALERTS=false` disables the live scanner. It is enabled by default.

## Safety and operating scope

- Options buying analysis only; no broker order placement.
- Missing data is displayed as unavailable. Do not manufacture an option contract, LTP, premium entry, stop, target, news catalyst, GIFT Nifty quote, accuracy or probability.
- An alert passing strict filters can still lose. Verify the current option price, liquidity and spread with the broker.
- No automated execution. The user makes the final decision and executes manually.
- MIDS Worker deployment and Oracle CA Trader backend deployment remain separate.
