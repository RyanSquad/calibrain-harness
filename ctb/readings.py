"""Model readings: the CaliTerrain, CaliCells and CaliAshi indicators, built from the classifier's own answers.

Nothing here trains a network. Every number comes from questions the harness already asks the model
on each decision bar, plus one block of hypothetical-price scenarios that rides in the SAME request
(Jev reads the state once and has no cap on the number of questions, so the price grid costs input
tokens, not extra requests).

Per decision bar, a reading holds:
- activation   calibrated P(price higher at the horizon): above 0.5 the model reads up, below it reads down
- bits         binary entropy of the activation (1 bit = a coin flip, 0 = certain)
- nets         the separate reads behind it (real market, mirrored market, ensemble members); "agree"
               when they all sit on the same side of 0.5
- surface      the activation re-asked at hypothetical closes of the next bar, across +-2.5 ATR: the
               hills and valleys of CaliTerrain, and the price at which the read flips
- dist         the return distribution over the horizon, as price levels (fallback surface)
- exp_ret_pct  the mean of that distribution (the body of CaliCells / CaliAshi candles)
- p_rev        chance the move goes against the read, given that the bracket resolves (the lit cells)

Series-level fields (since, hold, signal accuracy, top?/bottom? markers) are computed over the run of
readings. Backfilled readings (asked about past bars, without order-book / flow / derivatives data)
are drawn but never counted in the accuracy.
"""

from __future__ import annotations

import math
from typing import Any

from . import indicators as ind
from .calibration import PRIOR_W
from .ensemble import blend_scalar, blend_sources, norm_weights, source_probs
from .kairos.questions import ANCHOR, BRACKET_IDS, RETURN_BIN_EDGES_IN_D, RETURN_BIN_IDS
from .market.store import Bar

SCENARIO_STEP_ATR = 0.5
SCENARIO_FIELDS = ("return_last_bar_pct", "return_last_12_bars_pct", "price_vs_ema20_pct", "price_vs_ema50_pct",
                   "price_vs_ema200_pct", "rsi14", "macd_hist_pct_of_price", "bollinger_position_0_to_1",
                   "range_position_50_bars_0_to_1")
SCN_PREFIX = "scn_"


# ------------------------------------------------------------------ scenario grid (sent with the decision request)
def grid_multiples(levels: int) -> list[float]:
    """ATR multiples of the grid, centred on 0: 11 levels -> -2.5 .. +2.5 in 0.5 steps."""
    half = (levels - 1) // 2
    return [round((i - half) * SCENARIO_STEP_ATR, 3) for i in range(2 * half + 1)]


def _features(bars: list[Bar]) -> dict[str, Any] | None:
    from .features import tf_block  # late import: features imports nothing from here, but keep the graph one-way
    blk = tf_block(_Bars(bars), "x")
    return {k: blk[k] for k in SCENARIO_FIELDS if k in blk} if blk else None


class _Bars:
    """Minimal SymbolState stand-in so tf_block can run on a synthetic bar list."""

    def __init__(self, bars: list[Bar]):
        self._b = bars

    def closed_bars(self, _tf: str) -> list[Bar]:
        return self._b


def scenario_block(dec: list[Bar], last_price: float, tf_label: str, levels: int) -> tuple[dict[str, Any], list[dict[str, Any]]] | None:
    """State block + grid for `levels` hypothetical closes of the NEXT decision bar.

    Each scenario appends one synthetic bar (open = last close, close = the scenario price, average
    volume) and recomputes the decision-timeframe features that move with the close. Higher timeframes
    barely move within one bar and are left as they are in the main state."""
    if levels < 3 or len(dec) < 60:
        return None
    atr = ind.atr([b.h for b in dec], [b.l for b in dec], [b.c for b in dec])
    if not atr:
        return None
    vol = sum(b.v for b in dec[-20:]) / 20
    step_t = dec[-1].t - dec[-2].t
    o = dec[-1].c
    scen, grid = [], []
    for i, m in enumerate(grid_multiples(levels)):
        p = last_price + m * atr
        if p <= 0:
            continue
        syn = Bar(t=dec[-1].t + step_t, o=o, h=max(o, p), l=min(o, p), c=p, v=vol, turnover=vol * p)
        f = _features(dec + [syn])
        if not f:
            continue
        scen.append({"close_vs_last_price_pct": round(100 * (p / last_price - 1), 3), f"{tf_label}_features_if_next_bar_closes_here": f})
        grid.append({"i": i, "qid": f"{SCN_PREFIX}{i}", "atr_mult": m, "price": p, "idx": len(scen) - 1})
    if len(grid) < 3:
        return None
    block = {
        "what_this_is": (f"Hypothetical closes of the next {tf_label} bar, from {grid_multiples(levels)[0]} to +{grid_multiples(levels)[-1]} "
                         f"ATR around last_price, each with the {tf_label} indicators recomputed as if the bar closed there. "
                         "Everything else in the state is unchanged."),
        "scenarios": scen,
    }
    return block, grid


