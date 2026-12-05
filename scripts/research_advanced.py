#!/usr/bin/env python3
"""Isolated multi-factor NIFTY research. Read-only market data; never changes live trade rules."""
from __future__ import annotations
import json, math, sys, time, sqlite3
from pathlib import Path
from datetime import datetime, timezone
ROOT = Path("/home/ubuntu/CA-Trader")
sys.path.insert(0, str(ROOT))

def frame(rows):
    import pandas as pd
    d = pd.DataFrame(rows)
    req = {"timestamp","open","high","low","close"}
    if not req.issubset(d.columns):
        raise RuntimeError("Missing candle columns: " + str(sorted(req-d.columns)))
    d["timestamp"] = pd.to_datetime(d.timestamp, utc=True, errors="coerce").dt.tz_convert("Asia/Kolkata")
    for k in ("open","high","low","close","volume"):
        if k in d: d[k] = pd.to_numeric(d[k], errors="coerce")
    if "volume" not in d: d["volume"] = 0.0
    return d.dropna(subset=["timestamp","open","high","low","close"]).sort_values("timestamp").drop_duplicates("timestamp").reset_index(drop=True)

def features(d):
    import pandas as pd, numpy as np
    x=d.copy(); c,h,l=x.close,x.high,x.low
    x["ema9"]=c.ewm(span=9,adjust=False).mean()
    x["ema21"]=c.ewm(span=21,adjust=False).mean()
    x["ema50"]=c.ewm(span=50,adjust=False).mean()
    delta=c.diff()
    g=delta.clip(lower=0).ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    z=(-delta.clip(upper=0)).ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    x["rsi"]=100-100/(1+g/z.replace(0,np.nan))
    prev=c.shift(1)
    tr=pd.concat([h-l,(h-prev).abs(),(l-prev).abs()],axis=1).max(axis=1)
    x["atr"]=tr.ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    up=h.diff(); dn=-l.diff()
    pdm=up.where((up>dn)&(up>0),0.0); mdm=dn.where((dn>up)&(dn>0),0.0)
    pdi=100*pdm.ewm(alpha=1/14,adjust=False,min_periods=14).mean()/x.atr.replace(0,np.nan)
    mdi=100*mdm.ewm(alpha=1/14,adjust=False,min_periods=14).mean()/x.atr.replace(0,np.nan)
    dx=100*(pdi-mdi).abs()/(pdi+mdi).replace(0,np.nan)
    x["adx"]=dx.ewm(alpha=1/14,adjust=False,min_periods=14).mean()
    x["rsi_slope3"]=x.rsi-x.rsi.shift(3)
    x["don_hi20"]=h.rolling(20,min_periods=20).max().shift(1)
    x["don_lo20"]=l.rolling(20,min_periods=20).min().shift(1)
    # Confirmed engulfing + next-bar follow-through. Signal is recorded only after confirmation candle closes.
    prev_o=x.open.shift(1); prev_c=x.close.shift(1)
    engulf_bear=(prev_c>prev_o)&(x.close<x.open)&(x.open>=prev_c)&(x.close<=prev_o)
    engulf_bull=(prev_c<prev_o)&(x.close>x.open)&(x.open<=prev_c)&(x.close>=prev_o)
    x["bear_engulf_follow"]=engulf_bear.shift(1).fillna(False)&(x.close< x.close.shift(1))
    x["bull_engulf_follow"]=engulf_bull.shift(1).fillna(False)&(x.close> x.close.shift(1))
    # Confirmed HH/HL and LH/LL swing states; pivots are only visible after 3 right-side bars.
    sh=[]; sl=[]; swing_bull=np.zeros(len(x),dtype=bool); swing_bear=np.zeros(len(x),dtype=bool)
    for i in range(6,len(x)):
        p=i-3
        if h.iloc[p]>=h.iloc[p-3:p].max() and h.iloc[p]>h.iloc[p+1:p+4].max():
            sh.append(float(h.iloc[p])); sh=sh[-2:]
        if l.iloc[p]<=l.iloc[p-3:p].min() and l.iloc[p]<l.iloc[p+1:p+4].min():
            sl.append(float(l.iloc[p])); sl=sl[-2:]
        if len(sh)==2 and len(sl)==2:
            swing_bull[i]=(sh[-1]>sh[-2]) and (sl[-1]>sl[-2])
            swing_bear[i]=(sh[-1]<sh[-2]) and (sl[-1]<sl[-2])
    x["swing_bull"]=swing_bull; x["swing_bear"]=swing_bear
    # VWAP is valid only when candle volume is present and positive for the session.
    x["session_date"]=x.timestamp.dt.date
    tp=(x.high+x.low+x.close)/3
    vol=x.volume.fillna(0).clip(lower=0)
    pv=tp*vol
    x["session_pv"]=pv.groupby(x.session_date).cumsum()
    x["session_vol"]=vol.groupby(x.session_date).cumsum()
    x["session_vwap"]=x.session_pv/x.session_vol.replace(0,np.nan)
    x["vwap_valid"]=x.session_vol>0
    return x.replace([np.inf,-np.inf],np.nan)

