#!/usr/bin/env python3
"""Isolated NIFTY intraday strategy research. Read-only Upstox candles; never changes live rules."""
from __future__ import annotations
import argparse, json, math, sqlite3, sys, time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path("/home/ubuntu/CA-Trader")
sys.path.insert(0, str(ROOT))

def build_frame(rows):
    import pandas as pd
    df = pd.DataFrame(rows)
    required = {"timestamp", "open", "high", "low", "close"}
    if not required.issubset(df.columns):
        raise RuntimeError("Upstox candles missing required columns: " + str(sorted(required - set(df.columns))))
    df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True, errors="coerce").dt.tz_convert("Asia/Kolkata")
    for k in ("open", "high", "low", "close"):
        df[k] = pd.to_numeric(df[k], errors="coerce")
    df = df.dropna(subset=["timestamp", "open", "high", "low", "close"])
    df = df.sort_values("timestamp").drop_duplicates("timestamp").reset_index(drop=True)
    return df

def add_features(df):
    import numpy as np
    x = df.copy()
    c, h, l = x.close, x.high, x.low
    x["ema9"] = c.ewm(span=9, adjust=False).mean()
    x["ema21"] = c.ewm(span=21, adjust=False).mean()
    x["ema50"] = c.ewm(span=50, adjust=False).mean()
    delta = c.diff()
    gain = delta.clip(lower=0).ewm(alpha=1/14, adjust=False, min_periods=14).mean()
    loss = (-delta.clip(upper=0)).ewm(alpha=1/14, adjust=False, min_periods=14).mean()
    rs = gain / loss.replace(0, np.nan)
    x["rsi"] = 100 - 100 / (1 + rs)
    prev = c.shift(1)
    tr = pd.concat([h-l, (h-prev).abs(), (l-prev).abs()], axis=1).max(axis=1)
    x["atr"] = tr.ewm(alpha=1/14, adjust=False, min_periods=14).mean()
    up = h.diff()
    down = -l.diff()
    plus_dm = up.where((up > down) & (up > 0), 0.0)
    minus_dm = down.where((down > up) & (down > 0), 0.0)
    plus_di = 100 * plus_dm.ewm(alpha=1/14, adjust=False, min_periods=14).mean() / x["atr"].replace(0, np.nan)
    minus_di = 100 * minus_dm.ewm(alpha=1/14, adjust=False, min_periods=14).mean() / x["atr"].replace(0, np.nan)
    dx = 100 * (plus_di - minus_di).abs() / (plus_di + minus_di).replace(0, np.nan)
    x["adx"] = dx.ewm(alpha=1/14, adjust=False, min_periods=14).mean()
    macd = c.ewm(span=12, adjust=False).mean() - c.ewm(span=26, adjust=False).mean()
    x["macd_hist"] = macd - macd.ewm(span=9, adjust=False).mean()
    mid = c.rolling(20, min_periods=20).mean()
    sd = c.rolling(20, min_periods=20).std(ddof=0)
    x["bb_hi"] = mid + 2 * sd
    x["bb_lo"] = mid - 2 * sd
    x["don_hi10"] = h.rolling(10, min_periods=10).max().shift(1)
    x["don_lo10"] = l.rolling(10, min_periods=10).min().shift(1)
    x["don_hi20"] = h.rolling(20, min_periods=20).max().shift(1)
    x["don_lo20"] = l.rolling(20, min_periods=20).min().shift(1)
    x["don_hi30"] = h.rolling(30, min_periods=30).max().shift(1)
    x["don_lo30"] = l.rolling(30, min_periods=30).min().shift(1)
    # Index feeds frequently have zero volume; VWAP is deliberately excluded from this research score.
    x["trend_score"] = (
        np.where(x.ema9 > x.ema21, 30.0, -30.0)
        + np.where(x.ema21 > x.ema50, 25.0, -25.0)
        + ((x.close - x.ema21) / x.atr.replace(0, np.nan) * 30).clip(-30, 30)
    )
    x["momentum_score"] = (((x.rsi - 50) * 2) + np.where(x.macd_hist > 0, 15.0, -15.0)).clip(-100, 100)
    x["structure_score"] = np.where(x.close > x.don_hi20, 75.0, np.where(x.close < x.don_lo20, -75.0, 0.0))
    return x.replace([np.inf, -np.inf], np.nan)

