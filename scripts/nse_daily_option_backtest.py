#!/usr/bin/env python3
"""NSE EOD option-chain replay for NIFTY. Isolated research; never submits orders."""
from __future__ import annotations
import json, math, sys, time, os
from pathlib import Path
from datetime import datetime, date, timedelta, timezone
import requests

ROOT=Path("/home/ubuntu/CA-Trader")
sys.path.insert(0,str(ROOT))
NSE_URL="https://www.nseindia.in/api/historicalOR/foCPV"
CACHE=Path("/tmp/mids_nse_chain_cache")
HEADERS={
 "User-Agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
 "Accept":"application/json, text/javascript, */*; q=0.01",
 "Accept-Language":"en-US,en;q=0.9",
 "Referer":"https://www.nseindia.in/report-detail/fo_eq_security",
 "Connection":"keep-alive"
}
CAPITAL=20000.0
RISK_PER_TRADE=2000.0
STOP_PCT=0.20
TARGET_PCT=0.30
SLIPPAGE=0.005

def fmt(d:date)->str: return d.strftime("%d-%m-%Y")
def parse_expiry(d:date)->str: return d.strftime("%d-%b-%Y")

def weekly_expiry(d:date,trading:set[date])->date:
    # NIFTY weekly Tuesday expiry effective from Sep 2025.
    days=(1-d.weekday())%7
    target=d+timedelta(days=days)
    if target in trading: return target
    # Do not mistake the end of the downloaded sample for an exchange holiday.
    if trading and target>max(trading): return target
    before=[x for x in trading if d<=x<target]
    return max(before) if before else target

def load_daily():
    import pandas as pd
    import app as A
    raw=A.UPSTOX.candles_v3("NIFTY","1D",365)
    x=pd.DataFrame(raw)
    need={"timestamp","open","high","low","close"}
    if not need.issubset(x.columns): raise RuntimeError("NIFTY daily feed is missing required columns")
    x["timestamp"]=pd.to_datetime(x.timestamp,utc=True,errors="coerce").dt.tz_convert("Asia/Kolkata")
    for c in ("open","high","low","close"): x[c]=pd.to_numeric(x[c],errors="coerce")
    x=x.dropna(subset=["timestamp","open","high","low","close"]).sort_values("timestamp").drop_duplicates("timestamp").reset_index(drop=True)
    x["date"]=x.timestamp.dt.date
    for n in (7,20,50): x[f"sma{n}"]=x.close.rolling(n,min_periods=n).mean()
    delta=x.close.diff()
    gain=delta.clip(lower=0).ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    loss=(-delta.clip(upper=0)).ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    x["rsi"]=100-100/(1+gain/loss.replace(0,float("nan")))
    x["rsi_slope3"]=x.rsi-x.rsi.shift(3)
    prev=x.close.shift(1)
    import numpy as np
    tr=pd.concat([x.high-x.low,(x.high-prev).abs(),(x.low-prev).abs()],axis=1).max(axis=1)
    x["atr"]=tr.ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    x["prior_high20"]=x.high.rolling(20,min_periods=20).max().shift(1)
    x["prior_low20"]=x.low.rolling(20,min_periods=20).min().shift(1)
    return x

def fetch_chain(session:requests.Session,day:date,expiry:date,side:str)->list[dict]:
    CACHE.mkdir(parents=True,exist_ok=True)
    path=CACHE/f"{day:%Y%m%d}_{expiry:%Y%m%d}_{side}.json"
    if path.exists():
        try:
            obj=json.loads(path.read_text(encoding="utf-8"))
            if isinstance(obj,list): return obj
        except Exception: pass
    params={"from":fmt(day),"to":fmt(day),"instrumentType":"OPTIDX","symbol":"NIFTY",
            "year":str(day.year),"expiryDate":parse_expiry(expiry),"optionType":side}
    last=None
    for attempt in range(5):
        try:
            r=session.get(NSE_URL,params=params,headers=HEADERS,timeout=35)
            if r.status_code in (403,429,500,502,503,504):
                last=f"HTTP {r.status_code}"
                time.sleep(min(8,0.7*(2**attempt))); continue
            r.raise_for_status()
            payload=r.json()
            rows=payload.get("data") or []
            clean=[row for row in rows if str(row.get("FH_TIMESTAMP",""))==day.strftime("%d-%b-%Y")]
            path.write_text(json.dumps(clean,separators=(",",":")),encoding="utf-8")
            time.sleep(0.25)
            return clean
        except Exception as e:
            last=str(e)[:220]
            time.sleep(min(8,0.7*(2**attempt)))
    raise RuntimeError(f"NSE chain fetch failed for {day} {expiry} {side}: {last}")

