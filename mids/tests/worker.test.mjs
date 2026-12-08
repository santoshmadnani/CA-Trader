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
    "4. Moving-average crossover research",
    "5. Derivatives and option-chain context",
    "6. Official trade plans and opening confirmation",
    "7. Global market context",
    "8. News and catalysts",
    "9. Independent Gemini analyst desk",
    "10. Chief strategist summary",
    "11. Data quality and limitations"
  ];
  const report = { message: headings.join("\n\n"), imageBytes: new Uint8Array(8) };
  assert.equal(mids.assessReportQuality(report).ok, true);
  assert.equal(mids.assessReportQuality({ ...report, message: headings.slice(1).join("\n\n") }).ok, false);
  assert.equal(mids.assessReportQuality({ ...report, imageBytes: null }).ok, false);
});


test("multi-timeframe crossover study calculates MA states and historical event outcomes", () => {
  const candles=[];
  let close=100;
  for(let i=0;i<260;i++){
    close += i<120 ? -0.15 : 0.28;
    const d=new Date(Date.UTC(2026,10,1,3,45+i*5));
    candles.push({timestamp:d.toISOString(),open:close-0.1,high:close+0.5,low:close-0.5,close,volume:1000});
  }
  const study=mids.crossoverStudy(candles,"5m");
  assert.equal(study.timeframe,"5m");
  assert.equal(study.candles,260);
  assert.ok(study.current_averages["SMA 7"]!==null);
  assert.ok(study.pairs.every(p=>p.events>=0));
  assert.ok(study.pairs[0].outcomes_by_horizon);
  assert.ok(Object.hasOwn(study.pairs[0].outcomes_by_horizon,60));
});

test("minute candles aggregate into session-anchored 3m, 10m and 30m OHLCV", () => {
  const candles=[];
  for(let i=0;i<60;i++){
    const minute=9*60+15+i;
    const d=new Date(Date.UTC(2026,11,4,minute/60-5,minute%60-30));
    const px=25000+i;
    candles.push({timestamp:d.toISOString(),open:px,high:px+2,low:px-2,close:px+1,volume:10});
  }
  const three=mids.aggregateMinuteCandles(candles,3);
  const ten=mids.aggregateMinuteCandles(candles,10);
  const thirty=mids.aggregateMinuteCandles(candles,30);
  assert.ok(three.length>=19);
  assert.ok(ten.length>=5);
  assert.ok(thirty.length>=1);
  assert.equal(three[0].open,25000);
  assert.equal(three[0].volume,30);
});

test("crossover consensus gate requires 1H and at least four aligned timeframes", () => {
  const report={studies:{}};
  for(const tf of ["3m","5m","10m","15m","30m","1H"]){
    report.studies[tf]={candles:100,pairs:[{alignment:"Bullish"},{alignment:"Bullish"}]};
  }
  assert.equal(mids.checkCrossoverGate(report,{decision:"BUY"}).ok,true);
  report.studies["1H"].pairs[0].alignment="Bearish";
  report.studies["1H"].pairs[1].alignment="Bearish";
  assert.equal(mids.checkCrossoverGate(report,{decision:"BUY"}).ok,false);
});

test("Gemini image generation requests a 16:9 infographic and extracts returned image bytes", async () => {
  const originalFetch=globalThis.fetch;
  const pixel=Buffer.from([137,80,78,71,13,10,26,10,...Array(1000).fill(1)]).toString("base64");
  globalThis.fetch=async (url,init)=>{
    assert.match(String(url),/models\/gemini-3-pro-image:generateContent$/);
    const body=JSON.parse(init.body);
    assert.deepEqual(body.generationConfig.responseModalities,["TEXT","IMAGE"]);
    assert.equal(body.generationConfig.imageConfig.aspectRatio,"16:9");
    return new Response(JSON.stringify({candidates:[{content:{parts:[{inlineData:{mimeType:"image/png",data:pixel}}]}}]}),{status:200,headers:{"content-type":"application/json"}});
  };
  try{
    const bytes=await mids.createSummaryImage({GEMINI_API_KEY:"test"},"NIFTY",{quote:{ltp:25000}});
    assert.ok(bytes.byteLength>1000);
  }finally{globalThis.fetch=originalFetch;}
});


