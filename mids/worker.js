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
const MIDS_VERSION = "2026-12-08-daily-recommendation-report-1";
const DIAGNOSTIC_TTL = 60 * 60 * 24 * 14;

async function recordDiagnostic(env, fields = {}) {
  const entry = { ts: new Date().toISOString(), service: "MIDS", version: MIDS_VERSION, ...fields };
  console.log("MIDS_DIAGNOSTIC " + JSON.stringify(entry));
  try {
    if (env?.MIDS_KV) {
      const sortable = entry.ts.replace(/[^0-9]/g, "").padEnd(17, "0");
      const suffix = (typeof crypto !== "undefined" && crypto.randomUUID)
        ? crypto.randomUUID().slice(0, 8) : String(Math.floor(Math.random() * 1e8));
      await env.MIDS_KV.put("diag:" + sortable + ":" + suffix, JSON.stringify(entry), { expirationTtl: DIAGNOSTIC_TTL });
    }
  } catch (error) {
    console.log("MIDS_DIAGNOSTIC_STORE_ERROR " + String(error?.message || error));
  }
  return entry;
}

async function measured(env, name, task, context = {}) {
  const started = Date.now();
  try {
    const value = await task();
    await recordDiagnostic(env, { type: "stage", stage: name, ok: true, duration_ms: Date.now() - started, ...context });
    return { status: "fulfilled", value, duration_ms: Date.now() - started };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await recordDiagnostic(env, { type: "stage", stage: name, ok: false, duration_ms: Date.now() - started, error: reason.slice(0, 500), ...context });
    return { status: "rejected", reason: new Error(reason), duration_ms: Date.now() - started };
  }
}

function humanizeField(value) {
  const raw = String(value ?? "").replace(/_/g, " ").replace(/\s+/g, " ").trim();
  if (!raw) return "Unavailable";
  const special = {
    "us ret": "US market return", "sma": "SMA", "rsi": "RSI", "vwap": "VWAP",
    "oi": "Open interest", "pcr": "Put-call ratio", "iv": "Implied volatility",
    "adx": "ADX", "macd": "MACD", "ma crossover": "MA crossover"
  };
  const key = raw.toLowerCase();
  if (special[key]) return special[key];
  return raw.replace(/\b\w/g, ch => ch.toUpperCase())
    .replace(/\bUs\b/g, "US").replace(/\bSma\b/g, "SMA").replace(/\bRsi\b/g, "RSI")
    .replace(/\bVwap\b/g, "VWAP").replace(/\bOi\b/g, "OI").replace(/\bPcr\b/g, "PCR")
    .replace(/\bIv\b/g, "IV").replace(/\bAdx\b/g, "ADX").replace(/\bMacd\b/g, "MACD");
}

function dateTimeIST(value) {
  if (!value) return "N/A";
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return String(value);
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: IST, dateStyle: "medium", timeStyle: "medium"
  }).format(new Date(time)) + " IST";
}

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
async function caRequest(env, path, init = {}, timeoutMs = 12000) {
  if (!env.CA_MCP_TOKEN) throw new Error("CA_MCP_TOKEN is not configured");
  const headers = new Headers(init.headers || {});
  headers.set("X-API-Key", env.CA_MCP_TOKEN);
  headers.set("Accept", "application/json");
  if (init.body) headers.set("Content-Type", "application/json");
  const response = await fetch("https://catrader.site" + path, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) });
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
function freshnessLabel(asOf) { const f=freshness(asOf); if(f.freshness==="RECENT_SOURCE_TIMESTAMP") return "Recent timestamp · "+f.age_seconds+"s old (not tick verification)"; if(f.freshness==="AGING") return "Aging timestamp · "+f.age_seconds+"s old"; if(f.freshness==="STALE_OR_CLOSED_SESSION") return "Stale / closed-session timestamp · "+f.age_seconds+"s old"; return "Timestamp unavailable"; }
function money(v) { const n = num(v); return n === null ? "N/A" : "₹" + n.toLocaleString("en-IN", { maximumFractionDigits: 2 }); }
function quoteText(q) {
  return "📊 <b>" + q.symbol + " — " + money(q.ltp) + "</b>\n" +
    "Open: " + money(q.open) + " | High: " + money(q.high) + " | Low: " + money(q.low) + "\n" +
    "Prev close: " + money(q.previous_close) + "\n" +
    "Change: " + (q.change === null ? "N/A" : (q.change > 0 ? "+" : "") + money(q.change)) +
    " (" + (q.change_pct === null ? "N/A" : (q.change_pct > 0 ? "+" : "") + q.change_pct + "%") + ")\n" +
    "Number of units traded: " + (q.volume === null ? "Not available" : Number(q.volume).toLocaleString("en-IN")) + "\n" +
    "Source: " + q.source + (q.as_of ? "\nAs of: " + q.as_of : "") +
    "\nTimestamp check: " + freshness(q.as_of).freshness +
    "\n<i>Timestamp age is not proof of a live exchange tick. Verify market session before acting.</i>";
}
async function createFallbackSummaryImage(env, symbol, data) {
  const forecast = data?.pre_market?.forecast?.prediction || {};
  const gaps = data?.pre_market?.gap_statistics?.gap_refill || {};
  const up = gaps.up_gaps || {}, down = gaps.down_gaps || {};
  const plans = Array.isArray(data?.plans) ? data.plans : [];
  let labels = [], values = [], title = symbol + " market snapshot", axisTitle = "Model values";
  if (num(forecast.p_up) !== null || num(forecast.p_gap_up) !== null) {
    title = symbol + " next-session outlook";
    axisTitle = "Probability / historical percentage";
    const candidates = [
      ["Higher close probability", forecast.p_up],
      ["Gap-up probability", forecast.p_gap_up],
      ["Up-gap refill history", up.fill_pct],
      ["Down-gap refill history", down.fill_pct]
    ];
    for (const [label, value] of candidates) if (num(value) !== null) {
      labels.push(label); values.push(num(value));
    }
  } else {
    title = symbol + " official trade-plan snapshot";
    axisTitle = "Signal score";
    for (const plan of plans) {
      const score = num(plan.score);
      if (score === null) continue;
      labels.push(humanizeField(plan.horizon || plan.label || "Plan"));
      values.push(score);
    }
  }
  if (!values.length) {
    const metrics = data?.daily_metrics || {};
    for (const [label, value] of [["Daily RSI (14)", metrics.rsi14], ["SMA 7", metrics.sma7], ["SMA 20", metrics.sma20]]) {
      if (num(value) !== null) { labels.push(label); values.push(num(value)); }
    }
  }
  if (!values.length) throw new Error("No verified numeric data is available to plot");
  const chart = {
    type: "bar",
    data: { labels, datasets: [{ label: axisTitle, data: values, borderWidth: 1, borderRadius: 8 }] },
    options: {
      indexAxis: "y", responsive: false, maintainAspectRatio: false,
      plugins: {
        title: { display: true, text: title, color: "#f8fafc", font: { size: 25, weight: "bold" }, padding: { top: 20, bottom: 18 } },
        legend: { display: false }
      },
      scales: {
        x: { ticks: { color: "#cbd5e1" }, grid: { color: "rgba(148,163,184,0.18)" }, title: { display: true, text: axisTitle, color: "#cbd5e1" } },
        y: { ticks: { color: "#f8fafc", font: { size: 15 } }, grid: { display: false } }
      }
    }
  };
  const response = await fetch("https://quickchart.io/chart", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      version: "4", format: "png", width: 1200, height: 675,
      devicePixelRatio: 2, backgroundColor: "#111827", chart
    }),
    signal: AbortSignal.timeout(25000)
  });
  if (!response.ok) throw new Error("Image renderer returned HTTP " + response.status);
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("image/png")) {
    throw new Error("Image renderer did not return a PNG (" + contentType + ")");
  }
  const bytes = await response.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > 8 * 1024 * 1024) throw new Error("Summary image is empty or exceeds 8 MB");
  await recordDiagnostic(env, { type: "image", stage: "render", ok: true, bytes: bytes.byteLength, labels: labels.length });
  return bytes;
}


async function createSummaryImage(env, symbol, data) {
  if (!env.GEMINI_API_KEY) {
    await recordDiagnostic(env,{type:"image",stage:"gemini_generation",ok:false,reason:"GEMINI_API_KEY not configured; deterministic fallback used"});
    return createFallbackSummaryImage(env,symbol,data);
  }
  const model=String(env.GEMINI_IMAGE_MODEL||"gemini-3-pro-image").trim();
  const evidence={
    symbol,generated_at:data?.generated_at,session:data?.session,mode:data?.mode,
    quote:data?.quote,daily_metrics:data?.daily_metrics,
    pre_market:data?.pre_market?.forecast?.prediction,
    technical_pack:data?.technical_pack,
    crossover_studies:data?.multi_timeframe_crossovers,
    option_chain:data?.live_option_chain,
    official_plans:data?.official_plans,news:(data?.news||[]).slice(0,4),
    strategist_summary:data?.strategist_summary
  };
  const prompt="Create a premium institutional-quality Indian equity index market decision infographic, landscape 16:9, 1K resolution, dark navy background, restrained teal/green/red accents, clean editorial grid, crisp readable typography, professional financial terminal design. Title: "+symbol+" Market Intelligence Brief. Use ONLY the facts in the supplied JSON. Do not invent or extrapolate any number. Do not add unsupported market facts. Show: (1) market verdict and session state, (2) six timeframe trend/crossover table for 3m, 5m, 10m, 15m, 30m and 1H, (3) key price and daily levels, (4) momentum/volatility, (5) derivatives only if supplied, (6) bullish/base/bearish scenarios and no-trade condition, (7) best official trade plan or NO TRADE, (8) data quality. Clearly label historical crossover results as backtest evidence, not forecasts. If a field is missing, write 'Not supplied' or omit it; never write N/A repeatedly. Prioritise concise legible labels over decorative graphics. Avoid charts that imply a future price path. Include source/time freshness. JSON evidence: "+JSON.stringify(evidence).slice(0,18000);
  const url="https://generativelanguage.googleapis.com/v1beta/models/"+encodeURIComponent(model)+":generateContent";
  const response=await fetch(url,{method:"POST",headers:{"content-type":"application/json","x-goog-api-key":env.GEMINI_API_KEY},
    body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{responseModalities:["TEXT","IMAGE"],imageConfig:{aspectRatio:"16:9",imageSize:"1K"}}}),
    signal:AbortSignal.timeout(60000)});
  const payload=await response.json();
  if(!response.ok)throw new Error("Gemini image model "+model+" returned HTTP "+response.status+": "+JSON.stringify(payload).slice(0,450));
  const parts=payload?.candidates?.[0]?.content?.parts||[];
  const imagePart=parts.find(p=>p.inlineData?.data||p.inline_data?.data);
  const encoded=imagePart?.inlineData?.data||imagePart?.inline_data?.data;
  if(!encoded)throw new Error("Gemini image model returned no image part");
  const binary=atob(encoded);
  const bytes=Uint8Array.from(binary,ch=>ch.charCodeAt(0));
  if(bytes.length<1000||bytes.length>8*1024*1024)throw new Error("Gemini image output has invalid size: "+bytes.length);
  const mime=imagePart.inlineData?.mimeType||imagePart.inline_data?.mime_type||"image/png";
  if(!mime.startsWith("image/"))throw new Error("Gemini returned a non-image payload");
  await recordDiagnostic(env,{type:"image",stage:"gemini_generation",ok:true,model,bytes:bytes.length,mime});
  return bytes.buffer;
}

function crossoverConsensus(report) {
  const votes={Bullish:0,Bearish:0,Mixed:0,Unavailable:0},by_timeframe={};
  for(const tf of ["3m","5m","10m","15m","30m","1H"]){
    const study=report?.studies?.[tf],pairs=study?.pairs||[];
    const a=pairs[0]?.alignment,b=pairs[1]?.alignment;
    const bias=study?.candles>=50&&a&&b&&a===b?a:"Mixed";
    by_timeframe[tf]=bias;
    votes[bias==="Bullish"?"Bullish":bias==="Bearish"?"Bearish":bias==="Mixed"?"Mixed":"Unavailable"]++;
  }
  return {votes,by_timeframe};
}
function formatCrossoverStudies(report) {
  if(!report)return "Historical crossover study unavailable.";
  const rows=[];
  for(const tf of ["3m","5m","10m","15m","30m","1H"]){
    const study=report.studies?.[tf];
    if(!study||study.candles<55){rows.push("<b>"+tf+"</b>: Insufficient history ("+(study?.candles||0)+" completed candles).");continue;}
    const parts=(study.pairs||[]).map(p=>{
      const latest=p.latest_cross? p.latest_cross.direction+" at "+dateTimeIST(p.latest_cross.timestamp)+" · entry "+money(p.latest_cross.entry):"No crossover in retained history";
      const horizons=p.outcomes_by_horizon||{};
      const hist=[3,5,10,15,30,60].map(h=>{const x=horizons[h];return x?h+" bars "+x.positive_pct+"% positive (n="+x.sample+"), median "+signedText(x.median_return_pct,2)+"% / MFE "+numberText(x.median_mfe_points)+" / MAE "+numberText(x.median_mae_points):h+" bars insufficient";}).join("; ");
      return p.pair+" "+p.alignment+" · latest "+latest+" · "+hist;
    });
    rows.push("<b>"+tf+"</b> · "+study.candles+" candles · "+parts.join("\n"));
  }
  return rows.join("\n\n");
}

function splitTelegramChunks(text, limit = 3500) {
  const blocks = String(text).replace(/\r\n/g, "\n").split(/\n{2,}/).filter(Boolean);
  const chunks = [];
  let current = "";
  for (const block of blocks) {
    const parts = [];
    for (const line of block.split("\n")) {
      if (line.length <= limit) { parts.push(line); continue; }
      let segment = "";
      for (const token of line.split(/(\s+)/)) {
        if (!token) continue;
        if (segment.length + token.length > limit && segment) {
          parts.push(segment);
          segment = token.trimStart();
        } else segment += token;
      }
      if (segment) parts.push(segment);
    }
    for (const part of parts) {
      if (part.length > limit) throw new Error("A Telegram token or URL exceeds the safe message length.");
      const candidate = current ? current + "\n\n" + part : part;
      if (candidate.length > limit && current) { chunks.push(current); current = part; }
      else current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function telegram(env, chatId, text) {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("Telegram bot token is not configured");
  const chunks = splitTelegramChunks(text);
  const results = [];
  for (let index = 0; index < chunks.length; index++) {
    const r = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: chunks[index], parse_mode: "HTML", disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000)
    });
    const d = await r.json();
    if (!r.ok || !d.ok) {
      await recordDiagnostic(env, { type: "telegram", stage: "sendMessage", ok: false, chunk: index + 1, total_chunks: chunks.length, error: d.description || "Telegram send failed" });
      throw new Error(d.description || "Telegram send failed");
    }
    results.push(d);
  }
  await recordDiagnostic(env, { type: "telegram", stage: "sendMessage", ok: true, chunks: chunks.length, characters: String(text).length });
  return results[results.length - 1];
}