def daily_sr_context(daily):
    """For each session, expose only levels confirmed and retested before that session starts."""
    import numpy as np
    n=len(daily); sup=np.full(n,np.nan); res=np.full(n,np.nan)
    lows=daily.low.to_numpy(float); highs=daily.high.to_numpy(float); closes=daily.close.to_numpy(float)
    for day in range(8,n):
        known=day-1
        floor=max(3,known-100)
        candidates_s=[]; candidates_r=[]
        for j in range(floor,known-2):
            # Pivot j is confirmed only after j+3, and the known data ends at day-1.
            if j+3>known: continue
            if lows[j] <= min(lows[j-3:j]) and lows[j] < min(lows[j+1:j+4]):
                level=lows[j]; a=lows[j+4:day]; b=highs[j+4:day]
                tol=max(level*0.002,1.0)
                touches=int(((a<=level+tol)&(b>=level-tol)).sum())
                if touches>=3 and level<closes[known]: candidates_s.append((level,touches))
            if highs[j] >= max(highs[j-3:j]) and highs[j] > max(highs[j+1:j+4]):
                level=highs[j]; a=lows[j+4:day]; b=highs[j+4:day]
                tol=max(level*0.002,1.0)
                touches=int(((a<=level+tol)&(b>=level-tol)).sum())
                if touches>=3 and level>closes[known]: candidates_r.append((level,touches))
        if candidates_s: sup[day]=max(candidates_s,key=lambda z:z[0])[0]
        if candidates_r: res[day]=min(candidates_r,key=lambda z:z[0])[0]
    return sup,res

def add_daily_context(intra, daily):
    import pandas as pd
    d=daily.copy()
    d["sma7"]=d.close.rolling(7,min_periods=7).mean()
    d["sma20"]=d.close.rolling(20,min_periods=20).mean()
    d["sma50"]=d.close.rolling(50,min_periods=50).mean()
    d["sma7_prev"]=d.sma7.shift(1)
    d["sma20_prev"]=d.sma20.shift(1)
    d["sma50_prev"]=d.sma50.shift(1)
    d["daily_bull"]=(d.sma7_prev>d.sma20_prev)&(d.sma7_prev>d.sma50_prev)
    d["daily_bear"]=(d.sma7_prev<d.sma20_prev)&(d.sma7_prev<d.sma50_prev)
    d["daily_atr"]=(d.high-d.low).rolling(14,min_periods=14).mean().shift(1)
    # Causal, retested daily swing levels as of the previous completed session.
    sup, res = daily_sr_context(d)
    d["support_level"]=sup
    d["resistance_level"]=res
    d["ctx_date"]=d.timestamp.dt.date
    d["prev_day_open"]=d.open.shift(1)
    d["prev_day_high"]=d.high.shift(1)
    d["prev_day_low"]=d.low.shift(1)
    d["prev_day_close"]=d.close.shift(1)
    cols=["ctx_date","sma7_prev","sma20_prev","sma50_prev","daily_bull","daily_bear","daily_atr",
          "prev_day_open","prev_day_high","prev_day_low","prev_day_close","support_level","resistance_level"]
    ctx=d[cols].dropna(subset=["ctx_date"])
    x=intra.copy()
    x["session_date"]=x.timestamp.dt.date
    x=x.merge(ctx,left_on="session_date",right_on="ctx_date",how="left")
    x["gap_pts"]=x.groupby("session_date").open.transform("first")-x.prev_day_close
    x["gap_atr"]=x.gap_pts/x.daily_atr.replace(0,float("nan"))
    return x

