"""Time-bound, multi-timeframe trade plans (scalp / intraday / swing).

Each plan is built only from Upstox candles (and the Upstox option chain for premium levels):

* direction  - weighted factor score on the plan's own timeframe (trend, VWAP, momentum, structure),
               confirmed by the trend on two higher timeframes; a plan never fires against them.
* entry      - a zone, not a single price: the pullback area between the nearest support (VWAP / EMA21 /
               swing pivot) and the current price. Extended moves get a "wait for pullback" zone instead of a chase.
* stop loss  - beyond the nearest swing pivot, bounded to 0.8-2.2 ATR so it is neither noise-tight nor huge.
* targets    - T1 = 1R (capped at the nearest opposing pivot when that is still >= 0.8R), T2 = 2R.
* time       - the zone expires after `validity_bars`; an open trade is closed at `time_stop_bars` if T1 never came.

`backtest()` replays the same rules bar by bar (no look-ahead: higher timeframes use only closed bars) and reports
fill rate, T1-before-SL hit rate and expectancy in R, so every plan can show how often it actually worked.
"""
from __future__ import annotations

import bisect
import json
import statistics
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

IST = timezone(timedelta(hours=5, minutes=30))

TF_MIN = {"1m": 1, "3m": 3, "5m": 5, "15m": 15, "30m": 30, "60m": 60, "1D": 375}

HORIZONS: dict[str, dict[str, Any]] = {
    "scalp": {"label": "Scalp", "tf": "1m", "htf": ("5m", "15m"), "validity_bars": 10, "time_stop_bars": 25,
              "hold": "10-25 min"},
    "intraday": {"label": "Intraday", "tf": "5m", "htf": ("15m", "60m"), "validity_bars": 6, "time_stop_bars": 24,
                 "hold": "30 min-2 h"},
    "swing": {"label": "Swing", "tf": "15m", "htf": ("60m", "1D"), "validity_bars": 4, "time_stop_bars": 26,
              "hold": "same day-next day"},
}

# MA crossover is now a fifth factor; the score is normalized over available weights.
WEIGHTS = {"trend": 0.24, "vwap": 0.16, "momentum": 0.20, "structure": 0.20, "ma_crossover": 0.20}
GATE = 35.0

# Tunable rule parameters (per horizon); data/trade_plan_config.json (written by scripts/tune_trade_plans.py) overrides them.
DEFAULT_PARAMS = {"gate": 35.0, "strict_htf": False, "t1_r": 1.0, "t2_r": 2.0, "sl_min_atr": 0.8, "sl_max_atr": 2.2, "pullback_only": False}
CONFIG_PATH = Path(__file__).resolve().parents[2] / "data" / "trade_plan_config.json"   # tracked baseline
# Written on the host by scripts/auto_improve.py / scripts/tune_trade_plans.py. It is untracked, so a deploy never reverts it.
RUNTIME_CONFIG_PATH = CONFIG_PATH.parent / "runtime" / "trade_plan_config.json"
_CONFIG_CACHE: dict[str, Any] = {"mtime": None, "path": None, "data": {}}


def params_for(horizon: str) -> dict[str, Any]:
    try:
        path = RUNTIME_CONFIG_PATH if RUNTIME_CONFIG_PATH.exists() else CONFIG_PATH
        mtime = path.stat().st_mtime
        if mtime != _CONFIG_CACHE["mtime"] or str(path) != _CONFIG_CACHE["path"]:
            _CONFIG_CACHE.update(mtime=mtime, path=str(path), data=json.loads(path.read_text(encoding="utf-8")))
    except Exception:
        _CONFIG_CACHE.update(mtime=None, path=None, data={})
    tuned = ((_CONFIG_CACHE["data"].get("horizons") or {}).get(horizon) or {}).get("params") or {}
    return {**DEFAULT_PARAMS, **tuned}


# ---------------------------------------------------------------------------
# indicators
# ---------------------------------------------------------------------------

def _ts(c: dict[str, Any]) -> datetime | None:
    try:
        return datetime.fromisoformat(str(c.get("timestamp")).replace("Z", "+00:00")).astimezone(IST)
    except Exception:
        return None


def _ema_series(vals: list[float], n: int) -> list[float]:
    if not vals:
        return []
    k, e, out = 2 / (n + 1), vals[0], []
    for v in vals:
        e = v * k + e * (1 - k)
        out.append(e)
    return out

def _sma_series(vals: list[float], n: int) -> list[float | None]:
    """Rolling simple moving average; unavailable until a full window exists."""
    out: list[float | None] = [None] * len(vals)
    rolling = 0.0
    for i, value in enumerate(vals):
        rolling += value
        if i >= n:
            rolling -= vals[i - n]
        if i >= n - 1:
            out[i] = rolling / n
    return out


def _atr_series(h: list[float], l: list[float], c: list[float], n: int = 14) -> list[float]:
    out, prev = [], None
    for i in range(len(c)):
        tr = h[i] - l[i] if i == 0 else max(h[i] - l[i], abs(h[i] - c[i - 1]), abs(l[i] - c[i - 1]))
        prev = tr if prev is None else (prev * (n - 1) + tr) / n
        out.append(max(prev, 1e-6))
    return out


def _rsi_series(c: list[float], n: int = 14) -> list[float]:
    out, ag, al = [50.0] * len(c), 0.0, 0.0
    for i in range(1, len(c)):
        g, lo = max(0.0, c[i] - c[i - 1]), max(0.0, c[i - 1] - c[i])
        if i <= n:
            ag += g / n
            al += lo / n
        else:
            ag = (ag * (n - 1) + g) / n
            al = (al * (n - 1) + lo) / n
        out[i] = 100 - 100 / (1 + ag / max(al, 1e-9)) if i >= n else 50.0
    return out