async function telegramPhoto(env, chatId, pngBytes, caption = "MIDS market snapshot") {
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("Telegram bot token is not configured");
  if (!pngBytes) throw new Error("Summary-image renderer returned no PNG bytes");
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", String(caption).slice(0, 900));
  form.append("parse_mode", "HTML");
  const imageView = new Uint8Array(pngBytes);
  const isJpeg = imageView[0] === 0xff && imageView[1] === 0xd8;
  const mime = isJpeg ? "image/jpeg" : "image/png";
  form.append("photo", new Blob([pngBytes], { type: mime }), isJpeg ? "mids-summary.jpg" : "mids-summary.png");
  const r = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendPhoto", {
    method: "POST", body: form, signal: AbortSignal.timeout(25000)
  });
  const d = await r.json();
  if (!r.ok || !d.ok) {
    await recordDiagnostic(env, { type: "telegram", stage: "sendPhoto", ok: false, error: d.description || "Telegram photo delivery failed" });
    throw new Error(d.description || "Telegram photo delivery failed");
  }
  await recordDiagnostic(env, { type: "telegram", stage: "sendPhoto", ok: true });
  return d;
}

function buildTelegramExecutiveBrief(report) {
  const d=report?.marketData||{},symbol=d.symbol||report?.symbol||"INDEX",q=d.quote||{},m=d.daily_metrics||{};
  const lines=["📊 <b>MIDS "+escapeHtml(symbol)+" — Simple market update</b>",
    escapeHtml(dateTimeIST(d.generated_at))+" · "+escapeHtml(d.mode||"session state unavailable")];
  const ltp=num(q.ltp),prev=num(q.previous_close),chg=ltp!==null&&prev!==null?ltp-prev:num(q.change);
  const pct=ltp!==null&&prev?chg/prev*100:num(q.change_pct);
  lines.push("<b>Price:</b> "+money(ltp)+" · "+(chg===null?"Change unavailable":signedText(chg,2)+" ("+signedText(pct,2)+"%)")+" · "+(q.as_of?dateTimeIST(q.as_of):"quote timestamp unavailable"));
  if(d.mode==="pre-open auction"&&ltp!==null&&prev!==null&&prev>0){
    const gap=(ltp/prev-1)*100;
    lines.push("<b>Pre-open gap indication:</b> "+(gap>0?"GAP UP":gap<0?"GAP DOWN":"FLAT")+" "+signedText(gap,2)+"% ("+signedText(chg,2)+" pts) · indicative auction price, not a confirmed opening print");
  } else if(d.mode==="live"&&ltp!==null&&prev!==null){
    const gap=(ltp/prev-1)*100;
    lines.push("<b>Opening gap:</b> observed "+(gap>0?"GAP UP":gap<0?"GAP DOWN":"FLAT")+" "+signedText(gap,2)+"% vs previous close · use live VWAP and opening range from here; ignore stale pre-market gap forecast");
  }
  const consensus=crossoverConsensus(d.multi_timeframe_crossovers);
  const tfs=["3m","5m","10m","15m","30m","1H"];
  const matrix=tfs.map(tf=>{
    const st=d.multi_timeframe_crossovers?.studies?.[tf],p=st?.pairs||[];
    const bias=p[0]?.alignment===p[1]?.alignment?p[0]?.alignment:"Mixed";
    const ev=p[0]?.latest_cross;
    const outcome=p[0]?.outcomes_by_horizon?.[tf==="3m"?3:tf==="5m"?5:tf==="10m"?10:tf==="15m"?15:tf==="30m"?30:60];
    return tf+" "+(st?.candles>=50?bias:"Insufficient")+(ev?" · "+ev.direction+" "+dateTimeIST(ev.timestamp):"")+(outcome?" · "+outcome.positive_pct+"% positive n="+outcome.sample:"");
  }).join("\n");
  lines.push("<b>Trend across different time periods</b>\n"+matrix);
  const plans=Array.isArray(d.official_plans)?d.official_plans:[];
  lines.push("<b>Possible trades — only after confirmation</b>");
  if(!plans.length)lines.push("Official plan engine returned no actionable plan. No trade until confirmed.");
  for(const p of plans.slice(0,3)){
    const cx=crossoverPlanContext(p,d.multi_timeframe_crossovers);
    const decision=String(p.decision||"NO_TRADE").toUpperCase();
    const side=decision==="BUY"?"BUY CALL":decision==="SELL"?"BUY PUT":"NO TRADE";
    const blocked=cx.status==="conflict";
    const opt=p.option||{};
    lines.push("<b>"+escapeHtml(humanizeField(p.horizon||p.label||"Plan"))+" ("+escapeHtml(p.timeframe||"TF")+"):</b> "+(blocked?"WAIT — crossover conflict":side)+" · "+escapeHtml(cx.summary));
    if(!blocked&&["BUY","SELL"].includes(decision)&&p.available!==false&&!p.expired){
      lines.push("Underlying entry "+money(p.entry_low)+"–"+money(p.entry_high)+" · SL "+money(p.stop_loss)+" · T1 "+money(p.target_1)+" · T2 "+money(p.target_2));
      lines.push(opt.symbol?"Option "+escapeHtml(opt.symbol)+" · LTP "+money(opt.ltp)+" · premium entry "+money(opt.entry_low)+"–"+money(opt.entry_high)+" · SL "+money(opt.stop_loss)+" · T1 "+money(opt.target_1)+" · T2 "+money(opt.target_2):"No verified option premium levels; no executable options entry.");
    } else if(blocked) lines.push("Do not use the official entry/targets while the crossover conflict persists; wait for the execution timeframe and 1H to realign.");
  }
  lines.push("<b>Key levels:</b> R1 "+money(m.r1)+" · R2 "+money(m.r2)+" · S1 "+money(m.s1)+" · S2 "+money(m.s2)+" · Daily RSI "+numberText(m.rsi14,1));
  const chain=d.live_option_chain;
  if(chain)lines.push("<b>Derivatives:</b> "+["expiry","pcr","max_pain","atm_strike"].filter(k=>chain[k]!==undefined&&chain[k]!==null).map(k=>humanizeField(k)+" "+chain[k]).join(" · "));
  else lines.push("<b>Derivatives:</b> Live option-chain metrics unavailable for this report; no PCR/OI inference.");
  const globals=d.global_market_context?.items||[];
  if(globals.length)lines.push("<b>Global context:</b> "+globals.slice(0,4).map(x=>x.name+" "+numberText(x.price)+" ("+signedText(x.change_pct,2)+"%)").join(" · "));
  const news=Array.isArray(d.news)?d.news.slice(0,2):[];
  if(news.length)lines.push("<b>News:</b> "+news.map(x=>escapeHtml(x.headline||x.title||x.event||"Market event")).join(" · "));
  const ai=String(d.strategist_summary||"").trim();
  if(ai)lines.push("<b>Strategist:</b> "+escapeHtml(ai.slice(0,620)));
  lines.push("<i>Crossovers are used as a confirmation/veto, not as permission to invent fills. Entry, stop and targets remain the verified official engine levels; a conflicting crossover means WAIT. Historical results are not guarantees. Options buying only; manual execution only.</i>");
  let out=lines.join("\n\n");
  if(out.length>3900){
    while(out.length>3900&&lines.length>8){const idx=lines.findIndex(x=>x.startsWith("<b>Global context:")||x.startsWith("<b>News:"));if(idx>=0)lines.splice(idx,1);else break;out=lines.join("\n\n");}
  }
  if(out.length>3900)out=out.slice(0,3850)+"\n\n<i>Remaining detail is in the attached summary infographic.</i>";
  return out;
}
async function telegramSingle(env,chatId,message) {
  if(message.length>4096)throw new Error("Unified MIDS report exceeds Telegram's 4096-character single-message limit.");
  const r=await fetch("https://api.telegram.org/bot"+env.TELEGRAM_BOT_TOKEN+"/sendMessage",{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({chat_id:chatId,text:message,parse_mode:"HTML",disable_web_page_preview:true}),
    signal:AbortSignal.timeout(20000)
  });
  const d=await r.json();
  await recordDiagnostic(env,{type:"telegram",stage:"unified_report",ok:!!(r.ok&&d.ok),characters:message.length,chunks:1,error:d.description||null});
  if(!r.ok||!d.ok)throw new Error(d.description||"Unified Telegram report delivery failed");
  return d;
}
async function sendReport(env, chatId, report, caption = "MIDS market snapshot") {
  report.telegram_message = buildTelegramExecutiveBrief(report);
  await telegramSingle(env, chatId, report.telegram_message);
  try {
    await telegramPhoto(env, chatId, report.imageBytes, caption);
    report.image_sent = true;
  } catch (error) {
    report.image_sent = false;
    await recordDiagnostic(env, { type: "image", stage: "delivery", ok: false, error: String(error?.message || error).slice(0, 400) });
  }
  return report;
}

async function geminiSummary(env, prompt, maxOutputTokens = 320) {
  if (!env.GEMINI_API_KEY) return "AI summary unavailable: GEMINI_API_KEY is not configured.";
  const configuredModel = String(env.GEMINI_MODEL || "").trim();
  const model = (!configuredModel || configuredModel === "gemini-2.5-flash") ? "gemini-3.5-flash-lite" : configuredModel;
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + encodeURIComponent(env.GEMINI_API_KEY);
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.15, maxOutputTokens } }),
    signal: AbortSignal.timeout(25000) });
  const d = await r.json();
  if (!r.ok) throw new Error("Gemini HTTP " + r.status + ": " + JSON.stringify(d).slice(0, 250));
  return d.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("\n") || "No AI summary returned.";
}

async function geminiAgentDesk(env, marketData) {
  if (!env.GEMINI_API_KEY) return "Gemini analyst agents unavailable: API key is not configured.";
  const evidence = JSON.stringify(marketData).slice(0, 8500);
  const roles = [
    ["Trend and price-action analyst", "Assess trend, SMA alignment, VWAP and support/resistance. State what is aligned, conflicting or unavailable."],
    ["Momentum and volatility analyst", "Assess RSI, momentum, volatility and regime. Do not infer volatility indicators that are absent."],
    ["Derivatives analyst", "Assess option-chain, PCR, open-interest and premium information only where explicitly present. Otherwise state unavailable."],
    ["Macro and event analyst", "Assess global markets, currency, yields, commodities and news only where present. Distinguish delayed feeds from live data."]
  ];
  const results = await Promise.all(roles.map(async ([name, task]) => {
    try {
      const text = await geminiSummary(env,
        "You are the " + name + ". " + task +
        " Use only the JSON evidence. Do not invent prices, catalysts, option Greeks, levels or statistics. " +
        "Return two concise sentences: one finding and one limitation or confirmation. Do not issue a trade instruction.\n" + evidence,
        130);
      return "<b>" + escapeHtml(name) + "</b>\n" + escapeHtml(text.slice(0, 380));
    } catch (error) {
      await recordDiagnostic(env, { type: "gemini_agent", agent: name, ok: false, error: String(error?.message || error).slice(0, 300) });
      return "<b>" + escapeHtml(name) + "</b>\nUnavailable: " + escapeHtml(String(error?.message || error).slice(0, 180));
    }
  }));
  return results.join("\n\n");
}

async function getRecommendationHistory(env, symbol, limit = 8) {
  const s = SYMBOLS.includes(String(symbol || "").toUpperCase()) ? String(symbol).toUpperCase() : "NIFTY";
  const n = Math.max(1, Math.min(20, Number(limit) || 8));
  return caRequest(env, "/api/recommendations/history?symbol=" + encodeURIComponent(s) + "&limit=" + n);
}

function isTodayRecommendation(x, day = todayIST()) {
  const raw = x?.timestamp || x?.created_at || x?.issued_at || x?.date || x?.datetime;
  if (!raw) return false;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? istParts(t).day === day : String(raw).slice(0,10) === day;
}
function formatDailyRecommendations(symbol, raw, day) {
  const rows = Array.isArray(raw?.items) ? raw.items : Array.isArray(raw?.data?.items) ? raw.data.items : Array.isArray(raw?.recommendations) ? raw.recommendations : [];
  const items = rows.filter(x => isTodayRecommendation(x, day));
  if (!items.length) return "<b>"+symbol+"</b>\nNo dated recommendations returned for today.";
  const out = ["<b>"+symbol+"</b> · "+items.length+" recommendation(s)"];
  let total = 0, priced = 0;
  for (const [i,x] of items.entries()) {
    const o = x.option || x.contract || {};
    const entry = num(o.entry_price,o.entry_low,o.entry,x.entry_price,x.entry_low,x.entry);
    const stop = num(o.stop_loss,x.stop_loss);
    const exit = num(o.exit_price,x.exit_price,x.exit);
    const target = n => num(o["target_"+n],x["target_"+n],x["t"+n]);
    const status = String(x.status || x.outcome || "Not confirmed").toLowerCase();
    const hit = n => {
      const keys = ["t"+n+"_hit","target_"+n+"_hit","t"+n+"_achieved","target_"+n+"_achieved"];
      for (const k of keys) if (typeof x[k] === "boolean") return x[k] ? "HIT" : "NOT HIT";
      return status.includes("t"+n+"_hit") || status.includes("target "+n+" hit") ? "HIT" : "Not confirmed";
    };
    const sl = x.sl_hit === true || x.stop_loss_hit === true || status.includes("stop loss") || status === "sl_hit" ? "YES" :
      x.sl_hit === false || x.stop_loss_hit === false ? "NO" : "Not confirmed";
    const pct = num(x.capital_return_pct,x.pnl_pct,x.return_pct,x.profit_pct,o.capital_return_pct,o.pnl_pct,o.return_pct) ??
      (o.symbol && entry !== null && exit !== null && entry > 0 ? (exit/entry-1)*100 : null);
    const pnl = pct === null ? null : 20000*pct/100;
    if (pnl !== null) { total += pnl; priced++; }
    out.push((i+1)+". "+escapeHtml(String(x.recommendation||x.decision||x.side||"Recommendation"))+" · "+escapeHtml(String(x.timeframe||x.horizon||"TF N/A"))+
      (o.symbol ? " · "+escapeHtml(String(o.symbol)) : "")+
      "\nEntry "+money(entry)+" · SL "+money(stop)+" · Exit "+money(exit)+
      "\nT1 "+hit(1)+" · T2 "+hit(2)+" · T3 "+hit(3)+" · SL hit "+sl+
      "\nTargets "+[1,2,3].map(n=>"T"+n+" "+money(target(n))).join(" | ")+
      "\nStatus "+escapeHtml(String(x.status||x.outcome||"Not confirmed"))+
      "\n₹20,000 result: "+(pnl===null?"Not verifiable from recorded option premium outcome":(pnl>=0?"+":"")+money(pnl)+" ("+(pct>=0?"+":"")+pct.toFixed(2)+"%)"));
  }
  out.push("\n<b>₹20,000 summary:</b> "+(priced ? (total>=0?"+":"")+money(total)+" across "+priced+" recommendation(s) with recorded option returns" : "Unavailable — no realised option return recorded."));
  out.push("<i>Only provider-recorded outcomes are counted. ₹20,000 is a theoretical allocation per recommendation; lot-size rounding, fees, taxes, slippage and overlapping positions are excluded.</i>");
  return out.join("\n");
}
async function sendDailyRecommendationSummary(env, scheduled = false) {
  const chatId = await env.MIDS_KV?.get("telegram_chat_id");
  if (!chatId || !env.TELEGRAM_BOT_TOKEN) throw new Error("Telegram chat or bot token is not configured");
  const day = todayIST(), key = "daily_recommendations:sent:"+day;
  if (scheduled && await env.MIDS_KV?.get(key) === "done") return;
  const results = await Promise.all(SYMBOLS.map(async symbol => {
    try { return {symbol,data:await getRecommendationHistory(env,symbol,50)}; }
    catch (e) { return {symbol,error:String(e?.message||e)}; }
  }));
  const body = results.map(x => x.error ? "<b>"+x.symbol+"</b>\nHistory unavailable: "+escapeHtml(x.error) : formatDailyRecommendations(x.symbol,x.data,day));
  await telegram(env,chatId,"📘 <b>MIDS DAILY MODEL RECOMMENDATIONS & OUTCOMES</b>\nDate: "+day+" IST\n\n"+body.join("\n\n")+"\n\n<i>Read-only audit. Missing outcomes are not treated as wins or losses.</i>");
  if (scheduled) await env.MIDS_KV?.put(key,"done",{expirationTtl:864000});
  await recordDiagnostic(env,{type:"daily_recommendation_summary",ok:true,scheduled,day});
}

