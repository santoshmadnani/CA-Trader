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
  const configuredModel = String(env.GEMINI_MODEL || "").trim();
  const model = (!configuredModel || configuredModel === "gemini-2.5-flash") ? "gemini-3.5-flash-lite" : configuredModel;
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

async function caAction(env, action, symbol, params = {}) {
  const raw = await caRequest(env, "/api/mcp/query", {
    method: "POST",
    body: JSON.stringify({
      query: action === "setup" ? "Get official Upstox-backed scalp, intraday and swing trade plans for " + symbol
        : action === "analysis_pack" ? "Get the Upstox technical analysis pack for " + symbol
        : "Get the official exchange session and holiday status",
      action, symbol, params
    })
  });
  if (!raw || raw.success === false) {
    throw new Error(raw?.summary || raw?.data?.error || "CA Trader " + action + " request failed");
  }
  if (raw.data === undefined || raw.data === null) {
    throw new Error("CA Trader " + action + " response did not contain data");
  }
  return raw.data;
}
async function getOfficialPlans(env, symbol) {
  return caAction(env, "setup", symbol);
}
async function getMarketSession(env, segment = "NSE_EQ") {
  return caAction(env, "market_session", "NIFTY", { segment });
}
async function getTechnicalPack(env, symbol, timeframe = "1D") {
  return caAction(env, "analysis_pack", symbol, { timeframe });
}
async function getDailyHistory(env, symbol) {
  const s = String(symbol || "").toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  if (!SYMBOLS.includes(s)) throw new Error("Unsupported index symbol: " + s);
  return caRequest(env, "/api/mcp/historical/" + encodeURIComponent(s) + "?timeframe=1D&days=120");
}
function escapeHtml(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function numberText(value, digits = 2) {
  const n = num(value);
  return n === null ? "N/A" : n.toLocaleString("en-IN", { minimumFractionDigits: 0, maximumFractionDigits: digits });
}
function signedText(value, digits = 1) {
  const n = num(value);
  return n === null ? "N/A" : (n > 0 ? "+" : "") + n.toFixed(digits);
}
function todayIST() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: IST, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function rsi14(closes) {
  if (!Array.isArray(closes) || closes.length < 15) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= 14; i++) {
    const d = closes[i] - closes[i - 1];
    gain += Math.max(0, d);
    loss += Math.max(0, -d);
  }
  let avgGain = gain / 14, avgLoss = loss / 14;
  for (let i = 15; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * 13 + Math.max(0, d)) / 14;
    avgLoss = (avgLoss * 13 + Math.max(0, -d)) / 14;
  }
  if (avgLoss === 0) return 100;
  return +(100 - 100 / (1 + avgGain / avgLoss)).toFixed(1);
}
function dailyMetrics(history) {
  const today = todayIST();
  const raw = Array.isArray(history?.candles) ? history.candles : [];
  const candles = raw.map(c => ({
    date: String(c.date_ist || c.date || c.timestamp || "").slice(0, 10),
    high: num(c.high), low: num(c.low), close: num(c.close)
  })).filter(c => c.date && c.date < today && c.high !== null && c.low !== null && c.close !== null)
    .sort((a, b) => a.date.localeCompare(b.date));
  const closes = candles.map(c => c.close);
  const sma = n => closes.length >= n ? +(closes.slice(-n).reduce((a, b) => a + b, 0) / n).toFixed(2) : null;
  const previous = candles[candles.length - 1] || null;
  let pivots = { r1: null, r2: null, r3: null, s1: null, s2: null, s3: null, pivot: null };
  if (previous) {
    const h = previous.high, l = previous.low, c = previous.close;
    const p = (h + l + c) / 3;
    pivots = {
      pivot: +p.toFixed(2),
      r1: +(2 * p - l).toFixed(2),
      r2: +(p + h - l).toFixed(2),
      r3: +(h + 2 * (p - l)).toFixed(2),
      s1: +(2 * p - h).toFixed(2),
      s2: +(p - h + l).toFixed(2),
      s3: +(l - 2 * (h - p)).toFixed(2)
    };
  }
  return {
    previous_session_date: previous?.date || null,
    sma7: sma(7), sma20: sma(20), sma50: sma(50),
    rsi14: rsi14(closes),
    candles_used: candles.length,
    last_daily_candle: previous,
    ...pivots
  };
}
function newsItems(payload) {
  const x = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const rows = Array.isArray(x?.events) ? x.events
    : Array.isArray(x?.items) ? x.items
    : Array.isArray(x?.articles) ? x.articles
    : Array.isArray(x?.news) ? x.news : [];
  return rows.slice().sort((a, b) => String(b.published_at || b.timestamp || "").localeCompare(String(a.published_at || a.timestamp || ""))).slice(0, 3);
}
function planFactorText(plan) {
  const factors = plan?.factors || {};
  const weights = plan?.weights || {};
  const names = {
    trend: "Trend", vwap: "VWAP", momentum: "Momentum",
    structure: "Price structure", ma_crossover: "SMA crossover"
  };
  const order = ["trend", "vwap", "momentum", "structure", "ma_crossover"];
  const parts = [];
  for (const key of order) {
    const score = num(factors[key]);
    const weight = num(weights[key]);
    if (score === null || weight === null || weight <= 0) continue;
    parts.push(names[key] + " " + signedText(score, 0) + " ×" + Math.round(weight * 100) + "% (" + signedText(score * weight, 1) + " pts)");
  }
  return parts.length ? parts.join(" · ") : "Factor breakdown unavailable";
}
function planBasis(plan) {
  const bits = [];
  if (plan?.reason) bits.push(plan.reason);
  if (plan?.instructions && ["BUY", "SELL"].includes(plan.decision) && !plan.expired) bits.push(plan.instructions);
  const htf = Array.isArray(plan?.higher_timeframes) ? plan.higher_timeframes.map(x => x.text).filter(Boolean) : [];
  if (htf.length) bits.push("Higher timeframes: " + htf.join("; "));
  const ma = plan?.ma_crossover || {};
  const tfMa = ma.timeframe || {};
  const dayMa = ma.daily_confirmation || {};
  if (tfMa.available) bits.push("SMA alignment (" + (tfMa.timeframe || plan.timeframe) + "): " + (tfMa.alignment || "N/A") +
    "; 7/20 cross " + (tfMa.cross_7_20 || "N/A") + "; 7/50 cross " + (tfMa.cross_7_50 || "N/A"));
  if (ma.filter_applied) bits.push("Daily SMA7/20 confirmation: " + (ma.filter_passed ? "passed" : "not passed") +
    (dayMa.alignment ? " (" + dayMa.alignment + ")" : ""));
  const conf = plan?.confluence;
  if (conf?.reasons?.length) bits.push("Confluence: " + conf.reasons.join("; "));
  if (conf?.notes?.length) bits.push(conf.notes.slice(0, 2).join("; "));
  return bits.join(" | ") || "No additional rationale returned by the official plan engine.";
}
function planReportBlock(plan) {
  const horizon = String(plan?.label || plan?.horizon || "Plan");
  const tf = plan?.timeframe || "N/A";
  const decisionRaw = String(plan?.decision || "NO_TRADE").toUpperCase();
  const expired = !!plan?.expired;
  const liveSide = plan?.available && !expired && ["BUY", "SELL"].includes(decisionRaw);
  const option = liveSide && plan?.option && num(plan.option.ltp) !== null ? plan.option : null;
  const recommendation = !liveSide ? "NO TRADE" : decisionRaw === "BUY" ? "BUY CALL" : "BUY PUT";
  const entry = option ? money(option.entry_low) + " – " + money(option.entry_high) : "N/A — verified option-premium levels unavailable";
  const t1 = option ? money(option.target_1) : "N/A";
  const t2 = option ? money(option.target_2) : "N/A";
  const sl = option ? money(option.stop_loss) : "N/A";
  const contract = option ? [option.symbol || option.strike, option.option_type].filter(Boolean).join(" ") : "No verified contract";
  const score = num(plan?.score);
  const gate = num(plan?.gate);
  const confidence = plan?.confidence;
  const track = plan?.track_record || {};
  const hist = confidence?.available
    ? numberText(confidence.pct, 1) + "% estimated T1-before-stop rate after fill; n=" + (confidence.n ?? "N/A") +
      "; 95% Wilson interval " + numberText(confidence.ci_low, 1) + "–" + numberText(confidence.ci_high, 1) + "%; " +
      ((confidence.from && confidence.to) ? confidence.from + " to " + confidence.to : "period N/A")
    : (confidence?.reason || "Historical hit-rate sample not available yet");
  const edge = plan?.edge ? (plan.edge.grade || "N/A") + " — " + (plan.edge.label || plan.edge.why || "") : "N/A";
  const tfMa = plan?.ma_crossover?.timeframe || {};
  const maLine = tfMa.available
    ? "Timeframe SMA7/20/50: " + [tfMa.sma7, tfMa.sma20, tfMa.sma50].map(x => x === null || x === undefined ? "N/A" : numberText(x)).join(" / ") +
      " (" + (tfMa.alignment || "N/A") + ")"
    : "Timeframe SMA7/20/50: unavailable";
  const confidenceLine = confidence?.available
    ? "Backtest: " + hist + "; expectancy after costs " + (confidence.expectancy_net_r === null || confidence.expectancy_net_r === undefined ? "N/A" : signedText(confidence.expectancy_net_r, 2) + "R") +
      "; filled trades " + (track.filled ?? confidence.n ?? "N/A")
    : "Backtest: " + hist + (track.filled !== undefined ? "; filled trades " + track.filled : "");
  return [
    "<b>" + escapeHtml(horizon) + " · " + escapeHtml(tf) + "</b>",
    "Recommendation: <b>" + escapeHtml(recommendation) + "</b>" + (expired ? " (previous entry window expired)" : ""),
    "Entry: " + escapeHtml(entry) + (option ? " · Contract: " + escapeHtml(contract) + " · Premium LTP: " + money(option.ltp) : ""),
    "Target 1: " + escapeHtml(t1) + " · Target 2: " + escapeHtml(t2) + " · Target 3: N/A (official engine provides T1/T2 only)",
    "Stop loss: " + escapeHtml(sl),
    "Underlying reference (not option premium): " + (liveSide ? money(plan.entry_low) + " – " + money(plan.entry_high) : "N/A"),
    "Score: " + (score === null ? "N/A" : signedText(score, 1) + "/100") + (gate === null ? "" : " · Trade gate ±" + numberText(gate, 0)),
    "Factor scores × weight: " + escapeHtml(planFactorText(plan)),
    escapeHtml(maLine),
    escapeHtml(confidenceLine),
    "Edge grade: " + escapeHtml(edge),
    "Basis: " + escapeHtml(planBasis(plan).slice(0, 460)),
    option?.basis ? "<i>Option premium levels are delta/gamma estimates; theta and implied-volatility changes are not included.</i>" : ""
  ].filter(Boolean).join("\n");
}
async function buildSymbolReport(env, symbol, label) {
  const s = String(symbol || "").toUpperCase();
  const [quoteResult, planResult, historyResult, newsResult] = await Promise.allSettled([
    getQuote(env, s),
    getOfficialPlans(env, s),
    getDailyHistory(env, s),
    getNews(env, s, 40)
  ]);
  const quote = quoteResult.status === "fulfilled" ? quoteResult.value : null;
  const planData = planResult.status === "fulfilled" ? planResult.value : null;
  const plans = Array.isArray(planData?.plans) ? planData.plans : [];
  const history = historyResult.status === "fulfilled" ? historyResult.value : null;
  const metrics = dailyMetrics(history);
  const news = newsResult.status === "fulfilled" ? newsItems(newsResult.value) : [];
  const qAsOf = quote?.as_of || null;
  const now = new Date().toLocaleString("en-IN", { timeZone: IST, dateStyle: "medium", timeStyle: "short" });
  const newsLines = news.length ? news.map((item, i) => {
    const title = String(item.headline || item.event || item.title || "Untitled").slice(0, 145);
    const source = String(item.source || "Source N/A").slice(0, 45);
    const published = String(item.published_at || item.timestamp || "time N/A").slice(0, 35);
    const sentiment = String(item.sentiment || "unclassified").slice(0, 18);
    return (i + 1) + ". " + escapeHtml(title) + " [" + escapeHtml(sentiment) + "]\n   " + escapeHtml(source) + " · " + escapeHtml(published);
  }).join("\n") : (newsResult.status === "rejected" ? "News unavailable: " + escapeHtml(newsResult.reason?.message || "source error") : "No news events returned by the source.");
  const planBlocks = plans.length ? plans.map(planReportBlock).join("\n\n") : (
    planResult.status === "rejected" ? "Official trade plans unavailable: " + escapeHtml(planResult.reason?.message || "source error") : "No official plans returned by Upstox."
  );
  const marketData = {
    symbol: s,
    ltp: quote?.ltp,
    previous_close: quote?.previous_close,
    quote_as_of: qAsOf,
    source_freshness: freshness(qAsOf),
    daily_metrics: metrics,
    plans: plans.map(p => ({
      horizon: p.horizon, timeframe: p.timeframe, decision: p.decision, expired: !!p.expired,
      score: p.score, gate: p.gate, factors: p.factors, weights: p.weights,
      option: p.option || null, reason: p.reason, higher_timeframes: p.higher_timeframes,
      confidence: p.confidence, track_record: p.track_record, edge: p.edge
    })),
    news: news.map(n => ({ headline: n.headline || n.event || n.title, source: n.source, published_at: n.published_at || n.timestamp, sentiment: n.sentiment }))
  };
  let aiSummary = "AI summary unavailable: no summary returned.";
  try {
    aiSummary = await geminiSummary(env,
      "Write a concise 3-5 sentence Indian index market brief for " + s + " for a human options buyer. Use only the JSON facts below. " +
      "Distinguish N/A from negative signals. Do not invent values, events, price levels, option premiums, news, or certainty. " +
      "State whether the official plans say BUY CALL, BUY PUT or NO TRADE. Treat historical hit rate as sample evidence, not a guarantee. " +
      "Do not turn expired plans into live calls. If source freshness is stale or unknown, say so. Keep under 550 characters.\n" +
      JSON.stringify(marketData).slice(0, 9000));
  } catch (e) {
    aiSummary = "AI summary unavailable: " + e.message;
  }
  const level = (name, value) => name + ": " + (value === null || value === undefined ? "N/A" : money(value));
  const dailyLine = [
    "Previous completed daily candle: " + (metrics.previous_session_date || "N/A"),
    "Resistance 1: " + (metrics.r1 === null ? "N/A" : money(metrics.r1)),
    "Resistance 2: " + (metrics.r2 === null ? "N/A" : money(metrics.r2)),
    "Resistance 3: " + (metrics.r3 === null ? "N/A" : money(metrics.r3)),
    "Support 1: " + (metrics.s1 === null ? "N/A" : money(metrics.s1)),
    "Support 2: " + (metrics.s2 === null ? "N/A" : money(metrics.s2)),
    "Support 3: " + (metrics.s3 === null ? "N/A" : money(metrics.s3)),
    "Daily SMA 7: " + (metrics.sma7 === null ? "N/A" : money(metrics.sma7)),
    "Daily SMA 20: " + (metrics.sma20 === null ? "N/A" : money(metrics.sma20)),
    "Daily SMA 50: " + (metrics.sma50 === null ? "N/A" : money(metrics.sma50)),
    "RSI (14), daily candles: " + (metrics.rsi14 === null ? "N/A" : numberText(metrics.rsi14, 1)),
    "Level basis: classic floor pivots from previous completed daily OHLC; daily SMAs use completed Upstox daily closes."
  ].join("\n");
  const quoteBlock = quote
    ? "LTP: " + money(quote.ltp) + "\nPrevious close: " + money(quote.previous_close) +
      "\nChange: " + (quote.change === null ? "N/A" : signedText(quote.change, 2) + " (" + signedText(quote.change_pct, 2) + "%)") +
      "\nQuote timestamp: " + (qAsOf || "N/A") + " · freshness: " + freshness(qAsOf).freshness
    : "LTP: N/A · Previous close: N/A · Quote unavailable: " + escapeHtml(quoteResult.reason?.message || "source error");
  const message =
    "📊 <b>MIDS " + escapeHtml(label) + " · " + escapeHtml(s) + "</b>\n" +
    escapeHtml(now) + " IST · Source: CA Trader / Upstox\n\n" +
    "<b>1–2. MARKET PRICE</b>\n" + quoteBlock + "\n\n" +
    "<b>3–8. SUPPORT & RESISTANCE</b>\n" + escapeHtml(dailyLine) + "\n\n" +
    "<b>9–14. TRADE PLANS (OPTIONS BUYING ONLY)</b>\n" + planBlocks + "\n\n" +
    "<b>19. NEWS</b>\n" + newsLines + "\n\n" +
    "<b>20. BASIS OF RECOMMENDATION</b>\n" +
    "Official CA Trader plan engine: Upstox candles, higher-timeframe confirmation, trend/VWAP/momentum/structure/SMA crossover scores, and its measured backtest/forward record. " +
    "Factor percentages are the engine's configured weights; confidence and backtest rate are historical sample statistics, not a promise.\n\n" +
    "<b>21. AI SUMMARY</b>\n" + escapeHtml(String(aiSummary).slice(0, 650)) + "\n\n" +
    "<i>All price levels are underlying or option-premium values exactly as labelled. N/A means the source did not provide the value. Historical performance is not a guarantee. Manual execution only; this bot never places orders.</i>";
  return message.slice(0, 3900);
}
async function sendIndexReport(env, label) {
  if (!env.MIDS_KV) throw new Error("Bind a Cloudflare KV namespace named MIDS_KV to enable scheduled Telegram reports.");
  const chatId = await env.MIDS_KV.get("telegram_chat_id");
  if (!chatId) throw new Error("No Telegram chat registered. Send /start to your bot first.");
  // Do not send scheduled reports on weekends or exchange holidays. Pre-market weekdays
  // remain eligible even though the regular session is not open yet.
  const session = await getMarketSession(env, "NSE_EQ");
  if (!session || typeof session.is_holiday !== "boolean") throw new Error("Exchange calendar did not return a verified holiday flag; scheduled report suppressed.");
  if (session.is_holiday || String(session.reason || "").toLowerCase() === "weekend") return;
  for (const symbol of SYMBOLS) {
    const message = await buildSymbolReport(env, symbol, label);
    await telegram(env, chatId, message);
  }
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
      "/quote NIFTY — formatted index quote\n/options NIFTY — option-chain summary\n/setup NIFTY — full formatted trade plan report\n/analysis BANKNIFTY — full 21-field market report\n/news BANKNIFTY — latest market news\n/setups BANKNIFTY — readable recorded setup history\n/backtest BANKNIFTY — concise historical statistics\n/status — service status\n\n" +
      "Scheduled reports: 7:30 AM and 8:30 AM IST on NSE trading weekdays only; weekends and exchange holidays are suppressed.\nOptions buying analysis only. Manual execution only; this bot never places orders.");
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
  if (c === "/analysis" || c === "/setup") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const label = c === "/setup" ? "ON-DEMAND SETUP" : "ON-DEMAND FULL REPORT";
      await telegram(env, chatId, await buildSymbolReport(env, s, label));
    } catch (e) { await telegram(env, chatId, "⚠️ MIDS report unavailable: " + escapeHtml(e.message)); }
    return;
  }
  if (c === "/setups") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const d = await getRecommendationHistory(env, s, 8);
      const items = Array.isArray(d?.items) ? d.items : Array.isArray(d?.data?.items) ? d.data.items : [];
      const rows = items.slice(0, 8).map((x, i) => {
        const dt = [x.date, x.time].filter(Boolean).join(" ");
        return (i + 1) + ". " + (x.recommendation || x.decision || "N/A") + " · " + (x.timeframe || "TF N/A") +
          (dt ? " · " + dt : "") + "\n   Entry " + (x.entry ?? x.entry_low ?? "N/A") +
          " · SL " + (x.stop_loss ?? "N/A") + " · Target " + (x.target ?? x.target_1 ?? "N/A") +
          " · Status " + (x.status || x.outcome || "N/A");
      });
      const stats = d?.stats || {};
      const summary = Object.keys(stats).length ? "\n\nHorizon stats: " + Object.entries(stats).map(([k,v]) =>
        k + " issued " + (v.issued ?? "N/A") + ", closed " + (v.closed ?? "N/A") + ", target-hit " + (v.target_hit_pct ?? "N/A") + "%").join(" · ") : "";
      await telegram(env, chatId, "🗂️ <b>" + s + " RECORDED SETUPS</b>\n" +
        (rows.join("\n") || "No recorded setups returned.") + summary +
        "\n\n<i>These are historical records, not necessarily active trade instructions. Verify date, status and freshness.</i>");
    } catch(e) { await telegram(env, chatId, "⚠️ Setup history unavailable: " + escapeHtml(e.message)); }
    return;
  }
  if (c === "/backtest") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const d = await getBacktest(env, s, 100);
      const x = d?.data && typeof d.data === "object" ? d.data : d;
      const pick = (...keys) => { for (const k of keys) if (x?.[k] !== undefined && x[k] !== null) return x[k]; return null; };
      const lines = [
        "Sample / trades: " + (pick("total_trades","trades_count","count","sample_size","signals") ?? "N/A"),
        "Win rate: " + (pick("win_rate_pct","win_rate","accuracy_pct","accuracy") ?? "N/A") + "%",
        "Profit factor: " + (pick("profit_factor") ?? "N/A"),
        "Net expectancy: " + (pick("expectancy_r_net","expectancy_net_r","expectancy_r") ?? "N/A"),
        "Period: " + (pick("from","start_date") ?? "N/A") + " to " + (pick("to","end_date") ?? "N/A"),
        "Drawdown: " + (pick("max_drawdown_pct","max_drawdown") ?? "N/A")
      ];
      const known = lines.some(line => !line.endsWith("N/A"));
      await telegram(env, chatId, "🧪 <b>" + s + " HISTORICAL BACKTEST</b>\n" +
        (known ? lines.join("\n") : "Backtest response received, but the provider did not return the recognised summary fields. No raw JSON is shown.") +
        "\n\n<i>Historical replay is not a forecast. Confirm sample size, dates, costs, slippage and whether results are out-of-sample.</i>");
    } catch(e) { await telegram(env, chatId, "⚠️ Backtest unavailable: " + escapeHtml(e.message)); }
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