def num(row,key,default=0.0):
    try:
        v=float(row.get(key,default))
        return v if math.isfinite(v) else default
    except Exception: return default

def oi_walls(rows,spot):
    calls=[r for r in rows if r.get("FH_OPTION_TYPE")=="CE" and num(r,"FH_STRIKE_PRICE")>=spot and num(r,"FH_OPEN_INT")>0]
    puts=[r for r in rows if r.get("FH_OPTION_TYPE")=="PE" and num(r,"FH_STRIKE_PRICE")<=spot and num(r,"FH_OPEN_INT")>0]
    # Restrict to nearby OI to avoid distant inactive contracts dominating.
    calls=[r for r in calls if num(r,"FH_STRIKE_PRICE")<=spot*1.04]
    puts=[r for r in puts if num(r,"FH_STRIKE_PRICE")>=spot*0.96]
    res=max(calls,key=lambda r:num(r,"FH_OPEN_INT")) if calls else None
    sup=max(puts,key=lambda r:num(r,"FH_OPEN_INT")) if puts else None
    return (num(sup,"FH_STRIKE_PRICE",float("nan")) if sup else float("nan"),
            num(res,"FH_STRIKE_PRICE",float("nan")) if res else float("nan"),
            num(sup,"FH_OPEN_INT") if sup else 0,
            num(res,"FH_OPEN_INT") if res else 0)

def select_contract(rows,side,spot,moneyness):
    candidates=[r for r in rows if r.get("FH_OPTION_TYPE")==side and num(r,"FH_OPEN_INT")>0 and num(r,"FH_TOT_TRADED_QTY")>0]
    if not candidates: return None
    strikes=sorted({num(r,"FH_STRIKE_PRICE") for r in candidates})
    if side=="CE":
        atm=min(strikes,key=lambda k:abs(k-spot))
        strike=atm if moneyness=="ATM" else (atm+50 if atm+50 in strikes else None)
    else:
        atm=min(strikes,key=lambda k:abs(k-spot))
        strike=atm if moneyness=="ATM" else (atm-50 if atm-50 in strikes else None)
    if strike is None: return None
    return next((r for r in candidates if num(r,"FH_STRIKE_PRICE")==strike),None)

def fee_model(buy_turnover,sell_turnover,trade_day):
    # Date-sensitive Upstox/NSE schedules: exchange charge changed 1-Mar-2026; STT changed 1-Apr-2026.
    brokerage=40.0
    exchange_rate=0.0003503 if trade_day<date(2026,3,1) else 0.0003553
    stt_rate=0.0010 if trade_day<date(2026,4,1) else 0.0015
    exchange=exchange_rate*(buy_turnover+sell_turnover)
    ipft=0.50/100000.0*(buy_turnover+sell_turnover)
    sebi=10.0/10000000.0*(buy_turnover+sell_turnover)
    stt=stt_rate*sell_turnover
    stamp=0.00003*buy_turnover
    gst=0.18*(brokerage+exchange+ipft+sebi)
    return brokerage+exchange+ipft+sebi+stt+stamp+gst

def signals(x):
    import numpy as np
    out={k:np.zeros(len(x),dtype=int) for k in ("ma20","ma50","ma_both","trend_rsi","trend_break")}
    for i in range(1,len(x)):
        p=x.iloc[i-1]; q=x.iloc[i]
        vals=[p.sma7,p.sma20,p.sma50,q.sma7,q.sma20,q.sma50]
        if any(not math.isfinite(float(v)) for v in vals): continue
        def cross(ref):
            if p.sma7<=getattr(p,ref) and q.sma7>getattr(q,ref): return 1
            if p.sma7>=getattr(p,ref) and q.sma7<getattr(q,ref): return -1
            return 0
        c20,c50=cross("sma20"),cross("sma50")
        out["ma20"][i]=c20
        out["ma50"][i]=c50
        out["ma_both"][i]=c20 if c20!=0 and c20==c50 else 0
        bull=(q.sma7>q.sma20>q.sma50)
        bear=(q.sma7<q.sma20<q.sma50)
        rsi=float(q.rsi) if math.isfinite(float(q.rsi)) else float("nan")
        slope=float(q.rsi_slope3) if math.isfinite(float(q.rsi_slope3)) else 0
        bull_rsi=(rsi>=60) or (30<=rsi<=50 and slope>=3)
        bear_rsi=(rsi<=40) or (50<=rsi<=70 and slope<=-3)
        out["trend_rsi"][i]=1 if bull and bull_rsi else (-1 if bear and bear_rsi else 0)
        if bull and q.close>q.prior_high20 and rsi>=55: out["trend_break"][i]=1
        elif bear and q.close<q.prior_low20 and rsi<=45: out["trend_break"][i]=-1
    return out