async function getBacktest(env, symbol, count = 100) {
  const s = SYMBOLS.includes(String(symbol || "").toUpperCase()) ? String(symbol).toUpperCase() : "NIFTY";
  const n = Math.max(10, Math.min(100, Number(count) || 100));
  return caRequest(env, "/api/backtest/100-trades?symbol=" + encodeURIComponent(s) + "&timeframe=5m&count=" + n);
}

async function caAction(env, action, symbol, params = {}, timeoutMs = 12000) {
  const raw = await caRequest(env, "/api/mcp/query", {
    method: "POST",
    body: JSON.stringify({
      query: action === "setup" ? "Get official Upstox-backed scalp, intraday and swing trade plans for " + symbol
        : action === "analysis_pack" ? "Get the Upstox technical analysis pack for " + symbol
        : action === "pre_market" ? "Get the walk-forward next-session forecast, actual Upstox gap-fill statistics and first-hour historical behaviour for " + symbol
        : action === "global_prices" ? "Get delayed global market context"
        : "Get the official exchange session and holiday status",
      action, symbol, params
    })
  }, timeoutMs);
  if (!raw || raw.success === false) {
    throw new Error(raw?.summary || raw?.data?.error || "CA Trader " + action + " request failed");
  }
  if (raw.data === undefined || raw.data === null) {
    throw new Error("CA Trader " + action + " response did not contain data");
  }
  return raw.data;
}
async function getOfficialPlans(env, symbol) {
  return caAction(env, "setup", symbol, {}, 45000);
}
async function getMarketSession(env, segment = "NSE_EQ") {
  return caAction(env, "market_session", "NIFTY", { segment });
}
async function getTechnicalPack(env, symbol, timeframe = "1D") {
  return caAction(env, "analysis_pack", symbol, { timeframe }, 45000);
}
async function getDailyHistory(env, symbol) {
  const s = String(symbol || "").toUpperCase().replace(/[^A-Z0-9_-]/g, "");
  if (!SYMBOLS.includes(s)) throw new Error("Unsupported index symbol: " + s);
  return caRequest(env, "/api/mcp/historical/" + encodeURIComponent(s) + "?timeframe=1D&days=120");
}

async function getHistoricalCandles(env, symbol, timeframe, days) {
  const s = String(symbol || "").toUpperCase();
  if (!SYMBOLS.includes(s)) throw new Error("Unsupported index symbol: " + s);
  const params = new URLSearchParams({ timeframe, days: String(days) });
  const data = await caRequest(env, "/api/mcp/historical/" + encodeURIComponent(s) + "?" + params.toString(), {}, 45000);
  const candles = Array.isArray(data?.candles) ? data.candles : [];
  if (!candles.length) throw new Error("No historical " + timeframe + " candles returned");
  return candles.map(c => ({
    timestamp: c.timestamp || (c.date ? c.date + "T09:15:00+05:30" : null),
    open: num(c.open), high: num(c.high), low: num(c.low), close: num(c.close), volume: num(c.volume) || 0
  })).filter(c => c.timestamp && [c.open,c.high,c.low,c.close].every(v => v !== null))
    .sort((a,b) => Date.parse(a.timestamp)-Date.parse(b.timestamp));
}

function istParts(timestamp) {
  const d = new Date(timestamp);
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: IST, year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hourCycle:"h23" }).formatToParts(d);
  const o = Object.fromEntries(parts.map(p => [p.type,p.value]));
  return { day:o.year+"-"+o.month+"-"+o.day, minute:Number(o.hour)*60+Number(o.minute) };
}

function aggregateMinuteCandles(candles, interval) {
  const grouped = new Map();
  for (const c of candles) {
    const p = istParts(c.timestamp);
    if (p.minute < 555 || p.minute >= 930) continue;
    const bucket = Math.floor((p.minute - 555) / interval);
    // Exclude the partial final bucket: 10m and 30m do not divide the 375-minute NSE session.
    if (555 + (bucket + 1) * interval > 930) continue;
    const key = p.day + ":" + bucket;
    const row = grouped.get(key);
    if (!row) grouped.set(key, { timestamp:c.timestamp, open:c.open, high:c.high, low:c.low, close:c.close, volume:c.volume || 0, _day:p.day, _bucket:bucket });
    else { row.high=Math.max(row.high,c.high); row.low=Math.min(row.low,c.low); row.close=c.close; row.volume+=c.volume||0; }
  }
  return [...grouped.values()].sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp))
    .filter(c => {
      const p=istParts(c.timestamp);
      const endMinute=555+(c._bucket+1)*interval;
      return p.day < todayIST() || endMinute <= new Date().toLocaleString("en-GB",{timeZone:IST,hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).split(":").map(Number).reduce((h,m)=>h*60+m,0);
    }).map(({_day,_bucket,...c})=>c);
}

function smaSeries(values, period) {
  const out=Array(values.length).fill(null); let sum=0;
  for(let i=0;i<values.length;i++){sum+=values[i];if(i>=period)sum-=values[i-period];if(i>=period-1)out[i]=sum/period;}
  return out;
}
function emaSeries(values, period) {
  const out=[]; const k=2/(period+1); let v=values[0] ?? 0;
  for(let i=0;i<values.length;i++){v=i===0?values[i]:values[i]*k+v*(1-k);out.push(v);}
  return out;
}
function crossoverAt(fast, slow, i) {
  if(i<1||fast[i-1]===null||slow[i-1]===null||fast[i]===null||slow[i]===null)return null;
  if(fast[i-1]<=slow[i-1]&&fast[i]>slow[i])return "Bullish";
  if(fast[i-1]>=slow[i-1]&&fast[i]<slow[i])return "Bearish";
  return null;
}
function crossoverStudy(candles, timeframe) {
  const rows=candles||[], closes=rows.map(c=>c.close), highs=rows.map(c=>c.high), lows=rows.map(c=>c.low);
  const series={
    "SMA 7":smaSeries(closes,7),"SMA 20":smaSeries(closes,20),"SMA 50":smaSeries(closes,50),
    "EMA 9":emaSeries(closes,9),"EMA 21":emaSeries(closes,21),"EMA 50":emaSeries(closes,50),"EMA 200":emaSeries(closes,200)
  };
  const pairs=[["SMA 7/20","SMA 7","SMA 20"],["SMA 7/50","SMA 7","SMA 50"],["EMA 9/21","EMA 9","EMA 21"],["EMA 9/50","EMA 9","EMA 50"],["EMA 9/200","EMA 9","EMA 200"]];
  const latest=rows.length-1, results=[];
  for(const [name,a,b] of pairs){
    const fast=series[a],slow=series[b],events=[];
    for(let i=1;i<rows.length;i++){
      const direction=crossoverAt(fast,slow,i); if(!direction)continue;
      const future=rows.slice(i+1,Math.min(rows.length,i+61));
      const entry=rows[i+1]?.open ?? null, sign=direction==="Bullish"?1:-1;
      const outcomes={};
      for(const horizon of [3,5,10,15,30,60]){
        if(future.length<horizon){outcomes[horizon]={available:false};continue;}
        const slice=future.slice(0,horizon);
        const terminal=slice[horizon-1].close;
        const mfe=Math.max(...slice.map(c=>sign>0?c.high-entry:entry-c.low));
        const mae=Math.max(...slice.map(c=>sign>0?entry-c.low:c.high-entry));
        outcomes[horizon]={return_pct:+((terminal-entry)/entry*100*sign).toFixed(3),mfe_points:+mfe.toFixed(2),mae_points:+mae.toFixed(2)};
      }
      events.push({timestamp:rows[i].timestamp,direction,entry:entry===null?null:+entry.toFixed(2),entry_timestamp:rows[i+1]?.timestamp||null,outcomes});
    }
    const latestCross=[...events].reverse()[0]||null;
    const outcomesByHorizon={};
    for(const horizon of [3,5,10,15,30,60]){
      const valid=events.filter(e=>e.outcomes[horizon]?.return_pct!==undefined);
      const sorted=key=>valid.map(e=>e.outcomes[horizon][key]).sort((a,b)=>a-b);
      outcomesByHorizon[horizon]=valid.length?{
        sample:valid.length,
        positive_pct:+(valid.filter(e=>e.outcomes[horizon].return_pct>0).length/valid.length*100).toFixed(1),
        median_return_pct:+sorted("return_pct")[Math.floor(valid.length/2)].toFixed(3),
        median_mfe_points:+sorted("mfe_points")[Math.floor(valid.length/2)].toFixed(2),
        median_mae_points:+sorted("mae_points")[Math.floor(valid.length/2)].toFixed(2)
      }:null;
    }
    const currentFast=fast[latest],currentSlow=slow[latest];
    results.push({
      pair:name,fast:currentFast===null?null:+currentFast.toFixed(2),slow:currentSlow===null?null:+currentSlow.toFixed(2),
      alignment:currentFast===null||currentSlow===null?"Insufficient history":currentFast>currentSlow?"Bullish":"Bearish",
      latest_cross:latestCross?{timestamp:latestCross.timestamp,direction:latestCross.direction,entry:latestCross.entry}:null,
      events:events.length,outcomes_by_horizon:outcomesByHorizon,recent_events:events.slice(-5)
    });
  }
  const current={};
  for(const key of Object.keys(series)){const v=series[key][latest];current[key]=v===null||v===undefined?null:+v.toFixed(2);}
  return {timeframe,candles:rows.length,last_candle:rows[latest]?.timestamp||null,latest_close:rows[latest]?.close??null,current_averages:current,pairs:results};
}

function intradayStructure(candles, timeframe) {
  const rows = Array.isArray(candles) ? candles : [];
  const usable = rows.slice(-100);
  const highs = [], lows = [];
  for (let i = 2; i < usable.length - 2; i++) {
    const h = usable[i].high, l = usable[i].low;
    if (h > usable[i-1].high && h > usable[i-2].high && h >= usable[i+1].high && h >= usable[i+2].high) highs.push({ price:h, timestamp:usable[i].timestamp });
    if (l < usable[i-1].low && l < usable[i-2].low && l <= usable[i+1].low && l <= usable[i+2].low) lows.push({ price:l, timestamp:usable[i].timestamp });
  }
  const last = usable[usable.length-1] || null;
  const priorClose = usable.length > 1 ? usable[usable.length-2].close : null;
  const recent = usable.slice(-16);
  const prior = usable.slice(-32,-16);
  const avgRange = xs => xs.length ? xs.reduce((a,c)=>a+(c.high-c.low),0)/xs.length : null;
  const recentRange = avgRange(recent), priorRange = avgRange(prior);
  const compression = recentRange !== null && priorRange !== null && priorRange > 0 ? +(recentRange/priorRange).toFixed(2) : null;
  const latestHighs = highs.slice(-4), latestLows = lows.slice(-4);
  const slope = points => points.length >= 2 ? (points[points.length-1].price-points[0].price)/(points.length-1) : null;
  const highSlope = slope(latestHighs), lowSlope = slope(latestLows);
  const converging = highSlope !== null && lowSlope !== null && highSlope < 0 && lowSlope > 0;
  return {
    timeframe, candles:usable.length, last_candle:last?.timestamp||null, last_close:last?.close??null,
    swing_resistances:highs.slice(-6).map(x=>+x.price.toFixed(2)),
    swing_supports:lows.slice(-6).map(x=>+x.price.toFixed(2)),
    nearest_resistance:last?highs.filter(x=>x.price>(priorClose??last.close)).sort((a,b)=>a.price-b.price)[0]?.price??null:null,
    nearest_support:last?lows.filter(x=>x.price<(priorClose??last.close)).sort((a,b)=>b.price-a.price)[0]?.price??null:null,
    range_compression_ratio:compression, contracting_range:compression!==null&&compression<0.8,
    converging_swing_trendlines:converging,
    pattern_bias:converging&&compression!==null&&compression<0.9?"POSSIBLE_CONVERGING_TRIANGLE":compression!==null&&compression<0.8?"VOLATILITY_COMPRESSION":"NO_CLEAR_COMPRESSION"
  };
}

function assessMarketDecision(quote, crossoverReport, daily) {
  const spot=num(quote?.ltp);
  const st=crossoverReport?.structure||{};
  const m15=st["15m"]||{}, h1=st["1H"]||{};
  const studies=crossoverReport?.studies||{};
  const tfs=["3m","5m","10m","15m","30m","1H"];
  const votes=tfs.map(tf=>{
    const pairs=studies[tf]?.pairs||[];
    const core=pairs.filter(p=>["SMA 7/20","SMA 7/50"].includes(p.pair));
    if(core.length<2||core.some(p=>!["Bullish","Bearish"].includes(p.alignment)))return "Mixed";
    return core.every(p=>p.alignment==="Bullish")?"Bullish":core.every(p=>p.alignment==="Bearish")?"Bearish":"Mixed";
  });
  const bullish=votes.filter(x=>x==="Bullish").length, bearish=votes.filter(x=>x==="Bearish").length;
  const r=num(m15.nearest_resistance), s=num(m15.nearest_support);
  const close=num(m15.last_close);
  const aboveResistance=spot!==null&&r!==null&&spot>r&&close!==null&&close>r;
  const belowSupport=spot!==null&&s!==null&&spot<s&&close!==null&&close<s;
  const oneHourPairs=(studies["1H"]?.pairs||[]).filter(p=>["SMA 7/20","SMA 7/50"].includes(p.pair));
  const oneHourBull=oneHourPairs.length===2&&oneHourPairs.every(p=>p.alignment==="Bullish");
  const oneHourBear=oneHourPairs.length===2&&oneHourPairs.every(p=>p.alignment==="Bearish");
  let state="NO TRADE", reason="No confirmed breakout or breakdown; wait for price and completed-candle confirmation.";
  if(aboveResistance&&bullish>=4&&oneHourBull){state="BREAKOUT CONFIRMED — RETEST REQUIRED";reason="15m price and close are above the latest confirmed swing resistance, with at least four bullish timeframe votes including 1H. Wait for a successful retest; this is not an entry yet.";}
  else if(belowSupport&&bearish>=4&&oneHourBear){state="BREAKDOWN CONFIRMED — RETEST REQUIRED";reason="15m price and close are below the latest confirmed swing support, with at least four bearish timeframe votes including 1H. Wait for a failed reclaim; this is not an entry yet.";}
  else if(r!==null&&spot!==null&&r>spot&&r-spot<=Math.max(10,spot*0.001)){state="WAIT FOR BREAKOUT";reason="Spot is approaching the nearest confirmed 15m swing resistance. A completed 15m close above it and multi-timeframe alignment are still required.";}
  else if(s!==null&&spot!==null&&s<spot&&spot-s<=Math.max(10,spot*0.001)){state="WAIT FOR BREAKDOWN";reason="Spot is approaching the nearest confirmed 15m swing support. A completed 15m close below it and multi-timeframe alignment are still required.";}
  const invalidationBull=r!==null?"Breakout thesis invalid if price closes back below "+money(r)+" after the retest.":"Bullish invalidation level unavailable: insufficient confirmed 15m swing data.";
  const invalidationBear=s!==null?"Breakdown thesis invalid if price reclaims "+money(s)+" after the retest.":"Bearish invalidation level unavailable: insufficient confirmed 15m swing data.";
  return {state,reason,bullish_timeframe_votes:bullish,bearish_timeframe_votes:bearish,mixed_timeframe_votes:6-bullish-bearish,
    timeframe_votes:Object.fromEntries(tfs.map((tf,i)=>[tf,votes[i]])),
    bullish_trigger:r,bearish_trigger:s,bullish_invalidation:s,bearish_invalidation:r,
    structure_pattern:m15.pattern_bias||"INSUFFICIENT_DATA",range_compression_ratio:m15.range_compression_ratio??null,
    daily_pivot_support:daily?.s1??null,daily_pivot_resistance:daily?.r1??null,
    note:"Underlying index levels only. Options execution additionally requires a verified liquid contract, fresh premium, defined stop and acceptable risk/reward."
  };
}