class Series:
    """Candles of one timeframe with precomputed indicators (index-aligned)."""

    def __init__(self, candles: list[dict[str, Any]], tf: str, day_close: tuple[int, int] = (15, 30)):
        rows = [(t, c) for c in candles if c.get("close") is not None for t in [_ts(c)] if t is not None]
        rows.sort(key=lambda r: r[0])
        self.tf = tf
        self.t = [r[0] for r in rows]
        self.o = [float(r[1].get("open") or r[1]["close"]) for r in rows]
        self.h = [float(r[1].get("high") or r[1]["close"]) for r in rows]
        self.l = [float(r[1].get("low") or r[1]["close"]) for r in rows]
        self.c = [float(r[1]["close"]) for r in rows]
        self.v = [float(r[1].get("volume") or 0) for r in rows]
        self.e9 = _ema_series(self.c, 9)
        self.e21 = _ema_series(self.c, 21)
        self.e50 = _ema_series(self.c, 50)
        # SMA crossover research: calculate on each native timeframe's completed closes.
        self.sma7 = _sma_series(self.c, 7)
        self.sma20 = _sma_series(self.c, 20)
        self.sma50 = _sma_series(self.c, 50)
        self.atr = _atr_series(self.h, self.l, self.c)
        self.rsi = _rsi_series(self.c)
        macd = [a - b for a, b in zip(_ema_series(self.c, 12), _ema_series(self.c, 26))]
        sig = _ema_series(macd, 9)
        self.hist = [m - s for m, s in zip(macd, sig)]
        self.vwap = self._session_vwap()
        # bar close times, used to pick only *closed* higher-timeframe bars (no look-ahead)
        if tf == "1D":
            # a daily bar only counts as closed when its exchange session ends (15:30 NSE/BSE, 23:30 MCX),
            # so intraday replays never see the day's own candle before the close
            self.close_t = [t.replace(hour=day_close[0], minute=day_close[1], second=0, microsecond=0) for t in self.t]
        else:
            step = timedelta(minutes=TF_MIN.get(tf, 5))
            self.close_t = [t + step for t in self.t]

    def __len__(self) -> int:
        return len(self.c)

    def _session_vwap(self) -> list[float]:
        out, day, pv, vv, tp_sum, n = [], None, 0.0, 0.0, 0.0, 0
        for i, t in enumerate(self.t):
            if self.tf == "1D":
                out.append(self.c[i])
                continue
            if t.date() != day:
                day, pv, vv, tp_sum, n = t.date(), 0.0, 0.0, 0.0, 0
            tp = (self.h[i] + self.l[i] + self.c[i]) / 3
            pv += tp * self.v[i]
            vv += self.v[i]
            tp_sum += tp
            n += 1
            out.append(pv / vv if vv > 0 else tp_sum / n)  # indices carry no volume: equal-weight typical price
        return out

    def last_closed_index(self, at: datetime) -> int:
        """Index of the last bar that had fully closed at time `at` (-1 if none)."""
        return bisect.bisect_right(self.close_t, at) - 1

    def pivots(self, i: int, lookback: int = 40, k: int = 2) -> tuple[list[float], list[float]]:
        """Confirmed swing highs/lows (k bars each side) within the lookback window ending at bar i."""
        hi, lo = [], []
        start = max(k, i - lookback)
        for j in range(start, i - k + 1):
            if all(self.h[j] >= self.h[j - d] and self.h[j] >= self.h[j + d] for d in range(1, k + 1)):
                hi.append(self.h[j])
            if all(self.l[j] <= self.l[j - d] and self.l[j] <= self.l[j + d] for d in range(1, k + 1)):
                lo.append(self.l[j])
        return hi, lo


# ---------------------------------------------------------------------------
# scoring
# ---------------------------------------------------------------------------

def _clamp(x: float) -> float:
    return max(-100.0, min(100.0, x))


def _cross_status(fast: list[float | None], slow: list[float | None], i: int) -> str:
    if i <= 0 or i >= len(fast) or i >= len(slow):
        return "NONE"
    fp, sp, fc, sc = fast[i - 1], slow[i - 1], fast[i], slow[i]
    if None in (fp, sp, fc, sc):
        return "NONE"
    if fp <= sp and fc > sc:
        return "BULLISH"
    if fp >= sp and fc < sc:
        return "BEARISH"
    return "NONE"


def _ma_crossover_snapshot(s: Series | None, i: int) -> dict[str, Any]:
    """SMA(7/20/50) alignment and crossover events using only bars through index i."""
    if s is None or i < 49 or i >= len(s):
        return {"available": False, "timeframe": getattr(s, "tf", None), "score": 0.0,
                "bias20": 0, "bias50": 0, "alignment": "unavailable",
                "cross_7_20": "NONE", "cross_7_50": "NONE", "recent_cross": None}
    a, b, c = s.sma7[i], s.sma20[i], s.sma50[i]
    if a is None or b is None or c is None:
        return {"available": False, "timeframe": s.tf, "score": 0.0,
                "bias20": 0, "bias50": 0, "alignment": "unavailable",
                "cross_7_20": "NONE", "cross_7_50": "NONE", "recent_cross": None}
    bias20 = 1 if a > b else -1 if a < b else 0
    bias50 = 1 if a > c else -1 if a < c else 0
    cross20 = _cross_status(s.sma7, s.sma20, i)
    cross50 = _cross_status(s.sma7, s.sma50, i)
    recent = None
    # Retain the most recent cross from either reference MA over the last four completed bars.
    for age in range(0, min(4, i) + 1):
        j = i - age
        c20 = _cross_status(s.sma7, s.sma20, j)
        c50 = _cross_status(s.sma7, s.sma50, j)
        if c20 != "NONE":
            recent = {"reference": "SMA20", "direction": c20, "bars_ago": age}
            break
        if c50 != "NONE":
            recent = {"reference": "SMA50", "direction": c50, "bars_ago": age}
            break
    alignment = "bullish" if bias20 > 0 and bias50 > 0 else "bearish" if bias20 < 0 and bias50 < 0 else "mixed"
    score = _clamp(40.0 * bias20 + 40.0 * bias50 +
                   (20.0 if recent and recent["direction"] == "BULLISH" else
                    -20.0 if recent and recent["direction"] == "BEARISH" else 0.0))
    return {"available": True, "timeframe": s.tf, "sma7": round(a, 2), "sma20": round(b, 2), "sma50": round(c, 2),
            "bias20": bias20, "bias50": bias50, "alignment": alignment, "score": round(score, 1),
            "cross_7_20": cross20, "cross_7_50": cross50, "recent_cross": recent}


def _score(s: Series, i: int) -> dict[str, Any]:
    px, atr = s.c[i], s.atr[i]
    e9, e21, e50 = s.e9[i], s.e21[i], s.e50[i]
    trend = _clamp(((e9 > e21) - (e9 < e21)) * 40 + ((e21 > e50) - (e21 < e50)) * 30 + _clamp((e9 - e21) / atr * 30))
    vwap = _clamp((px - s.vwap[i]) / atr / 1.5 * 100) if s.tf != "1D" else 0.0
    h, hp = s.hist[i], s.hist[i - 1]
    momentum = _clamp((s.rsi[i] - 50) * 3 + (25 if h > 0 and h > hp else -25 if h < 0 and h < hp else 0))
    highs, lows = s.pivots(i)
    last_hi = highs[-1] if highs else max(s.h[max(0, i - 20):i] or [px])
    last_lo = lows[-1] if lows else min(s.l[max(0, i - 20):i] or [px])
    structure = 0.0
    if px > last_hi:
        structure += 60
    elif px < last_lo:
        structure -= 60
    if len(highs) >= 2 and len(lows) >= 2:
        structure += 40 if (highs[-1] > highs[-2] and lows[-1] > lows[-2]) else -40 if (highs[-1] < highs[-2] and lows[-1] < lows[-2]) else 0
    ma = _ma_crossover_snapshot(s, i)
    scores = {"trend": trend, "vwap": vwap, "momentum": momentum, "structure": _clamp(structure),
              "ma_crossover": float(ma.get("score") or 0.0)}
    w = dict(WEIGHTS)
    if s.tf == "1D":
        w["vwap"] = 0.0
    total = sum(scores[k] * w[k] for k in scores) / (sum(w.values()) or 1)
    return {"total": round(total, 1), "scores": {k: round(v, 1) for k, v in scores.items()},
            "ma_crossover": ma,
            "inputs": {"price": px, "atr": atr, "ema9": e9, "ema21": e21, "ema50": e50,
                       "sma7": ma.get("sma7"), "sma20": ma.get("sma20"), "sma50": ma.get("sma50"),
                       "vwap": s.vwap[i], "rsi": s.rsi[i], "macd_hist": h,
                       "last_pivot_high": last_hi, "last_pivot_low": last_lo}}