def summarize(trades,skipped):
    if not trades:
        return {"trades":0,"win_rate_pct":None,"net_pnl_inr":0,"ending_capital_inr":CAPITAL,
                "return_pct":0,"profit_factor":None,"max_drawdown_inr":0,"skipped":skipped}
    net=[t["net_pnl"] for t in trades]
    upper=[t["target_first_net_pnl"] for t in trades]
    wins=[v for v in net if v>0]; losses=[v for v in net if v<0]
    upper_wins=[v for v in upper if v>0]
    equity=CAPITAL; peak=CAPITAL; maxdd=0
    for v in net:
        equity+=v; peak=max(peak,equity); maxdd=max(maxdd,peak-equity)
    return {"trades":len(trades),"wins":len(wins),"losses":len(losses),
      "win_rate_pct":round(100*len(wins)/len(trades),2),
      "gross_pnl_inr":round(sum(t["gross_pnl"] for t in trades),2),
      "total_charges_inr":round(sum(t["charges"] for t in trades),2),
      "net_pnl_inr":round(sum(net),2),"ending_capital_inr":round(equity,2),
      "return_pct":round((equity/CAPITAL-1)*100,2),
      "profit_factor":round(sum(wins)/abs(sum(losses)),3) if losses else None,
      "avg_net_per_trade_inr":round(sum(net)/len(net),2),
      "avg_winner_inr":round(sum(wins)/len(wins),2) if wins else 0,
      "avg_loser_inr":round(sum(losses)/len(losses),2) if losses else 0,
      "max_drawdown_inr":round(maxdd,2),
      "ambiguous_both_hit_trades":sum(bool(t["both_stop_and_target_touched"]) for t in trades),
      "target_first_upper_bound_win_rate_pct":round(100*len(upper_wins)/len(upper),2),
      "target_first_upper_bound_net_pnl_inr":round(sum(upper),2),
      "trades_meeting_5000_target":sum(net)>5000,
      "skipped":skipped}