async function buildMultiTimeframeCrossoverReport(env,symbol) {
  const tasks=[
    ["1m_base",()=>getHistoricalCandles(env,symbol,"1m",15)],
    ["5m",()=>getHistoricalCandles(env,symbol,"5m",45)],
    ["15m",()=>getHistoricalCandles(env,symbol,"15m",90)],
    ["1H",()=>getHistoricalCandles(env,symbol,"60m",120)]
  ];
  const results=await Promise.all(tasks.map(async ([name,fn])=>{try{return {name,ok:true,data:await fn()};}catch(e){return {name,ok:false,error:String(e?.message||e)};}}));
  const base=results.find(x=>x.name==="1m_base");
  const map={
    "3m":base?.ok?aggregateMinuteCandles(base.data,3):[],
    "10m":base?.ok?aggregateMinuteCandles(base.data,10):[],
    "30m":base?.ok?aggregateMinuteCandles(base.data,30):[],
    "5m":results.find(x=>x.name==="5m")?.data||[],
    "15m":results.find(x=>x.name==="15m")?.data||[],
    "1H":results.find(x=>x.name==="1H")?.data||[]
  };
  const studies={};
  for(const tf of ["3m","5m","10m","15m","30m","1H"])studies[tf]=crossoverStudy(map[tf],tf);
  const structure = {
    "15m": intradayStructure(map["15m"], "15m"),
    "1H": intradayStructure(map["1H"], "1H")
  };
  return {generated_at:new Date().toISOString(),symbol,source:"Upstox historical OHLCV; 3m/10m/30m aggregated from 1m candles",source_status:results.map(x=>({timeframe:x.name,ok:x.ok,candles:x.data?.length||0,error:x.error||null})),studies,structure};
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
  return rows.slice().sort((a, b) => String(b.published_at || b.timestamp || "").localeCompare(String(a.published_at || a.timestamp || ""))).slice(0, 6);
}

async function getPreMarketData(env, symbol) {
  return caAction(env, "pre_market", symbol, {}, 60000);
}
function pctText(v, digits = 1) {
  const n = num(v);
  return n === null ? "N/A" : n.toFixed(digits) + "%";
}
function formatPreMarketOutlook(data, symbol) {
  const forecast = data?.forecast || {};
  const p = forecast.prediction || {};
  const validation = forecast.validation || {};
  const gaps = data?.gap_statistics?.gap_refill || {};
  const up = gaps.up_gaps || {};
  const down = gaps.down_gaps || {};
  const morning = data?.gap_statistics?.morning_0915_1100 || {};
  const closeModel = p.close_analogue || {};
  const pUp = num(p.p_up), pGapUp = num(p.p_gap_up);
  const bias = pUp === null ? "Unavailable" : pUp >= 57 ? "Bullish" : pUp <= 43 ? "Bearish" : "Neutral / range";
  const gapBias = pGapUp === null ? "Unavailable" : pGapUp >= 57 ? "Gap-up lean" : pGapUp <= 43 ? "Gap-down lean" : "Flat / unclear";
  const gapSampleSide = pGapUp === null ? null : pGapUp >= 57 ? up : pGapUp <= 43 ? down : null;
  const gapMedian = num(gapSampleSide?.median_gap_pct);
  const refClose = num(p.close);
  const typicalGapSigned = gapMedian === null ? null : (pGapUp >= 57 ? gapMedian : -gapMedian);
  const estimatedOpen = refClose !== null && typicalGapSigned !== null ? refClose * (1 + typicalGapSigned / 100) : null;
  const overallRecommendation = pUp === null ? "Unavailable — model probability missing"
    : pUp >= 57 ? "Bullish day lean — prefer confirmed CALL setups; avoid chasing a gap"
    : pUp <= 43 ? "Bearish day lean — prefer confirmed PUT setups; avoid chasing a gap"
    : "Neutral day lean — wait for opening-range and VWAP confirmation";
  const upFill = num(up.fill_pct), downFill = num(down.fill_pct);
  const weightedFill = pGapUp !== null && upFill !== null && downFill !== null
    ? (pGapUp * upFill + (100 - pGapUp) * downFill) / 100 : null;
  const dirVal = validation.direction || {};
  const gapVal = validation.gap || {};
  const range = p.expected_range || {};
  const sourceDate = p.as_of || forecast.for_date || "N/A";
  const openTrade = pUp !== null && pUp >= 57
    ? "BUY CALL candidate — only after the first 15-minute opening-range high breaks and NIFTY holds above VWAP. Prefer a retest that holds; do not chase the opening candle."
    : pUp !== null && pUp <= 43
      ? "BUY PUT candidate — only after the first 15-minute opening-range low breaks and NIFTY remains below VWAP. Prefer a failed retest; do not chase the opening candle."
      : "No strong pre-market directional edge. Between 9:30 and 11:00, take a CALL only on an opening-range high break above VWAP, or a PUT only on an opening-range low break below VWAP. If neither confirms, stand aside.";
  const closeLine = closeModel.available === false
    ? "Expected close analogue: unavailable"
    : num(closeModel.expected_close) === null
      ? "Expected close analogue: unavailable"
      : "Expected close analogue: " + money(closeModel.expected_close) +
        " · 20th–80th percentile: " + money(closeModel.low_20) + "–" + money(closeModel.high_80) +
        " · nearest historical sessions n=" + (closeModel.sample_size ?? "N/A");
  const driverLines = Array.isArray(p.p_up_drivers)
    ? p.p_up_drivers.slice(0, 3).map(x => humanizeField(x.feature || "factor") + " " + signedText(x.effect, 2)).join(" · ")
    : "N/A";
  const gapDriverLines = Array.isArray(p.p_gap_up_drivers)
    ? p.p_gap_up_drivers.slice(0, 3).map(x => String(x.feature || "factor") + " " + signedText(x.effect, 2)).join(" · ")
    : "N/A";
  const globals = Array.isArray(data?.global_prices?.items) ? data.global_prices.items : [];
  const names = ["S&P 500", "Nasdaq", "Dow Jones", "Nikkei 225", "Hang Seng", "Brent crude", "USD/INR", "US 10-yr yield"];
  const globalRows = names.map(name => globals.find(x => x.name === name)).filter(Boolean).map(x =>
    x.name + ": " + (num(x.price) === null ? "N/A" : numberText(x.price, 2)) +
    (num(x.pct) === null ? "" : " (" + signedText(x.pct, 2) + "%)")
  );
  const session = data?.market_session || {};
  const lines = [
    "<b>🌅 Pre-market forecast · Next session " + escapeHtml(String(forecast.for_date || "N/A")) + "</b>",
    "Forecast as of: " + escapeHtml(String(forecast.timestamp || "N/A")) + " · completed daily data through " + escapeHtml(String(sourceDate)),
    "Day direction: <b>" + escapeHtml(bias) + "</b> · model probability of higher close: " + pctText(pUp),
    "Overall day recommendation: <b>" + escapeHtml(overallRecommendation) + "</b>",
    "Opening gap: <b>" + escapeHtml(gapBias) + "</b> · model gap-up probability: " + pctText(pGapUp),
    "Leading model drivers · close direction: " + escapeHtml(driverLines) + " · gap direction: " + escapeHtml(gapDriverLines),
    "Historical typical gap on selected side: " + pctText(typicalGapSigned, 2) + " · indicative open anchor: " + money(estimatedOpen) +
      " (historical median gap size; not a live pre-open quote)",
    "Gap refill: " + (weightedFill === null ? "N/A" : pctText(weightedFill)) +
      " weighted historical baseline · UP-gap fill " + pctText(upFill) + " (n=" + (up.sessions ?? "N/A") +
      ") · DOWN-gap fill " + pctText(downFill) + " (n=" + (down.sessions ?? "N/A") + ")",
    "Fill timing evidence: UP gaps by 10:00 " + pctText(up.filled_by_1000_pct) + ", by 11:00 " + pctText(up.filled_by_1100_pct) +
      " · DOWN gaps by 10:00 " + pctText(down.filled_by_1000_pct) + ", by 11:00 " + pctText(down.filled_by_1100_pct),
    closeLine,
    "Indicative session range envelope: " + money(range.low) + "–" + money(range.high) +
      " · historical coverage " + pctText(range.historical_coverage_pct),
    "Walk-forward validation · direction: " + (dirVal.available ? dirVal.accuracy_pct + "% accuracy vs " + dirVal.baseline_pct +
      "% baseline, test n=" + dirVal.test_days : (dirVal.reason || "N/A")),
    "Walk-forward validation · gap direction: " + (gapVal.available ? gapVal.accuracy_pct + "% accuracy vs " + gapVal.baseline_pct +
      "% baseline, test n=" + gapVal.test_days : (gapVal.reason || "N/A")),
    "9:15–11:00 history: " + (morning.sessions ?? "N/A") + " sessions · positive " + pctText(morning.positive_pct) +
      " · negative " + pctText(morning.negative_pct) + " · median move " + signedText(morning.median_return_points, 1) +
      " points (" + pctText(morning.median_return_pct, 2) + ")",
    "<b>First-trade plan (9:15–11:00)</b>",
    escapeHtml(openTrade),
    "Option strike, premium entry, SL and targets: set only after the opening range and live option chain are available. Pre-market quote is not a verified execution price.",
    "<b>Global market context</b> · Yahoo Finance delayed: " + escapeHtml(globalRows.join(" · ") || "No global quotes available"),
    "GIFT Nifty: not supplied by the connected CA Trader global-price feed; not inferred.",
    "Data: Upstox daily + 5m gap/morning history; Upstox daily/hourly + India VIX in the next-session model; S&P 500 return and global context use delayed Yahoo Finance.",
    "Session state: " + escapeHtml(session.reason || session.session || "closed") + ". Trading forecast is for the next verified session."
  ];
  return [
    lines.slice(0, 4).join("\n"),
    lines.slice(4, 9).join("\n"),
    lines.slice(9, 14).join("\n"),
    lines.slice(14, 17).join("\n"),
    lines.slice(17).join("\n")
  ].filter(Boolean).join("\n\n");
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
function crossoverPlanContext(plan, report) {
  const horizon=String(plan?.horizon||plan?.label||"").toLowerCase();
  const tfRaw=String(plan?.timeframe||"").toLowerCase();
  const executionTf=tfRaw.includes("3")?"3m":tfRaw.includes("5")?"5m":tfRaw.includes("10")?"10m":tfRaw.includes("15")?"15m":tfRaw.includes("30")?"30m":tfRaw.includes("60")||tfRaw.includes("1h")?"1H":horizon.includes("scalp")?"3m":horizon.includes("swing")?"1H":"5m";
  const direction=String(plan?.decision||"").toUpperCase()==="BUY"?"Bullish":"Bearish";
  const tfs=["3m","5m","10m","15m","30m","1H"];
  const pairBias=x=>{const p=x?.pairs||[];const a=p[0]?.alignment,b=p[1]?.alignment;return a&&a===b?a:"Mixed";};
  const matrix=Object.fromEntries(tfs.map(tf=>[tf,pairBias(report?.studies?.[tf])]));
  const aligned=tfs.filter(tf=>matrix[tf]===direction).length;
  const localStudy=report?.studies?.[executionTf],hourStudy=report?.studies?.["1H"];
  if(!localStudy||!hourStudy||localStudy.candles<50||hourStudy.candles<50)
    return {status:"unavailable",executionTf,matrix,aligned,summary:"Insufficient completed candles for six-timeframe crossover confirmation; wait for verified alignment"};
  const local=matrix[executionTf],higher=matrix["1H"];
  const match=local===direction&&higher===direction&&aligned>=4;
  const recent=(localStudy.pairs||[]).map(p=>({name:p.pair,cross:p.latest_cross})).filter(p=>p.cross).sort((a,b)=>Date.parse(b.cross.timestamp)-Date.parse(a.cross.timestamp))[0];
  const horizonBars=horizon.includes("scalp")?3:horizon.includes("swing")?30:10;
  const outcomes=localStudy.pairs?.find(p=>p.pair==="SMA 7/20")?.outcomes_by_horizon?.[horizonBars];
  const entryMid=(num(plan?.entry_low)!==null&&num(plan?.entry_high)!==null)?(num(plan.entry_low)+num(plan.entry_high))/2:null;
  const reference=outcomes&&outcomes.sample>=30&&entryMid!==null?{
    sample:outcomes.sample,positive_pct:outcomes.positive_pct,median_mfe_points:outcomes.median_mfe_points,median_mae_points:outcomes.median_mae_points,
    conservative_target:direction==="Bullish"?+(entryMid+Math.max(0,outcomes.median_mfe_points)*0.7).toFixed(2):+(entryMid-Math.max(0,outcomes.median_mfe_points)*0.7).toFixed(2),
    adverse_reference:direction==="Bullish"?+(entryMid-Math.max(0,outcomes.median_mae_points)*1.2).toFixed(2):+(entryMid+Math.max(0,outcomes.median_mae_points)*1.2).toFixed(2)
  }:null;
  const mapText=tfs.map(tf=>tf+" "+matrix[tf]).join(" · ");
  const crossText=recent?" · latest local "+recent.name+" "+recent.cross.direction+" "+dateTimeIST(recent.cross.timestamp):" · no retained recent local crossover";
  const historyText=outcomes?" · "+horizonBars+"-bar SMA 7/20 history "+outcomes.positive_pct+"% positive (n="+outcomes.sample+"), median MFE "+numberText(outcomes.median_mfe_points)+" / MAE "+numberText(outcomes.median_mae_points)+" points":" · historical target sample insufficient";
  return {status:match?"aligned":"conflict",executionTf,matrix,aligned,reference,summary:mapText+" · "+aligned+"/6 align with "+direction+crossText+historyText+(match?" · local and 1H confirm":" · conflict or insufficient breadth: wait; do not chase")};
}

function planReportBlock(plan, preMarketBias = null, crossoverReport = null) {
  const horizon=String(plan?.label||plan?.horizon||"Plan"),tf=plan?.timeframe||"N/A";
  const decisionRaw=String(plan?.decision||"NO_TRADE").toUpperCase(),expired=!!plan?.expired;
  const liveSide=plan?.available&&!expired&&["BUY","SELL"].includes(decisionRaw);
  const crossover=crossoverPlanContext(plan,crossoverReport);
  const blocked=liveSide&&crossover.status!=="aligned";
  const option=liveSide&&!blocked&&plan?.option&&num(plan.option.ltp)!==null?plan.option:null;
  const marketDecision=crossoverReport?.market_decision||null;
  const recommendation=blocked?"WAIT — crossover conflict":liveSide?(decisionRaw==="BUY"?"BUY CALL":"BUY PUT"):
    marketDecision?.state|| (preMarketBias==="UP"?"WAIT FOR OPENING CONFIRMATION":preMarketBias==="DOWN"?"WAIT FOR OPENING CONFIRMATION":preMarketBias?"WAIT FOR OPENING-RANGE CONFIRMATION":"NO TRADE");
  const entry=option?money(option.entry_low)+"–"+money(option.entry_high):"No executable premium entry — confirmation/verified option levels required";
  const confidence=plan?.confidence||{},track=plan?.track_record||{};
  const rate=num(track.t1_hit_rate,confidence.base_pct),sample=track.filled??confidence.n??"not supplied";
  const netExp=num(track.expectancy_r_net,confidence.expectancy_net_r);
  const factors=["trend","vwap","momentum","structure","ma_crossover"].map(k=>num(plan?.factors?.[k])!==null?humanizeField(k)+" "+signedText(plan.factors[k],0):null).filter(Boolean).join(" · ");
  const reference=crossover.reference;
  return [
    "<b>"+escapeHtml(horizon)+" · "+escapeHtml(tf)+"</b>",
    "Recommendation: <b>"+escapeHtml(recommendation)+"</b>"+(expired?" · expired":""),
    "Trend check across 6 time periods: "+escapeHtml(crossover.summary),
    marketDecision?"What the price movement is telling us: "+escapeHtml(marketDecision.reason)+" Bullish trigger "+money(marketDecision.bullish_trigger)+" · bearish trigger "+money(marketDecision.bearish_trigger):"Market structure decision: unavailable; do not infer a breakout from missing candles.",
    reference?"Past price-movement study (not a promise): cautious reference target "+money(reference.conservative_target)+" · adverse reference "+money(reference.adverse_reference)+" · "+reference.positive_pct+"% positive (n="+reference.sample+"). This is a research reference, not a guaranteed target.":"Historical crossover target reference: insufficient sample; retain official levels only after confirmation.",
    blocked?"When to consider entry: do not enter yet. Wait until the shorter chart and 1-hour chart point in the same direction, then wait for the price to come back and hold before considering a trade.": "When to consider entry: first wait for the average-price lines to cross on "+escapeHtml(crossover.executionTf||tf)+" and a pullback/retest holding the 7-period average; do not chase a gap extension.",
    "Underlying entry: "+money(plan?.entry_low)+"–"+money(plan?.entry_high)+" · stop "+money(plan?.stop_loss)+" · official T1 "+money(plan?.target_1)+" · T2 "+money(plan?.target_2),
    "Option: "+(option?escapeHtml(option.symbol||"Contract not named")+" · LTP "+money(option.ltp)+" · entry "+entry+" · SL "+money(option.stop_loss)+" · T1 "+money(option.target_1)+" · T2 "+money(option.target_2):"No verified executable option contract/premium levels"),
    "Model score: "+(num(plan?.score)===null?"not supplied":signedText(plan.score,1)+"/100")+" · gate "+(num(plan?.gate)===null?"not supplied":numberText(plan.gate)),
    "Reasons considered by the model: "+(factors||"Not available"),
    "Past test: target reached before stop in "+(rate===null?"not available":numberText(rate,1)+"%")+" of cases · examples checked "+sample+" · average result after costs "+(netExp===null?"not available":signedText(netExp,2)+" times the risk"),
    "Basis: "+escapeHtml(planBasis(plan).slice(0,220))
  ].join("\n\n");
}

function formatTechnicalPack(pack) {
  if (!pack || pack.available === false) return "Technical indicator pack unavailable from the connected analysis source.";
  const blocks = [];
  if (pack.lean_label) blocks.push("Combined technical lean: <b>" + escapeHtml(String(pack.lean_label)) + "</b>");
  if (pack.summary) blocks.push(escapeHtml(String(pack.summary).slice(0, 450)));
  const indicatorRows = pack.indicators?.rows || pack.indicator_rows || pack.indicators || [];
  if (Array.isArray(indicatorRows) && indicatorRows.length) {
    const rows = indicatorRows.slice(0, 18).map(row => {
      if (typeof row === "string") return escapeHtml(row);
      const label = humanizeField(row.name || row.label || row.indicator || row.key || "Indicator");
      const value = row.reading ?? row.value ?? row.display ?? row.current ?? row.result ?? "N/A";
      const signal = row.signal || row.bias || row.state || row.interpretation || row.status;
      return "<b>" + escapeHtml(label) + ":</b> " + escapeHtml(String(value)) +
        (signal ? " · " + escapeHtml(humanizeField(signal)) : "");
    });
    blocks.push("<b>Indicator readings</b>\n" + rows.join("\n"));
  } else blocks.push("Indicator readings were not present in the recognised response fields.");
  const candlestick = pack.candlestick_patterns || pack.candles?.patterns || pack.patterns?.candlestick || pack.patterns?.candlesticks;
  const chartPatterns = pack.chart_patterns || pack.patterns?.chart || pack.patterns?.charts;
  function patternText(value) {
    if (!value) return "Unavailable";
    const rows = Array.isArray(value) ? value : Array.isArray(value.items) ? value.items : [];
    if (rows.length) return rows.slice(0, 6).map(x => {
      if (typeof x === "string") return escapeHtml(x);
      return escapeHtml(String(x.name || x.pattern || x.label || "Pattern")) +
        (x.bias || x.signal ? " · " + escapeHtml(humanizeField(x.bias || x.signal)) : "") +
        (num(x.hit_rate) !== null ? " · historical hit rate " + numberText(x.hit_rate, 1) + "%" : "");
    }).join("\n");
    if (typeof value === "string") return escapeHtml(value.slice(0, 450));
    return "Pattern data returned, but no recognised items were supplied.";
  }
  blocks.push("<b>Candlestick patterns</b>\n" + patternText(candlestick));
  blocks.push("<b>Chart patterns</b>\n" + patternText(chartPatterns));
  const derivatives = pack.option_chain || pack.options || pack.derivatives || {};
  const derivativeBits = [
    ["Put-call ratio", derivatives.pcr ?? derivatives.pcr_oi],
    ["Max pain", derivatives.max_pain],
    ["Call resistance wall", derivatives.call_wall ?? derivatives.resistance_wall],
    ["Put support wall", derivatives.put_wall ?? derivatives.support_wall],
    ["Implied volatility", derivatives.atm_iv ?? derivatives.iv]
  ].filter(([,v]) => v !== null && v !== undefined).map(([k,v]) => escapeHtml(k) + ": " + escapeHtml(String(v)));
  if (derivativeBits.length) blocks.push("<b>Derivatives context</b>\n" + derivativeBits.join(" · "));
  return blocks.join("\n\n");
}

function nseSessionPhase(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: IST, weekday:"short", hour:"2-digit", minute:"2-digit", hourCycle:"h23" }).formatToParts(date);
  const get = t => parts.find(p=>p.type===t)?.value;
  const mins=Number(get("hour"))*60+Number(get("minute"));
  if(!["Mon","Tue","Wed","Thu","Fri"].includes(get("weekday")))return "closed";
  if(mins>=9*60 && mins<9*60+15)return "pre-open auction";
  if(mins>=9*60+15 && mins<15*60+30)return "regular session";
  return "closed";
}
function isRegularNseSessionTime(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: IST, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(date);
  const get = type => parts.find(p => p.type === type)?.value;
  const weekday = get("weekday");
  const hour = Number(get("hour")), minute = Number(get("minute"));
  const mins = hour * 60 + minute;
  return ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(weekday) && mins >= 9 * 60 + 15 && mins < 15 * 60 + 30;
}