def signals(x, family, cfg):
    import numpy as np
    s=np.zeros(len(x),dtype=np.int8)
    c=x.close.to_numpy(float); o=x.open.to_numpy(float); h=x.high.to_numpy(float); l=x.low.to_numpy(float)
    e9=x.ema9.to_numpy(float); e21=x.ema21.to_numpy(float); e50=x.ema50.to_numpy(float)
    r=x.rsi.to_numpy(float); rs=x.rsi_slope3.to_numpy(float); ax=x.adx.to_numpy(float); a=x.atr.to_numpy(float)
    bull=x.daily_bull.fillna(False).to_numpy(bool); bear=x.daily_bear.fillna(False).to_numpy(bool)
    vwap=x.session_vwap.to_numpy(float); vv=x.vwap_valid.fillna(False).to_numpy(bool)
    hi20=x.don_hi20.to_numpy(float); lo20=x.don_lo20.to_numpy(float)
    if family=="trend_rsi":
        long=bull&(e9>e21)&(e21>e50)&(r>=cfg["rsi"])&(rs>0)&(ax>=cfg["adx"])
        short=bear&(e9<e21)&(e21<e50)&(r<=100-cfg["rsi"])&(rs<0)&(ax>=cfg["adx"])
        s[1:]=np.where(long[1:]&~long[:-1],1,np.where(short[1:]&~short[:-1],-1,0))
    elif family=="engulf_follow":
        long=x.bull_engulf_follow.to_numpy(bool)&bull&(r>50)&(ax>=cfg["adx"])
        short=x.bear_engulf_follow.to_numpy(bool)&bear&(r<50)&(ax>=cfg["adx"])
        s[1:]=np.where(long[1:]&~long[:-1],1,np.where(short[1:]&~short[:-1],-1,0))
    elif family=="structure_break":
        long=(c>hi20)&(e21>e50)&(r>55)&bull
        short=(c<lo20)&(e21<e50)&(r<45)&bear
        s[1:]=np.where(long[1:]&~long[:-1],1,np.where(short[1:]&~short[:-1],-1,0))
    elif family=="hhhl_break":
        sb=x.swing_bull.to_numpy(bool); sr=x.swing_bear.to_numpy(bool)
        long=sb&bull&(c>hi20)&(e21>e50)&(r>=cfg["rsi"])&(ax>=cfg["adx"])
        short=sr&bear&(c<lo20)&(e21<e50)&(r<=100-cfg["rsi"])&(ax>=cfg["adx"])
        s[1:]=np.where(long[1:]&~long[:-1],1,np.where(short[1:]&~short[:-1],-1,0))
    elif family=="orb_break":
        dates=x.session_date.to_numpy(); ob=cfg.get("or_bars",3)
        for day in dict.fromkeys(dates):
            ids=np.where(dates==day)[0]
            if len(ids)<=ob: continue
            rh=float(np.max(h[ids[:ob]])); rl=float(np.min(l[ids[:ob]]))
            for j in ids[ob:]:
                if c[j]>rh and c[j]>o[j] and bull[j] and r[j]>=cfg["rsi"] and ax[j]>=cfg["adx"]:
                    s[j]=1; break
                if c[j]<rl and c[j]<o[j] and bear[j] and r[j]<=100-cfg["rsi"] and ax[j]>=cfg["adx"]:
                    s[j]=-1; break
    elif family=="vwap_reclaim":
        # This family is automatically inactive when volume/VWAP are unavailable.
        long=(c>vwap)&(o<=vwap)&vv&(r>50)&bull
        short=(c<vwap)&(o>=vwap)&vv&(r<50)&bear
        s[1:]=np.where(long[1:]&~long[:-1],1,np.where(short[1:]&~short[:-1],-1,0))
    elif family=="gap_fade":
        # Fade only medium gaps after price closes through the opening 15-minute range.
        dates=x.session_date.to_numpy()
        for day in dict.fromkeys(dates):
            ids=np.where(dates==day)[0]
            ob=cfg.get("or_bars",3)
            if len(ids)<=ob: continue
            gap=float(x.gap_pts.iloc[ids[0]]); atr=float(x.daily_atr.iloc[ids[0]]) if np.isfinite(x.daily_atr.iloc[ids[0]]) else np.nan
            if not np.isfinite(atr) or atr<=0 or abs(gap)/atr<cfg["gap_min"] or abs(gap)/atr>cfg["gap_max"]: continue
            first_hi=float(np.max(h[ids[:ob]])); first_lo=float(np.min(l[ids[:ob]]))
            if gap>0:
                hit=next((j for j in ids[ob:] if c[j]<first_lo and c[j]<o[j]),None)
                if hit is not None: s[hit]=-1
            else:
                hit=next((j for j in ids[ob:] if c[j]>first_hi and c[j]>o[j]),None)
                if hit is not None: s[hit]=1
    elif family=="gap_continue":
        dates=x.session_date.to_numpy()
        for day in dict.fromkeys(dates):
            ids=np.where(dates==day)[0]
            ob=cfg.get("or_bars",3)
            if len(ids)<=ob: continue
            gap=float(x.gap_pts.iloc[ids[0]]); atr=float(x.daily_atr.iloc[ids[0]]) if np.isfinite(x.daily_atr.iloc[ids[0]]) else np.nan
            if not np.isfinite(atr) or atr<=0 or abs(gap)/atr<cfg["gap_min"]: continue
            first_hi=float(np.max(h[ids[:ob]])); first_lo=float(np.min(l[ids[:ob]]))
            if gap>0:
                hit=next((j for j in ids[ob:] if c[j]>first_hi and c[j]>o[j]),None)
                if hit is not None and bull[hit]: s[hit]=1
            else:
                hit=next((j for j in ids[ob:] if c[j]<first_lo and c[j]<o[j]),None)
                if hit is not None and bear[hit]: s[hit]=-1
    elif family=="confluence":
        long=bull&(e9>e21)&(e21>e50)&(r>=cfg["rsi"])&(rs>0)&(ax>=cfg["adx"])&(c>hi20)
        short=bear&(e9<e21)&(e21<e50)&(r<=100-cfg["rsi"])&(rs<0)&(ax>=cfg["adx"])&(c<lo20)
        # Avoid entries when an already-visible prior-day extreme is directly in front of price.
        resdist=x.resistance_level.to_numpy(float)-c
        supdist=c-x.support_level.to_numpy(float)
        long &= (~np.isfinite(resdist)) | (resdist>0.5*a)
        short &= (~np.isfinite(supdist)) | (supdist>0.5*a)
        s[1:]=np.where(long[1:]&~long[:-1],1,np.where(short[1:]&~short[:-1],-1,0))
    return s