def signal_for(df, cfg):
    import numpy as np
    n = len(df); sig = np.zeros(n, dtype=np.int8)
    c, o, h, l = (df[k].to_numpy(dtype=float) for k in ("close","open","high","low"))
    e9,e21,e50 = (df[k].to_numpy(dtype=float) for k in ("ema9","ema21","ema50"))
    rsi,adx,atr = (df[k].to_numpy(dtype=float) for k in ("rsi","adx","atr"))
    hist = df.macd_hist.to_numpy(dtype=float)
    fam = cfg["family"]
    if fam == "weighted":
        w = cfg["weights"]
        score = w[0]*df.trend_score.to_numpy() + w[1]*df.momentum_score.to_numpy() + w[2]*df.structure_score.to_numpy()
        gate = cfg["gate"]
        sig[1:] = np.where((score[1:] >= gate) & (score[:-1] < gate), 1,
                    np.where((score[1:] <= -gate) & (score[:-1] > -gate), -1, 0))
    elif fam == "breakout":
        hi = df["don_hi"+str(cfg["lookback"])].to_numpy(dtype=float)
        lo = df["don_lo"+str(cfg["lookback"])].to_numpy(dtype=float)
        long = (c > hi) & (e21 > e50) & (adx >= cfg["adx"])
        short = (c < lo) & (e21 < e50) & (adx >= cfg["adx"])
        sig[1:] = np.where(long[1:] & ~long[:-1], 1, np.where(short[1:] & ~short[:-1], -1, 0))
    elif fam == "pullback":
        long = (e21 > e50) & (l <= e21) & (c > e9) & (rsi >= cfg["rsi_min"]) & (rsi < 72) & (adx >= cfg["adx"])
        short = (e21 < e50) & (h >= e21) & (c < e9) & (rsi <= 100-cfg["rsi_min"]) & (rsi > 28) & (adx >= cfg["adx"])
        sig[1:] = np.where(long[1:] & ~long[:-1], 1, np.where(short[1:] & ~short[:-1], -1, 0))
    elif fam == "reversion":
        long = (c > df.bb_lo.to_numpy()) & (np.roll(c,1) <= np.roll(df.bb_lo.to_numpy(),1)) & (rsi <= cfg["rsi_low"])
        short = (c < df.bb_hi.to_numpy()) & (np.roll(c,1) >= np.roll(df.bb_hi.to_numpy(),1)) & (rsi >= 100-cfg["rsi_low"])
        sig[1:] = np.where(long[1:], 1, np.where(short[1:], -1, 0))
    elif fam == "ema_cross":
        long = (e9 > e21) & (np.roll(e9,1) <= np.roll(e21,1)) & (e21 > e50) & (adx >= cfg["adx"]) & (hist > 0)
        short = (e9 < e21) & (np.roll(e9,1) >= np.roll(e21,1)) & (e21 < e50) & (adx >= cfg["adx"]) & (hist < 0)
        sig[1:] = np.where(long[1:], 1, np.where(short[1:], -1, 0))
    return sig