async function buildSymbolReport(env, symbol, label) {
  const s = String(symbol || "").toUpperCase();
  const reportStarted = Date.now();
  const sessionResult = await measured(env, "market_session", () => getMarketSession(env, "NSE_EQ"), { symbol: s });
  const sessionData = sessionResult.status === "fulfilled" ? sessionResult.value : null;
  // Separate pre-open auction from overnight pre-market and regular trading.
  const sessionPhase = nseSessionPhase();
  const liveMode = sessionData?.active === true && sessionPhase === "regular session";
  const preOpenMode = sessionPhase === "pre-open auction";
  const preMarketMode = !liveMode && !preOpenMode;
  const timeframe = liveMode ? "5m" : preOpenMode ? "1m" : "1D";
  const stageTasks = [
    ["quote", () => getQuote(env, s)],
    ["official_trade_plans", () => getOfficialPlans(env, s)],
    ["daily_history", () => getDailyHistory(env, s)],
    ["multi_timeframe_crossovers", () => buildMultiTimeframeCrossoverReport(env, s)],
    ["news", () => getNews(env, s, 40)],
    ["technical_pack_" + timeframe, () => getTechnicalPack(env, s, timeframe)],
    ["pre_market_forecast", () => !liveMode && !preOpenMode ? getPreMarketData(env, s) : Promise.resolve(null)],
    ["global_market_context", () => preMarketMode ? Promise.resolve(null) : caAction(env, "global_prices", s, {}, 25000)],
    ["live_option_chain", () => liveMode || preOpenMode ? getOptionChain(env, s) : Promise.resolve(null)]
  ];
  const stageResults = await Promise.all(stageTasks.map(([name, task]) => measured(env, name, task, { symbol: s })));
  const getStage = name => stageResults[stageTasks.findIndex(x => x[0] === name)];
  const quoteResult = getStage("quote");
  const planResult = getStage("official_trade_plans");
  const historyResult = getStage("daily_history");
  const crossoverResult = getStage("multi_timeframe_crossovers");
  const newsResult = getStage("news");
  const technicalResult = getStage("technical_pack_" + timeframe);
  const preMarketResult = getStage("pre_market_forecast");
  const globalResult = getStage("global_market_context");
  const optionResult = getStage("live_option_chain");
  const quote = quoteResult.value || null;
  const planData = planResult.value || null;
  const plans = Array.isArray(planData?.plans) ? planData.plans : [];
  const history = historyResult.value || null;
  const metrics = dailyMetrics(history);
  const crossoverReport = crossoverResult.value || null;
  const crossoverBlock = formatCrossoverStudies(crossoverReport);
  const news = newsResult.value ? newsItems(newsResult.value) : [];
  const technicalPack = technicalResult.value || null;
  const preMarketData = preMarketResult.value || null;
  const globalData = globalResult.value || null;
  const optionData = optionResult.value || null;
  const pUp = num(preMarketData?.forecast?.prediction?.p_up);
  const preMarketBias = preMarketMode ? (pUp !== null && pUp >= 57 ? "UP" : pUp !== null && pUp <= 43 ? "DOWN" : "NEUTRAL") : null;
  const preMarketBlock = preMarketMode
    ? (preMarketData ? formatPreMarketOutlook(preMarketData, s) :
      "<b>Pre-market forecast</b>\nUnavailable: " + escapeHtml(preMarketResult.reason?.message || "source unavailable") + ". No opening gap or closing level has been guessed.")
    : null;
  const qAsOf = quote?.as_of || null;
  const auctionFresh=freshness(qAsOf);
  const auctionGap=preOpenMode&&quote&&quote.ltp!==null&&quote.previous_close>0&&auctionFresh.freshness==="RECENT_SOURCE_TIMESTAMP"
    ? {points:+(quote.ltp-quote.previous_close).toFixed(2),pct:+((quote.ltp/quote.previous_close-1)*100).toFixed(2),indicative:quote.ltp}:null;
  const openingContextBlock=preOpenMode
    ? "<b>Pre-open auction — gap indication</b>\n"+(auctionGap
      ? (auctionGap.pct>0?"Indicative gap UP":auctionGap.pct<0?"Indicative gap DOWN":"Indicative flat open")+" "+signedText(auctionGap.points,2)+" points ("+signedText(auctionGap.pct,2)+"%) · indicative level "+money(auctionGap.indicative)+". Quote "+dateTimeIST(qAsOf)+".\nThis is not the confirmed 9:15 opening print. Recalculate from the actual open; ignore the overnight gap forecast."
      : "No fresh indicative auction price supplied. Gap is unconfirmed; recheck the actual 9:15 opening print. Do not reuse the overnight forecast as live direction.")
    : liveMode
      ? "<b>Live session opening context</b>\nOpening gap: "+(quote&&quote.open!==null&&quote.previous_close>0?(quote.open>quote.previous_close?"UP":quote.open<quote.previous_close?"DOWN":"FLAT")+" "+signedText(quote.open-quote.previous_close,2)+" points ("+signedText((quote.open/quote.previous_close-1)*100,2)+"%)":"Opening print unavailable")+". Current price "+money(quote?.ltp)+". Use current VWAP and completed opening-range candles; disregard stale pre-market gap forecasts."
      : null;
  const now = new Date().toLocaleString("en-IN", { timeZone: IST, dateStyle: "medium", timeStyle: "short" });
  const newsLines = news.length ? news.map((item, i) => {
    const title = String(item.headline || item.event || item.title || "Untitled").slice(0, 180);
    const summary = String(item.summary || item.description || "").slice(0, 300);
    const source = String(item.source || "Source unavailable").slice(0, 55);
    const published = dateTimeIST(item.published_at || item.timestamp || "");
    const sentiment = humanizeField(item.sentiment || "unclassified");
    return (i + 1) + ". <b>" + escapeHtml(title) + "</b> · " + escapeHtml(sentiment) +
      "\n" + escapeHtml(source) + " · " + escapeHtml(published) +
      (summary ? "\n" + escapeHtml(summary) : "") +
      (item.url ? "\n" + escapeHtml(String(item.url).slice(0, 300)) : "");
  }).join("\n\n") : (newsResult.status === "rejected"
    ? "News unavailable: " + escapeHtml(newsResult.reason?.message || "source error")
    : "No material news events were returned by the source.");
  crossoverReport.market_decision = assessMarketDecision(quote, crossoverReport, metrics);
  const planBlocks = plans.length
    ? plans.map(p => planReportBlock(p, preMarketMode ? preMarketBias : null, crossoverReport)).join("\n\n")
    : (planResult.status === "rejected"
      ? "Official trade plans unavailable: " + escapeHtml(planResult.reason?.message || "source error")
      : "The official engine returned no trade-plan rows. Treat this as no confirmed setup, not as a directional signal.");
  const crossoverSummary = crossoverConsensus(crossoverReport);
  const crossoverDecisionContext = "Six-timeframe SMA 7/20 and SMA 7/50 consensus: " +
    crossoverSummary.votes.Bullish + " bullish, " + crossoverSummary.votes.Bearish + " bearish, " +
    crossoverSummary.votes.Mixed + " mixed, " + crossoverSummary.votes.Unavailable + " unavailable. " +
    "3m " + crossoverSummary.by_timeframe["3m"] + " · 5m " + crossoverSummary.by_timeframe["5m"] +
    " · 10m " + crossoverSummary.by_timeframe["10m"] + " · 15m " + crossoverSummary.by_timeframe["15m"] +
    " · 30m " + crossoverSummary.by_timeframe["30m"] + " · 1H " + crossoverSummary.by_timeframe["1H"] +
    ". Historical MFE/MAE is research evidence; official plan entry, stop and targets are not changed until a separate walk-forward validation proves an improvement.";

  const marketData = {
    symbol: s, generated_at: new Date().toISOString(), session: sessionData,
    mode: liveMode ? "live" : preOpenMode ? "pre-open auction" : "pre-market / closed",
    opening_context: auctionGap, quote, quote_freshness: freshness(qAsOf), daily_metrics: metrics,
    pre_market: preOpenMode ? null : preMarketData, technical_pack: technicalPack, multi_timeframe_crossovers: crossoverReport,
    live_option_chain: optionData, global_market_context: globalData, official_plans: plans, market_decision: assessMarketDecision(quote, crossoverReport, metrics), news
  };
  const [aiSummaryResult, agentDeskResult] = await Promise.all([
    measured(env, "gemini_market_summary", () => geminiSummary(env,
      "You are MIDS chief market strategist for an Indian index options buyer. Write 5-7 concise sentences using only the JSON facts. " +
      "Use the six-timeframe historical crossover study as a required input. Compare fresh crossover direction, alignment and event-study results for the plan horizon; do not infer a crossover when none is reported. Every scalp/intraday/swing plan must consider all six frames and its execution frame. Use qualifying historical MFE/MAE only as a clearly labelled underlying target/adverse reference, never as an option-premium quote. If mode is pre-open auction, ignore overnight gap forecasts and analyse only the fresh indicative auction gap, clearly stating it is not the confirmed 9:15 open. If mode is live, use the observed opening gap, live VWAP and completed opening-range candles; never present pre-market gap probabilities as current live direction. " +
      "Cover trend across timeframes, price action, moving averages/crossovers, momentum, volatility regime, support/resistance, chart/candlestick patterns, " +
      "option-chain/IV/OI where available, macro/news and the official plan/backtest. Then state bullish, base and bearish scenarios with only sourced trigger/invalidation levels, " +
      "what would change the bias, and explicit no-trade conditions. " +
      "Separate facts from interpretation. Identify conflicts and missing data. Never invent GIFT Nifty, FII/DII flow, breadth, option levels or future prices. " +
      "Do not give an executable instruction unless the official plan includes a verified option contract and premium fields.\n" +
      JSON.stringify(marketData).slice(0, 13000), 500), { symbol: s }),
    measured(env, "gemini_analyst_agents", () => geminiAgentDesk(env, marketData), { symbol: s })
  ]);
  const aiSummary = aiSummaryResult.status === "fulfilled" ? aiSummaryResult.value : "AI summary unavailable: " + (aiSummaryResult.reason?.message || "Gemini error");
  const agentDesk = agentDeskResult.status === "fulfilled" ? agentDeskResult.value : "Gemini agent review unavailable: " + (agentDeskResult.reason?.message || "Gemini error");

  const dailyLines = [
    "Previous completed daily candle: " + (metrics.previous_session_date || "N/A"),
    "Prices where the market may struggle to rise: " + money(metrics.r1) + " · " + money(metrics.r2) + " · " + money(metrics.r3),
    "Prices where the market may find support: " + money(metrics.s1) + " · " + money(metrics.s2) + " · " + money(metrics.s3),
    "Daily SMA 7: " + money(metrics.sma7) + " · SMA 20: " + money(metrics.sma20) + " · SMA 50: " + money(metrics.sma50),
    "Daily RSI (14): " + (metrics.rsi14 === null ? "N/A" : numberText(metrics.rsi14, 1)),
    "Basis: classic floor pivots from the previous completed daily OHLC; moving averages and RSI use completed Upstox daily candles."
  ].join("\n");
  const quoteBlock = quote
    ? "Last traded price: " + money(quote.ltp) + "\nPrevious close: " + money(quote.previous_close) +
      "\nChange: " + (quote.change === null ? "N/A" : signedText(quote.change, 2) + " (" + signedText(quote.change_pct, 2) + "%)") +
      "\nQuote timestamp: " + dateTimeIST(qAsOf) + "\nSource freshness: " + freshness(qAsOf).freshness
    : "Quote unavailable: " + escapeHtml(quoteResult.reason?.message || "source error");
  const technicalBlock = formatTechnicalPack(technicalPack);
  let optionBlock = "Live option chain is not requested outside regular NSE trading hours.";
  if (optionData) {
    const rows = Array.isArray(optionData.strikes) ? optionData.strikes : [];
    const spot = num(optionData.spot, optionData.underlying_ltp, optionData.ltp);
    const callOi = rows.reduce((sum, row) => sum + (num(row.call?.oi) || 0), 0);
    const putOi = rows.reduce((sum, row) => sum + (num(row.put?.oi) || 0), 0);
    const pcr = num(optionData.pcr, optionData.pcr_oi, optionData.put_call_ratio) ?? (callOi > 0 ? putOi / callOi : null);
    optionBlock = [
      "Underlying spot: " + money(spot), "PCR by open interest: " + (pcr === null ? "N/A" : numberText(pcr, 2)),
      "Option-chain rows: " + rows.length, "Expiry: " + (optionData.expiry || "Not supplied"),
      "Chain timestamp: " + dateTimeIST(optionData.timestamp || optionData.as_of || "")
    ].join("\n");
  } else if (liveMode && optionResult.status === "rejected") {
    optionBlock = "Live option chain unavailable: " + escapeHtml(optionResult.reason?.message || "source error");
  }
  const globalItems = Array.isArray(globalData?.items) ? globalData.items
    : Array.isArray(preMarketData?.global_prices?.items) ? preMarketData.global_prices.items : [];
  const globalNames = ["S&P 500", "Nasdaq", "Dow Jones", "Nikkei 225", "Hang Seng", "Brent crude", "WTI crude", "Gold", "USD/INR", "Dollar index", "US 10-yr yield"];
  const globalLines = globalNames.map(name => globalItems.find(x => x.name === name)).filter(Boolean).map(x =>
    escapeHtml(x.name) + ": " + (num(x.price) === null ? "N/A" : numberText(x.price, 2)) +
    (num(x.pct) === null ? "" : " (" + signedText(x.pct, 2) + "%)")
  );
  const dataQuality = [
    "Quote: " + (quote ? freshness(qAsOf).freshness : "unavailable"),
    "Official plans: " + (planResult.status === "fulfilled" ? plans.length + " plan rows" : "request failed"),
    "Technical pack: " + (technicalPack?.available ? "available" : "unavailable / incomplete"),
    "Multi-timeframe crossover study: " + (crossoverReport ? crossoverReport.source_status.map(x=>x.timeframe+":"+(x.ok?"ok ("+x.candles+" candles)":"failed ("+x.error+")")).join(", ") : "unavailable"),
    "News: " + (newsResult.status === "fulfilled" ? news.length + " relevant items displayed" : "source unavailable"),
    "Gemini: " + (env.GEMINI_API_KEY ? "configured" : "not configured"),
    "Not supplied by connected feeds: GIFT Nifty, live FII/DII flow and market-wide breadth are not inferred."
  ].join("\n");
  const sections = [
    "📊 <b>MIDS · " + escapeHtml(humanizeField(label)) + " · " + escapeHtml(s) + "</b>\n" +
      escapeHtml(now) + " IST · Data sources: Upstox via CA Trader; delayed global data where labelled",
    preMarketMode ? preMarketBlock : null,
    openingContextBlock,
    "<b>1. Market price</b>\n" + quoteBlock,
    "<b>2. Market structure and daily levels</b>\n" + dailyLines + "\n\n<b>Live decision: " + escapeHtml(crossoverReport.market_decision.state) + "</b>\n" + escapeHtml(crossoverReport.market_decision.reason) + "\nBullish trigger: " + money(crossoverReport.market_decision.bullish_trigger) + " · Bearish trigger: " + money(crossoverReport.market_decision.bearish_trigger) + "\nInvalidation: bullish " + money(crossoverReport.market_decision.bullish_invalidation) + " · bearish " + money(crossoverReport.market_decision.bearish_invalidation),
    "<b>3. Technical indicators and chart patterns (" + escapeHtml(timeframe) + ")</b>\n" + technicalBlock,
    "<b>4. Moving-average crossover research · Six timeframes</b>\n" + crossoverBlock,
    "<b>5. Derivatives and option-chain context</b>\n" + optionBlock,
    "<b>6. Official trade plans and opening confirmation</b>\n" + planBlocks + "\n\n" + crossoverDecisionContext,
    "<b>7. Global market context</b>\n" + (globalLines.join(" · ") || "No global quotes returned by the connected feed.") +
      "\n\nGIFT Nifty is shown only when supplied by the feed; otherwise it remains unavailable.",
    "<b>8. News and catalysts</b>\n" + newsLines,
    "<b>9. Independent Gemini analyst desk</b>\n" + agentDesk,
    "<b>10. Chief strategist summary</b>\n" + escapeHtml(String(aiSummary).slice(0, 1400)),
    "<b>11. Data quality and limitations</b>\n" + dataQuality,
    "<i>All entry, stop and target values are labelled as underlying or option-premium levels. Missing data is not estimated. Historical statistics are evidence, not guarantees. Options buying analysis only; manual execution only. MIDS never places orders.</i>"
  ].filter(Boolean);
  const message = sections.join("\n\n");
  await recordDiagnostic(env, {
    type: "report", stage: "build", ok: true, symbol: s,
    mode: liveMode ? "live" : preOpenMode ? "pre-open auction" : "pre-market / closed", duration_ms: Date.now() - reportStarted,
    message_characters: message.length, plans: plans.length, quote_ok: !!quote,
    technical_ok: !!technicalPack?.available, news_count: news.length
  });
  let imageBytes = null;
  marketData.strategist_summary = String(aiSummary).slice(0, 1800);
  const imageResult = await measured(env, "summary_image_render", () => createSummaryImage(env, s, marketData), { symbol: s });
  if (imageResult.status === "fulfilled") imageBytes = imageResult.value;
  else {
    const fallback = await measured(env, "summary_image_fallback", () => createFallbackSummaryImage(env, s, marketData), { symbol: s });
    if (fallback.status === "fulfilled") imageBytes = fallback.value;
  }
  return { symbol: s, message, imageBytes, marketData, image_sent: null };
}

