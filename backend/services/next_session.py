"""Next-session outlook: direction, opening gap and expected range for the next trading day, with walk-forward validation.

Features (all known at today's close, from Upstox data):
  ret_1d      today's close-to-close return (in ATR units)
  clv         close location in the day's range (-1 at the low, +1 at the high)
  last_hour   move over the final hour of the session (in ATR units, from 60-minute candles)
  trend       close vs 20-day EMA (in ATR units)
  slope       5-day change of the 20-day EMA (in ATR units)
  rsi         14-day RSI, centred and scaled
  vix_chg     India VIX 1-day change (%), when available
  us_ret      S&P 500 return of the US session that closes after India's close the same date (known before India's next open)

Model: L2-regularised logistic regression (numpy, no external ML libs). It is validated walk-forward: for every test day
the model is fitted only on days before it, so the reported accuracy is out-of-sample. The expected range is
close +/- k x ATR(14), with k picked so that ~70% of past next-day ranges fell inside it.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from typing import Any

import numpy as np

IST = timezone(timedelta(hours=5, minutes=30))
FEATURES = ["ret_1d", "clv", "last_hour", "trend", "slope", "rsi", "vix_chg", "us_ret"]


def _d(c: dict[str, Any]) -> date:
    return datetime.fromisoformat(str(c["timestamp"]).replace("Z", "+00:00")).astimezone(IST).date()


def _ema(vals: list[float], n: int) -> list[float]:
    k, e, out = 2 / (n + 1), vals[0], []
    for v in vals:
        e = v * k + e * (1 - k)
        out.append(e)
    return out


def build_dataset(daily: list[dict[str, Any]], hourly: list[dict[str, Any]] | None = None,
                  vix_daily: list[dict[str, Any]] | None = None, us_returns: dict[date, float] | None = None) -> list[dict[str, Any]]:
    days = sorted({_d(c): c for c in daily if c.get("close") is not None}.items())
    if len(days) < 60:
        return []
    o = [float(c["open"]) for _, c in days]
    h = [float(c["high"]) for _, c in days]
    lo = [float(c["low"]) for _, c in days]
    cl = [float(c["close"]) for _, c in days]
    dts = [d for d, _ in days]
    tr = [h[0] - lo[0]] + [max(h[i] - lo[i], abs(h[i] - cl[i - 1]), abs(lo[i] - cl[i - 1])) for i in range(1, len(cl))]
    atr, prev = [], None
    for t in tr:
        prev = t if prev is None else (prev * 13 + t) / 14
        atr.append(max(prev, 1e-6))
    e20 = _ema(cl, 20)
    gains = [0.0] + [max(0.0, cl[i] - cl[i - 1]) for i in range(1, len(cl))]
    losses = [0.0] + [max(0.0, cl[i - 1] - cl[i]) for i in range(1, len(cl))]
    ag, al, rsi = 0.0, 0.0, []
    for i in range(len(cl)):
        ag = (ag * 13 + gains[i]) / 14
        al = (al * 13 + losses[i]) / 14
        rsi.append(100 - 100 / (1 + ag / max(al, 1e-9)))
    last_hour: dict[date, float] = {}
    if hourly:
        by_day: dict[date, list[dict[str, Any]]] = {}
        for c in sorted(hourly, key=lambda c: c["timestamp"]):
            by_day.setdefault(_d(c), []).append(c)
        for d, bars in by_day.items():
            if len(bars) >= 2:
                last_hour[d] = float(bars[-1]["close"]) - float(bars[-1]["open"])
    vix: dict[date, float] = {}
    if vix_daily:
        vs = sorted({_d(c): float(c["close"]) for c in vix_daily if c.get("close")}.items())
        for i in range(1, len(vs)):
            vix[vs[i][0]] = (vs[i][1] / vs[i - 1][1] - 1) * 100 if vs[i - 1][1] else 0.0
    rows = []
    for i in range(25, len(cl)):
        a = atr[i - 1]
        rng = h[i] - lo[i]
        row = {
            "date": dts[i].isoformat(),
            "close": cl[i], "atr": atr[i],
            "ret_1d": (cl[i] - cl[i - 1]) / a,
            "clv": ((cl[i] - lo[i]) - (h[i] - cl[i])) / rng if rng > 0 else 0.0,
            "last_hour": last_hour.get(dts[i], 0.0) / a,
            "trend": (cl[i] - e20[i]) / a,
            "slope": (e20[i] - e20[i - 5]) / a,
            "rsi": (rsi[i] - 50) / 25,
            "vix_chg": vix.get(dts[i], 0.0) / 5,
            "us_ret": (us_returns or {}).get(dts[i], 0.0),
            "us_known": dts[i] in (us_returns or {}),
        }
        if i + 1 < len(cl):
            row["next_up"] = 1 if cl[i + 1] > cl[i] else 0
            row["next_gap_up"] = 1 if o[i + 1] > cl[i] else 0
            row["next_range_atr"] = (max(h[i + 1], cl[i]) - min(lo[i + 1], cl[i])) / atr[i]
            row["next_ret"] = cl[i + 1] / cl[i] - 1
        rows.append(row)
    return rows


def _fit(X: np.ndarray, y: np.ndarray, l2: float = 1.0, iters: int = 300, lr: float = 0.2) -> np.ndarray:
    Xb = np.hstack([np.ones((len(X), 1)), X])
    w = np.zeros(Xb.shape[1])
    for _ in range(iters):
        p = 1 / (1 + np.exp(-Xb @ w))
        grad = Xb.T @ (p - y) / len(y) + l2 * np.r_[0, w[1:]] / len(y)
        w -= lr * grad
    return w


def _prob(w: np.ndarray, x: np.ndarray) -> float:
    return float(1 / (1 + np.exp(-(w[0] + x @ w[1:]))))


def walk_forward(rows: list[dict[str, Any]], target: str, min_train: int = 120, refit_every: int = 10) -> dict[str, Any]:
    data = [r for r in rows if target in r]
    if len(data) < min_train + 30:
        return {"available": False, "reason": f"need {min_train + 30} days, have {len(data)}"}
    X = np.array([[r[f] for f in FEATURES] for r in data])
    y = np.array([r[target] for r in data], dtype=float)
    preds, w = [], None
    for i in range(min_train, len(data)):
        if w is None or (i - min_train) % refit_every == 0:
            w = _fit(X[:i], y[:i])
        preds.append((_prob(w, X[i]), y[i]))
    p = np.array([a for a, _ in preds])
    t = np.array([b for _, b in preds])
    acc = float(((p >= 0.5) == (t == 1)).mean())
    base_rate = float(y[:min_train].mean())
    baseline = float(((base_rate >= 0.5) == (t == 1)).mean())  # always predict the training-majority side
    confident = np.abs(p - 0.5) >= 0.1
    return {
        "available": True, "target": target, "test_days": int(len(t)),
        "from": data[min_train]["date"], "to": data[-1]["date"],
        "accuracy_pct": round(acc * 100, 1), "baseline_pct": round(baseline * 100, 1),
        "confident_days": int(confident.sum()),
        "confident_accuracy_pct": round(float(((p[confident] >= 0.5) == (t[confident] == 1)).mean()) * 100, 1) if confident.any() else None,
        "brier": round(float(((p - t) ** 2).mean()), 4),
    }


def range_multiplier(rows: list[dict[str, Any]], coverage: float = 0.7) -> tuple[float, float]:
    vals = sorted(r["next_range_atr"] / 2 for r in rows if "next_range_atr" in r)
    if not vals:
        return 0.6, 0.0
    k = vals[min(len(vals) - 1, int(len(vals) * coverage))]
    return round(k, 3), round(sum(1 for v in vals if v <= k) / len(vals) * 100, 1)


def predict(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Fit on all labelled history and score the latest (unlabelled) day."""
    if not rows:
        return {"available": False, "reason": "no daily history"}
    hist = [r for r in rows if "next_up" in r]
    last = rows[-1]
    x = np.array([last[f] for f in FEATURES])
    out: dict[str, Any] = {"available": True, "as_of": last["date"], "close": last["close"], "atr": round(last["atr"], 2),
                           "features": {f: round(last[f], 3) for f in FEATURES}}
    for target, key in (("next_up", "p_up"), ("next_gap_up", "p_gap_up")):
        w = _fit(np.array([[r[f] for f in FEATURES] for r in hist]), np.array([r[target] for r in hist], dtype=float))
        out[key] = round(_prob(w, x) * 100, 1)
        out[key + "_drivers"] = sorted(({"feature": f, "effect": round(float(w[j + 1] * x[j]), 3)} for j, f in enumerate(FEATURES)),
                                       key=lambda d: -abs(d["effect"]))[:3]
    k, cov = range_multiplier(hist)
    out["expected_range"] = {"low": round(last["close"] - k * last["atr"], 2), "high": round(last["close"] + k * last["atr"], 2),
                             "k_atr": k, "historical_coverage_pct": cov}

    # Robust close estimate from the nearest historical sessions in the same feature space.
    # This is an analogue estimate, not a guaranteed target or an extra model probability.
    labelled_returns = [r for r in hist if "next_ret" in r and np.isfinite(float(r["next_ret"]))]
    if labelled_returns:
        scales = {}
        for f in FEATURES:
            vals = np.asarray([float(r[f]) for r in hist], dtype=float)
            sd = float(np.std(vals))
            scales[f] = sd if sd > 1e-8 else 1.0
        distances = []
        for r in labelled_returns:
            d2 = sum(((float(r[f]) - float(last[f])) / scales[f]) ** 2 for f in FEATURES)
            distances.append((float(np.sqrt(d2)), float(r["next_ret"]), r["date"]))
        analog_n = min(30, len(distances))
        analogs = sorted(distances, key=lambda x: x[0])[:analog_n]
        returns = sorted(x[1] for x in analogs)

        def _q(values: list[float], qv: float) -> float:
            if len(values) == 1:
                return values[0]
            pos = (len(values) - 1) * qv
            lo_i, hi_i = int(pos), min(len(values) - 1, int(pos) + 1)
            frac = pos - lo_i
            return values[lo_i] * (1 - frac) + values[hi_i] * frac

        r20, r50, r80 = _q(returns, 0.20), _q(returns, 0.50), _q(returns, 0.80)
        out["close_analogue"] = {
            "expected_close": round(float(last["close"]) * (1 + r50), 2),
            "low_20": round(float(last["close"]) * (1 + r20), 2),
            "high_80": round(float(last["close"]) * (1 + r80), 2),
            "median_return_pct": round(r50 * 100, 3),
            "sample_size": analog_n,
            "method": "median next-session return of the 30 nearest historical feature analogues",
            "analogue_dates": [x[2] for x in analogs[:5]]
        }
    else:
        out["close_analogue"] = {"available": False, "reason": "not enough labelled next-session returns"}

    p = out["p_up"]
    out["bias"] = "UP" if p >= 57 else "DOWN" if p <= 43 else "NEUTRAL"
    return out