def replay(x, sig, start, end, cfg, cost):
    import pandas as pd, numpy as np
    n=len(x); end=min(end,n-1); i=max(start,60); free=i; trades=[]
    op=x.open.to_numpy(float); hi=x.high.to_numpy(float); lo=x.low.to_numpy(float); cl=x.close.to_numpy(float); atr=x.atr.to_numpy(float)
    dates=x.session_date.to_numpy()
    last={}
    for k,d in enumerate(dates): last[d]=k
    for k in range(i,end):
        if k<free or sig[k]==0 or not np.isfinite(atr[k]) or atr[k]<=0: continue
        ent=k+1
        if ent>=n or dates[ent]!=dates[k]: continue
        side=int(sig[k]); price=op[ent]; risk=max(atr[k]*cfg["sl"],0.05)
        stop=price-side*risk; target=price+side*risk*cfg["rr"]
        # Use a prior, confirmed 3+ touch swing level when it produces a viable, bounded stop.
        support=float(x.support_level.iloc[k]) if "support_level" in x and pd.notna(x.support_level.iloc[k]) else float("nan")
        resistance=float(x.resistance_level.iloc[k]) if "resistance_level" in x and pd.notna(x.resistance_level.iloc[k]) else float("nan")
        pad=max(0.12*atr[k],1.0)
        if side==1 and math.isfinite(support) and support<price:
            candidate=support-pad; level_risk=price-candidate
            if 0.25*atr[k] <= level_risk <= 2.0*atr[k]: stop=candidate; risk=level_risk
        elif side==-1 and math.isfinite(resistance) and resistance>price:
            candidate=resistance+pad; level_risk=candidate-price
            if 0.25*atr[k] <= level_risk <= 2.0*atr[k]: stop=candidate; risk=level_risk
        if side==1 and math.isfinite(resistance) and resistance>price:
            candidate=resistance-pad
            if candidate>price+0.6*risk: target=candidate
        elif side==-1 and math.isfinite(support) and support<price:
            candidate=support+pad
            if candidate<price-0.6*risk: target=candidate
        finish=min(last[dates[ent]],ent+cfg["hold"],end)
        ex=cl[finish]; exi=finish; why="session_end" if finish==last[dates[ent]] else "time"
        for j in range(ent,finish+1):
            st=(lo[j]<=stop if side==1 else hi[j]>=stop)
            tg=(hi[j]>=target if side==1 else lo[j]<=target)
            if st: ex=stop; exi=j; why="stop"; break
            if tg: ex=target; exi=j; why="target"; break
        points=side*(ex-price)-cost
        trades.append({"net_points":points,"r":points/risk,"reason":why,"entry_date":str(dates[ent]),"exit_date":str(dates[exi])})
        free=exi+1
    if not trades: return {"trades":0,"win_pct":None,"expectancy_r":None,"expectancy_points":None,"profit_factor":None,"max_drawdown_r":None,"overnight_trades":0}
    rs=[t["r"] for t in trades]; ps=[t["net_points"] for t in trades]
    gp=sum(v for v in rs if v>0); gl=-sum(v for v in rs if v<0); eq=0.; peak=0.; dd=0.
    for v in rs: eq+=v; peak=max(peak,eq); dd=min(dd,eq-peak)
    return {"trades":len(rs),"win_pct":round(100*sum(v>0 for v in rs)/len(rs),2),
            "expectancy_r":round(sum(rs)/len(rs),4),"expectancy_points":round(sum(ps)/len(ps),2),
            "profit_factor":round(gp/gl,3) if gl else None,"max_drawdown_r":round(dd,2),
            "session_end_exits":sum(t["reason"]=="session_end" for t in trades),
            "overnight_trades":sum(t["entry_date"]!=t["exit_date"] for t in trades)}

