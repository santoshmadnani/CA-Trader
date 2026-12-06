/**
 * MIDS — Market Intelligence & Decision System
 * Cloudflare Worker. Read-only market intelligence; never places orders.
 *
 * Required Worker secrets:
 * TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, CA_MCP_TOKEN, MIDS_ADMIN_SECRET
 * GEMINI_API_KEY is optional (narrative summaries only).
 * Bind a Cloudflare KV namespace as MIDS_KV to persist the Telegram chat ID.
 */
const IST = "Asia/Kolkata";
const SYMBOLS = ["NIFTY", "BANKNIFTY", "SENSEX"];
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});
const safe = (v) => v === undefined || v === null || v === "" ? null : v;
const num = (...values) => {
  for (const v of values) { const n = Number(v); if (v !== null && v !== undefined && v !== "" && Number.isFinite(n)) return n; }
  return null;
};
function unwrap(payload) {
  let x = payload;
  for (let i = 0; i < 4; i++) {
    if (!x || typeof x !== "object" || Array.isArray(x)) break;
    if (x.data && typeof x.data === "object") x = x.data;
    else if (x.result && typeof x.result === "object") x = x.result;
    else break;
  }
  return x;
}
function normalizeQuote(raw, symbol) {
  const x = unwrap(raw) || {};
  const q = x.quote || x.item || x;
  const ltp = num(q.ltp, q.last_price, q.lastPrice, q.close, q.last_traded_price);
  const previous = num(q.prev_close, q.previous_close, q.previousClose, q.close_price, q.cp);
  const change = num(q.change, q.net_change, q.netChange) ?? (ltp !== null && previous !== null ? +(ltp - previous).toFixed(2) : null);
  const changePct = num(q.change_pct, q.change_percent, q.pct_change, q.percentage_change) ??
    (change !== null && previous ? +(change / previous * 100).toFixed(2) : null);
  return {
    symbol: String(q.symbol || q.instrument || symbol).toUpperCase(),
    exchange: q.exchange || "NSE",
    ltp, open: num(q.open, q.open_price, q.ohlc?.open),
    high: num(q.high, q.high_price, q.ohlc?.high),
    low: num(q.low, q.low_price, q.ohlc?.low),
    previous_close: previous, change, change_pct: changePct,
    volume: num(q.volume, q.total_volume, q.vol),
    as_of: q.timestamp || q.last_trade_time || q.updated_at || null,
    source: "CA Trader / Upstox"
  };
}
async function caRequest(env, path, init = {}) {
  if (!env.CA_MCP_TOKEN) throw new Error("CA_MCP_TOKEN is not configured");
  const headers = new Headers(init.headers || {});
  headers.set("X-API-Key", env.CA_MCP_TOKEN);
  headers.set("Accept", "application/json");
  if (init.body) headers.set("Content-Type", "application/json");
  const response = await fetch("https://catrader.site" + path, { ...init, headers, signal: AbortSignal.timeout(12000) });
  const body = await response.text();
  let parsed; try { parsed = JSON.parse(body); } catch { parsed = { raw: body.slice(0, 500) }; }
  if (!response.ok) throw new Error("CA Trader returned HTTP " + response.status + ": " + JSON.stringify(parsed).slice(0, 300));
  return parsed;
}
async function getOptionChain(env, symbol, expiry = null) {
  const s = String(symbol || "").toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  if (!SYMBOLS.includes(s)) throw new Error("Supported index symbols: " + SYMBOLS.join(", "));
  // The direct /api/options routes require a browser login session. The authenticated
  // machine-to-machine endpoint accepts CA_MCP_TOKEN and dispatches to the same Upstox chain.
  const raw = await caRequest(env, "/api/mcp/query", {
    method: "POST",
    body: JSON.stringify({
      query: "Fetch the live option chain for " + s,
      action: "options",
      symbol: s,
      params: expiry ? { expiry } : {}
    })
  });
  if (raw && raw.success === false) {
    throw new Error(raw.summary || raw.data?.error || "CA Trader option-chain request failed");
  }
  const data = unwrap(raw);
  if (!data || typeof data !== "object") throw new Error("CA Trader returned an invalid option-chain response");
  if (data.error) throw new Error(String(data.error));
  return data;
}
async function getQuote(env, symbol) {
  const s = String(symbol || "").toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  if (!SYMBOLS.includes(s)) throw new Error("Supported index symbols: " + SYMBOLS.join(", "));
  const raw = await caRequest(env, "/api/market/quote/" + encodeURIComponent(s));
  const quote = normalizeQuote(raw, s);
  if (quote.ltp === null) throw new Error("CA Trader quote response did not contain a recognised LTP field. Raw response shape: " + JSON.stringify(raw).slice(0, 450));
  return quote;
}
async function getNews(env, symbol, limit = 40) {
  const s = String(symbol || "NIFTY").toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  if (!SYMBOLS.includes(s)) throw new Error("Supported index symbols: " + SYMBOLS.join(", "));
  const n = Math.max(10, Math.min(80, Number(limit) || 40));
  return caRequest(env, "/api/news/unified?symbol=" + encodeURIComponent(s) + "&limit=" + n);
}
function freshness(asOf) {
  if (!asOf) return { age_seconds: null, freshness: "UNKNOWN", note: "No source timestamp supplied" };
  const t = Date.parse(asOf);
  if (!Number.isFinite(t)) return { age_seconds: null, freshness: "UNKNOWN", note: "Unparseable source timestamp" };
  const age = Math.max(0, Math.round((Date.now() - t) / 1000));
  return { age_seconds: age, freshness: age <= 90 ? "RECENT_SOURCE_TIMESTAMP" : age <= 900 ? "AGING" : "STALE_OR_CLOSED_SESSION", note: "Timestamp age only; exchange session status must also be checked" };
}
function money(v) { return v === null ? "N/A" : "₹" + Number(v).toLocaleString("en-IN", { maximumFractionDigits: 2 }); }
function quoteText(q) {
  return "📊 <b>" + q.symbol + " — " + money(q.ltp) + "</b>\n" +
    "Open: " + money(q.open) + " | High: " + money(q.high) + " | Low: " + money(q.low) + "\n" +
    "Prev close: " + money(q.previous_close) + "\n" +
    "Change: " + (q.change === null ? "N/A" : (q.change > 0 ? "+" : "") + money(q.change)) +
    " (" + (q.change_pct === null ? "N/A" : (q.change_pct > 0 ? "+" : "") + q.change_pct + "%") + ")\n" +
    "Volume: " + (q.volume === null ? "N/A" : Number(q.volume).toLocaleString("en-IN")) + "\n" +
    "Source: " + q.source + (q.as_of ? "\nAs of: " + q.as_of : "") +
    "\nTimestamp check: " + freshness(q.as_of).freshness +
    "\n<i>Timestamp age is not proof of a live exchange tick. Verify market session before acting.</i>";
}
async function telegram(env, chatId, text) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("Telegram bot token is not configured");
  const r = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true }),
    signal: AbortSignal.timeout(10000)
  });
  const d = await r.json();
  if (!r.ok || !d.ok) throw new Error(d.description || "Telegram send failed");
  return d;
}
async function geminiSummary(env, prompt) {
  if (!env.GEMINI_API_KEY) return "AI summary unavailable: GEMINI_API_KEY is not configured.";
  const model = env.GEMINI_MODEL || "gemini-2.5-flash";
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + encodeURIComponent(env.GEMINI_API_KEY);
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2, maxOutputTokens: 700 } }),
    signal: AbortSignal.timeout(20000) });
  const d = await r.json();
  if (!r.ok) throw new Error("Gemini HTTP " + r.status + ": " + JSON.stringify(d).slice(0, 250));
  return d.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("\n") || "No AI summary returned.";
}
async function getRecommendationHistory(env, symbol, limit = 8) {
  const s = SYMBOLS.includes(String(symbol || "").toUpperCase()) ? String(symbol).toUpperCase() : "NIFTY";
  const n = Math.max(1, Math.min(20, Number(limit) || 8));
  return caRequest(env, "/api/recommendations/history?symbol=" + encodeURIComponent(s) + "&limit=" + n);
}
async function getBacktest(env, symbol, count = 100) {
  const s = SYMBOLS.includes(String(symbol || "").toUpperCase()) ? String(symbol).toUpperCase() : "NIFTY";
  const n = Math.max(10, Math.min(100, Number(count) || 100));
  return caRequest(env, "/api/backtest/100-trades?symbol=" + encodeURIComponent(s) + "&timeframe=5m&count=" + n);
}
function compactData(value, max = 2600) {
  return JSON.stringify(value, null, 2).slice(0, max).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}