function midsAlertQualifies(plan) {
  const reasons = [];
  const side = String(plan?.decision || "").toUpperCase();
  if (!["BUY", "SELL"].includes(side) || plan?.expired || plan?.available === false ||
      !["scalp", "intraday", "swing"].includes(String(plan?.horizon || "").toLowerCase())) {
    return { ok: false, reasons: ["Not a current BUY/SELL setup"] };
  }
  const option = plan.option || {};
  const requiredPremiums = ["entry_low", "entry_high", "stop_loss", "target_1", "target_2"];
  if (!option.symbol || !(num(option.ltp) > 0) || requiredPremiums.some(k => !(num(option[k]) > 0))) {
    return { ok: false, reasons: ["Verified option contract and complete premium levels are required"] };
  }
  const edge = plan.edge || {};
  if (["FAILING", "NEGATIVE"].includes(String(edge.grade || "").toUpperCase())) {
    return { ok: false, reasons: ["Historical edge grade is " + edge.grade] };
  }
  const score = num(plan.score), gate = num(plan.gate);
  if (score === null || gate === null || Math.abs(score) < Math.abs(gate) + 20) {
    return { ok: false, reasons: ["Score does not clear the strict 20-point margin over the plan gate"] };
  }
  const want = side === "BUY" ? 1 : -1;
  const htf = Array.isArray(plan.higher_timeframes) ? plan.higher_timeframes : [];
  if (!htf.length || !htf.every(h => num(h.bias) !== null && num(h.bias) * want > 0)) {
    return { ok: false, reasons: ["Higher timeframes do not all confirm the direction"] };
  }
  const track = plan.track_record || {};
  const sample = num(track.filled ?? track.signals) || 0;
  const hit = num(track.t1_hit_rate);
  const net = num(track.expectancy_r_net);
  const gross = num(track.expectancy_r);
  const expectancy = net !== null ? net : gross;
  if (sample < 50) return { ok: false, reasons: ["Backtest sample is below 50 filled signals"] };
  if (hit === null || hit < 60) return { ok: false, reasons: ["T1-before-stop hit rate is below 60% or unavailable"] };
  if (expectancy === null || expectancy < 0.05) return { ok: false, reasons: ["Net expectancy is below +0.05R or unavailable"] };
  const context = plan.context || {}, contextStats = track.context || {};
  for (const [dim, label] of [["tod", "time-of-day"], ["vol", "volatility"]]) {
    const bucket = contextStats[dim]?.[context[dim]] || {};
    if ((num(bucket.n) || 0) >= 15) {
      const bucketEdge = num(bucket.exp_net ?? bucket.exp);
      if (bucketEdge !== null && bucketEdge <= 0) {
        return { ok: false, reasons: ["Historical " + label + " bucket has non-positive expectancy"] };
      }
    }
  }
  return {
    ok: true,
    reasons: [
      "Score " + signedText(score, 1) + " clears the required gate",
      "All higher timeframes agree",
      "T1 hit rate " + numberText(hit, 1) + "% from " + sample + " filled backtests",
      "Net expectancy " + signedText(expectancy, 2) + "R"
    ]
  };
}

async function getCachedCrossoverReport(env,symbol) {
  const key="crossovers:latest:"+symbol;
  try {
    const cached=await env.MIDS_KV?.get(key);
    if(cached){const parsed=JSON.parse(cached);if(Date.now()-Date.parse(parsed.generated_at)<5*60*1000)return parsed;}
  } catch {}
  const report=await buildMultiTimeframeCrossoverReport(env,symbol);
  try { await env.MIDS_KV?.put(key,JSON.stringify(report),{expirationTtl:300}); } catch {}
  return report;
}
function checkCrossoverGate(report,plan) {
  if(!report)return {ok:false,reason:"Six-timeframe crossover evidence unavailable"};
  const context=crossoverPlanContext(plan,report);
  if(context.status!=="aligned")return {ok:false,reason:"Execution timeframe "+(context.executionTf||"unknown")+", 1H or six-timeframe consensus conflicts; "+context.aligned+"/6 aligned"};
  return {ok:true,reason:context.aligned+"/6 timeframes including execution timeframe "+context.executionTf+" and 1H confirm the proposed direction"};
}
function liveAlertSignature(symbol, plan) {
  const option = plan.option || {};
  return [
    symbol, plan.horizon, plan.decision, option.symbol, option.expiry,
    option.entry_low, option.entry_high, option.stop_loss, option.target_1, option.target_2,
    plan.valid_until
  ].map(x => x ?? "").join("|");
}

function buildLiveAlertMessage(symbol, plan, reasons) {
  const side = plan.decision === "BUY" ? "BUY CALL" : "BUY PUT";
  const option = plan.option || {};
  const factors = plan.factors || {}, weights = plan.weights || {};
  const factorNames = ["trend", "vwap", "momentum", "structure", "ma_crossover"];
  const factorLine = factorNames.filter(k => num(factors[k]) !== null).map(k =>
    humanizeField(k) + " " + signedText(factors[k], 0) +
    (num(weights[k]) !== null ? " (" + numberText(num(weights[k]) * 100, 0) + "% weight)" : "")
  ).join(" · ");
  const htf = (plan.higher_timeframes || []).map(x => humanizeField(x.timeframe || "HTF") + ": " + signedText(x.bias, 0)).join(" · ");
  const track = plan.track_record || {};
  return [
    "🚨 <b>MIDS high-conviction alert · " + escapeHtml(symbol) + "</b>",
    "<b>" + side + "</b> · " + escapeHtml(humanizeField(plan.horizon || "Trade plan")) + " · " + escapeHtml(plan.timeframe || "Timeframe N/A"),
    "<b>Option contract:</b> " + escapeHtml(option.symbol) + " · Expiry " + escapeHtml(option.expiry || "N/A"),
    "<b>Premium LTP:</b> " + money(option.ltp) + " · <b>Entry:</b> " + money(option.entry_low) + "–" + money(option.entry_high),
    "<b>Premium stop:</b> " + money(option.stop_loss) + " · <b>T1:</b> " + money(option.target_1) + " · <b>T2:</b> " + money(option.target_2),
    "<b>Underlying zone:</b> " + money(plan.entry_low) + "–" + money(plan.entry_high) + " · <b>Stop:</b> " + money(plan.stop_loss),
    "<b>Signal score:</b> " + signedText(plan.score, 1) + "/100 · Gate ±" + numberText(plan.gate, 0),
    "<b>Indicator contributions:</b> " + escapeHtml(factorLine || "Unavailable"),
    "<b>Higher-timeframe confirmation:</b> " + escapeHtml(htf || "Unavailable"),
    "<b>Historical record:</b> T1 hit " + numberText(track.t1_hit_rate, 1) + "% · n=" + (track.filled ?? track.signals ?? "N/A") +
      " · Net expectancy " + signedText(track.expectancy_r_net ?? track.expectancy_r, 2) + "R",
    "<b>Validity:</b> " + escapeHtml(dateTimeIST(plan.valid_until)),
    "<b>Passed filters:</b> " + escapeHtml(reasons.join("; ")),
    "<i>High-conviction screening is not a guarantee. Verify the live option quote and spreads before manual execution. MIDS never places orders.</i>"
  ].join("\\n\\n");
}