def ma_cross_study(daily, cost):
    import pandas as pd
    x=daily.copy()
    for w in (7,20,50): x[f"ma{w}"]=x.close.rolling(w,min_periods=w).mean()
    x["atr"]=(x.high-x.low).rolling(14,min_periods=14).mean()
    out={}
    for ref in (20,50):
        results=[]
        a=x[f"ma7"]; b=x[f"ma{ref}"]
        for i in range(1,len(x)-2):
            if pd.isna(a.iloc[i-1]) or pd.isna(b.iloc[i-1]): continue
            side=1 if a.iloc[i-1]<=b.iloc[i-1] and a.iloc[i]>b.iloc[i] else (-1 if a.iloc[i-1]>=b.iloc[i-1] and a.iloc[i]<b.iloc[i] else 0)
            if not side: continue
            ent=i+1; entry=float(x.open.iloc[ent]); stop_atr=float(x.atr.iloc[i])
            if not math.isfinite(stop_atr) or stop_atr<=0: continue
            exit_i=min(len(x)-1,ent+30); reason="max_30_sessions"
            for j in range(ent+1,min(len(x),ent+31)):
                # Trailing daily average turns or price crosses through MA7; no use of future data in the signal.
                if (side==1 and (x.close.iloc[j]<x.ma7.iloc[j] or x.ma7.iloc[j]<x.ma7.iloc[j-1])) or (side==-1 and (x.close.iloc[j]>x.ma7.iloc[j] or x.ma7.iloc[j]>x.ma7.iloc[j-1])):
                    exit_i=j; reason="ma7_trail"; break
            gross=side*(float(x.close.iloc[exit_i])-entry); net=gross-cost
            mfe=max(0.0,(float(x.high.iloc[ent:exit_i+1].max())-entry)*side) if side==1 else max(0.0,(entry-float(x.low.iloc[ent:exit_i+1].min())))
            mae=max(0.0,(entry-float(x.low.iloc[ent:exit_i+1].min()))) if side==1 else max(0.0,(float(x.high.iloc[ent:exit_i+1].max())-entry))
            results.append({"side":side,"net":net,"mfe":mfe,"mae":mae,"days":exit_i-ent+1,"reason":reason})
        if results:
            wins=[r for r in results if r["net"]>0]
            out[str(ref)]={"signals":len(results),"win_pct":round(100*len(wins)/len(results),1),
                "avg_net_points":round(sum(r["net"] for r in results)/len(results),2),
                "median_net_points":round(float(pd.Series([r["net"] for r in results]).median()),2),
                "avg_mfe_points":round(sum(r["mfe"] for r in results)/len(results),2),
                "avg_mae_points":round(sum(r["mae"] for r in results)/len(results),2),
                "avg_holding_sessions":round(sum(r["days"] for r in results)/len(results),1),
                "conservative_25pct_mfe_points":round(float(pd.Series([r["mfe"] for r in results]).quantile(.25)),2)}
        else: out[str(ref)]={"signals":0}
    return out

def gap_study(daily, intra):
    import pandas as pd
    d=daily.copy(); d["prev_close"]=d.close.shift(1)
    pc=d.close.shift(1)
    tr=pd.concat([d.high-d.low,(d.high-pc).abs(),(d.low-pc).abs()],axis=1).max(axis=1)
    d["prev_atr"]=tr.rolling(14,min_periods=14).mean().shift(1)
    d=d.dropna(subset=["prev_close","prev_atr"])
    rows=[]; by={k:g for k,g in intra.groupby(intra.timestamp.dt.date)}
    for _,r in d.iterrows():
        day=r.timestamp.date(); g=by.get(day)
        if g is None or g.empty: continue
        op=float(g.open.iloc[0]); prev=float(r.prev_close); hi=float(g.high.max()); lo=float(g.low.min()); cl=float(g.close.iloc[-1])
        gap=op-prev
        if abs(gap)<0.01: continue
        ratio=abs(gap)/float(r.prev_atr); filled=(lo<=prev if gap>0 else hi>=prev)
        fill_min=None
        for j in range(len(g)):
            hit=(float(g.low.iloc[j])<=prev if gap>0 else float(g.high.iloc[j])>=prev)
            if hit: fill_min=(j+1)*5; break
        bucket=("small" if ratio<0.25 else "medium" if ratio<0.75 else "large" if ratio<1.25 else "extreme")
        rows.append({"gap_pct":abs(gap)/prev*100,"gap_atr":ratio,"bucket":bucket,"filled":filled,"fill_min":fill_min,
                     "close_in_gap_direction":(cl>op if gap>0 else cl<op),"large_03pct":abs(gap)/prev>=0.003})
    if not rows: return {"sessions":0}
    def rate(items,key): return round(100*sum(bool(x[key]) for x in items)/len(items),1) if items else None
    buckets={}
    for b in ("small","medium","large","extreme"):
        part=[x for x in rows if x["bucket"]==b]
        if not part: continue
        fills=[x["fill_min"] for x in part if x["fill_min"] is not None]
        buckets[b]={"sessions":len(part),"fill_pct":rate(part,"filled"),
          "close_in_gap_direction_pct":rate(part,"close_in_gap_direction"),
          "filled_within_15m_pct":round(100*sum(v<=15 for v in fills)/len(part),1),
          "filled_within_30m_pct":round(100*sum(v<=30 for v in fills)/len(part),1),
          "filled_within_60m_pct":round(100*sum(v<=60 for v in fills)/len(part),1),
          "median_fill_minutes":round(float(pd.Series(fills).median()),1) if fills else None}
    big=[x for x in rows if x["large_03pct"]]
    return {"sessions":len(rows),"gap_fill_pct":rate(rows,"filled"),
      "close_in_gap_direction_pct":rate(rows,"close_in_gap_direction"),
      "large_03pct_sessions":len(big),"large_03pct_fill_pct":rate(big,"filled"),
      "median_abs_gap_pct":round(float(pd.Series([x["gap_pct"] for x in rows]).median()),3),
      "atr_normalized_buckets":buckets}

