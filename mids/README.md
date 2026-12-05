# MIDS Cloudflare Worker

Separate, read-only intelligence layer for CA Trader. It never places orders and does not modify the CA Trader production application.

## Implemented in this branch
- Health/configuration status endpoints.
- Quote proxy through CA Trader's documented `/api/market/quote/{instrument}` route.
- Telegram commands: `/start`, `/help`, `/status`, `/quote NIFTY`, `/options NIFTY`, `/setup NIFTY`, `/setups NIFTY`, `/backtest NIFTY`.
- Authenticated read-only HTTP endpoints: `/api/quote`, `/api/options`, `/api/setups`, `/api/backtest`.
- Weekday report triggers: 07:30 and 08:30 IST (02:00 and 03:00 UTC).
- Gemini is used only to summarise supplied CA Trader data; missing data is explicitly called unavailable.
- No broker order, position, funds, deployment or SQL endpoint is called.

## Existing Cloudflare configuration inspected
The `mids-api` Worker already has these secrets configured: `CA_MCP_TOKEN`, `GEMINI_API_KEY`, `MIDS_ADMIN_SECRET`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, and `UPSTOX_ANALYTICS_TOKEN`. Do not copy secrets into source code or share them in chat.

At the time of inspection, the production Worker had **no bindings and no Cron triggers**. The Worker source in this branch is therefore not yet active in production.

## Required Cloudflare dashboard actions
1. Open Workers & Pages → Workers KV → Create namespace. Name it `MIDS_KV`.
2. Open `mids-api` → Settings → Bindings → Add binding → KV namespace. Set variable name exactly `MIDS_KV`, select the namespace, and save.
3. Open `mids-api` → Settings → Trigger events → Cron triggers → Add:
   - `0 2 * * 1-5` (07:30 IST weekdays)
   - `0 3 * * 1-5` (08:30 IST weekdays)
4. Deploy the code from `mids/worker.js` to the existing `mids-api` Worker, preserving the current secrets and adding the KV binding and cron triggers. Do not replace or remove the existing secrets.
5. Confirm the Telegram webhook still points to `https://mids-api.santoshmadnani553.workers.dev/telegram/webhook` and uses the already configured `TELEGRAM_WEBHOOK_SECRET`. If Telegram commands currently work, do not change the webhook.

## Endpoints
- `GET /health`
- `GET /api/status`
- `GET /api/quote?symbol=NIFTY` (header `x-mids-admin: MIDS_ADMIN_SECRET`)
- `GET /api/options?symbol=NIFTY` (same header)
- `GET /api/setups?symbol=NIFTY&limit=8` (same header)
- `GET /api/backtest?symbol=NIFTY&count=100` (same header)
- `POST /telegram/webhook` (Telegram secret-token header required)

## Accuracy and scope
The reports currently use index quotes and CA Trader's recorded recommendation history. They do not yet include independently sourced GIFT Nifty, FII/DII flows, crude, USD/INR, India VIX, overseas indices, live news or a fully validated options-buying execution plan. Those fields must not be inferred or invented. Recorded recommendations and historical backtests are not live trade instructions or guarantees of future results.


## Current implementation status

The Worker now exposes `/news` and `/analysis` Telegram commands and authenticated HTTP routes `/api/news` and `/api/analysis`. These are deliberately labelled as source aggregation; they are **not** a replacement for the full CA Trader analysis pack.

Quote messages include a source-timestamp age classification. This is only a timestamp check, not proof that an exchange is currently open or that a quote is a live tick.

## Remaining integration work

- Expose CA Trader's full `get_analysis_pack` (indicators, candlestick patterns, chart patterns, option-chain walls/PCR/Greeks) through an authenticated machine-to-machine API suitable for the Worker.
- Expose global prices and event/news feeds with source timestamps and URLs.
- Add complete multi-timeframe indicator/pattern output and freshness validation.
- Add CALL/PUT option-premium entry, stop and targets, liquidity checks and invalidation.
- Audit the existing historical replay/backtest for chronological leakage, costs, option-premium modelling and independent out-of-sample evaluation.
- Provide the same read-only tools through a private ChatGPT integration backed by the same analysis API.
- Run CI and live smoke tests before deploying this branch to Cloudflare.

No 70–80% win rate or 100-point BANKNIFTY move is assumed. Report actual measured outcomes; permit NO TRADE. Manual execution only.