def backtest(df, sig, lo, hi, cfg, cost):
    """Point-in-time replay. Entries and exits are constrained to one exchange session."""
    trades=[]; i=max(lo, 55); hi=min(hi, len(df)-1); next_free=i
    opens=df.open.to_numpy(float); highs=df.high.to_numpy(float); lows=df.low.to_numpy(float)
    closes=df.close.to_numpy(float); atrs=df.atr.to_numpy(float)
    # Index candles are timestamped at bar open in Asia/Kolkata. Precompute last bar per session.
    session_dates=[pd.Timestamp(t).date() for t in df.timestamp]
    session_last={}
    for idx, day in enumerate(session_dates):
        session_last[day]=idx
    for k in range(i, hi-1):
        if k < next_free or sig[k] == 0 or not math.isfinite(atrs[k]) or atrs[k] <= 0:
            continue
        side=int(sig[k]); entry_i=k+1
        # Do not let a signal on the final bar of one session fill at the next session's open.
        if session_dates[entry_i] != session_dates[k]:
            continue
        entry=opens[entry_i]
        risk=max(atrs[k]*cfg["sl_atr"], 0.05)
        stop=entry-side*risk; target=entry+side*risk*cfg["rr"]
        session_end=min(hi-1, session_last[session_dates[entry_i]])
        hold_end=min(hi-1, entry_i+cfg["hold"])
        last=min(session_end, hold_end)
        exit_px=closes[last]; exit_i=last
        reason="session_end" if session_end < hold_end else "time"
        for j in range(entry_i,last+1):
            stop_hit = lows[j] <= stop if side==1 else highs[j] >= stop
            target_hit = highs[j] >= target if side==1 else lows[j] <= target
            # Conservative same-candle ordering: stop is assumed before target.
            if stop_hit:
                exit_px=stop; exit_i=j; reason="stop"; break
            if target_hit:
                exit_px=target; exit_i=j; reason="target"; break
        gross=side*(exit_px-entry); net=gross-cost
        holding_bars=exit_i-entry_i+1
        trades.append({"entry_time":str(df.timestamp.iloc[entry_i]),"exit_time":str(df.timestamp.iloc[exit_i]),
                       "side":"LONG" if side==1 else "SHORT","entry":round(float(entry),2),
                       "exit":round(float(exit_px),2),"gross_points":round(float(gross),2),
                       "net_points":round(float(net),2),"r":round(float(net/risk),3),
                       "holding_bars":holding_bars,"reason":reason})
        next_free=exit_i+1
    if not trades:
        return {"trades":0,"win_pct":None,"expectancy_r":None,"expectancy_points":None,
                "profit_factor":None,"max_drawdown_r":None,"avg_holding_bars":None,
                "session_end_exits":0,"overnight_trades":0}
    vals=[t["r"] for t in trades]; pts=[t["net_points"] for t in trades]
    wins=sum(v>0 for v in vals); gains=sum(v for v in vals if v>0); losses=-sum(v for v in vals if v<0)
    eq=[]; run=0.0
    for v in vals: run+=v; eq.append(run)
    peak=-1e99; dd=0.0
    for v in eq: peak=max(peak,v); dd=min(dd,v-peak)
    overnight=sum(1 for t in trades if pd.Timestamp(t["entry_time"]).date()!=pd.Timestamp(t["exit_time"]).date())
    return {"trades":len(trades),"win_pct":round(100*wins/len(trades),2),
            "expectancy_r":round(sum(vals)/len(vals),4),"expectancy_points":round(sum(pts)/len(pts),2),
            "profit_factor":round(gains/losses,3) if losses else None,"max_drawdown_r":round(dd,2),
            "avg_holding_bars":round(sum(t["holding_bars"] for t in trades)/len(trades),2),
            "session_end_exits":sum(t["reason"]=="session_end" for t in trades),
            "overnight_trades":overnight,"trade_sample":trades[:3]}

def configs(tf):
    out=[]
    weights=[(0.50,0.30,0.20),(0.40,0.40,0.20),(0.35,0.25,0.40),(0.60,0.25,0.15)]
    holdset=(12,24) if tf=="5m" else (6,12)
    for w in weights:
        for gate in (35,45,55):
            for sl in (1.0,1.4):
                for rr in (1.0,1.5):
                    for hold in holdset:
                        out.append({"family":"weighted","weights":w,"gate":gate,"sl_atr":sl,"rr":rr,"hold":hold,"tf":tf})
    for lb in (10,20,30):
        for ax in (15,20,25):
            for rr in (1.0,1.5):
                out.append({"family":"breakout","lookback":lb,"adx":ax,"sl_atr":1.2,"rr":rr,"hold":holdset[-1],"tf":tf})
    for rmin in (48,52,56):
        for ax in (15,20):
            for rr in (1.0,1.5):
                out.append({"family":"pullback","rsi_min":rmin,"adx":ax,"sl_atr":1.1,"rr":rr,"hold":holdset[-1],"tf":tf})
    for rlo in (28,32):
        for rr in (1.0,1.5):
            out.append({"family":"reversion","rsi_low":rlo,"sl_atr":1.0,"rr":rr,"hold":holdset[0],"tf":tf})
    for ax in (15,20,25):
        for rr in (1.0,1.5):
            out.append({"family":"ema_cross","adx":ax,"sl_atr":1.2,"rr":rr,"hold":holdset[-1],"tf":tf})
    return out