function buildLevelsMessage(symbol, quote, history, planData, crossoverReport = null) {
  const metrics = dailyMetrics(history);
  const plans = Array.isArray(planData?.plans) ? planData.plans : [];
  const decision = assessMarketDecision(quote, crossoverReport, metrics);
  const structure = crossoverReport?.structure || {};
  const m15 = structure["15m"] || {}, h1 = structure["1H"] || {};
  const lines = [
    "📍 <b>" + escapeHtml(symbol) + " — IMPORTANT PRICE LEVELS</b>",
    "Spot: " + money(quote?.ltp) + " · Change: " + (quote?.change_pct === null || quote?.change_pct === undefined ? "N/A" : signedText(quote.change_pct, 2) + "%"),
    "Quote time: " + escapeHtml(dateTimeIST(quote?.as_of)) + " · " + escapeHtml(freshnessLabel(quote?.as_of)),
    "Resistance: R1 " + money(metrics.r1) + " · R2 " + money(metrics.r2) + " · R3 " + money(metrics.r3),
    "Support: S1 " + money(metrics.s1) + " · S2 " + money(metrics.s2) + " · S3 " + money(metrics.s3),
    "Average price over recent days (7 / 20 / 50 days): " + money(metrics.sma7) + " · " + money(metrics.sma20) + " · " + money(metrics.sma50),
    "Buying vs selling strength (RSI): " + (metrics.rsi14 === null ? "Not available" : numberText(metrics.rsi14, 1)) + " — higher readings mean stronger recent buying; lower readings mean stronger recent selling.",
    "<b>Recent price movement</b>",
    "15m resistance: " + money(m15.nearest_resistance) + " · support: " + money(m15.nearest_support),
    "1H resistance: " + money(h1.nearest_resistance) + " · support: " + money(h1.nearest_support),
    "Chart pattern: " + escapeHtml(m15.pattern_bias || "Not enough data") + " · recent price range compared with usual: " + (m15.range_compression_ratio===null||m15.range_compression_ratio===undefined?"Not available":numberText(m15.range_compression_ratio,2)+" times"),
    "<b>Market decision: " + escapeHtml(decision.state) + "</b>",
    escapeHtml(decision.reason),
    "Bullish trigger: " + money(decision.bullish_trigger) + " · invalidation: " + escapeHtml(decision.bullish_invalidation===null?"N/A":money(decision.bullish_invalidation)),
    "Bearish trigger: " + money(decision.bearish_trigger) + " · invalidation: " + escapeHtml(decision.bearish_invalidation===null?"N/A":money(decision.bearish_invalidation)),
    "Trend across time periods: " + decision.bullish_timeframe_votes + " upward · " + decision.bearish_timeframe_votes + " downward · " + decision.mixed_timeframe_votes + " unclear (3, 5, 10, 15, 30 minutes and 1 hour)"
  ];
  if (plans.length) {
    lines.push("<b>Official plan levels</b>");
    for (const p of plans.slice(0, 4)) {
      lines.push(escapeHtml(String(p.label || p.horizon || "Plan")) + " · " +
        escapeHtml(String(p.decision || "NO_TRADE")) + " · Entry " + money(p.entry_low) + "–" + money(p.entry_high) +
        " · SL " + money(p.stop_loss) + " · T1 " + money(p.target_1) + " · T2 " + money(p.target_2));
    }
  } else lines.push("Official trade-plan levels: unavailable / no plan rows.");
  lines.push("<i>Daily pivots use the previous completed daily candle. Verify freshness and live option premium separately. Options analysis only; manual execution only.</i>");
  return lines.join("\n");
}

async function runLiveLevelsUpdate(env) {
  if (!env.MIDS_KV || !env.TELEGRAM_BOT_TOKEN) {
    await recordDiagnostic(env, { type: "live_levels", ok: false, reason: "Telegram/KV not configured" });
    return;
  }
  if (!isRegularNseSessionTime()) {
    await recordDiagnostic(env, { type: "live_levels", ok: true, skipped: "Outside regular NSE session" });
    return;
  }
  const session = await measured(env, "live_levels_market_session", () => getMarketSession(env, "NSE_EQ"));
  if (session.status !== "fulfilled" || session.value?.active !== true) {
    await recordDiagnostic(env, { type: "live_levels", ok: true, skipped: "Authoritative NSE session is not active" });
    return;
  }
  const chatId = await env.MIDS_KV.get("telegram_chat_id");
  if (!chatId) {
    await recordDiagnostic(env, { type: "live_levels", ok: false, reason: "No Telegram chat registered" });
    return;
  }
  const results = await Promise.all(SYMBOLS.map(async symbol => {
    const [q, h, p] = await Promise.all([
      measured(env, "live_levels_quote", () => getQuote(env, symbol), { symbol }),
      measured(env, "live_levels_daily_history", () => getDailyHistory(env, symbol), { symbol }),
      measured(env, "live_levels_official_plans", () => getOfficialPlans(env, symbol), { symbol })
    ]);
    return { symbol, quote: q.status === "fulfilled" ? q.value : null,
      history: h.status === "fulfilled" ? h.value : null,
      plans: p.status === "fulfilled" ? p.value : null };
  }));
  const blocks = await Promise.all(results.map(async x => {
    try { return buildLevelsMessage(x.symbol, x.quote, x.history, x.plans, await buildMultiTimeframeCrossoverReport(env, x.symbol)); }
    catch { return buildLevelsMessage(x.symbol, x.quote, x.history, x.plans, null); }
  }));
  await telegram(env, chatId, "🔄 <b>MIDS LIVE LEVELS UPDATE</b> · " +
    escapeHtml(dateTimeIST(new Date().toISOString())) + "\n\n" + blocks.join("\n\n"));
  await recordDiagnostic(env, { type: "live_levels", ok: true, symbols: results.length,
    quotes_received: results.filter(x => x.quote).length, timestamp: new Date().toISOString() });
}

async function runLiveRecommendationScan(env) {
  const started = Date.now();
  if (!env.MIDS_KV || !env.TELEGRAM_BOT_TOKEN) {
    await recordDiagnostic(env, { type: "live_scan", ok: false, reason: "Telegram/KV not configured" });
    return;
  }
  if (String(env.MIDS_LIVE_ALERTS || "true").toLowerCase() === "false") {
    await recordDiagnostic(env, { type: "live_scan", ok: true, skipped: "MIDS_LIVE_ALERTS=false" });
    return;
  }
  if (!isRegularNseSessionTime()) {
    await recordDiagnostic(env, { type: "live_scan", ok: true, skipped: "Outside regular NSE session" });
    return;
  }
  const chatId = await env.MIDS_KV.get("telegram_chat_id");
  if (!chatId) {
    await recordDiagnostic(env, { type: "live_scan", ok: false, reason: "No Telegram chat registered" });
    return;
  }
  const sessionResult = await measured(env, "live_scan_market_session", () => getMarketSession(env, "NSE_EQ"));
  if (sessionResult.status !== "fulfilled" || sessionResult.value?.active !== true) {
    await recordDiagnostic(env, { type: "live_scan", ok: true, skipped: "Authoritative NSE session is not active" });
    return;
  }
  const dateKey = todayIST();
  const countKey = "alerts:count:" + dateKey;
  let sentToday = Number(await env.MIDS_KV.get(countKey) || 0);
  const maxPerDay = 10;
  let evaluated = 0, qualified = 0, sent = 0;
  const reasons = {};
  const planResults = await Promise.all(SYMBOLS.map(async symbol => {
    const [result,crossover] = await Promise.all([
      measured(env, "live_scan_plans", () => getOfficialPlans(env, symbol), { symbol }),
      measured(env, "live_scan_crossovers", () => getCachedCrossoverReport(env,symbol), { symbol })
    ]);
    return { symbol, result, crossover: crossover.status==="fulfilled"?crossover.value:null };
  }));
  for (const item of planResults) {
    const symbol = item.symbol;
    const result = item.result;
    if (result.status !== "fulfilled") continue;
    const plans = Array.isArray(result.value?.plans) ? result.value.plans : [];
    for (const plan of plans) {
      evaluated++;
      const check = midsAlertQualifies(plan);
      if (check.ok) {
        const crossoverGate = checkCrossoverGate(item.crossover,plan);
        if (!crossoverGate.ok) check.reasons.unshift(crossoverGate.reason);
        else check.reasons.push(crossoverGate.reason);
        check.ok = crossoverGate.ok;
      }
      if (!check.ok) {
        const key = check.reasons[0] || "Unknown filter";
        reasons[key] = (reasons[key] || 0) + 1;
        continue;
      }
      qualified++;
      if (sentToday >= maxPerDay) break;
      const signature = liveAlertSignature(symbol, plan);
      const key = "alert:last:" + symbol + ":" + plan.horizon;
      if (await env.MIDS_KV.get(key) === signature) continue;
      const message = buildLiveAlertMessage(symbol, plan, check.reasons);
      try {
        await telegram(env, chatId, message);
        try {
          const bytes = await createSummaryImage(env, symbol, {
            symbol, mode: "live", plans: [{ ...plan, horizon: plan.label || plan.horizon }]
          });
          await telegramPhoto(env, chatId, bytes, "MIDS live setup · " + symbol + " · " + humanizeField(plan.horizon));
        } catch (imageError) {
          await recordDiagnostic(env, { type: "image", stage: "live_alert", ok: false, symbol, error: String(imageError?.message || imageError).slice(0, 350) });
          await telegram(env, chatId, "Summary image unavailable for this alert; the complete trade levels are in the text above.");
        }
        await env.MIDS_KV.put(key, signature, { expirationTtl: 60 * 60 * 8 });
        sentToday++;
        sent++;
        await env.MIDS_KV.put(countKey, String(sentToday), { expirationTtl: 60 * 60 * 36 });
        await recordDiagnostic(env, { type: "live_alert", ok: true, symbol, horizon: plan.horizon, side: plan.decision, signature });
      } catch (error) {
        await recordDiagnostic(env, { type: "live_alert", ok: false, symbol, horizon: plan.horizon, error: String(error?.message || error).slice(0, 400) });
      }
    }
    if (sentToday >= maxPerDay) break;
  }
  await recordDiagnostic(env, {
    type: "live_scan", ok: true, evaluated, qualified, sent, sent_today: sentToday,
    max_per_day: maxPerDay, suppressed_by_reason: reasons, duration_ms: Date.now() - started
  });
}

function assessReportQuality(report) {
  const message = String(report?.message || "");
  const required = [
    "1. Market price", "2. Market structure and daily levels",
    "3. Technical indicators and chart patterns", "4. Moving-average crossover research",
    "5. Derivatives and option-chain context", "6. Official trade plans and opening confirmation",
    "7. Global market context", "8. News and catalysts",
    "9. Independent Gemini analyst desk", "10. Chief strategist summary",
    "11. Data quality and limitations"
  ];
  const missing_sections = required.filter(title => !message.includes(title));
  const chunks = message ? splitTelegramChunks(message) : [];
  const chunks_valid = chunks.length > 0 && chunks.every(chunk => chunk.length <= 3500);
  const image_valid = Number(report?.imageBytes?.byteLength || 0) >= 8;
  return {
    ok: missing_sections.length === 0 && chunks_valid && image_valid,
    missing_sections, chunks_valid, chunk_count: chunks.length,
    message_characters: message.length, image_bytes: Number(report?.imageBytes?.byteLength || 0)
  };
}

async function runAutomatedCanary(env) {
  const started = Date.now();
  const chatId = await env.MIDS_KV?.get("telegram_chat_id");
  if (!chatId || !env.TELEGRAM_BOT_TOKEN) {
    await recordDiagnostic(env, { type: "automated_canary", ok: false, error: "Telegram chat or bot token is not configured" });
    return;
  }
  try {
    const report = await buildSymbolReport(env, "NIFTY", "Automated daily quality check");
    const quality = assessReportQuality(report);
    if (!quality.ok) {
      await recordDiagnostic(env, { type: "automated_canary", ok: false, ...quality, duration_ms: Date.now() - started });
      await telegram(env, chatId,
        "⚠️ <b>MIDS automated quality check: FAILED</b>\\n" +
        "Missing sections: " + (quality.missing_sections.join(", ") || "none") +
        "\\nTelegram chunking: " + (quality.chunks_valid ? "passed" : "failed") +
        "\\nSummary image: " + (quality.image_bytes > 0 ? "rendered" : "missing") +
        "\\nCheck /diagnostics before relying on reports.");
      return;
    }
    await telegram(env, chatId,
      "✅ <b>MIDS automated daily quality check: PASS</b>\\n" +
      "NIFTY report: all 10 required sections present · " + quality.chunk_count + " Telegram text chunk(s) valid" +
      "\\nSummary image: " + (quality.image_bytes / 1024).toFixed(1) + " KB rendered" +
      "\\nThe PNG is attached. Report/data quality and stage timings are recorded in /diagnostics.");
    await telegramPhoto(env, chatId, report.imageBytes, "MIDS daily report-pipeline self-test · PASS");
    await recordDiagnostic(env, { type: "automated_canary", ok: true, ...quality, duration_ms: Date.now() - started, image_sent: true });
  } catch (error) {
    await recordDiagnostic(env, { type: "automated_canary", ok: false, error: String(error?.message || error).slice(0, 500), duration_ms: Date.now() - started });
    try { await telegram(env, chatId, "❌ <b>MIDS automated daily quality check: FAILED</b>\\n" + escapeHtml(String(error?.message || error).slice(0, 350)) + "\\nDetails are stored in /diagnostics."); } catch {}
  }
}