def macro_context_study(daily, macro, vix):
    import pandas as pd
    base=daily.copy(); base["date"]=base.timestamp.dt.date
    base["nifty_cc_return"]=base.close.pct_change()
    base["nifty_oc_return"]=base.close/base.open-1
    base["nifty_gap_return"]=base.open/base.close.shift(1)-1
    output={}
    for name,z in macro.items():
        if z is None or len(z)<20: output[name]={"available":False}; continue
        m=z[["timestamp","close"]].copy(); m["date"]=m.timestamp.dt.date
        m["lagged_return"]=m.close.pct_change().shift(1)
        q=base[["date","nifty_cc_return","nifty_oc_return","nifty_gap_return"]].merge(m[["date","lagged_return"]],on="date",how="inner").dropna()
        output[name]={"available":True,"observations":len(q),
          "corr_lagged_global_nifty_cc":round(float(q.lagged_return.corr(q.nifty_cc_return)),3) if len(q)>10 else None,
          "corr_lagged_global_nifty_oc":round(float(q.lagged_return.corr(q.nifty_oc_return)),3) if len(q)>10 else None,
          "corr_lagged_global_nifty_gap":round(float(q.lagged_return.corr(q.nifty_gap_return)),3) if len(q)>10 else None}
    vix_out={"available":False}
    if vix is not None and len(vix)>50:
        v=vix[["timestamp","close"]].copy(); v["date"]=v.timestamp.dt.date
        v["vix_lag"]=v.close.shift(1)
        q=base[["date","nifty_cc_return","nifty_oc_return"]].merge(v[["date","vix_lag"]],on="date",how="inner").dropna()
        try: terciles=pd.qcut(q.vix_lag,3,labels=["low","mid","high"],duplicates="drop")
        except Exception: terciles=pd.Series(["unclassified"]*len(q),index=q.index)
        groups={}
        for label,part in q.groupby(terciles,observed=False):
            groups[str(label)]={"sessions":len(part),
              "mean_abs_nifty_cc_return_pct":round(float(part.nifty_cc_return.abs().mean()*100),3),
              "mean_nifty_oc_return_pct":round(float(part.nifty_oc_return.mean()*100),3)}
        vix_out={"available":True,"observations":len(q),
          "corr_lagged_vix_nifty_abs_cc_return":round(float(q.vix_lag.corr(q.nifty_cc_return.abs())),3),
          "regimes":groups}
    return {"global_lagged_return_correlations":output,"india_vix_regimes":vix_out}


def price_levels(daily):
    import pandas as pd
    x=daily.copy(); tol=0.002
    supports=[]; resistances=[]
    # Three-left/three-right pivots are only counted after the right-side confirmation bars exist.
    for i in range(3,len(x)-3):
        if x.low.iloc[i] <= x.low.iloc[i-3:i].min() and x.low.iloc[i] < x.low.iloc[i+1:i+4].min():
            lvl=float(x.low.iloc[i]); touches=int(((x.low.iloc[i+4:i+1+min(90,len(x)-i)] <= lvl*(1+tol)) & (x.high.iloc[i+4:i+1+min(90,len(x)-i)] >= lvl*(1-tol))).sum())
            if touches>=3: supports.append({"level":round(lvl,2),"confirmed_date":str(x.timestamp.iloc[i+3].date()),"touches":touches})
        if x.high.iloc[i] >= x.high.iloc[i-3:i].max() and x.high.iloc[i] > x.high.iloc[i+1:i+4].max():
            lvl=float(x.high.iloc[i]); touches=int(((x.high.iloc[i+4:i+1+min(90,len(x)-i)] <= lvl*(1+tol)) & (x.low.iloc[i+4:i+1+min(90,len(x)-i)] >= lvl*(1-tol))).sum())
            if touches>=3: resistances.append({"level":round(lvl,2),"confirmed_date":str(x.timestamp.iloc[i+3].date()),"touches":touches})
    # Only the most frequently retested distinct levels, not a hindsight entry condition.
    return {"support_levels":sorted(supports,key=lambda z:z["touches"],reverse=True)[:8],
            "resistance_levels":sorted(resistances,key=lambda z:z["touches"],reverse=True)[:8],
            "method":"Daily 3-left/3-right confirmed pivots; subsequent retests counted within 0.2%; no unconfirmed pivots"}