TOD_BUCKETS = (("open", (9, 15), (10, 0)), ("morning", (10, 0), (12, 0)), ("midday", (12, 0), (13, 30)), ("late", (13, 30), (23, 59)))


def bar_context(s: Series, i: int) -> dict[str, str]:
    """Time-of-day bucket and volatility regime of bar i. Volatility compares the bar's ATR with its own average over
    roughly the previous five sessions (closed bars only), so it never peeks ahead."""
    t = s.t[i]
    hm = (t.hour, t.minute)
    tod = next((name for name, a, b in TOD_BUCKETS if a <= hm < b), "late")
    if s.tf == "1D":
        tod = "daily"
    n = max(20, int(5 * 375 / max(1, TF_MIN.get(s.tf, 5))))
    past = s.atr[max(0, i - n):i]
    ratio = s.atr[i] / (sum(past) / len(past)) if past else 1.0
    vol = "low" if ratio < 0.8 else "high" if ratio > 1.25 else "normal"
    return {"tod": tod, "vol": vol}


def score_band(score: float) -> str:
    a = abs(score)
    return "<45" if a < 45 else "45-55" if a < 55 else "55-65" if a < 65 else "65+"


def _htf_bias(s: Series | None, at: datetime) -> dict[str, Any]:
    if s is None or len(s) < 30:
        return {"tf": getattr(s, "tf", None), "bias": 0, "text": "not enough data"}
    j = s.last_closed_index(at)
    if j < 25:
        return {"tf": s.tf, "bias": 0, "text": "not enough closed bars"}
    px, e9, e21 = s.c[j], s.e9[j], s.e21[j]
    bias = 1 if (px > e21 and e9 > e21) else -1 if (px < e21 and e9 < e21) else 0
    text = {1: "up", -1: "down", 0: "mixed"}[bias]
    return {"tf": s.tf, "bias": bias, "text": f"{s.tf} {text} (close {px:,.1f} vs EMA21 {e21:,.1f})"}


# ---------------------------------------------------------------------------
# plan construction
# ---------------------------------------------------------------------------

def _session_end(t: datetime, mcx: bool) -> datetime:
    return t.replace(hour=23, minute=25, second=0, microsecond=0) if mcx else t.replace(hour=15, minute=25, second=0, microsecond=0)


def _levels(s: Series, i: int, side: str, prm: dict[str, Any] | None = None) -> dict[str, Any]:
    """Entry zone, stop and targets for `side` at bar i (all on the underlying's price scale)."""
    prm = prm or DEFAULT_PARAMS
    sl_lo, sl_hi, t1_r, t2_r = prm["sl_min_atr"], prm["sl_max_atr"], prm["t1_r"], prm["t2_r"]
    px, atr = s.c[i], s.atr[i]
    highs, lows = s.pivots(i, lookback=60)
    if side == "BUY":
        supports = [x for x in [s.vwap[i] if s.tf != "1D" else None, s.e21[i]] + lows if x is not None and x < px and px - x <= 2.0 * atr]
        support = max(supports) if supports else px - 0.6 * atr
        extended = px - support > (0.3 if prm["pullback_only"] else 1.0) * atr
        entry_hi = support + 0.3 * atr if extended else px
        entry_lo = max(support, entry_hi - 0.6 * atr)
        if entry_lo >= entry_hi:
            entry_lo = entry_hi - 0.25 * atr
        ref = (entry_lo + entry_hi) / 2
        below = [x for x in lows if x < entry_lo]
        struct_sl = (max(below) if below else entry_lo - 0.6 * atr) - 0.1 * atr
        raw_risk = ref - struct_sl
        risk = min(max(raw_risk, sl_lo * atr), sl_hi * atr)
        sl = ref - risk
        res = [x for x in highs if x > ref + 0.8 * risk]
        t1_plain = ref + t1_r * risk
        t1_cap = min(res) if res and min(res) < t1_plain else None
        t1 = t1_cap if t1_cap is not None else t1_plain
        t2 = ref + t2_r * risk
        anchor = support
    else:
        resist = [x for x in [s.vwap[i] if s.tf != "1D" else None, s.e21[i]] + highs if x is not None and x > px and x - px <= 2.0 * atr]
        resistance = min(resist) if resist else px + 0.6 * atr
        extended = resistance - px > (0.3 if prm["pullback_only"] else 1.0) * atr
        entry_lo = resistance - 0.3 * atr if extended else px
        entry_hi = min(resistance, entry_lo + 0.6 * atr)
        if entry_hi <= entry_lo:
            entry_hi = entry_lo + 0.25 * atr
        ref = (entry_lo + entry_hi) / 2
        above = [x for x in highs if x > entry_hi]
        struct_sl = (min(above) if above else entry_hi + 0.6 * atr) + 0.1 * atr
        raw_risk = struct_sl - ref
        risk = min(max(raw_risk, sl_lo * atr), sl_hi * atr)
        sl = ref + risk
        sup = [x for x in lows if x < ref - 0.8 * risk]
        t1_plain = ref - t1_r * risk
        t1_cap = max(sup) if sup and max(sup) > t1_plain else None
        t1 = t1_cap if t1_cap is not None else t1_plain
        t2 = ref - t2_r * risk
        anchor = resistance
    clamp = "min" if raw_risk < sl_lo * atr else "max" if raw_risk > sl_hi * atr else None
    return {"entry_low": entry_lo, "entry_high": entry_hi, "entry": ref, "stop_loss": sl, "target_1": t1, "target_2": t2,
            "risk": risk, "atr": atr, "wait_for_pullback": extended,
            # how the levels were derived (shown on screen so every number can be traced)
            "anchor": anchor, "struct_sl": struct_sl, "raw_risk": raw_risk, "risk_atr": risk / atr if atr else None,
            "risk_clamp": clamp, "t1_uncapped": t1_plain, "t1_capped_at": t1_cap}


