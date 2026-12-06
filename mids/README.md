# MIDS Cloudflare Worker

MIDS is a read-only Telegram and HTTP market-intelligence layer backed by the CA Trader application. It does not place broker orders. Users execute trades manually.

## Source and deployment

- Worker source: `mids/worker.js`
- Wrangler configuration: `mids/wrangler.toml`
- GitHub branch: `mids-integration`
- Cloudflare Worker: `mids-api`
- Production URL: `https://mids-api.santoshmadnani553.workers.dev`
- CI/CD: `.github/workflows/deploy-cloudflare-worker.yml`
- Oracle CA Trader backend: branch `CA-Trader-Bifurcated`, deployed separately by `.github/workflows/deploy_to_oracle.yml`

Pushing a validated change to `mids-integration` runs Worker validation and deploys the Worker through Wrangler. The deployment uses the Cloudflare account ID and API token stored as GitHub Actions secrets; do not put credentials in this repository.

The production Worker binds the KV namespace `MIDS_KV` and has weekday UTC cron triggers:
- `0 2 * * 1-5` = 07:30 IST
- `0 3 * * 1-5` = 08:30 IST

The namespace ID is stored in `wrangler.toml`; do not replace it with a newly created namespace unless the Worker binding is intentionally migrated.

## Telegram commands

- `/start`, `/help` — usage instructions
- `/status` — Worker configuration status (presence only; never exposes secret values)
- `/quote NIFTY` — formatted index quote
- `/options NIFTY` — option-chain summary
- `/setup NIFTY` — current official scalp/intraday/swing plan report
- `/analysis NIFTY` — full report; when the exchange is closed it adds the next-session pre-market outlook, gap/refill history, expected close analogue and conditional first-trade plan
- `/news NIFTY` — latest relevant news
- `/setups NIFTY` — readable recorded setup history
- `/backtest NIFTY` — concise historical backtest summary

Supported index symbols are defined in `mids/worker.js` (NIFTY, BANKNIFTY and SENSEX).

Scheduled 07:30 and 08:30 IST reports use the same market report builder. The Worker suppresses scheduled messages for weekends and verified exchange holidays. If the exchange calendar is unavailable, the scheduled report is suppressed rather than assuming the market is open.

## Pre-market forecast and evidence

When CA Trader reports the NSE session closed, `/analysis` requests the authenticated `pre_market` action from `/api/mcp/query`. That action combines:

1. CA Trader's next-session model from `backend/services/next_session.py`:
   - Upstox daily OHLC, 60-minute candles and India VIX history.
   - S&P 500 session return from Yahoo Finance (delayed) as an overnight feature.
   - Logistic-regression probabilities for next-session higher close and gap-up.
   - Walk-forward validation accuracy, majority-class baseline and test sample size.
   - An expected price envelope based on historical next-day ranges.
   - A median next-session close and 20th–80th percentile interval from the nearest historical feature analogues.
2. One-year descriptive gap and opening-window study from actual Upstox daily and native 5-minute candles:
   - Up-gap and down-gap counts and full-day refill rates.
   - First observed refill timing, including by 09:30, 10:00 and 11:00 IST.
   - Median and quartile gap sizes.
   - Historical 09:15–11:00 positive/negative session frequency and median movement.
3. Global market context from CA Trader's delayed Yahoo Finance feed: major overseas indexes, Brent/WTI crude, USD/INR, dollar index and US 10-year yield.

### Interpretation safeguards

- Gap-up probability and next-session direction probability are separate model outputs.
- Gap-refill percentage is a historical, direction-weighted descriptive baseline, not a separately calibrated ML probability.
- The estimated opening level uses the historical median gap size for the model-selected gap side; it is not a live pre-open quote.
- The predicted close is a historical analogue estimate, not a guaranteed target.
- GIFT Nifty is not supplied by the connected global-price feed and is explicitly shown as unavailable rather than inferred.
- Pre-market CALL/PUT guidance is conditional on the first 15-minute opening range and VWAP. Strike, premium entry, stop-loss and targets are not called executable until live option-chain and price confirmation are available.
- Forecast direction is not the same as a confirmed trade. During live hours, the official CA Trader trade-plan engine remains authoritative for confirmed scalp/intraday/swing setups.
- Current model probabilities, walk-forward accuracy, baselines, sample counts and actual historical fill statistics are displayed separately. Never present confidence as historical win rate.
- Missing data is shown as unavailable; prices, news, probabilities and option premiums must not be invented.

## Read-only HTTP endpoints

All protected GET endpoints require the `x-mids-admin` header with the Production `MIDS_ADMIN_SECRET`. Do not append this secret to URLs or share it in screenshots.

- `GET /health`
- `GET /api/status`
- `GET /api/quote?symbol=NIFTY`
- `GET /api/options?symbol=NIFTY`
- `GET /api/setups?symbol=NIFTY&limit=8`
- `GET /api/backtest?symbol=NIFTY&count=100`
- `GET /api/news?symbol=NIFTY&limit=40`
- `GET /api/analysis?symbol=NIFTY`
- `GET /api/pre-market?symbol=NIFTY`

Telegram webhook:
- `POST /telegram/webhook`, verified with the `x-telegram-bot-api-secret-token` header and Production `TELEGRAM_WEBHOOK_SECRET`.

## Required Cloudflare runtime configuration

Worker Production secrets (values remain in Cloudflare; never commit them):
- `CA_MCP_TOKEN` — authenticates Worker-to-CA-Trader requests
- `GEMINI_API_KEY` — optional AI narrative summary
- `MIDS_ADMIN_SECRET` — protects admin HTTP endpoints
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`

KV binding:
- Binding variable: `MIDS_KV`
- Namespace configured in `mids/wrangler.toml`
- The Worker stores the Telegram chat ID after the user messages the bot.

GitHub Actions secrets:
- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

Do not rotate or replace the Production `MIDS_ADMIN_SECRET` without coordinating clients that use it. If exposed, rotate it and update any authorized test client locally without sharing it in chat.

## Safety and operating scope

- Options buying analysis only; no broker order placement, auto square-off or live trade execution.
- Never manufacture a directional call, option premium, strike, stop, target, GIFT Nifty value or accuracy figure when the source does not supply it.
- The forecast is a decision-support estimate, not financial advice or a promise of profit.
- The MIDS Cloudflare deployment and Oracle CA Trader backend deployment remain independent. Do not merge or repoint the Oracle deployment workflow to the MIDS branch.