def optional_data_probe(A):
    out={"expired_option_history":"not_checked","historical_oi":"not_loaded","vwap":"only if index candle volume is non-zero",
         "news_archive":"unavailable_for_full_period","fii_dii_archive":"not_loaded"}
    try:
        r=A.UPSTOX._get("/expired-instruments/expiries",{"instrument_key":"NSE_INDEX|Nifty 50"},ttl=0)
        exp=(r.get("data") or [])
        out["expired_option_history"]="available"
        out["available_expiries_count"]=len(exp)
        out["available_expiries_first"]=exp[0] if exp else None
        out["available_expiries_last"]=exp[-1] if exp else None
        out["historical_oi"]="endpoint_access_available; contract-by-contract history not yet downloaded"
    except Exception as e:
        msg=str(e)
        out["expired_option_history"]="not_available_or_not_authorized"
        out["access_note"]=msg[:180]
    try:
        db=sqlite3.connect("file:"+str(ROOT/"ca_trader.sqlite3")+"?mode=ro",uri=True,timeout=2)
        tables={r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "app_events" in tables:
            cols={r[1] for r in db.execute("PRAGMA table_info(app_events)")}
            if {"ts","kind"}.issubset(cols):
                q=db.execute("SELECT COUNT(*),MIN(ts),MAX(ts) FROM app_events WHERE kind='news'").fetchone()
                out["news_rows"]=q[0]; out["news_first"]=q[1]; out["news_last"]=q[2]
        db.close()
    except Exception as e: out["news_probe_note"]=str(e)[:120]
    return out

def main():
    import app as A
    import pandas as pd
    import numpy as np
    import argparse
    p=argparse.ArgumentParser()
    p.add_argument("--days",type=int,default=1798)
    p.add_argument("--cost",type=float,default=2.0)
    p.add_argument("--report",default="/tmp/mids_advanced_result.json")
    a=p.parse_args(); t0=time.time()
    print("FETCHING real Upstox NIFTY candles: daily, 15m, 5m",flush=True)
    daily=frame(A.UPSTOX.candles_v3("NIFTY","1D",a.days))
    five=frame(A.UPSTOX.candles_v3("NIFTY","5m",a.days))
    fifteen=frame(A.UPSTOX.candles_v3("NIFTY","15m",a.days))
    try:
        vix=frame(A.UPSTOX.candles_v3("NSE_INDEX|India VIX","1D",a.days))
        if len(vix)<50: vix=None
    except Exception as e:
        print("INDIA_VIX_UNAVAILABLE "+str(e)[:120],flush=True); vix=None
    print("FETCH_COUNTS daily=%d first=%s last=%s | 5m=%d first=%s last=%s | 15m=%d first=%s last=%s" % (
        len(daily), str(daily.timestamp.iloc[0]) if len(daily) else "NA", str(daily.timestamp.iloc[-1]) if len(daily) else "NA",
        len(five), str(five.timestamp.iloc[0]) if len(five) else "NA", str(five.timestamp.iloc[-1]) if len(five) else "NA",
        len(fifteen), str(fifteen.timestamp.iloc[0]) if len(fifteen) else "NA", str(fifteen.timestamp.iloc[-1]) if len(fifteen) else "NA"), flush=True)
    if len(daily)<100 or len(five)<500 or len(fifteen)<500:
        raise RuntimeError("Insufficient history returned: need daily>=100, 5m>=500, 15m>=500")
    # Add daily features / session context with one completed daily candle of lag.
    daily_ma=ma_cross_study(daily,a.cost)
    gap=gap_study(daily,five)
    levels=price_levels(daily)
    families={
      "trend_rsi":[{"rsi":55,"adx":18,"sl":1.2,"rr":1.0,"hold":12},{"rsi":60,"adx":20,"sl":1.2,"rr":1.2,"hold":12}],
      "engulf_follow":[{"adx":15,"sl":1.1,"rr":1.0,"hold":8},{"adx":20,"sl":1.2,"rr":1.5,"hold":8}],
      "structure_break":[{"sl":1.2,"rr":1.0,"hold":12},{"sl":1.2,"rr":1.5,"hold":12}],
      "gap_fade":[{"gap_min":0.25,"gap_max":0.9,"sl":1.2,"rr":1.0,"hold":12},{"gap_min":0.4,"gap_max":1.3,"sl":1.2,"rr":1.2,"hold":12}],
      "gap_continue":[{"gap_min":0.25,"sl":1.2,"rr":1.0,"hold":12},{"gap_min":0.4,"sl":1.2,"rr":1.5,"hold":12}],
      "orb_break":[{"rsi":55,"adx":18,"sl":1.2,"rr":1.0,"hold":12},{"rsi":60,"adx":20,"sl":1.2,"rr":1.5,"hold":8}],
      "hhhl_break":[{"rsi":55,"adx":18,"sl":1.2,"rr":1.0,"hold":12},{"rsi":60,"adx":20,"sl":1.2,"rr":1.5,"hold":8}],
      "confluence":[{"rsi":55,"adx":20,"sl":1.2,"rr":1.0,"hold":12},{"rsi":60,"adx":20,"sl":1.2,"rr":1.5,"hold":8}]
    }
    results={}
    for tf,raw in (("5m",five),("15m",fifteen)):
        x=features(raw); x=add_daily_context(x,daily)
        n=len(x); tcut=int(n*.60); vcut=int(n*.80); rows=[]
        for fam, configs in families.items():
            for raw_cfg in configs:
                cfg=dict(raw_cfg); cfg.setdefault("or_bars",3 if tf=="5m" else 1)
                s=signals(x,fam,cfg)
                tr=replay(x,s,60,tcut,cfg,a.cost)
                va=replay(x,s,tcut,vcut,cfg,a.cost)
                te=replay(x,s,vcut,n-1,cfg,a.cost)
                rows.append({"family":fam,"config":cfg,"train":tr,"validation":va,"final_test":te})
        eligible=[r for r in rows if r["train"]["trades"]>=30 and r["train"]["expectancy_r"] is not None]
        selected=sorted(eligible,key=lambda r:r["train"]["expectancy_r"],reverse=True)[:8]
        # Cost stress on selected variants; never use final-test results to choose parameters.
        for r in selected:
            r["final_test_costs"]={}
            for c in sorted(set((a.cost,a.cost+2,a.cost+4))):
                r["final_test_costs"][str(round(c,2))]=replay(x,signals(x,r["family"],r["config"]),vcut,n-1,r["config"],c)
        # Report sample coverage and whether a volume-weighted VWAP is actually computable.
        results[tf]={"candles":n,"first_ist":str(x.timestamp.iloc[0]),"last_ist":str(x.timestamp.iloc[-1]),
            "train_validation_final_split":[tcut,vcut,n],"variants_tested":len(rows),
            "volume_positive_candle_pct":round(100*float((raw.volume>0).mean()),1),
            "session_vwap_positive_session_pct":round(100*float(x.groupby("session_date").vwap_valid.max().mean()),1),
            "train_selected_candidates_with_validation_and_final_test":selected}
        print(f"READY {tf}: {n} bars, {len(rows)} variants",flush=True)
    opt=optional_data_probe(A)
    # Global market series: collect data only for confirmed Upstox global symbols; never silently substitute Yahoo/foreign futures.
    macro_series={}; macro={}
    for name,key in (("GIFT_NIFTY","GLOBAL_INDEX|SGX NIFTY"),("BRENT","GLOBAL_INDICATOR|BZUSD"),("USDINR","GLOBAL_INDICATOR|USDINR")):
        try:
            z=frame(A.UPSTOX.candles_v3(key,"1D",a.days)); macro_series[name]=z
            macro[name]={"available":len(z)>50,"candles":len(z),"first":str(z.timestamp.iloc[0]) if len(z) else None,"last":str(z.timestamp.iloc[-1]) if len(z) else None}
        except Exception as e: macro[name]={"available":False,"reason":str(e)[:120]}
    macro_context=macro_context_study(daily,macro_series,vix)
    macro["macro_context_study"]=macro_context
    macro["INDIA_VIX"]={"available":vix is not None,"candles":len(vix) if vix is not None else 0,
      "first":str(vix.timestamp.iloc[0]) if vix is not None else None,"last":str(vix.timestamp.iloc[-1]) if vix is not None else None}
    report={"generated_utc":datetime.now(timezone.utc).isoformat(),"symbol":"NIFTY","data_source":"Upstox V3 historical candles",
      "days_requested":a.days,"scope":"Underlying-index strategy research; not an options-premium P&L simulation",
      "daily_7_20_50_cross_event_study":daily_ma,"gap_study":gap,"repeated_price_levels":levels,
      "intraday_results":results,"data_availability":opt,"global_context_data":macro,
      "validation":"60% train / 20% validation / final 20% chronological holdout. Parameters selected only on train. Final segment is not used for selection.",
      "session_execution":"Entries next candle open; stop checked before target on same candle; flatten at same session close; no overnight positions",
      "costs":"Round-trip index-point friction applied; stress levels include +2 and +4 points. Not option brokerage/tax/slippage.",
      "elapsed_seconds":round(time.time()-t0,1)}
    Path(a.report).write_text(json.dumps(report,indent=2,default=str),encoding="utf-8")
    # Compact summary is safe to expose in CI logs and can be parsed without truncating the full trade array.
    summary={"generated_utc":report["generated_utc"],"days":a.days,"daily_ma":daily_ma,"gap":gap,"levels":levels,
      "timeframes":{tf:{"candles":v["candles"],"first":v["first_ist"],"last":v["last_ist"],"volume_positive_candle_pct":v["volume_positive_candle_pct"],
        "candidates":[{"family":r["family"],"config":r["config"],"train":r["train"],"validation":r["validation"],"final_test":r["final_test"],"costs":r["final_test_costs"]} for r in v["train_selected_candidates_with_validation_and_final_test"]]} for tf,v in results.items()},
      "data_availability":opt,"global_context_data":macro,"macro_context_study":macro_context,"elapsed_seconds":report["elapsed_seconds"]}
    print("MIDS_ADVANCED_SUMMARY_BEGIN",flush=True)
    print(json.dumps(summary,default=str,separators=(",",":")),flush=True)
    print("MIDS_ADVANCED_SUMMARY_END",flush=True)
    print("REPORT_WRITTEN "+a.report,flush=True)

if __name__=="__main__": main()