def summarize_news(db_path):
    # app_events is explicitly a 14-day operational event feed, not a one-year news archive.
    out={"available":False,"rows":0,"coverage":"No validated one-year point-in-time news archive"}
    try:
        con=sqlite3.connect("file:"+str(db_path)+"?mode=ro",uri=True,timeout=3)
        con.execute("PRAGMA query_only=ON")
        tables={r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "app_events" in tables:
            cols={r[1] for r in con.execute("PRAGMA table_info(app_events)")}
            if {"ts","kind","title"}.issubset(cols):
                row=con.execute("SELECT COUNT(*),MIN(ts),MAX(ts) FROM app_events WHERE kind='news'").fetchone()
                out={"available":bool(row[0]),"rows":int(row[0]),"first":row[1],"last":row[2],
                     "coverage":"Operational app_events feed is normally retained for 14 days; this is not full-year news history"}
        con.close()
    except Exception as e:
        out["note"]=str(e)[:180]
    return out

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--days",type=int,default=365)
    ap.add_argument("--symbol",default="NIFTY")
    ap.add_argument("--cost-points",type=float,default=2.0,help="round-trip index-points friction stress assumption")
    ap.add_argument("--report",default="/tmp/mids_research_result.json")
    args=ap.parse_args()
    t0=time.time()
    import app as A
    report={"generated_utc":datetime.now(timezone.utc).isoformat(),"symbol":args.symbol,"source":"Upstox V3 historical index candles",
            "days_requested":args.days,"cost_points_round_trip":args.cost_points,"scope":"Underlying index-direction research only; not option-premium P&L",
            "news_archive":summarize_news(ROOT/"ca_trader.sqlite3"),"timeframes":{}}
    for tf in ("5m","15m"):
        print(f"FETCH {args.symbol} {tf} {args.days} days",flush=True)
        raw=A.UPSTOX.candles_v3(args.symbol,tf,args.days)
        df=add_features(build_frame(raw))
        if len(df)<500: raise RuntimeError(f"Only {len(df)} {tf} candles returned; not enough for a credible one-year test")
        split=int(len(df)*0.70)
        all_results=[]
        for cfg in configs(tf):
            sig=signal_for(df,cfg)
            train=backtest(df,sig,55,split,cfg,args.cost_points)
            test=backtest(df,sig,split,len(df)-1,cfg,args.cost_points)
            all_results.append({"config":cfg,"train":train,"unseen_test":test})
        eligible=[r for r in all_results if r["train"]["trades"]>=15 and r["train"]["expectancy_r"] is not None]
        selected=sorted(eligible,key=lambda r:r["train"]["expectancy_r"],reverse=True)[:10]
        exploratory=sorted([r for r in all_results if r["unseen_test"]["trades"]>=20 and r["unseen_test"]["expectancy_r"] is not None],
                           key=lambda r:r["unseen_test"]["expectancy_r"],reverse=True)[:5]
        # Cost sensitivity is evaluated only on candidates selected from training data, never by holdout ranking.
        cost_sensitivity=[]
        for row in selected:
            cfg=row["config"]; sig=signal_for(df,cfg)
            sensitivity={}
            for friction in sorted(set([args.cost_points, args.cost_points+2.0, args.cost_points+4.0])):
                sensitivity[str(round(friction,2))]=backtest(df,sig,split,len(df)-1,cfg,friction)
            cost_sensitivity.append({"config":cfg,"unseen_cost_sensitivity":sensitivity})
        report["timeframes"][tf]={
          "candles":len(df),"first_ist":str(df.timestamp.iloc[0]),"last_ist":str(df.timestamp.iloc[-1]),
          "split":"First 70% train / last 30% unseen chronological holdout",
          "session_policy":"No overnight positions; no entry if next candle is a different session; any open position exits at session's last candle",
          "configurations_tested":len(all_results),
          "train_selected_top10_with_unseen_results":selected,
          "cost_sensitivity_for_train_selected_top10":cost_sensitivity,
          "unseen_top5_exploratory_min20_trades_not_for_selection":exploratory}
        print(f"READY {tf}: candles={len(df)} variants={len(all_results)} split={split}/{len(df)-split}",flush=True)
    report["elapsed_seconds"]=round(time.time()-t0,1)
    Path(args.report).write_text(json.dumps(report,indent=2,default=str),encoding="utf-8")
    print("MIDS_RESEARCH_JSON_BEGIN",flush=True)
    print(json.dumps(report,default=str),flush=True)
    print("MIDS_RESEARCH_JSON_END",flush=True)
    print(f"REPORT_WRITTEN {args.report} elapsed={report['elapsed_seconds']}s",flush=True)

if __name__=="__main__":
    import pandas as pd
    main()
