# MIDS Cloudflare Worker

This is a separate, read-only intelligence layer for CA Trader. It does not modify or deploy the CA Trader application and it never places orders.

## Current implementation
- Health and configuration status endpoints.
- Authenticated index quote proxy using CA Trader's documented `/api/market/quote/{instrument}` endpoint (rather than the incomplete MCP `quote` action).
- Telegram webhook commands: `/start`, `/help`, `/status`, `/quote NIFTY`, `/options NIFTY`, `/setup NIFTY`.
- Weekday scheduled reports at 07:30 and 08:30 IST (02:00 and 03:00 UTC).
- Gemini is used only to summarize the supplied facts; the prompt explicitly prohibits inventing missing market inputs.
- No trading/order endpoints are called.

## Required Cloudflare configuration
Keep the existing Worker secrets; do not paste them into source code:
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `CA_MCP_TOKEN` (same value as the CA Trader server's `CA_MCP_TOKEN`)
- `MIDS_ADMIN_SECRET`
- `GEMINI_API_KEY` (optional for report wording)

Create a Cloudflare KV namespace and bind it to this Worker with the binding name `MIDS_KV`. The Telegram webhook stores the most recent chat ID after the user sends `/start`; scheduled reports need this binding. Do not use a hard-coded chat ID.

## Worker settings
Add Cron Triggers (UTC):
- `0 2 * * 1-5` — 07:30 IST weekdays
- `0 3 * * 1-5` — 08:30 IST weekdays

Set Telegram webhook to:
`https://mids-api.santoshmadnani553.workers.dev/telegram/webhook`
Use Telegram's `secret_token` equal to the existing `TELEGRAM_WEBHOOK_SECRET`.

## Endpoints
- `GET /health`
- `GET /api/status`
- `GET /api/quote?symbol=NIFTY` (send `x-mids-admin: MIDS_ADMIN_SECRET`)
- `POST /telegram/webhook` (Telegram secret-token header required)

## Important accuracy limits
The Worker deliberately does not fabricate FII/DII flows, GIFT Nifty, India VIX, USD/INR, crude, global indices, corporate news, option Greeks, or a trade signal when the upstream response does not provide those values. The current scheduled reports only have the index quotes available from CA Trader. Additional providers/endpoints must be verified and integrated before those report sections can be claimed as live.