def scenario_questions(grid: list[dict[str, Any]], tf_label: str, horizon_min: int) -> dict[str, Any]:
    qs: dict[str, Any] = {}
    for g in grid:
        path = f"`price_scenarios.scenarios[{g['idx']}]`"
        qs[g["qid"]] = {
            "type": "noul",
            "instructions": (f"Suppose the next {tf_label} bar closes at the hypothetical price in {path} (close_vs_last_price_pct "
                             f"from last_price), with the indicators listed there. Would the price {horizon_min} minutes after that "
                             "close be higher than that close? " + ANCHOR + f" (key: price_higher_at_horizon, scenario {g['idx']})"),
            "criteria": {
                "true": f"The price {horizon_min} minutes after the hypothetical close is above that close.",
                "false": f"The price {horizon_min} minutes after the hypothetical close is at or below that close.",
            },
        }
    return qs


# ------------------------------------------------------------------ one reading from one decision row
def entropy_bits(p: float) -> float:
    if p <= 0 or p >= 1:
        return 0.0
    return -(p * math.log2(p) + (1 - p) * math.log2(1 - p))


def _w(weights: dict[str, Any], q: str) -> float:
    return norm_weights((weights or {}).get(q, {"model": PRIOR_W})).get("model", PRIOR_W)


def reading(row: dict[str, Any]) -> dict[str, Any] | None:
    """Turn one stored decision (live or backfill) into a reading. None when the model gave no direction."""
    dj = row.get("decision_json") or {}
    meta = dj.get("meta") or {}
    parsed = dj.get("parsed_used") or row.get("parsed_json") or {}
    if "direction" not in parsed or not row.get("bar_time"):
        return None
    base = meta.get("base_rates") or {}
    weights = dj.get("weights") or {}
    base_up = base.get("price_higher_at_horizon", 0.5)
    a = dj.get("p_up")
    if a is None:
        a = blend_scalar({"model": parsed["direction"]["p"]}, base_up, weights.get("direction", {"model": PRIOR_W}))
    a = min(max(float(a), 1e-4), 1 - 1e-4)
    price = float(row.get("price") or meta.get("price"))
    sl_bp = float(row.get("sl_bp") or meta.get("sl_bp"))

    # surface: scenario answers, calibrated like the direction question (same weight, same base rate)
    w = _w(weights, "direction")
    surface = []
    for g in meta.get("scenarios") or []:
        ans = parsed.get(g["qid"])
        if ans is not None:
            surface.append([round(g["price"], 8), round(w * ans["p"] + (1 - w) * base_up, 4), g["atr_mult"]])
    surface.sort(key=lambda x: x[0])

    # return distribution as price levels
    dist = None
    rd = parsed.get("return_distribution")
    if rd:
        probs = rd["probs"]
        if base.get("return_distribution"):
            probs = blend_sources({"model": probs}, base["return_distribution"], weights.get("return_distribution", {"model": PRIOR_W}))
        d = sl_bp / 10000
        edges = [price * (1 + e * d) for e in RETURN_BIN_EDGES_IN_D]
        lo = [price * (1 - 3 * d)] + edges
        hi = edges + [price * (1 + 3 * d)]
        dist = [[round(lo[i], 8), round(hi[i], 8), round(probs[RETURN_BIN_IDS[i]], 4)] for i in range(7)]

    exp_ret_pct = None
    if dj.get("expected_move_in_d") is not None:
        exp_ret_pct = dj["expected_move_in_d"] * sl_bp / 100
    elif dist:
        mids = [(x[0] + x[1]) / 2 for x in dist]
        exp_ret_pct = 100 * (sum(m * x[2] for m, x in zip(mids, dist)) / price - 1)

    # chance the move goes against the read, given that one side of the bracket is hit
    side = "long" if a >= 0.5 else "short"
    pt, ps = dj.get(f"p_{side}_target"), dj.get(f"p_{side}_stop")
    if pt is None and f"{side}_bracket" in parsed:
        bp = parsed[f"{side}_bracket"]["probs"]
        if base.get(f"{side}_bracket"):
            bp = blend_sources(source_probs(f"{side}_bracket", {"model": parsed}), base[f"{side}_bracket"],
                               weights.get(f"{side}_bracket", {"model": PRIOR_W}))
        pt, ps = bp["target_first"], bp["stop_first"]
    p_rev = ps / (pt + ps) if pt is not None and ps is not None and pt + ps > 0 else None

    nets = dj.get("nets") or {}
    agree = None
    if len(nets) >= 2:
        sides = {v >= 0.5 for v in nets.values() if v is not None}
        agree = len(sides) == 1

    lab = row.get("label_json") or {}
    return {
        "id": row.get("id"), "t": int(row["bar_time"]), "ts": row.get("ts"), "price": price, "sl_bp": sl_bp,
        "horizon_min": row.get("horizon_min"), "activation": round(a, 4), "bits": round(entropy_bits(a), 3),
        "side": "up" if a >= 0.5 else "down", "nets": nets, "agree": agree, "surface": surface, "dist": dist,
        "exp_ret_pct": round(exp_ret_pct, 4) if exp_ret_pct is not None else None,
        "p_rev": round(p_rev, 4) if p_rev is not None else None,
        "backfill": row.get("probe") == "backfill",
        "realized_ret_pct": lab.get("return_pct") if lab and not lab.get("unlabelable") else None,
    }