async function sendIndexReport(env, label) {
  if (!env.MIDS_KV) throw new Error("Bind a Cloudflare KV namespace named MIDS_KV to enable scheduled Telegram reports.");
  const chatId = await env.MIDS_KV.get("telegram_chat_id");
  if (!chatId) throw new Error("No Telegram chat registered. Send /start to your bot first.");
  const quotes = await Promise.all(SYMBOLS.map(async s => { try { return { ...await getQuote(env, s), error: null }; } catch (e) { return { symbol:s, error:e.message, ltp:null, open:null, high:null, low:null, previous_close:null, change_pct:null }; } }));
  const recs = await Promise.all(SYMBOLS.map(async s => { try { return {symbol:s, data:await getRecommendationHistory(env,s,5)}; } catch(e) { return {symbol:s,error:e.message}; } }));
  const quoteBlock = quotes.map(q => q.error ? q.symbol + ": unavailable (" + q.error + ")" :
    q.symbol + ": LTP " + money(q.ltp) + ", O/H/L " + [q.open,q.high,q.low].map(money).join("/") +
    ", prev close " + money(q.previous_close) + ", change " + (q.change_pct === null ? "N/A" : q.change_pct + "%")).join("\n");
  const recBlock = compactData(recs, 1900);
  const now = new Date().toLocaleString("en-IN", { timeZone: IST, dateStyle:"medium", timeStyle:"short" });
  const prompt = "You are a cautious Indian derivatives market analyst. Create a concise " + label +
    " report using ONLY these supplied index quotes and CA Trader recommendation-history responses. Distinguish existing recorded setups from new live signals. Do not invent GIFT Nifty, FII/DII, crude, USDINR, VIX, news, option-chain, or global-market data. Clearly label unavailable context and stale quotes. Do not call a setup valid unless its supplied status and timestamps establish that. No guaranteed predictions. Options buying only, manual execution only.\nAs of " + now + " IST\nQuotes:\n" + quoteBlock + "\nRecorded recommendations:\n" + recBlock;
  let summary;
  try { summary = await geminiSummary(env, prompt); } catch (e) { summary = "AI summary failed: " + e.message; }
  const message = "🌅 <b>MIDS " + label.toUpperCase() + " REPORT</b>\n" + now + " IST\n\n<b>Index data</b>\n" +
    quoteBlock + "\n\n<b>Recorded setups (not necessarily live)</b>\n<pre>" + recBlock.slice(0,1250) + "</pre>\n\n<b>Analyst notes</b>\n" + summary +
    "\n\n<i>Data gaps are shown, not guessed. Recorded setups are not live trade instructions. Analysis only; no orders.</i>";
  await telegram(env, chatId, message.slice(0, 3900));
}
function commandText(update) { return update?.message?.text?.trim() || ""; }
async function handleTelegram(env, update) {
  const msg = update.message;
  if (!msg?.chat?.id) return;
  const chatId = String(msg.chat.id);
  if (env.MIDS_KV) await env.MIDS_KV.put("telegram_chat_id", chatId);
  const raw = commandText(update);
  const [cmd, arg] = raw.split(/\s+/, 2);
  const c = (cmd || "").toLowerCase().split("@")[0];
  if (c === "/start" || c === "/help") {
    await telegram(env, chatId, "🤖 <b>MIDS — Market Intelligence & Decision System</b>\n\n" +
      "/quote NIFTY — index quote\n/quote BANKNIFTY\n/quote SENSEX\n/options NIFTY — option chain summary\n/setup NIFTY — current model setup\n/analysis BANKNIFTY — setup + option chain + news + quote\n/news BANKNIFTY — latest market news\n/setups BANKNIFTY — recorded setups\n/backtest BANKNIFTY — historical backtest\n/status — service status\n\n" +
      "Scheduled reports: 7:30 AM and 8:30 AM IST on weekdays (requires MIDS_KV binding).\nManual trading only. This bot never places orders.");
    return;
  }
  if (c === "/status") {
    await telegram(env, chatId, "MIDS API: online\nCA Trader token: " + (env.CA_MCP_TOKEN ? "configured" : "missing") +
      "\nGemini: " + (env.GEMINI_API_KEY ? "configured" : "not configured") +
      "\nKV: " + (env.MIDS_KV ? "bound" : "not bound") + "\nMode: manual only");
    return;
  }
  if (c === "/quote") {
    try { await telegram(env, chatId, quoteText(await getQuote(env, arg || "NIFTY"))); }
    catch (e) { await telegram(env, chatId, "⚠️ Quote unavailable: " + e.message); }
    return;
  }
  if (c === "/options") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const d = await getOptionChain(env, s);
      // CA Trader returns { spot, expiry, pcr, strikes:[{strike,call,put}] }.
      const rows = Array.isArray(d.strikes) ? d.strikes :
        (Array.isArray(d.items) ? d.items : Array.isArray(d.chain) ? d.chain : Array.isArray(d.options) ? d.options : []);
      const spot = num(d.spot, d.underlying_ltp, d.ltp);
      const callOi = rows.reduce((sum, row) => sum + (num(row.call?.oi) || 0), 0);
      const putOi = rows.reduce((sum, row) => sum + (num(row.put?.oi) || 0), 0);
      const pcr = num(d.pcr, d.pcr_oi, d.put_call_ratio) ?? (callOi > 0 ? +(putOi / callOi).toFixed(2) : null);
      const nearest = spot !== null && rows.length
        ? rows.reduce((best, row) => Math.abs(num(row.strike) - spot) < Math.abs(num(best.strike) - spot) ? row : best, rows[0])
        : null;
      const atm = nearest ? "\\nNearest strike: " + num(nearest.strike) +
        " | CE LTP/OI: " + money(num(nearest.call?.ltp)) + "/" + (num(nearest.call?.oi) ?? "N/A") +
        " | PE LTP/OI: " + money(num(nearest.put?.ltp)) + "/" + (num(nearest.put?.oi) ?? "N/A") : "";
      await telegram(env, chatId, "🧮 <b>" + s + " OPTION CHAIN</b>\\nSpot: " + money(spot) +
        "\\nPCR (OI): " + (pcr === null ? "N/A" : pcr) + "\\nRows received: " + rows.length +
        "\\nExpiry: " + (d.expiry || "API default") + atm +
        "\\nSource: CA Trader / Upstox. Confirm expiry and timestamp before use.");
    } catch (e) { await telegram(env, chatId, "⚠️ Option chain unavailable: " + e.message); }
    return;
  }
  if (c === "/news") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const d = await getNews(env, s, 40);
      const events = Array.isArray(d.events) ? d.events : [];
      const lines = events.slice(0, 12).map((n, i) => {
        const title = String(n.headline || n.event || "Untitled").slice(0, 180);
        const summary = String(n.summary || "").slice(0, 260);
        const source = String(n.source || "Source unavailable").slice(0, 80);
        const published = n.published_at || "Timestamp unavailable";
        const sentiment = String(n.sentiment || "unclassified").toUpperCase();
        const url = n.url ? String(n.url) : "";
        return (i + 1) + ". <b>" + title.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;") + "</b> [" + sentiment + "]\n" +
          (summary ? summary.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;") + "\n" : "") +
          source + " · " + published + (url ? "\n" + url : "");
      });
      await telegram(env, chatId, "📰 <b>" + s + " MARKET NEWS</b>\nEvents received: " + events.length + "\n\n" +
        (lines.join("\n\n") || "No material news returned by the source.") +
        "\n\n<i>Check original source and publication time. News sentiment is classification, not a trade signal.</i>");
    } catch(e) { await telegram(env, chatId, "⚠️ News unavailable: " + e.message); }
    return;
  }
  if (c === "/analysis") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const results = await Promise.allSettled([
        caRequest(env, "/api/recommendations/" + encodeURIComponent(s)),
        getOptionChain(env, s),
        getNews(env, s, 20),
        getQuote(env, s)
      ]);
      const labels = ["MODEL SETUP","OPTION CHAIN","NEWS","QUOTE"];
      const blocks = results.map((r,i) => labels[i] + ": " + (r.status === "fulfilled" ? compactData(r.value, i===2?1100:1250) : "UNAVAILABLE — " + r.reason.message));
      const msg = "📚 <b>" + s + " MULTI-SOURCE ANALYSIS</b>\n\n" + blocks.join("\n\n") +
        "\n\n<i>This is a source aggregation, not yet the complete indicator/pattern pack. Confirm timestamps and session. No automatic orders.</i>";
      await telegram(env, chatId, msg.slice(0,3900));
    } catch(e) { await telegram(env, chatId, "⚠️ Analysis unavailable: " + e.message); }
    return;
  }
  if (c === "/setup") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const d = await caRequest(env, "/api/recommendations/" + encodeURIComponent(s));
      await telegram(env, chatId, "📌 <b>" + s + " CURRENT MODEL ANALYSIS</b>\n<pre>" + compactData(d, 2600) +
        "</pre>\nTreat as analysis, not an instruction. Confirm freshness, option premium, liquidity and risk before manual execution.");
    } catch (e) { await telegram(env, chatId, "⚠️ Model analysis unavailable: " + e.message); }
    return;
  }
  if (c === "/setups") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const d = await getRecommendationHistory(env, s, 8);
      await telegram(env, chatId, "🗂️ <b>" + s + " RECORDED SETUPS</b>\n<pre>" + compactData(d, 3000) +
        "</pre>\nThese are historical/recorded entries; check timestamps and status before treating any as active.");
    } catch(e) { await telegram(env, chatId, "⚠️ Setup history unavailable: " + e.message); }
    return;
  }
  if (c === "/backtest") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const d = await getBacktest(env, s, 100);
      await telegram(env, chatId, "🧪 <b>" + s + " 100-TRADE BACKTEST</b>\n<pre>" + compactData(d, 3000) +
        "</pre>\nHistorical results are not a guarantee of future performance. Check sample size, period, costs and drawdown.");
    } catch(e) { await telegram(env, chatId, "⚠️ Backtest unavailable: " + e.message); }
    return;
  }
  await telegram(env, chatId, "Unknown command. Send /help for available commands.");
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return json({ status:"online", service:"MIDS API", tradingMode:"manual only" });
    if (request.method === "GET" && url.pathname === "/api/status") return json({
      service:"MIDS", telegram:!!env.TELEGRAM_BOT_TOKEN, gemini:!!env.GEMINI_API_KEY,
      caTraderToken:!!env.CA_MCP_TOKEN, kv:!!env.MIDS_KV, tradingMode:"manual only", supportedQuoteSymbols:SYMBOLS
    });
    if (request.method === "GET" && ["/api/quote", "/api/options", "/api/setups", "/api/backtest", "/api/news", "/api/analysis"].includes(url.pathname)) {
      const supplied = request.headers.get("x-mids-admin") || url.searchParams.get("key") || "";
      if (!env.MIDS_ADMIN_SECRET || supplied !== env.MIDS_ADMIN_SECRET) return json({ error:"Unauthorized" },401);
      const symbol = url.searchParams.get("symbol") || "NIFTY";
      try {
        if (url.pathname === "/api/quote") return json(await getQuote(env, symbol));
        if (url.pathname === "/api/news") return json(await getNews(env, symbol, Number(url.searchParams.get("limit") || 40)));
        if (url.pathname === "/api/analysis") {
          const results = await Promise.allSettled([
            caRequest(env, "/api/recommendations/" + encodeURIComponent(symbol)),
            getOptionChain(env, symbol),
            getNews(env, symbol, 20),
            getQuote(env, symbol)
          ]);
          return json({ symbol, generated_at: new Date().toISOString(), components: Object.fromEntries(["setup","option_chain","news","quote"].map((k,i)=>[k,results[i].status==="fulfilled"?results[i].value:{error:results[i].reason.message}])), completeness: "partial_source_aggregation", note: "Full indicator and pattern pack is not yet exposed through this Worker API." });
        }
        if (!SYMBOLS.includes(String(symbol).toUpperCase())) return json({error:"Supported index symbols: " + SYMBOLS.join(", ")},400);
        if (url.pathname === "/api/options") return json(await getOptionChain(env, symbol));
        if (url.pathname === "/api/setups") return json(await getRecommendationHistory(env, symbol, Number(url.searchParams.get("limit") || 8)));
        if (url.pathname === "/api/backtest") return json(await getBacktest(env, symbol, Number(url.searchParams.get("count") || 100)));
      } catch(e) { return json({ error:e.message },502); }
    }
    if (request.method === "POST" && url.pathname === "/telegram/webhook") {
      const secret = request.headers.get("x-telegram-bot-api-secret-token") || "";
      if (!env.TELEGRAM_WEBHOOK_SECRET || secret !== env.TELEGRAM_WEBHOOK_SECRET) return json({error:"Unauthorized"},401);
      try { const update = await request.json(); await handleTelegram(env, update); return json({ok:true}); }
      catch(e) { return json({error:e.message},500); }
    }
    return json({ error:"Not found" },404);
  },
  async scheduled(event, env, ctx) {
    const cron = event.cron;
    const label = cron === "0 2 * * 1-5" ? "7:30 AM IST PRE-MARKET" :
      cron === "0 3 * * 1-5" ? "8:30 AM IST INDIA OUTLOOK" : "SCHEDULED";
    ctx.waitUntil(sendIndexReport(env, label));
  }
};