def intraday_gap_statistics(daily: list[dict[str, Any]], intraday: list[dict[str, Any]],
                            min_gap_pct: float = 0.05) -> dict[str, Any]:
    """One-year descriptive gap-fill and 09:15–11:00 studies from actual Upstox OHLC candles."""
    def _dt(c: dict[str, Any]) -> datetime | None:
        raw = c.get("timestamp")
        if raw is None:
            return None
        try:
            if isinstance(raw, (int, float)):
                dt = datetime.fromtimestamp(float(raw) / 1000.0, tz=timezone.utc)
            else:
                dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=IST)
            return dt.astimezone(IST)
        except Exception:
            return None

    daily_rows = []
    for c in daily or []:
        try:
            d = _d(c)
            op, hi, lo, cl = (float(c[k]) for k in ("open", "high", "low", "close"))
            if op > 0 and cl > 0:
                daily_rows.append((d, op, hi, lo, cl))
        except Exception:
            continue
    daily_rows.sort(key=lambda x: x[0])

    by_day: dict[date, list[tuple[datetime, dict[str, Any]]]] = {}
    for c in intraday or []:
        dt = _dt(c)
        if dt is not None:
            by_day.setdefault(dt.date(), []).append((dt, c))
    for bars in by_day.values():
        bars.sort(key=lambda x: x[0])

    gap_rows = []
    morning_rows = []
    for i in range(1, len(daily_rows)):
        d, op, hi, lo, cl = daily_rows[i]
        prev_close = daily_rows[i - 1][4]
        gap_pct = (op / prev_close - 1) * 100 if prev_close else 0.0
        if abs(gap_pct) >= min_gap_pct:
            side = "UP" if gap_pct > 0 else "DOWN"
            bars = by_day.get(d, [])
            filled = lo <= prev_close if side == "UP" else hi >= prev_close
            first_fill = None
            for dt, bar in bars:
                bar_lo = float(bar.get("low") or bar.get("close") or 0)
                bar_hi = float(bar.get("high") or bar.get("close") or 0)
                crossed = bar_lo <= prev_close if side == "UP" else bar_hi >= prev_close
                if crossed:
                    first_fill = dt + timedelta(minutes=5)  # bar timestamp is its start time
                    break
            gap_rows.append({
                "date": d.isoformat(), "side": side, "gap_pct": round(gap_pct, 3),
                "gap_points": round(op - prev_close, 2), "filled_by_close": bool(filled),
                "first_fill_time": first_fill.strftime("%H:%M") if first_fill else None,
                "intraday_bars": len(bars)
            })

        bars = [(dt, bar) for dt, bar in by_day.get(d, []) if (dt.hour, dt.minute) >= (9, 15) and (dt.hour, dt.minute) < (11, 0)]
        if len(bars) >= 10:
            first_open = float(bars[0][1].get("open") or bars[0][1].get("close") or 0)
            last_close = float(bars[-1][1].get("close") or 0)
            highs = [float(x.get("high") or x.get("close") or 0) for _, x in bars]
            lows = [float(x.get("low") or x.get("close") or 0) for _, x in bars]
            if first_open > 0 and last_close > 0:
                morning_rows.append({
                    "date": d.isoformat(),
                    "return_pct": (last_close / first_open - 1) * 100,
                    "return_points": last_close - first_open,
                    "high_from_open_pct": (max(highs) / first_open - 1) * 100,
                    "low_from_open_pct": (min(lows) / first_open - 1) * 100
                })

    def _gap_summary(rows: list[dict[str, Any]], side: str) -> dict[str, Any]:
        group = [r for r in rows if r["side"] == side]
        n = len(group)
        filled = [r for r in group if r["filled_by_close"]]
        timed = [r for r in group if r["first_fill_time"]]
        def _time_pct(cutoff: str) -> float | None:
            if not timed:
                return None
            return round(sum(1 for r in timed if r["first_fill_time"] <= cutoff) / n * 100, 1)
        gaps = sorted(abs(float(r["gap_pct"])) for r in group)
        def _q(qv: float) -> float | None:
            if not gaps:
                return None
            pos = (len(gaps) - 1) * qv
            low_i, high_i = int(pos), min(len(gaps) - 1, int(pos) + 1)
            return round(gaps[low_i] * (1 - (pos - low_i)) + gaps[high_i] * (pos - low_i), 3)
        return {
            "sessions": n, "filled_by_close": len(filled),
            "fill_pct": round(len(filled) / n * 100, 1) if n else None,
            "filled_by_0930_pct": _time_pct("09:30"),
            "filled_by_1000_pct": _time_pct("10:00"),
            "filled_by_1100_pct": _time_pct("11:00"),
            "median_gap_pct": _q(0.50), "p25_gap_pct": _q(0.25), "p75_gap_pct": _q(0.75),
            "timed_fill_sessions": len(timed)
        }

    up = _gap_summary(gap_rows, "UP")
    down = _gap_summary(gap_rows, "DOWN")
    mret = [float(r["return_pct"]) for r in morning_rows]
    mpoints = [float(r["return_points"]) for r in morning_rows]
    def _median(vals: list[float]) -> float | None:
        return round(float(np.median(vals)), 3) if vals else None
    return {
        "source": "Upstox daily and native 5-minute candles",
        "daily_sessions": len(daily_rows),
        "intraday_sessions_with_bars": len(by_day),
        "gap_threshold_pct": min_gap_pct,
        "gap_refill": {"up_gaps": up, "down_gaps": down, "sample": len(gap_rows)},
        "morning_0915_1100": {
            "sessions": len(morning_rows),
            "positive_pct": round(sum(1 for x in mret if x > 0) / len(mret) * 100, 1) if mret else None,
            "negative_pct": round(sum(1 for x in mret if x < 0) / len(mret) * 100, 1) if mret else None,
            "median_return_pct": _median(mret),
            "median_return_points": _median(mpoints),
            "median_high_from_open_pct": _median([float(x["high_from_open_pct"]) for x in morning_rows]),
            "median_low_from_open_pct": _median([float(x["low_from_open_pct"]) for x in morning_rows])
        },
        "sample_dates": [r["date"] for r in gap_rows[-5:]]
    }