# ------------------------------------------------------------------ series-level fields
def flip_price(r: dict[str, Any]) -> dict[str, Any] | None:
    """The close of the next bar at which the read would flip side, interpolated on the scenario grid."""
    s = r.get("surface") or []
    if len(s) < 3:
        return None
    price, up = r["price"], r["activation"] >= 0.5
    if not up:  # nearest price above the current one where the read turns up
        pts = [p for p in s if p[0] >= price * 0.999999]
        for a, b in zip(pts, pts[1:]):
            if a[1] < 0.5 <= b[1]:
                x = a[0] + (0.5 - a[1]) * (b[0] - a[0]) / (b[1] - a[1])
                return {"dir": "up", "price": x, "pct": 100 * (x / price - 1)}
        if pts and pts[0][1] >= 0.5:
            return {"dir": "up", "price": pts[0][0], "pct": 100 * (pts[0][0] / price - 1)}
    else:  # nearest price below where it turns down
        pts = [p for p in reversed(s) if p[0] <= price * 1.000001]
        for a, b in zip(pts, pts[1:]):
            if a[1] >= 0.5 > b[1]:
                x = a[0] + (a[1] - 0.5) * (b[0] - a[0]) / (a[1] - b[1])
                return {"dir": "down", "price": x, "pct": 100 * (x / price - 1)}
        if pts and pts[0][1] < 0.5:
            return {"dir": "down", "price": pts[0][0], "pct": 100 * (pts[0][0] / price - 1)}
    return {"dir": "down" if up else "up", "price": None, "pct": None, "beyond_atr": s[-1][2] if not up else -s[0][2]}


def hold_of(r: dict[str, Any], flip: dict[str, Any] | None) -> str:
    """Firm / Steady / Shaky: how far the read is from flipping."""
    m = abs(r["activation"] - 0.5)
    atr_pct = None
    s = r.get("surface") or []
    if len(s) >= 2 and s[1][2] != s[0][2]:
        atr_pct = 100 * abs(s[1][0] - s[0][0]) / r["price"] / abs(s[1][2] - s[0][2])
    flip_atr = abs(flip["pct"]) / atr_pct if flip and flip.get("pct") is not None and atr_pct else (2.5 if flip else None)
    if m < 0.07 or r.get("agree") is False or (flip_atr is not None and flip_atr < 0.75):
        return "Shaky"
    if m >= 0.15 and r.get("agree") is not False and (flip_atr is None or flip_atr >= 1.5):
        return "Firm"
    return "Steady"


def accuracy(readings: list[dict[str, Any]]) -> dict[str, Any]:
    """Hit rate of the read's side on labelled live readings, on non-overlapping windows only."""
    hits = n = 0
    next_free = 0.0
    for r in sorted(readings, key=lambda x: x["t"]):
        if r["backfill"] or r["realized_ret_pct"] is None or r["realized_ret_pct"] == 0:
            continue
        if (r.get("ts") or 0) < next_free:
            continue
        next_free = (r.get("ts") or 0) + (r.get("horizon_min") or 0) * 60
        n += 1
        hits += (r["realized_ret_pct"] > 0) == (r["activation"] >= 0.5)
    return {"hits": hits, "n": n, "rate": round(hits / n, 4) if n else None}