def run_variant(x,sig,chain_map,oi_filter,moneyness,skip_expiry_day):
    trades=[]; skipped={"missing_prior_chain":0,"missing_entry_chain":0,"missing_wall":0,
      "oi_room_filter":0,"contract_missing_or_illiquid":0,"premium_out_of_budget_or_risk":0,"bad_open":0,"expiry_day_skipped":0}
    equity=CAPITAL
    dates=list(x.date)
    for i in range(1,len(x)-1):
        side=int(sig[i])
        if side==0: continue
        signal=x.iloc[i]; entry=x.iloc[i+1]
        signal_day=signal.date; entry_day=entry.date
        # The expiry selected for the entry session is used for previous-close OI as well.
        expiry=weekly_expiry(entry_day,set(dates))
        if skip_expiry_day and entry_day==expiry:
            skipped["expiry_day_skipped"]+=1; continue
        prior_rows=chain_map.get((signal_day,expiry))
        entry_rows=chain_map.get((entry_day,expiry))
        if prior_rows is None: skipped["missing_prior_chain"]+=1; continue
        if entry_rows is None: skipped["missing_entry_chain"]+=1; continue
        spot=float(signal.close); atr=float(signal.atr) if math.isfinite(float(signal.atr)) else 0
        if atr<=0: continue
        support,resistance,put_oi,call_oi=oi_walls(prior_rows,spot)
        if not math.isfinite(support) or not math.isfinite(resistance):
            skipped["missing_wall"]+=1
            if oi_filter: continue
        if oi_filter:
            if side==1 and (not math.isfinite(resistance) or resistance-spot<0.75*atr):
                skipped["oi_room_filter"]+=1; continue
            if side==-1 and (not math.isfinite(support) or spot-support<0.75*atr):
                skipped["oi_room_filter"]+=1; continue
        opt_side="CE" if side==1 else "PE"
        contract=select_contract(entry_rows,opt_side,spot,moneyness)
        if contract is None:
            skipped["contract_missing_or_illiquid"]+=1; continue
        lot=max(1,int(num(contract,"FH_MARKET_LOT",1)))
        raw_entry=num(contract,"FH_OPENING_PRICE")
        high=num(contract,"FH_TRADE_HIGH_PRICE")
        low=num(contract,"FH_TRADE_LOW_PRICE")
        close=num(contract,"FH_CLOSING_PRICE")
        volume=num(contract,"FH_TOT_TRADED_QTY")
        if raw_entry<=0 or high<=0 or low<0 or close<0:
            skipped["bad_open"]+=1; continue
        # Adverse 0.5% slippage each side.
        entry_p=raw_entry*(1+SLIPPAGE)
        unit_cost=entry_p*lot
        if entry_p*lot>equity or entry_p*lot>CAPITAL:
            skipped["premium_out_of_budget_or_risk"]+=1; continue
        risk_one=entry_p*STOP_PCT*lot
        lots=min(int(equity//unit_cost),int(RISK_PER_TRADE//risk_one) if risk_one>0 else 0)
        if lots<1:
            skipped["premium_out_of_budget_or_risk"]+=1; continue
        stop=entry_p*(1-STOP_PCT); target=entry_p*(1+TARGET_PCT)
        stop_hit=low<=stop; target_hit=high>=target; both_hit=stop_hit and target_hit
        # Conservative report uses stop-first. An upper-bound sensitivity uses target-first on ambiguous candles.
        if stop_hit:
            raw_exit=stop; reason="both_stop_first" if both_hit else "stop"
        elif target_hit:
            raw_exit=target; reason="target"
        else:
            raw_exit=close; reason="day_close"
        if target_hit:
            optimistic_raw_exit=target
        elif stop_hit:
            optimistic_raw_exit=stop
        else:
            optimistic_raw_exit=close
        exit_p=raw_exit*(1-SLIPPAGE)
        optimistic_exit_p=optimistic_raw_exit*(1-SLIPPAGE)
        buy_turn=entry_p*lot*lots
        sell_turn=exit_p*lot*lots
        optimistic_sell_turn=optimistic_exit_p*lot*lots
        charges=fee_model(buy_turn,sell_turn,entry_day)
        optimistic_charges=fee_model(buy_turn,optimistic_sell_turn,entry_day)
        gross=(exit_p-entry_p)*lot*lots
        net=gross-charges
        optimistic_net=(optimistic_exit_p-entry_p)*lot*lots-optimistic_charges
        trades.append({"signal_date":str(signal_day),"entry_date":str(entry_day),"expiry":str(expiry),
          "direction":"CALL" if side==1 else "PUT","strategy_side":side,"moneyness":moneyness,
          "oi_filter":oi_filter,"strike":int(num(contract,"FH_STRIKE_PRICE")),"lot_size":lot,
          "lots":lots,"option_open":round(raw_entry,2),"option_high":round(high,2),
          "option_low":round(low,2),"option_close":round(close,2),"entry_fill":round(entry_p,2),
          "exit_fill":round(exit_p,2),"exit_reason":reason,"support_oi_strike":support,
          "resistance_oi_strike":resistance,"put_oi":put_oi,"call_oi":call_oi,
          "underlying_signal_close":round(spot,2),"underlying_entry_open":round(float(entry.open),2),
          "gross_pnl":round(gross,2),"charges":round(charges,2),"net_pnl":round(net,2),
          "both_stop_and_target_touched":both_hit,"target_first_net_pnl":round(optimistic_net,2),
          "target_first_exit_fill":round(optimistic_exit_p,2),
          "capital_deployed":round(buy_turn,2),"volume_units":volume})
        equity+=net
    return summarize(trades,skipped),trades

def main():
    import argparse
    p=argparse.ArgumentParser()
    p.add_argument("--sessions",type=int,default=230)
    p.add_argument("--report",default="/tmp/mids_nse_option_backtest.json")
    a=p.parse_args()
    t0=time.time()
    print("FETCHING NIFTY daily candles from Upstox",flush=True)
    x=load_daily()
    # Tuesday weekly expiry regime applies to all 2026 sample dates.
    eligible=[i for i,d in enumerate(x.date) if d>=date(2026,1,1)]
    if len(eligible)<a.sessions+2: raise RuntimeError("Not enough 2026 trading sessions for requested sample")
    start=eligible[-(a.sessions+1)]
    x=x.iloc[start:].reset_index(drop=True)
    dates=list(x.date); trading=set(dates)
    print(f"UNDERLYING_DAILY sessions={len(x)} from={dates[0]} to={dates[-1]}",flush=True)
    sigs=signals(x)
    signal_dates=[]
    for name,sig in sigs.items():
        ids=[i for i in range(len(sig)-1) if sig[i]!=0]
        print(f"SIGNALS {name} count={len(ids)}",flush=True)
        signal_dates.extend(ids)
    needed=set()
    for i in set(signal_dates):
        entry_day=dates[i+1]
        expiry=weekly_expiry(entry_day,trading)
        needed.add((dates[i],expiry)); needed.add((entry_day,expiry))
    print(f"UNIQUE_NSE_CHAIN_KEYS={len(needed)}; expected_requests={len(needed)*2}",flush=True)
    session=requests.Session()
    chain_map={}
    for j,(d,e) in enumerate(sorted(needed)):
        ce=fetch_chain(session,d,e,"CE")
        pe=fetch_chain(session,d,e,"PE")
        chain_map[(d,e)]=ce+pe
        if (j+1)%10==0 or j+1==len(needed):
            print(f"CHAIN_PROGRESS {j+1}/{len(needed)} day={d} expiry={e} CE={len(ce)} PE={len(pe)}",flush=True)
    variants={}
    all_trades={}
    for name,sig in sigs.items():
        for oi_filter in (False,True):
            for money in ("ATM","OTM1"):
                for skip_expiry in (False,True):
                    key=f"{name}|{'OI' if oi_filter else 'NO_OI'}|{money}|{'NO_EXPIRY_DAY' if skip_expiry else 'ALLOW_EXPIRY_DAY'}"
                    metrics,trades=run_variant(x,sig,chain_map,oi_filter,money,skip_expiry)
                    variants[key]=metrics; all_trades[key]=trades
                    print(f"RESULT {key} trades={metrics['trades']} win={metrics['win_rate_pct']} net={metrics['net_pnl_inr']} roi={metrics.get('return_pct')} PF={metrics['profit_factor']} DD={metrics.get('max_drawdown_inr')} both={metrics.get('ambiguous_both_hit_trades',0)} target_first_win={metrics.get('target_first_upper_bound_win_rate_pct')} target_first_net={metrics.get('target_first_upper_bound_net_pnl_inr')} skipped_expiry={metrics['skipped'].get('expiry_day_skipped',0)}",flush=True)
    report={"generated_utc":datetime.now(timezone.utc).isoformat(),"instrument":"NIFTY index options",
      "source":"NSE historical contract-wise daily option OHLCV and OI endpoint; Upstox historical NIFTY daily candles",
      "sample_sessions":len(x),"first_date":str(dates[0]),"last_date":str(dates[-1]),
      "expiry_schedule":"Tuesday weekly expiry for sample dates from 1-Apr-2026; non-trading Tuesday rolls back to prior NIFTY trading session",
      "method":"Daily signal at close t; next session option open entry; ATM or exactly one ₹50 strike OTM selected using prior close; prior-close OI walls only; intraday stop/target inferred from daily option OHLC; exit by same-session close",
      "risk":"Initial capital ₹20,000; one day only; position premium must fit current equity and capital; risk cap ₹2,000 (10% of starting capital) using 20% premium stop; 30% premium target; 0.5% adverse slippage each side; expiry-day entry tested both included and excluded",
      "fees":"Date-sensitive Upstox option brokerage ₹20 per order, NSE options exchange charge 0.03503% before Mar 1 2026 / 0.03553% from Mar 1, STT 0.10% before Apr 1 2026 / 0.15% from Apr 1 on sell-side premium, stamp duty 0.003% buy-side, IPFT/SEBI and 18% GST approximated; excludes exercise STT because trades are squared off",
      "caveats":["Daily OHLC is not intraday option tick data. It cannot reconstruct 5m entry timing, spread, quote depth or the exact sequence of high and low.",
        "If both the premium stop and target were touched in the same daily candle, stop is assumed first.",
        "OI chain is previous-session end-of-day OI; it is not a historic intraday option chain.",
        "This sample covers 2026-01 onward; exchange fee and STT schedules are applied according to effective dates, and Tuesday expiry applies.",
        "No news/FII/DII archive is included in this premium replay."],
      "variants":variants,"trades":all_trades,"unique_chain_keys":len(needed),
      "api_calls":len(needed)*2,"cache_dir":str(CACHE),"elapsed_seconds":round(time.time()-t0,1)}
    Path(a.report).write_text(json.dumps(report,indent=2,default=str),encoding="utf-8")
    summary={"generated_utc":report["generated_utc"],"sample_sessions":len(x),"first_date":str(dates[0]),"last_date":str(dates[-1]),
      "unique_chain_keys":len(needed),"api_calls":len(needed)*2,"variants":variants,
      "elapsed_seconds":report["elapsed_seconds"],"caveats":report["caveats"]}
    print("MIDS_NSE_OPTIONS_SUMMARY_BEGIN",flush=True)
    print(json.dumps(summary,separators=(",",":"),default=str),flush=True)
    print("MIDS_NSE_OPTIONS_SUMMARY_END",flush=True)
    print("REPORT_WRITTEN "+a.report,flush=True)

if __name__=="__main__": main()