test("all six timeframe crossovers influence plan direction and historical target references", () => {
  const report={studies:{}};
  for(const tf of ["3m","5m","10m","15m","30m","1H"]){
    report.studies[tf]={candles:100,pairs:[
      {pair:"SMA 7/20",alignment:"Bullish",latest_cross:{direction:"Bullish",timestamp:"2026-12-07T03:40:00Z"},outcomes_by_horizon:{3:{sample:40,positive_pct:65,median_mfe_points:24,median_mae_points:12,median_return_pct:0.2},10:{sample:45,positive_pct:62,median_mfe_points:55,median_mae_points:22,median_return_pct:0.35},30:{sample:42,positive_pct:60,median_mfe_points:90,median_mae_points:35,median_return_pct:0.6}}},
      {pair:"SMA 7/50",alignment:"Bullish"}
    ]};
  }
  const plan={label:"Intraday",horizon:"intraday",timeframe:"5m",decision:"BUY",available:true,expired:false,
    entry_low:25000,entry_high:25020,stop_loss:24950,target_1:25080,target_2:25120,
    option:{symbol:"NIFTY 25000 CE",ltp:100,entry_low:98,entry_high:102,stop_loss:80,target_1:130,target_2:150},
    score:65,gate:30,track_record:{filled:60,t1_hit_rate:62,expectancy_r_net:0.1}};
  const output=mids.planReportBlock(plan,null,report);
  assert.match(output,/3m Bullish · 5m Bullish · 10m Bullish · 15m Bullish · 30m Bullish · 1H Bullish/);
  assert.match(output,/conservative target/);
  assert.match(output,/Entry rule:/);
  report.studies["1H"].pairs[0].alignment="Bearish";
  report.studies["1H"].pairs[1].alignment="Bearish";
  assert.match(mids.planReportBlock(plan,null,report),/WAIT — crossover conflict/);
});

test("09:07 IST is treated as pre-open auction, not a completed opening print", () => {
  assert.equal(mids.nseSessionPhase(new Date("2026-12-07T03:37:00.000Z")),"pre-open auction");
});


test("market decision stays NO TRADE without completed-candle and timeframe confirmation", () => {
  const studies={};
  for(const tf of ["3m","5m","10m","15m","30m","1H"]) studies[tf]={pairs:[
    {pair:"SMA 7/20",alignment:"Bullish"},{pair:"SMA 7/50",alignment:"Mixed"}
  ]};
  const result=mids.assessMarketDecision({ltp:25810},{studies,structure:{
    "15m":{last_close:25810,nearest_resistance:25800,nearest_support:25700,pattern_bias:"POSSIBLE_CONVERGING_TRIANGLE"},
    "1H":{}
  }},{});
  assert.equal(result.state,"NO TRADE");
  assert.match(result.reason,/No confirmed breakout or breakdown/);
});

test("market decision marks a confirmed breakout as retest-required, never as an instant BUY", () => {
  const studies={};
  for(const tf of ["3m","5m","10m","15m","30m","1H"]) studies[tf]={pairs:[
    {pair:"SMA 7/20",alignment:"Bullish"},{pair:"SMA 7/50",alignment:"Bullish"}
  ]};
  const result=mids.assessMarketDecision({ltp:25820},{studies,structure:{
    "15m":{last_close:25815,nearest_resistance:25800,nearest_support:25720,pattern_bias:"VOLATILITY_COMPRESSION"},
    "1H":{}
  }},{});
  assert.equal(result.state,"BREAKOUT CONFIRMED — RETEST REQUIRED");
  assert.equal(result.bullish_trigger,25800);
  assert.equal(result.bullish_invalidation,25720);
});

test("quote freshness display is human-readable and explicitly not tick verification", () => {
  const label=mids.freshnessLabel(new Date().toISOString());
  assert.match(label,/Recent timestamp/);
  assert.match(label,/not tick verification/);
});

\ntest("daily recommendation report displays all three target states and capital result only from recorded option returns", () => {
  const day = new Date().toLocaleDateString("en-CA", {timeZone:"Asia/Kolkata"});
  const report = mids.formatDailyRecommendations("NIFTY", {items:[{
    date:day, recommendation:"BUY CALL", timeframe:"intraday", status:"target_2_hit",
    option:{symbol:"NIFTY CE",entry_price:100,stop_loss:80,exit_price:150,target_1:120,target_2:140,target_3:160},
    t1_hit:true,t2_hit:true,t3_hit:false,sl_hit:false,pnl_pct:50
  }]}, day);
  assert.match(report,/T1 HIT/);
  assert.match(report,/T2 HIT/);
  assert.match(report,/T3 NOT HIT|T3 Not confirmed/);
  assert.match(report,/₹10,000/);
  assert.match(report,/₹20,000 summary/);
});