MIN_RUN, CONFIRM = 3, 2


def markers(readings: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """top? / bottom?: the extreme of each finished run, placed when the read flips; scored once labelled.

    A run of 'up' reads that flips to 'down' marks the highest price of that run as top?; the mirror
    for bottom?. It is right (ok=True) when the price over the horizon from the flip went the new way."""
    out: list[dict[str, Any]] = []
    rs = sorted(readings, key=lambda x: x["t"])
    # runs of the same side; a flip only counts when the run before it lasted MIN_RUN readings and the
    # new side then held for CONFIRM readings (or is still running), so one-bar wobbles do not mark a reversal
    runs: list[tuple[int, int]] = []
    start = 0
    for i in range(1, len(rs) + 1):
        if i == len(rs) or rs[i]["side"] != rs[i - 1]["side"]:
            runs.append((start, i))
            start = i
    merged: list[list[int]] = []
    for s0, s1 in runs:  # fold short wobbles into the run around them
        if merged and (s1 - s0 < CONFIRM and s1 != len(rs)):
            merged[-1][1] = s1
            continue
        if merged and rs[merged[-1][0]]["side"] == rs[s0]["side"]:
            merged[-1][1] = s1
            continue
        merged.append([s0, s1])
    for k in range(1, len(merged)):
        (a0, a1), (b0, b1) = merged[k - 1], merged[k]
        if a1 - a0 < MIN_RUN:
            continue
        run = rs[a0:a1]
        i = b0
        top = rs[i]["side"] == "down"
        ext = max(run, key=lambda x: x["price"]) if top else min(run, key=lambda x: x["price"])
        flip = rs[i]
        ok = None
        if flip["realized_ret_pct"] is not None:
            ok = flip["realized_ret_pct"] < 0 if top else flip["realized_ret_pct"] > 0
        out.append({"t": ext["t"], "price": ext["price"], "kind": "top" if top else "bottom", "flip_t": flip["t"], "ok": ok})
    return out


def summary(readings: list[dict[str, Any]]) -> dict[str, Any] | None:
    if not readings:
        return None
    rs = sorted(readings, key=lambda x: x["t"])
    last = rs[-1]
    since = last["t"]
    for r in reversed(rs):
        if r["side"] != last["side"]:
            break
        since = r["t"]
    flip = flip_price(last)
    return {
        "t": last["t"], "price": last["price"], "activation": last["activation"], "bits": last["bits"], "side": last["side"],
        "agree": last["agree"], "nets": last["nets"], "hold": hold_of(last, flip), "flip": flip, "since": since,
        "accuracy": accuracy(rs), "horizon_min": last["horizon_min"], "backfill": last["backfill"],
    }


# ------------------------------------------------------------------ calibrated numbers for backfilled rows (no policy run)
def backfill_decision_json(parsed: dict[str, Any], meta: dict[str, Any], weights: dict[str, Any]) -> dict[str, Any]:
    base = meta.get("base_rates") or {}
    out: dict[str, Any] = {"meta": meta, "parsed_used": parsed, "weights": weights, "backfill": True}
    if "direction" in parsed:
        out["p_up"] = (blend_scalar({"model": parsed["direction"]["p"]}, base["price_higher_at_horizon"], weights.get("direction", {"model": PRIOR_W}))
                       if base else parsed["direction"]["p"])
        out["nets"] = {"model": round(parsed["direction"]["p"], 4)}
    for side in ("long", "short"):
        q = f"{side}_bracket"
        if q in parsed:
            bp = (blend_sources(source_probs(q, {"model": parsed}), base[q], weights.get(q, {"model": PRIOR_W}))
                  if base else {k: parsed[q]["probs"][k] for k in BRACKET_IDS})
            out[f"p_{side}_target"], out[f"p_{side}_stop"] = bp["target_first"], bp["stop_first"]
    if "return_distribution" in parsed:
        from .policy import expected_move_in_d
        probs = parsed["return_distribution"]["probs"]
        if base:
            probs = blend_sources({"model": probs}, base["return_distribution"], weights.get("return_distribution", {"model": PRIOR_W}))
        out["expected_move_in_d"] = expected_move_in_d(probs)
    return out


# ------------------------------------------------------------------ past-bar state for backfilled readings
def historical_state(st: Any, s: Any, i: int) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]] | None:
    """State as it would have looked at the close of decision bar i, from bars alone.

    Only candles are known for the past: order flow, order book, derivatives, news and the GARCH model
    are left out (and the state says so). The bracket uses the ATR rule. No look-ahead: every timeframe
    keeps only bars that had closed by then, and base rates use completed windows before bar i."""
    from datetime import datetime, timezone

    from .features import TF_LABEL, base_rates, tf_block
    from .kairos.questions import build_questions

    dec_all = st.closed_bars(s.decision_tf)
    if i < 60 or i >= len(dec_all):
        return None
    dec = dec_all[: i + 1]
    tf_ms = (dec[1].t - dec[0].t) if len(dec) > 1 else int(s.decision_tf_minutes) * 60000
    close_ms = dec[-1].t + tf_ms
    price = dec[-1].c

    def upto(tf: str) -> list[Bar]:
        bars = st.closed_bars(tf)
        step = (bars[1].t - bars[0].t) if len(bars) > 1 else 0
        return [b for b in bars if b.t + step <= close_ms]

    tfs = ("1", "5", "15", "60", "240") if s.decision_tf == "1" else ("5", "15", "60", "240")
    trend = {}
    for tf in tfs:
        blk = tf_block(_Bars(upto(tf)), tf)
        if blk:
            trend[TF_LABEL[tf]] = blk
    ab = upto(s.atr_tf)
    if len(ab) < 20:
        return None
    a = ind.atr([b.h for b in ab], [b.l for b in ab], [b.c for b in ab])
    if not a:
        return None
    atr_pct = 100 * a / ab[-1].c
    sl_bp = min(max(atr_pct * 100 * s.sl_atr, s.min_sl_bp), s.max_sl_bp)
    tp_bp = sl_bp * (s.tp_atr / s.sl_atr)
    horizon = s.horizon_bars
    horizon_min = horizon * s.decision_tf_minutes
    base = base_rates(dec, horizon, sl_bp, tp_bp)
    if not base:
        return None
    tf_label = TF_LABEL.get(s.decision_tf, s.decision_tf)
    day = [b for b in upto("60")][-24:]
    state: dict[str, Any] = {
        "instrument": f"{st.symbol} USDT-margined perpetual swap",
        "as_of_utc": datetime.fromtimestamp(close_ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "decision_timeframe": tf_label,
        "last_price": price,
        "data_note": ("Reading of a past bar from candles only: order flow, order book, derivatives, news and the "
                      "volatility model are not available for it and are left out, not zero."),
        "range_position_24h_0_to_1": (round(ind.range_position([b.h for b in day], [b.l for b in day], price, len(day)), 2)
                                      if day and ind.range_position([b.h for b in day], [b.l for b in day], price, len(day)) is not None else None),
        "trend_by_timeframe": trend,
        "historical_base_rates": {
            "what_this_is": ("How often each outcome actually happened for this exact bracket and horizon on this instrument "
                             f"over the {base['lookback_hours']}h before this bar ({base['windows']} overlapping windows of {tf_label} bars). "
                             "A forecast without specific evidence should be close to these frequencies."),
            **{k: v for k, v in base.items() if k not in ("lookback_hours", "windows")},
        },
        "trade_plan": {
            "entry": "market order at last_price",
            "long_stop_pct_below_entry": round(sl_bp / 100, 3), "long_target_pct_above_entry": round(tp_bp / 100, 3),
            "short_stop_pct_above_entry": round(sl_bp / 100, 3), "short_target_pct_below_entry": round(tp_bp / 100, 3),
            "max_holding_minutes": horizon_min, "round_trip_cost_pct": round(s.round_trip_cost_bp / 100, 3),
        },
        "glossary": {
            "di_plus_minus_di": "+DI minus -DI; positive = upward directional pressure",
            "null": "value unknown, not zero",
            "range_position": "0 = at the range low, 1 = at the high; values outside 0..1 mean price broke out of the range",
        },
    }
    full = build_questions(sl_bp, tp_bp, horizon_min)
    questions = {q: full[q] for q in ("direction", "return_distribution", "long_bracket", "short_bracket")}
    meta = {"symbol": st.symbol, "price": price, "bar_time": dec[-1].t, "close_ts": close_ms / 1000, "sl_bp": round(sl_bp, 1),
            "tp_bp": round(tp_bp, 1), "atr_pct": atr_pct, "horizon_min": horizon_min, "horizon_bars": horizon,
            "cost_bp": s.round_trip_cost_bp, "base_rates": base, "backfill": True}
    return state, meta, questions