async function runDailyLearningReview(env) {
  const started = Date.now();
  if (!env.MIDS_KV) return;
  await runAutomatedCanary(env);
  if (!env.GEMINI_API_KEY) {
    await recordDiagnostic(env, { type: "daily_learning", ok: false, reason: "Gemini API key not configured" });
    return;
  }
  const session = await getMarketSession(env, "NSE_EQ");
  if (!session || session.is_holiday === true || String(session.reason || "").toLowerCase() === "weekend") {
    await recordDiagnostic(env, { type: "daily_learning", ok: true, skipped: "Holiday or weekend" });
    return;
  }
  const symbols = SYMBOLS;
  const datasets = await Promise.all(symbols.map(async symbol => {
    const [history, backtest, technical] = await Promise.all([
      measured(env, "learning_history", () => getRecommendationHistory(env, symbol, 20), { symbol }),
      measured(env, "learning_backtest", () => getBacktest(env, symbol, 100), { symbol }),
      measured(env, "learning_technical_patterns", () => getTechnicalPack(env, symbol, "1D"), { symbol })
    ]);
    return {
      symbol,
      recommendation_history: history.status === "fulfilled" ? history.value : { unavailable: history.reason?.message },
      latest_backtest: backtest.status === "fulfilled" ? backtest.value : { unavailable: backtest.reason?.message },
      daily_indicator_and_pattern_pack: technical.status === "fulfilled" ? technical.value : { unavailable: technical.reason?.message }
    };
  }));
  const prompt = "Act as a daily market research team for Indian index options. Review ONLY the supplied MIDS/CA Trader data. " +
    "Write the entire report in simple, everyday English that a person with no finance or technical background can understand. This is a strict requirement. " +
    "Use short sentences and familiar words. Do not write like an academic paper or research report. Avoid technical terms, abbreviations, formulas and unexplained indicator names. " +
    "If a technical term is necessary, explain it immediately in plain English in the same sentence. For example, say 'the average price over the last 20 candles (20 EMA)' rather than using '20 EMA' alone. " +
    "Organise the report under clear headings: What we noticed; What it may mean; What could go wrong; What we should test next. " +
    "Explain whether the market looks upward, downward, sideways or unclear, and explain why using simple words. " +
    "For each of five viewpoints (price movement, buying/selling strength, options, news and risk), state the evidence, uncertainty and one testable idea in plain English. " +
    "When describing a possible strategy, explain exactly what must happen before an entry, when to exit, where the loss limit belongs, estimated costs, how many past examples are needed and how it will be tested on later unseen dates. " +
    "Distinguish patterns merely seen on old charts from patterns proven to make money. Do not claim a strategy works unless the supplied results prove it. " +
    "Do not invent numbers, do not claim an indicator exists if absent, and do not instruct a live trade. " +
    "This is a research journal only: never change production parameters or alert thresholds. Finish with a short plain-English explanation of what is still uncertain.\n" + JSON.stringify(datasets).slice(0, 14000);
  const analysis = await geminiSummary(env, prompt, 1100);
  const result = {
    generated_at: new Date().toISOString(), session, symbols: datasets, gemini_review: analysis,
    policy: "Research hypotheses only. Changes require chronological out-of-sample testing and explicit deployment approval.",
    elapsed_ms: Date.now() - started
  };
  await env.MIDS_KV.put("learning:latest", JSON.stringify(result), { expirationTtl: 60 * 60 * 24 * 90 });
  await env.MIDS_KV.put("learning:" + todayIST(), JSON.stringify(result), { expirationTtl: 60 * 60 * 24 * 90 });
  await recordDiagnostic(env, { type: "daily_learning", ok: true, symbols: symbols.length, duration_ms: Date.now() - started });
  const chatId = await env.MIDS_KV.get("telegram_chat_id");
  if (chatId) {
    const message = "🧠 <b>MIDS daily research review</b>\n\n" + escapeHtml(analysis) +
      "\n\n<i>Research journal only. Gemini does not change production weights or live alert gates. Any candidate improvement must pass a chronological out-of-sample backtest after costs.</i>";
    await telegram(env, chatId, message);
  }
}

async function readDiagnostics(env, limit = 12) {
  if (!env.MIDS_KV) return [];
  const n = Math.max(1, Math.min(50, Number(limit) || 12));
  const listing = await env.MIDS_KV.list({ prefix: "diag:", limit: 100 });
  const keys = (listing.keys || []).map(x => x.name).sort().reverse().slice(0, n);
  const rows = await Promise.all(keys.map(async name => {
    try { return JSON.parse(await env.MIDS_KV.get(name)); } catch { return null; }
  }));
  return rows.filter(Boolean);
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
    await sendReport(env, chatId, message, "MIDS " + symbol + " " + label);
  }
}

async function diagnosticsText(env, limit = 8) {
  const rows = await readDiagnostics(env, limit);
  if (!rows.length) return "No diagnostic events are currently stored.";
  return rows.map((r, i) => {
    const stage = humanizeField(r.stage || r.type || "Event");
    const status = r.ok === true ? "OK" : r.ok === false ? "FAILED" : "INFO";
    const duration = num(r.duration_ms) !== null ? " · " + numberText(r.duration_ms, 0) + " ms" : "";
    const detail = r.error || r.reason || r.skipped || "";
    return (i + 1) + ". <b>" + escapeHtml(stage) + "</b> · " + status +
      (r.symbol ? " · " + escapeHtml(r.symbol) : "") + duration +
      (detail ? "\n" + escapeHtml(String(detail).slice(0, 240)) : "");
  }).join("\n\n");
}

function compactData(value, max = 2600) {
  return JSON.stringify(value, null, 2).slice(0, max).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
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
    try {
      const commands = [
        {command:"quote",description:"Formatted index quote"},
        {command:"levels",description:"Support, resistance, SMA and RSI"},
        {command:"options",description:"Option-chain summary"},
        {command:"setup",description:"Official trade plan"},
        {command:"analysis",description:"Full research report and image"},
        {command:"selftest",description:"Test report and image pipeline"},
        {command:"news",description:"Latest market news"},
        {command:"setups",description:"Recorded setup history"},
        {command:"backtest",description:"Historical statistics"},
        {command:"today",description:"Today's recommendations and outcomes"},
        {command:"learning",description:"Latest Gemini research review"},
        {command:"diagnostics",description:"Recent pipeline logs"},
        {command:"status",description:"MIDS service status"}
      ];
      const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/setMyCommands", {
        method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({commands}), signal:AbortSignal.timeout(10000)
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.description || "Telegram command-menu registration failed");
      await recordDiagnostic(env,{type:"telegram_command_menu",ok:true,commands:commands.length});
    } catch(error) {
      await recordDiagnostic(env,{type:"telegram_command_menu",ok:false,error:String(error?.message||error).slice(0,300)});
    }
    await telegram(env, chatId, "🤖 <b>MIDS — Market Intelligence & Decision System</b>\n\n" +
      "/quote NIFTY — formatted index quote\n/levels NIFTY — key support, resistance, SMA, RSI and official plan levels only\n/options NIFTY — option-chain summary\n/setup NIFTY — official trade plan report\n/analysis NIFTY — full research report + summary image\n/selftest NIFTY — independent report and image pipeline test\n/news BANKNIFTY — latest market news\n/setups BANKNIFTY — recorded setup history\n/backtest BANKNIFTY — historical statistics\n/today — all three indices model recommendations and outcomes\n/learning — latest Gemini research review\n/diagnostics — recent pipeline logs\n/status — service status\n\n" +
      "Scheduled reports: 7:30 AM and 8:30 AM IST on NSE trading weekdays only; weekends and exchange holidays are suppressed.\nOptions buying analysis only. Manual execution only; this bot never places orders.");
    return;
  }
  if (c === "/status") {
    await telegram(env, chatId, "MIDS API: online · " + MIDS_VERSION +
      "\nCA Trader token: " + (env.CA_MCP_TOKEN ? "configured" : "missing") +
      "\nGemini: " + (env.GEMINI_API_KEY ? "configured" : "not configured") +
      "\nKV: " + (env.MIDS_KV ? "bound" : "not bound") +
      "\nLive scanner: " + (String(env.MIDS_LIVE_ALERTS || "true").toLowerCase() === "false" ? "disabled" : "enabled · every 2 minutes in NSE hours") +
      "\nDaily Gemini research review: 5:30 PM IST on NSE weekdays" +
      "\nSummary images: enabled when the renderer is reachable" +
      "\nMode: options analysis only · manual execution");
    return;
  }
  if (c === "/diagnostics") {
    try { await telegram(env, chatId, "<b>MIDS recent diagnostics</b>\n\n" + await diagnosticsText(env, 10)); }
    catch (error) { await telegram(env, chatId, "Diagnostics unavailable: " + escapeHtml(error.message)); }
    return;
  }
  if (c === "/learning") {
    try {
      const saved = await env.MIDS_KV?.get("learning:latest");
      const record = saved ? JSON.parse(saved) : null;
      await telegram(env, chatId, record
        ? "<b>MIDS daily research review</b> · " + escapeHtml(dateTimeIST(record.generated_at)) + "\n\n" +
          escapeHtml(record.gemini_review || "No review text") +
          "\n\n<i>Research hypotheses only. No live parameters were changed.</i>"
        : "No daily Gemini research review has been stored yet.");
    } catch (error) { await telegram(env, chatId, "Learning journal unavailable: " + escapeHtml(error.message)); }
    return;
  }
  if (c === "/selftest") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const report = await buildSymbolReport(env, s, "SELF-TEST REPORT");
      await sendReport(env, chatId, report, "MIDS self-test · " + s);
      await recordDiagnostic(env, { type: "selftest", ok: true, symbol: s, image_sent: report.image_sent });
      await telegram(env, chatId, "✅ MIDS self-test finished. Text report sent; summary image " +
        (report.image_sent ? "delivered." : "failed, see /diagnostics."));
    } catch (error) {
      await recordDiagnostic(env, { type: "selftest", ok: false, symbol: s, error: String(error?.message || error) });
      await telegram(env, chatId, "❌ MIDS self-test failed: " + escapeHtml(error.message));
    }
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
  if (c === "/levels") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const [q, h, p] = await Promise.all([getQuote(env, s), getDailyHistory(env, s), getOfficialPlans(env, s)]);
      const cross = await buildMultiTimeframeCrossoverReport(env, s).catch(() => null);
      await telegram(env, chatId, buildLevelsMessage(s, q, h, p, cross));
    } catch (e) { await telegram(env, chatId, "⚠️ Levels unavailable: " + escapeHtml(e.message)); }
    return;
  }
  if (c === "/analysis" || c === "/setup") {
    const s = String(arg || "NIFTY").toUpperCase();
    if (!SYMBOLS.includes(s)) { await telegram(env, chatId, "Supported indices: " + SYMBOLS.join(", ")); return; }
    try {
      const label = c === "/setup" ? "ON-DEMAND SETUP" : "ON-DEMAND FULL REPORT";
      await sendReport(env, chatId, await buildSymbolReport(env, s, label), "MIDS " + s + " market summary");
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
  if (c === "/today" || c === "/dayreport" || c === "/recommendations") {
    try { await sendDailyRecommendationSummary(env,false); } catch(e) { await telegram(env,chatId,"⚠️ Daily summary unavailable: "+escapeHtml(e.message)); }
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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") return json({ status:"online", service:"MIDS API", version:MIDS_VERSION, tradingMode:"manual only" });
    if (request.method === "GET" && url.pathname === "/api/status") return json({
      service:"MIDS", version:MIDS_VERSION, telegram:!!env.TELEGRAM_BOT_TOKEN, gemini:!!env.GEMINI_API_KEY,
      caTraderToken:!!env.CA_MCP_TOKEN, kv:!!env.MIDS_KV,
      liveScanner:!!env.MIDS_KV && String(env.MIDS_LIVE_ALERTS || "true").toLowerCase() !== "false",
      scheduledReports:["07:30 IST","08:30 IST"], liveScanCadence:"2 minutes during regular NSE session",
      dailyGeminiReview:"17:30 IST", tradingMode:"manual only", supportedQuoteSymbols:SYMBOLS
    });
    if (request.method === "GET" && ["/api/quote", "/api/options", "/api/setups", "/api/backtest", "/api/news", "/api/analysis", "/api/pre-market", "/api/diagnostics", "/api/learning"].includes(url.pathname)) {
      const supplied = request.headers.get("x-mids-admin") || url.searchParams.get("key") || "";
      if (!env.MIDS_ADMIN_SECRET || supplied !== env.MIDS_ADMIN_SECRET) return json({ error:"Unauthorized" },401);
      const symbol = url.searchParams.get("symbol") || "NIFTY";
      try {
        if (url.pathname === "/api/diagnostics") return json({ generated_at:new Date().toISOString(), items:await readDiagnostics(env, Number(url.searchParams.get("limit") || 20)) });
        if (url.pathname === "/api/learning") return json({ generated_at:new Date().toISOString(), latest:JSON.parse(await env.MIDS_KV?.get("learning:latest") || "null") });
        if (url.pathname === "/api/quote") return json(await getQuote(env, symbol));
        if (url.pathname === "/api/news") return json(await getNews(env, symbol, Number(url.searchParams.get("limit") || 40)));
        if (url.pathname === "/api/pre-market") {
          return json({ symbol, generated_at: new Date().toISOString(), data: await getPreMarketData(env, symbol) });
        }
        if (url.pathname === "/api/analysis") {
          return json({
            symbol,
            generated_at: new Date().toISOString(),
            report: (await buildSymbolReport(env, symbol, "AUTHENTICATED API PREVIEW")).message
          });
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
      try {
        const update = await request.json();
        const updateId = update?.update_id;
        const key = updateId === undefined ? null : "webhook:update:" + updateId;
        if (env.MIDS_KV && key && await env.MIDS_KV.get(key) === "done") return json({ ok:true, duplicate:true });
        await handleTelegram(env, update);
        if (env.MIDS_KV && key) await env.MIDS_KV.put(key, "done", { expirationTtl: 60 * 60 * 24 * 7 });
        return json({ok:true});
      } catch(e) {
        await recordDiagnostic(env, { type:"telegram_webhook", ok:false, error:String(e?.message || e).slice(0,500) });
        return json({error:e.message},500);
      }
    }
    return json({ error:"Not found" },404);
  },
  async scheduled(event, env, ctx) {
    const cron = event.cron;
    if (cron === "*/15 4-10 * * 2-6") {
      ctx.waitUntil(runLiveLevelsUpdate(env).catch(error =>
        recordDiagnostic(env, { type:"live_levels", ok:false, error:String(error?.message || error).slice(0,500) })
      ));
      return;
    }
    if (cron === "*/2 3-10 * * 2-6") {
      ctx.waitUntil(runLiveRecommendationScan(env).catch(error =>
        recordDiagnostic(env, { type:"live_scan", ok:false, error:String(error?.message || error).slice(0,500) })
      ));
      return;
    }
    if (cron === "45 9 * * 2-6") {\n      ctx.waitUntil(sendDailyRecommendationSummary(env,true).catch(error => recordDiagnostic(env,{type:"daily_recommendation_summary",ok:false,error:String(error?.message||error).slice(0,500)})));\n      return;\n    }\n    if (cron === "0 12 * * 2-6") {
      ctx.waitUntil(runDailyLearningReview(env).catch(error =>
        recordDiagnostic(env, { type:"daily_learning", ok:false, error:String(error?.message || error).slice(0,500) })
      ));
      return;
    }
    const scheduledDate = event.scheduledTime ? new Date(Number(event.scheduledTime)) : new Date();
    const scheduledClock = new Intl.DateTimeFormat("en-GB", { timeZone: IST, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(scheduledDate);
    const label = scheduledClock === "07:30" ? "7:30 AM IST pre-market" :
      scheduledClock === "08:30" ? "8:30 AM IST market outlook" : "Scheduled MIDS report";
    ctx.waitUntil(sendIndexReport(env, label).catch(error =>
      recordDiagnostic(env, { type:"scheduled_report", ok:false, error:String(error?.message || error).slice(0,500) })
    ));
  }
};

export { formatDailyRecommendations, splitTelegramChunks, humanizeField, midsAlertQualifies, createSummaryImage, assessReportQuality, aggregateMinuteCandles, crossoverStudy, crossoverConsensus, formatCrossoverStudies, checkCrossoverGate, crossoverPlanContext, planReportBlock, buildTelegramExecutiveBrief, nseSessionPhase, buildLevelsMessage, intradayStructure, assessMarketDecision, freshnessLabel };