def build_plan(horizon: str, series: dict[str, Series], at_index: int | None = None, mcx: bool = False,
               news_bias: float = 0.0, params: dict[str, Any] | None = None) -> dict[str, Any]:
    """Plan for one horizon. `series` maps timeframe -> Series. `news_bias` in [-100, 100] nudges the score (max 10%)."""
    cfg = HORIZONS[horizon]
    prm = {**params_for(horizon), **(params or {})}
    gate = float(prm["gate"])
    s = series.get(cfg["tf"])
    if s is None or len(s) < 60:
        return {"horizon": horizon, "label": cfg["label"], "timeframe": cfg["tf"], "available": False,
                "reason": f"Need at least 60 {cfg['tf']} candles from Upstox, got {0 if s is None else len(s)}"}
    i = len(s) - 1 if at_index is None else at_index
    t = s.t[i]
    bar_close = s.close_t[i]
    sc = _score(s, i)
    total = _clamp(sc["total"] + 0.1 * max(-100.0, min(100.0, news_bias)))
    htf = [_htf_bias(series.get(tf), bar_close) for tf in cfg["htf"]]
    htf_sum = sum(h["bias"] for h in htf)
    ma_current = sc.get("ma_crossover") or _ma_crossover_snapshot(s, i)
    daily_series = series.get("1D")
    daily_i = daily_series.last_closed_index(bar_close) if daily_series is not None else -1
    daily_ma = _ma_crossover_snapshot(daily_series, daily_i) if daily_i >= 0 else {"available": False, "bias20": 0, "alignment": "unavailable"}
    ma_filter_passed = bool(ma_current.get("available") and daily_ma.get("available") and
                            ma_current.get("bias20") != 0 and
                            ma_current.get("bias20") == daily_ma.get("bias20"))

    decision, reason = "NO_TRADE", ""
    up_ok = all(h["bias"] > 0 for h in htf) if prm["strict_htf"] else (htf_sum > 0 or (htf_sum == 0 and all(h["bias"] >= 0 for h in htf)))
    dn_ok = all(h["bias"] < 0 for h in htf) if prm["strict_htf"] else (htf_sum < 0 or (htf_sum == 0 and all(h["bias"] <= 0 for h in htf)))
    if total >= gate:
        decision, reason = ("BUY", "") if up_ok else ("NO_TRADE", "higher timeframes do not confirm the long side")
    elif total <= -gate:
        decision, reason = ("SELL", "") if dn_ok else ("NO_TRADE", "higher timeframes do not confirm the short side")
    else:
        reason = f"score {total:+.0f} is inside the ±{gate:.0f} no-trade band"

    # Research-backed filter: the 15m swing plan must agree with the previous completed
    # daily SMA7/SMA20 regime. SMA50 remains a scored confluence, not a hard requirement.
    if horizon == "swing" and decision in ("BUY", "SELL"):
        want = 1 if decision == "BUY" else -1
        if not ma_current.get("available") or ma_current.get("bias20") != want or not daily_ma.get("available") or daily_ma.get("bias20") != want:
            decision = "NO_TRADE"
            reason = "15m SMA7/SMA20 and the previous completed daily SMA7/SMA20 do not confirm the same direction"

    end = _session_end(t, mcx)
    tf_step = timedelta(minutes=TF_MIN[cfg["tf"]])
    valid_until = min(bar_close + tf_step * cfg["validity_bars"], end)
    if horizon != "swing" and (end - bar_close) < tf_step * max(3, cfg["validity_bars"] // 2):
        decision, reason = "NO_TRADE", "too close to the session close for a new trade"

    plan: dict[str, Any] = {
        "horizon": horizon, "label": cfg["label"], "timeframe": cfg["tf"], "hold": cfg["hold"], "available": True,
        "decision": decision, "score": round(total, 1), "gate": gate, "factors": sc["scores"], "inputs": sc["inputs"],
        "context": bar_context(s, i),
        "higher_timeframes": htf, "as_of": t.isoformat(), "reason": reason,
        "ma_crossover": {
            "timeframe": ma_current,
            "daily_confirmation": daily_ma,
            "filter_applied": horizon == "swing",
            "filter_passed": ma_filter_passed if horizon == "swing" else None,
            "rule": "For swing BUY/SELL, 15m SMA7/SMA20 must agree with the previous completed daily SMA7/SMA20; SMA50 is a supporting score."
        },
        # the arithmetic behind the score, so the screen can show it line by line
        "raw_score": sc["total"], "news_bias": round(max(-100.0, min(100.0, news_bias)), 1),
        "news_points": round(0.1 * max(-100.0, min(100.0, news_bias)), 2),
        "weights": {k: (0.0 if (k == "vwap" and s.tf == "1D") else v) for k, v in WEIGHTS.items()},
        "params": {k: prm[k] for k in ("gate", "strict_htf", "t1_r", "t2_r", "sl_min_atr", "sl_max_atr", "pullback_only")},
    }
    if decision in ("BUY", "SELL"):
        lv = _levels(s, i, decision, prm)
        plan.update({k: round(v, 2) if isinstance(v, float) else v for k, v in lv.items()})
        plan["valid_until"] = valid_until.isoformat()
        plan["time_stop_bars"] = cfg["time_stop_bars"]
        plan["time_stop_at_latest"] = min(valid_until + tf_step * cfg["time_stop_bars"], end).isoformat()
        plan["rr_t1"] = round(abs(lv["target_1"] - lv["entry"]) / lv["risk"], 2) if lv["risk"] else None
        plan["instructions"] = _instructions(plan)
    return plan


def _instructions(p: dict[str, Any]) -> str:
    side = p["decision"]
    zone = f"{p['entry_low']:,.2f}-{p['entry_high']:,.2f}"
    until = datetime.fromisoformat(p["valid_until"]).strftime("%H:%M")
    wait = "Wait for a pullback into " if p.get("wait_for_pullback") else ""
    verb = "Buy" if side == "BUY" else "Sell"
    return (f"{wait}{verb} in {zone} until {until} IST; skip the trade if price does not trade there by then. "
            f"Stop loss {p['stop_loss']:,.2f}; book part at T1 {p['target_1']:,.2f}, trail the rest to T2 {p['target_2']:,.2f}. "
            f"Exit after {p['time_stop_bars']} {p['timeframe']} bars if T1 has not come.")


def option_levels(plan: dict[str, Any], contract: dict[str, Any] | None, spot: float) -> dict[str, Any] | None:
    """Translate underlying levels into option-premium levels using the contract's delta and gamma (Taylor, 2nd order)."""
    if not contract or plan.get("decision") not in ("BUY", "SELL"):
        return None
    try:
        ltp = float(contract.get("ltp") or 0)
        delta = float(contract.get("delta") or 0)
        gamma = float(contract.get("gamma") or 0)
    except (TypeError, ValueError):
        return None
    if ltp <= 0 or delta == 0:
        return None

    def prem(level: float) -> float:
        d = level - spot
        return round(max(0.05, ltp + delta * d + 0.5 * gamma * d * d), 2)

    lo, hi = sorted((prem(plan["entry_low"]), prem(plan["entry_high"])))
    return {"symbol": contract.get("symbol") or contract.get("trading_symbol"), "instrument_key": contract.get("instrument_key"),
            "strike": contract.get("strike"), "option_type": contract.get("option_type"), "expiry": contract.get("expiry"), "ltp": ltp, "delta": delta,
            "entry_low": lo, "entry_high": hi, "stop_loss": prem(plan["stop_loss"]), "target_1": prem(plan["target_1"]),
            "target_2": prem(plan["target_2"]),
            "basis": f"premium ≈ LTP {ltp:,.2f} + delta {delta:+.2f} × move + ½ gamma × move² (theta and IV changes not included)"}


# ---------------------------------------------------------------------------
# backtest
# ---------------------------------------------------------------------------

# Round-trip trading costs. Option charges follow NSE retail rates in force from 1 Apr 2026 (STT 0.15% of the sell
# premium); brokerage and slippage are user settings. Costs are converted to R so they can be subtracted per trade.
OPTION_RATES = {"stt_sell": 0.0015, "txn": 0.0003503, "stamp_buy": 0.00003, "sebi": 0.000001, "gst": 0.18}
EQUITY_RATES = {"stt_sell": 0.00025, "txn": 0.0000297, "stamp_buy": 0.00003, "sebi": 0.000001, "gst": 0.18}


def cost_in_r(trade_risk_pts: float, price: float, cost: dict[str, Any] | None) -> float:
    """Round-trip cost of one trade as a fraction of its risk (1R).

    Options: risk and premium are per unit of the option (premium risk = |delta| x underlying risk); one lot.
    Equity: per share at the underlying price; brokerage is spread over a position sized to `equity_risk_rupees`."""
    if not cost or trade_risk_pts <= 0:
        return 0.0
    per_order, slip_ticks, tick = float(cost.get("per_order", 20)), float(cost.get("slippage_ticks", 1)), float(cost.get("tick", 0.05))
    if cost.get("option"):
        lot, delta = max(1, int(cost.get("lot") or 1)), abs(float(cost.get("delta") or 0.5)) or 0.5
        prem = float(cost.get("premium") or 0) or max(1.0, 0.005 * price)
        rt, turnover = OPTION_RATES, prem * lot
        charges = 2 * per_order + turnover * (rt["stt_sell"] + 2 * rt["txn"] + rt["stamp_buy"] + 2 * rt["sebi"]) + rt["gst"] * (2 * per_order + 2 * turnover * rt["txn"])
        charges += 2 * slip_ticks * tick * lot
        return charges / (delta * trade_risk_pts * lot)
    rt, qty = EQUITY_RATES, max(1.0, float(cost.get("equity_risk_rupees", 2000)) / trade_risk_pts)
    turnover = price * qty
    charges = 2 * min(per_order, 0.0003 * turnover) + turnover * (rt["stt_sell"] + 2 * rt["txn"] + rt["stamp_buy"] + 2 * rt["sebi"])
    charges += rt["gst"] * 2 * min(per_order, 0.0003 * turnover) + 2 * slip_ticks * tick * qty
    return charges / (trade_risk_pts * qty)


def _bucket_stats(rows: list[dict[str, Any]]) -> dict[str, Any]:
    filled = [r for r in rows if r["o"] != "NOT_FILLED"]
    if not filled:
        return {"n": 0, "hit": None, "exp": None, "exp_net": None}
    return {"n": len(filled), "hit": round(sum(1 for r in filled if r["o"] in ("T1", "T2")) / len(filled) * 100, 1),
            "exp": round(sum(r["r"] for r in filled) / len(filled), 3), "exp_net": round(sum(r["rn"] for r in filled) / len(filled), 3)}


def context_stats(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Hit rate and average result per context bucket: time of day, volatility, score band, higher-timeframe agreement."""
    out: dict[str, dict[str, Any]] = {}
    for dim in ("tod", "vol", "band", "htf"):
        groups: dict[str, list[dict[str, Any]]] = {}
        for r in rows:
            groups.setdefault(str(r[dim]), []).append(r)
        out[dim] = {k: _bucket_stats(v) for k, v in sorted(groups.items())}
    return out


SHRINK_K = 20   # a context bucket counts as much as this many "average" past trades before its own record dominates
MIN_N_GRADE = 30   # fewer filled backtest signals than this can never be called an edge
MIN_EDGE_R = 0.05  # net expectancy (R per trade, after costs) below this is not separable from noise and costs
MIN_FWD_N = 20     # live-graded closed plans needed before the forward record can confirm or refute the backtest


def wilson(hits: int, n: int, z: float = 1.96) -> tuple[float, float]:
    """95% Wilson score interval for a hit rate, in percent. Honest about small samples."""
    if n <= 0:
        return 0.0, 100.0
    p = hits / n
    d = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / d
    half = z * (p * (1 - p) / n + z * z / (4 * n * n)) ** 0.5 / d
    return round(max(0.0, centre - half) * 100, 1), round(min(1.0, centre + half) * 100, 1)


def _plan_buckets(plan: dict[str, Any]) -> dict[str, str]:
    want = 1 if plan.get("decision") == "BUY" else -1
    htf = plan.get("higher_timeframes") or []
    ctx = plan.get("context") or {}
    return {"band": score_band(float(plan.get("score") or 0)),
            "htf": "all" if htf and all((h.get("bias") or 0) * want > 0 for h in htf) else "mixed",
            "tod": str(ctx.get("tod", "late")), "vol": str(ctx.get("vol", "normal"))}


BUCKET_LABELS = {"band": "Score strength", "htf": "Higher timeframes", "tod": "Time of day", "vol": "Volatility"}


def confidence_estimate(plan: dict[str, Any], track: dict[str, Any] | None) -> dict[str, Any]:
    """Probability (in %) that this plan reaches T1 before its stop, once filled, from the plan's own backtest.

    Start from the overall T1-before-SL rate of every filled backtest signal of this horizon. For each situation the plan
    is in (score strength, higher-timeframe agreement, time of day, volatility) look up how past signals in that same
    situation did, shrink that record toward the overall rate (so a bucket with few trades cannot swing the answer), and
    nudge the overall rate by the average shrunk difference. The interval is the 95% Wilson interval of the overall rate:
    the real uncertainty is at least that wide. This is a measured frequency, not a prediction guarantee."""
    tr = track or {}
    n0 = int(tr.get("filled") or 0)
    h0 = tr.get("t1_hit_rate")
    if n0 < 1 or h0 is None:
        return {"available": False, "reason": "The backtest for this plan has not produced filled signals yet."}
    p0 = float(h0) / 100.0
    e0 = tr.get("expectancy_r_net") if tr.get("expectancy_r_net") is not None else tr.get("expectancy_r")
    e0 = float(e0) if e0 is not None else None
    ctx = tr.get("context") or {}
    rows, d_p, d_e = [], [], []
    for dim, bucket in _plan_buckets(plan).items():
        st = (ctx.get(dim) or {}).get(bucket) or {}
        n = int(st.get("n") or 0)
        row: dict[str, Any] = {"dim": dim, "label": BUCKET_LABELS[dim], "bucket": bucket, "n": n}
        if n > 0 and st.get("hit") is not None:
            hits = float(st["hit"]) / 100.0 * n
            shrunk = (hits + SHRINK_K * p0) / (n + SHRINK_K)
            row.update({"raw_pct": round(float(st["hit"]), 1), "shrunk_pct": round(shrunk * 100, 1), "delta_pp": round((shrunk - p0) * 100, 1),
                        "weight_pct": round(n / (n + SHRINK_K) * 100)})
            d_p.append(shrunk - p0)
            en = st.get("exp_net") if st.get("exp_net") is not None else st.get("exp")
            if en is not None and e0 is not None:
                d_e.append((float(en) * n + SHRINK_K * e0) / (n + SHRINK_K) - e0)
        rows.append(row)
    est = min(0.99, max(0.01, p0 + (sum(d_p) / len(d_p) if d_p else 0.0)))
    lo, hi = wilson(int(round(p0 * n0)), n0)
    exp_est = round(e0 + (sum(d_e) / len(d_e) if d_e else 0.0), 3) if e0 is not None else None
    return {"available": True, "pct": round(est * 100, 1), "base_pct": round(p0 * 100, 1), "n": n0, "ci_low": lo, "ci_high": hi,
            "fill_pct": tr.get("fill_rate"), "expectancy_net_r": exp_est, "base_expectancy_net_r": round(e0, 3) if e0 is not None else None,
            "k": SHRINK_K, "rows": rows, "from": tr.get("from"), "to": tr.get("to")}


def edge_grade(track: dict[str, Any] | None, forward: dict[str, Any] | None) -> dict[str, Any]:
    """Plain-language verdict on whether this horizon has shown an edge, from measured results only.

    NEGATIVE: lost money per trade after costs in the backtest.   FAILING: lost money in live-graded plans.
    UNPROVEN: too few signals, or an average too small to separate from costs and noise.
    BACKTEST_EDGE: positive after costs in the backtest, live record still short.   CONFIRMED: also positive live."""
    tr, fw = track or {}, forward or {}
    n = int(tr.get("filled") or 0)
    e = tr.get("expectancy_r_net") if tr.get("expectancy_r_net") is not None else tr.get("expectancy_r")
    fn, fe = int(fw.get("closed") or 0), fw.get("avg_r")
    if n < 1 or e is None:
        return {"grade": "UNPROVEN", "label": "No track record yet", "why": "The backtest for this horizon has not finished."}
    if fn >= MIN_FWD_N and fe is not None and fe < 0:
        return {"grade": "FAILING", "label": "Failing live", "why": f"{fn} live-graded plans averaged {fe:+.2f}R (before costs). Treat new plans as paper-only."}
    if n >= MIN_N_GRADE and e < 0:
        return {"grade": "NEGATIVE", "label": "No edge", "why": f"Backtest over {n} filled signals averaged {e:+.2f}R per trade after costs."}
    if n < MIN_N_GRADE:
        return {"grade": "UNPROVEN", "label": "Unproven", "why": f"Only {n} filled backtest signals; at least {MIN_N_GRADE} are needed before the numbers mean anything."}
    if e < MIN_EDGE_R:
        return {"grade": "UNPROVEN", "label": "Unproven", "why": f"Backtest average {e:+.2f}R per trade after costs is under {MIN_EDGE_R:.2f}R, too small to tell apart from costs and noise."}
    if fn >= MIN_FWD_N and fe is not None and fe > 0:
        return {"grade": "CONFIRMED", "label": "Edge confirmed live", "why": f"Backtest {e:+.2f}R after costs over {n} signals, and {fn} live-graded plans averaged {fe:+.2f}R."}
    return {"grade": "BACKTEST_EDGE", "label": "Backtest edge", "why": f"Backtest {e:+.2f}R per trade after costs over {n} signals. Live record is still short ({fn} closed plans)."}


def summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
    filled = [r for r in rows if r["o"] != "NOT_FILLED"]
    st = _bucket_stats(rows)
    return {"signals": len(rows), "filled": len(filled), "fill_rate": round(len(filled) / len(rows) * 100, 1) if rows else None,
            "t1_hit_rate": st["hit"], "t2_hit_rate": round(sum(1 for r in filled if r["o"] == "T2") / len(filled) * 100, 1) if filled else None,
            "stopped": sum(1 for r in filled if r["o"] == "SL"), "time_exits": sum(1 for r in filled if r["o"] == "TIME"),
            "expectancy_r": st["exp"], "expectancy_r_net": st["exp_net"],
            "cost_r_avg": round(sum(r["r"] - r["rn"] for r in filled) / len(filled), 3) if filled else None,
            "from": rows[0]["d"] if rows else None, "to": rows[-1]["d"] if rows else None,
            "trading_days": len({r["d"] for r in rows})}


def backtest(horizon: str, series: dict[str, Series], mcx: bool = False, step: int = 1, max_signals: int = 3000,
             params: dict[str, Any] | None = None, start: int = 60, stop: int | None = None, cost: dict[str, Any] | None = None) -> dict[str, Any]:
    """Replay `horizon` over the loaded history. One open idea at a time; same-bar SL/T1 counts as a loss.

    Every trade is tagged with its score, higher-timeframe agreement and bar context, and carries both its gross
    result (r) and its result after round-trip costs (rn), so filters can be judged on what they would have earned."""
    cfg = HORIZONS[horizon]
    s = series.get(cfg["tf"])
    if s is None or len(s) < 120:
        return {"horizon": horizon, "available": False, "reason": "not enough history"}
    trades: list[dict[str, Any]] = []
    rows: list[dict[str, Any]] = []
    i = max(60, start)
    end_i = min(len(s) - 2, stop if stop is not None else len(s) - 2)
    while i < end_i and len(trades) < max_signals:
        p = build_plan(horizon, series, at_index=i, mcx=mcx, params=params)
        if p.get("decision") not in ("BUY", "SELL"):
            i += step
            continue
        res = _simulate(p, s, i, cfg)
        trades.append(res)
        want = 1 if p["decision"] == "BUY" else -1
        htf = p.get("higher_timeframes") or []
        risk_pts = abs(float(res.get("fill") or p["entry"]) - p["stop_loss"]) or float(p["risk"])
        c_r = cost_in_r(risk_pts, float(res.get("fill") or p["entry"]), cost) if res["outcome"] != "NOT_FILLED" else 0.0
        ctx = p.get("context") or {}
        rows.append({"d": str(s.t[i].date()), "t": s.t[i].strftime("%H:%M"), "side": p["decision"], "score": p["score"], "g": p["gate"], "band": score_band(p["score"]),
                     "htf": "all" if htf and all((h.get("bias") or 0) * want > 0 for h in htf) else "mixed",
                     "tod": ctx.get("tod", "late"), "vol": ctx.get("vol", "normal"), "o": res["outcome"], "r": float(res["r"]), "rn": round(float(res["r"]) - c_r, 3)})
        i = max(i + step, res["exit_index"] + 1)
    out = {"horizon": horizon, "timeframe": cfg["tf"], "available": True, **summarize(rows),
           "rule": "T1 before stop loss after the entry zone was touched; same-bar touches of both count as a loss; net = after round-trip costs",
           "context": context_stats(rows), "cost_model": {k: cost.get(k) for k in ("option", "lot", "premium", "per_order", "slippage_ticks")} if cost else None,
           "recent": trades[-15:], "rows": rows}
    if not rows:
        days = sorted({str(s.t[k].date()) for k in range(len(s))})
        out.update({"from": days[0] if days else None, "to": days[-1] if days else None})
    return out


def _simulate(p: dict[str, Any], s: Series, i: int, cfg: dict[str, Any]) -> dict[str, Any]:
    buy = p["decision"] == "BUY"
    valid_until = datetime.fromisoformat(p["valid_until"])
    j, fill_j, fill = i + 1, None, None
    while j < len(s) and s.t[j] < valid_until:
        if (buy and s.l[j] <= p["entry_high"]) or (not buy and s.h[j] >= p["entry_low"]):
            fill_j = j
            fill = min(s.o[j], p["entry_high"]) if buy else max(s.o[j], p["entry_low"])
            break
        j += 1
    base = {"time": s.t[i].isoformat(), "side": p["decision"], "entry_low": p["entry_low"], "entry_high": p["entry_high"],
            "stop_loss": p["stop_loss"], "target_1": p["target_1"], "target_2": p["target_2"]}
    if fill_j is None:
        return {**base, "outcome": "NOT_FILLED", "r": 0.0, "exit_index": j}
    risk = abs(fill - p["stop_loss"]) or p["risk"]
    hit_t1 = False
    end = min(len(s) - 1, fill_j + cfg["time_stop_bars"])
    for k in range(fill_j, end + 1):
        lo_, hi_ = s.l[k], s.h[k]
        stop_hit = lo_ <= p["stop_loss"] if buy else hi_ >= p["stop_loss"]
        t1_hit = hi_ >= p["target_1"] if buy else lo_ <= p["target_1"]
        t2_hit = hi_ >= p["target_2"] if buy else lo_ <= p["target_2"]
        if not hit_t1:
            if stop_hit:
                return {**base, "fill": round(fill, 2), "outcome": "SL", "r": -1.0, "exit_index": k}
            if t1_hit:
                hit_t1 = True
                if t2_hit:
                    r = 0.5 * abs(p["target_1"] - fill) / risk + 0.5 * abs(p["target_2"] - fill) / risk
                    return {**base, "fill": round(fill, 2), "outcome": "T2", "r": round(r, 2), "exit_index": k}
                continue
        else:
            # after T1, half is booked and the stop moves to entry for the rest
            if (lo_ <= fill) if buy else (hi_ >= fill):
                return {**base, "fill": round(fill, 2), "outcome": "T1", "r": round(0.5 * abs(p["target_1"] - fill) / risk, 2), "exit_index": k}
            if t2_hit:
                r = 0.5 * abs(p["target_1"] - fill) / risk + 0.5 * abs(p["target_2"] - fill) / risk
                return {**base, "fill": round(fill, 2), "outcome": "T2", "r": round(r, 2), "exit_index": k}
    last = s.c[end]
    move = (last - fill) if buy else (fill - last)
    if hit_t1:
        return {**base, "fill": round(fill, 2), "outcome": "T1", "r": round(0.5 * abs(p["target_1"] - fill) / risk + 0.5 * move / risk, 2), "exit_index": end}
    return {**base, "fill": round(fill, 2), "outcome": "TIME", "r": round(move / risk, 2), "exit_index": end}



def _research_percentile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    xs = sorted(values)
    pos = max(0.0, min(1.0, q)) * (len(xs) - 1)
    lo, hi = int(pos), min(len(xs) - 1, int(pos) + 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (pos - lo)


def _research_stats(trades: list[dict[str, Any]]) -> dict[str, Any]:
    """Summarise closed crossover trades; MFE target rates are excursion-only, not target-before-stop rates."""
    if not trades:
        return {
            "closed_trades": 0, "wins": 0, "win_rate_pct": None, "avg_return_pct": None,
            "median_return_pct": None, "profit_factor": None, "avg_mfe_pct": None,
            "median_mfe_pct": None, "p25_mfe_pct": None, "avg_mae_pct": None,
            "avg_holding_bars": None, "mfe_target_reach": []
        }
    returns = [float(t["return_pct"]) for t in trades]
    mfes = [float(t["mfe_pct"]) for t in trades]
    maes = [float(t["mae_pct"]) for t in trades]
    wins = sum(1 for r in returns if r > 0)
    gross_profit = sum(r for r in returns if r > 0)
    gross_loss = abs(sum(r for r in returns if r < 0))
    return {
        "closed_trades": len(trades), "wins": wins,
        "win_rate_pct": round(wins / len(trades) * 100, 2),
        "avg_return_pct": round(sum(returns) / len(returns), 4),
        "median_return_pct": round(statistics.median(returns), 4),
        "profit_factor": round(gross_profit / gross_loss, 3) if gross_loss else None,
        "avg_mfe_pct": round(sum(mfes) / len(mfes), 4),
        "median_mfe_pct": round(statistics.median(mfes), 4),
        "p25_mfe_pct": round(_research_percentile(mfes, 0.25) or 0.0, 4),
        "avg_mae_pct": round(sum(maes) / len(maes), 4),
        "avg_holding_bars": round(sum(int(t["holding_bars"]) for t in trades) / len(trades), 2),
        "mfe_target_reach": [
            {"target_pct": target, "reached": sum(1 for m in mfes if m >= target),
             "reach_rate_pct": round(sum(1 for m in mfes if m >= target) / len(mfes) * 100, 2)}
            for target in (0.10, 0.15, 0.20, 0.25, 0.30, 0.50)
        ],
    }


def ma_crossover_research(series: Series, daily: Series | None = None) -> dict[str, Any]:
    """1-year-capable, no-lookahead SMA7/20/50 research using OHLC candles.

    Signals are confirmed on a completed bar, entered at the next bar open, and
    exited at the next bar open after the next opposite crossover of the same
    reference MA. Open trades are marked separately and never included in win rate.
    The optional previous-completed-session daily SMA7/SMA20 filter is evaluated
    at each signal time. Returns are underlying percentage returns before costs.
    """
    n = len(series)
    sessions = sorted({t.date() for t in series.t})
    base = {
        "timeframe": series.tf, "from": series.t[0].isoformat() if n else None,
        "to": series.t[-1].isoformat() if n else None, "candles": n,
        "sessions": len(sessions), "entry_exit_rule": "signal on completed crossover bar; entry next bar open; exit next bar open after opposite crossover",
        "return_basis": "underlying percentage return, before brokerage, taxes and slippage",
    }
    if n < 60:
        return {**base, "available": False, "reason": f"Need at least 60 candles; received {n}"}

    split_idx = min(len(sessions) - 1, max(1, int(len(sessions) * 0.70))) if len(sessions) >= 3 else None
    split_date = sessions[split_idx] if split_idx is not None else None
    output: dict[str, Any] = {**base, "available": True, "train_holdout_split": {
        "method": "chronological 70%/30% by session date", "holdout_from": split_date.isoformat() if split_date else None
    }}

    for ref, slow in (("SMA20", series.sma20), ("SMA50", series.sma50)):
        events: list[dict[str, Any]] = []
        for i in range(1, n - 1):  # next bar is required for a non-lookahead entry
            direction = _cross_status(series.sma7, slow, i)
            if direction == "NONE":
                continue
            daily_bias = None
            if daily is not None:
                di = daily.last_closed_index(series.close_t[i])
                if di >= 0 and di < len(daily.sma20) and daily.sma7[di] is not None and daily.sma20[di] is not None:
                    daily_bias = 1 if daily.sma7[di] > daily.sma20[di] else -1 if daily.sma7[di] < daily.sma20[di] else 0
            events.append({
                "cross_i": i, "entry_i": i + 1, "direction": 1 if direction == "BULLISH" else -1,
                "signal_time": series.t[i].isoformat(), "entry_time": series.t[i + 1].isoformat(),
                "entry_price": series.o[i + 1], "daily_bias": daily_bias
            })

        raw_closed: list[dict[str, Any]] = []
        filtered_closed: list[dict[str, Any]] = []
        open_raw: list[dict[str, Any]] = []
        open_filtered: list[dict[str, Any]] = []
        boundary_excluded = 0
        for k, event in enumerate(events):
            # The next event for this SMA pair is the reverse crossover.
            nxt = next((e for e in events[k + 1:] if e["direction"] != event["direction"]), None)
            entry_i = event["entry_i"]
            direction = event["direction"]
            filter_pass = (daily is not None and event["daily_bias"] == direction)
            if nxt is None:
                end_i = n - 1
                if entry_i > end_i:
                    continue
                entry = float(event["entry_price"])
                hi = max(series.h[entry_i:end_i + 1])
                lo = min(series.l[entry_i:end_i + 1])
                last = float(series.c[end_i])
                mfe = max(0.0, (hi - entry) / entry * 100) if direction > 0 else max(0.0, (entry - lo) / entry * 100)
                mae = min(0.0, (lo - entry) / entry * 100) if direction > 0 else min(0.0, (entry - hi) / entry * 100)
                mark = (last - entry) / entry * 100 * direction
                row = {"direction": "LONG" if direction > 0 else "SHORT", "signal_time": event["signal_time"],
                       "entry_time": event["entry_time"], "entry_price": round(entry, 2),
                       "last_close": round(last, 2), "unrealized_return_pct": round(mark, 4),
                       "mfe_so_far_pct": round(mfe, 4), "mae_so_far_pct": round(mae, 4)}
                open_raw.append(row)
                if filter_pass:
                    open_filtered.append(row)
                continue

            exit_i = nxt["entry_i"]  # exit at the next bar open after opposite cross
            if exit_i >= n:
                continue
            end_i = nxt["cross_i"]  # include the opposite-signal candle, not the exit candle's later range
            entry = float(event["entry_price"])
            exit_price = float(series.o[exit_i])
            hi = max(series.h[entry_i:end_i + 1])
            lo = min(series.l[entry_i:end_i + 1])
            ret = (exit_price - entry) / entry * 100 * direction
            mfe = max(0.0, (hi - entry) / entry * 100) if direction > 0 else max(0.0, (entry - lo) / entry * 100)
            mae = min(0.0, (lo - entry) / entry * 100) if direction > 0 else min(0.0, (entry - hi) / entry * 100)
            row = {
                "direction": "LONG" if direction > 0 else "SHORT", "signal_time": event["signal_time"],
                "entry_time": event["entry_time"], "entry_price": round(entry, 2),
                "exit_signal_time": nxt["signal_time"], "exit_time": series.t[exit_i].isoformat(),
                "exit_price": round(exit_price, 2), "return_pct": round(ret, 6),
                "mfe_pct": round(mfe, 6), "mae_pct": round(mae, 6),
                "holding_bars": max(1, end_i - entry_i + 1)
            }
            raw_closed.append(row)
            if filter_pass:
                filtered_closed.append(row)

        def split_stats(rows: list[dict[str, Any]]) -> dict[str, Any]:
            train = [t for t in rows if split_date and datetime.fromisoformat(t["exit_time"]).date() < split_date]
            holdout = [t for t in rows if split_date and datetime.fromisoformat(t["signal_time"]).date() >= split_date]
            return {
                "train": {**_research_stats(train), "period": "closed before holdout boundary"},
                "holdout": {**_research_stats(holdout), "period": "signals on/after holdout boundary"},
                "boundary_or_unassigned_trades": max(0, len(rows) - len(train) - len(holdout))
            }

        filter_available = daily is not None and len(daily) >= 20
        output[ref] = {
            "raw": {
                **_research_stats(raw_closed), "open_positions": len(open_raw),
                "open_position_details": open_raw[:5], **split_stats(raw_closed)
            },
            "previous_completed_daily_sma7_sma20_filter": {
                "available": filter_available,
                "rule": "take only crossover signals whose previous completed daily SMA7/SMA20 bias agrees with the signal direction",
                **(_research_stats(filtered_closed) if filter_available else _research_stats([])),
                "open_positions": len(open_filtered) if filter_available else 0,
                "open_position_details": open_filtered[:5] if filter_available else [],
                **(split_stats(filtered_closed) if filter_available else {})
            },
            "signals_observed": len(events),
            "signals_excluded_by_daily_filter": max(0, len(events) - len([e for e in events if daily is not None and e["daily_bias"] == e["direction"]])) if filter_available else None
        }
    return output



def evaluate_live(plan: dict[str, Any], one_min: Series, now: datetime) -> dict[str, Any]:
    """Outcome of a recorded plan from 1-minute candles after it was issued (same rules as the backtest, by clock time).

    Returns status: PENDING (zone not touched yet, still valid), EXPIRED (zone never touched), OPEN (filled, running),
    T1 / T2 (target reached; stop moves to entry after T1), SL (stopped before T1), TIME (time stop hit)."""
    buy = plan["side"] == "BUY"
    issued = datetime.fromisoformat(plan["created_at"]).astimezone(IST)
    valid_until = datetime.fromisoformat(plan["valid_until"]).astimezone(IST)
    tf_min = TF_MIN.get(plan["timeframe"], 5)
    fill_t, fill, hit_t1 = None, None, False
    res: dict[str, Any] = {"status": "PENDING"}
    for k in range(len(one_min)):
        t = one_min.t[k]
        if t < issued:
            continue
        lo_, hi_, o_ = one_min.l[k], one_min.h[k], one_min.o[k]
        if fill_t is None:
            if t >= valid_until:
                return {"status": "EXPIRED", "closed_at": valid_until.isoformat()}
            if (buy and lo_ <= plan["entry_high"]) or (not buy and hi_ >= plan["entry_low"]):
                fill_t = t
                fill = min(o_, plan["entry_high"]) if buy else max(o_, plan["entry_low"])
                res = {"status": "OPEN", "fill_price": round(fill, 2), "filled_at": t.isoformat()}
            else:
                continue
        risk = abs(fill - plan["stop_loss"]) or 1e-6
        time_stop = min(fill_t + timedelta(minutes=tf_min * int(plan["time_stop_bars"])),
                        datetime.fromisoformat(plan["time_stop_at_latest"]).astimezone(IST))
        stop_hit = lo_ <= plan["stop_loss"] if buy else hi_ >= plan["stop_loss"]
        t1_hit = hi_ >= plan["target_1"] if buy else lo_ <= plan["target_1"]
        t2_hit = hi_ >= plan["target_2"] if buy else lo_ <= plan["target_2"]
        part1 = abs(plan["target_1"] - fill) / risk
        if not hit_t1:
            if stop_hit:
                return {**res, "status": "SL", "exit_price": plan["stop_loss"], "closed_at": t.isoformat(), "r": -1.0}
            if t1_hit:
                hit_t1 = True
                res = {**res, "status": "OPEN", "t1_at": t.isoformat()}
                if t2_hit:
                    return {**res, "status": "T2", "exit_price": plan["target_2"], "closed_at": t.isoformat(),
                            "r": round(0.5 * part1 + 0.5 * abs(plan["target_2"] - fill) / risk, 2)}
                continue
        else:
            if (lo_ <= fill) if buy else (hi_ >= fill):
                return {**res, "status": "T1", "exit_price": round(fill, 2), "closed_at": t.isoformat(), "r": round(0.5 * part1, 2)}
            if t2_hit:
                return {**res, "status": "T2", "exit_price": plan["target_2"], "closed_at": t.isoformat(),
                        "r": round(0.5 * part1 + 0.5 * abs(plan["target_2"] - fill) / risk, 2)}
        if t >= time_stop:
            move = (one_min.c[k] - fill) if buy else (fill - one_min.c[k])
            r = (0.5 * part1 + 0.5 * move / risk) if hit_t1 else move / risk
            return {**res, "status": "T1" if hit_t1 else "TIME", "exit_price": one_min.c[k], "closed_at": t.isoformat(), "r": round(r, 2)}
    if fill_t is None and now >= valid_until:
        return {"status": "EXPIRED", "closed_at": valid_until.isoformat()}
    return res
