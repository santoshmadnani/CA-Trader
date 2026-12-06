import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../worker.js", import.meta.url), "utf8");
const encoded = Buffer.from(source).toString("base64");
const mids = await import("data:text/javascript;base64," + encoded);

test("health route identifies the MIDS Worker", async () => {
  const response = await mids.default.fetch(new Request("https://mids.test/health"), {});
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.service, "MIDS API");
  assert.equal(body.status, "online");
  assert.ok(body.version);
});

test("status route reports available subsystems without exposing secrets", async () => {
  const env = {
    TELEGRAM_BOT_TOKEN: "test-token",
    GEMINI_API_KEY: "test-gemini",
    CA_MCP_TOKEN: "test-ca",
    MIDS_KV: { get: async () => null }
  };
  const response = await mids.default.fetch(new Request("https://mids.test/api/status"), env);
  const body = await response.json();
  assert.equal(body.telegram, true);
  assert.equal(body.gemini, true);
  assert.equal(body.liveScanner, true);
  assert.equal(JSON.stringify(body).includes("test-token"), false);
});

test("humanized labels remove underscores and preserve market acronyms", () => {
  assert.equal(mids.humanizeField("us ret"), "US market return");
  assert.equal(mids.humanizeField("ma_crossover"), "MA crossover");
  assert.equal(mids.humanizeField("put_call_ratio"), "Put Call Ratio");
});

test("Telegram chunking respects size limits and paragraph spacing", () => {
  const input = "<b>Heading</b>\n\n" + "alpha beta gamma delta ".repeat(25) + "\n\nEnd";
  const chunks = mids.splitTelegramChunks(input, 120);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= 120));
  assert.ok(chunks[0].startsWith("<b>Heading</b>"));
  assert.ok(chunks.some(chunk => chunk.includes("\n\n")));
});

test("high-conviction filter accepts only a fully evidenced options-buying plan", () => {
  const plan = {
    decision: "BUY", horizon: "intraday", available: true, expired: false,
    score: 62, gate: 30,
    option: {
      symbol: "NIFTY 2026-12-10 26000 CE", ltp: 102,
      entry_low: 98, entry_high: 105, stop_loss: 78, target_1: 130, target_2: 150
    },
    higher_timeframes: [{ bias: 1 }, { bias: 2 }],
    track_record: { filled: 75, t1_hit_rate: 64, expectancy_r_net: 0.12, context: {} },
    edge: { grade: "POSITIVE" }
  };
  assert.equal(mids.midsAlertQualifies(plan).ok, true);
  assert.equal(mids.midsAlertQualifies({ ...plan, option: { ...plan.option, ltp: null } }).ok, false);
  assert.equal(mids.midsAlertQualifies({ ...plan, track_record: { ...plan.track_record, filled: 20 } }).ok, false);
  assert.equal(mids.midsAlertQualifies({ ...plan, higher_timeframes: [{ bias: 1 }, { bias: -1 }] }).ok, false);
  assert.equal(mids.midsAlertQualifies({ ...plan, decision: "HOLD" }).ok, false);
});

test("summary image renderer validates and returns PNG bytes", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "https://quickchart.io/chart");
    const request = JSON.parse(init.body);
    assert.equal(request.format, "png");
    assert.equal(request.version, "4");
    return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), {
      status: 200, headers: { "content-type": "image/png" }
    });
  };
  try {
    const bytes = await mids.createSummaryImage({}, "NIFTY", {
      pre_market: { forecast: { prediction: { p_up: 35.4, p_gap_up: 24.1 } },
        gap_statistics: { gap_refill: { up_gaps: { fill_pct: 50 }, down_gaps: { fill_pct: 47.2 } } } }
    });
    assert.equal(bytes.byteLength, 8);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("daily canary quality check requires all report sections, valid chunks and a PNG", () => {
  const headings = [
    "1. Market price",
    "2. Market structure and daily levels",
    "3. Technical indicators and chart patterns",
    "4. Derivatives and option-chain context",
    "5. Official trade plans and opening confirmation",
    "6. Global market context",
    "7. News and catalysts",
    "8. Independent Gemini analyst desk",
    "9. Chief strategist summary",
    "10. Data quality and limitations"
  ];
  const report = { message: headings.join("\n\n"), imageBytes: new Uint8Array(8) };
  assert.equal(mids.assessReportQuality(report).ok, true);
  assert.equal(mids.assessReportQuality({ ...report, message: headings.slice(1).join("\n\n") }).ok, false);
  assert.equal(mids.assessReportQuality({ ...report, imageBytes: null }).ok, false);
});
