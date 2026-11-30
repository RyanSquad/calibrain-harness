"""Model readings (CaliTerrain / CaliCells / CaliAshi) built from the classifier's answers."""

import math
import random

import pytest

from ctb import readings as rd
from ctb.config import Settings
from ctb.ensemble import symmetrize
from ctb.features import mirror_state
from ctb.market.store import Bar, SymbolState


def _bars(n=400, step=300_000, seed=7, start=100.0):
    rng = random.Random(seed)
    out, p = [], start
    for i in range(n):
        o = p
        p = max(1.0, p * (1 + rng.gauss(0, 0.003)))
        out.append(Bar(t=1_700_000_000_000 + i * step, o=o, h=max(o, p) * 1.001, l=min(o, p) * 0.999, c=p, v=100 + rng.random() * 50, turnover=0))
    return out


def test_entropy_matches_eclipse_reading():
    # Eclipse showed activation 28% with uncertainty 0.85 bits: that is the binary entropy
    assert rd.entropy_bits(0.28) == pytest.approx(0.855, abs=0.001)
    assert rd.entropy_bits(0.5) == pytest.approx(1.0)
    assert rd.entropy_bits(0.0) == 0.0


def test_scenario_grid_and_questions():
    dec = _bars()
    block, grid = rd.scenario_block(dec, dec[-1].c, "5m", 11)
    assert len(grid) == 11 and [g["atr_mult"] for g in grid] == rd.grid_multiples(11)
    assert grid[0]["price"] < dec[-1].c < grid[-1]["price"]
    pcts = [s["close_vs_last_price_pct"] for s in block["scenarios"]]
    assert pcts == sorted(pcts) and pcts[5] == 0
    # features move with the hypothetical close
    f = [s["5m_features_if_next_bar_closes_here"]["price_vs_ema20_pct"] for s in block["scenarios"]]
    assert f == sorted(f)
    qs = rd.scenario_questions(grid, "5m", 120)
    assert set(qs) == {g["qid"] for g in grid} and all(q["type"] == "noul" for q in qs.values())
    assert "`price_scenarios.scenarios[3]`" in qs["scn_3"]["instructions"]


def test_scenarios_mirror_and_symmetrize():
    dec = _bars()
    block, grid = rd.scenario_block(dec, dec[-1].c, "5m", 5)
    m = mirror_state({"price_scenarios": block, "last_price": dec[-1].c})
    real0 = block["scenarios"][0]
    mir0 = m["price_scenarios"]["scenarios"][0]
    assert mir0["close_vs_last_price_pct"] == -real0["close_vs_last_price_pct"]
    assert mir0["5m_features_if_next_bar_closes_here"]["rsi14"] == pytest.approx(100 - real0["5m_features_if_next_bar_closes_here"]["rsi14"], abs=0.01)
    out = symmetrize({"scn_0": {"p": 0.8}}, {"scn_0": {"p": 0.4}})
    assert out["scn_0"]["p"] == pytest.approx(0.7)


def _row(t, price, p_up, scen=None, ret=None, probe=None, ts=None):
    grid = [{"qid": f"scn_{i}", "price": price * (1 + m / 100), "atr_mult": m} for i, m in enumerate([-2, -1, 0, 1, 2])] if scen else []
    parsed = {"direction": {"p": p_up}}
    for g, p in zip(grid, scen or []):
        parsed[g["qid"]] = {"p": p}
    return {"id": t, "bar_time": t, "ts": ts if ts is not None else t, "price": price, "sl_bp": 50, "horizon_min": 60, "probe": probe,
            "decision_json": {"p_up": p_up, "meta": {"scenarios": grid, "base_rates": None}, "parsed_used": parsed,
                              "weights": {"direction": {"model": 1.0}}, "nets": {"real": p_up, "mirror": p_up}},
            "label_json": {"return_pct": ret} if ret is not None else None}


def test_reading_surface_and_flip_price():
    r = rd.reading(_row(1, 100.0, 0.3, scen=[0.1, 0.2, 0.3, 0.45, 0.65]))
    assert r["side"] == "down" and r["bits"] == pytest.approx(rd.entropy_bits(0.3), abs=1e-3)
    assert [p[0] for p in r["surface"]] == sorted(p[0] for p in r["surface"])
    f = rd.flip_price(r)
    # crosses 0.5 between +1% (0.45) and +2% (0.65): a quarter of the way
    assert f["dir"] == "up" and f["pct"] == pytest.approx(1.25, abs=1e-6)
    up = rd.reading(_row(2, 100.0, 0.7, scen=[0.3, 0.55, 0.7, 0.8, 0.9]))
    fu = rd.flip_price(up)
    assert fu["dir"] == "down" and -2 < fu["pct"] < -1


def test_summary_accuracy_and_markers():
    rows = []
    prices = [100, 101, 102, 103, 102, 101, 100, 99, 100, 101]
    sides = [0.7, 0.7, 0.7, 0.7, 0.3, 0.3, 0.3, 0.3, 0.7, 0.7]
    rets = [1, 1, -1, -1, -1, -1, 1, 1, 1, None]
    for i, (p, a, ret) in enumerate(zip(prices, sides, rets)):
        rows.append(rd.reading(_row((i + 1) * 1000, float(p), a, ret=ret, ts=i * 3600)))
    s = rd.summary(rows)
    assert s["side"] == "up" and s["since"] == 9000
    # every window is independent here (horizon 60 min, readings 1 h apart); 9 labelled, 5 right
    assert s["accuracy"]["n"] == 9 and s["accuracy"]["hits"] == 5
    mk = rd.markers(rows)
    assert [m["kind"] for m in mk] == ["top", "bottom"]
    assert mk[0]["price"] == 103 and mk[0]["ok"] is True  # flipped down at bar 4, price fell
    assert mk[1]["price"] == 99 and mk[1]["ok"] is True


def test_backfill_never_counts_in_accuracy():
    rows = [rd.reading(_row((i + 1) * 1000, 100.0, 0.7, ret=1, probe="backfill", ts=i * 3600)) for i in range(5)]
    assert rd.accuracy(rows)["n"] == 0


def test_historical_state_has_no_look_ahead():
    s = Settings()
    s.decision_tf, s.atr_tf, s.horizon_bars = "5", "15", 12
    st = SymbolState("TESTUSDT")
    st.bars["5"] = _bars(600, 300_000)
    st.bars["15"] = _bars(300, 900_000)
    st.bars["60"] = _bars(200, 3_600_000)
    st.bars["240"] = _bars(100, 14_400_000)
    i = 500
    state, meta, qs = rd.historical_state(st, s, i)
    assert meta["bar_time"] == st.bars["5"][i].t and state["last_price"] == st.bars["5"][i].c
    assert set(qs) == {"direction", "return_distribution", "long_bracket", "short_bracket"}
    assert "order_flow" not in state and "data_note" in state
    # changing every bar after i must not change the state
    later = st.bars["5"][i + 1:]
    for b in later:
        b.c *= 3
    state2, _, _ = rd.historical_state(st, s, i)
    assert state2["trend_by_timeframe"]["5m"] == state["trend_by_timeframe"]["5m"]
    assert math.isfinite(meta["sl_bp"])


def test_budget_restore_counts_backfill_requests(tmp_path):
    """Backfilled rows store the past bar close as ts; the restart budget must still count when they were asked."""
    import time as _t
    from ctb.db import DB
    db = DB(tmp_path / "x.db")
    now = _t.time()
    db.insert("decisions", {"ts": now - 100, "symbol": "A", "probe": None})
    db.insert("decisions", {"ts": now - 86400, "symbol": "A", "probe": "backfill", "decision_json": {"asked_ts": now - 50}})
    db.insert("decisions", {"ts": now - 30, "symbol": "A", "probe": "backfill", "error_kind": "rate_limited"})
    db.insert("decisions", {"ts": now - 86400, "symbol": "A", "probe": "backfill", "decision_json": {"asked_ts": now - 7200}})
    hour_ago = now - 3600
    rows = db.query("SELECT ts FROM decisions WHERE ts > ? AND (probe IS NULL OR probe != 'backfill' OR decision_json IS NULL) "
                    "UNION ALL SELECT json_extract(decision_json, '$.asked_ts') ts FROM decisions "
                    "WHERE probe='backfill' AND json_extract(decision_json, '$.asked_ts') > ? ORDER BY ts", (hour_ago, hour_ago))
    assert len(rows) == 3


def test_backfill_end_to_end_with_stub_model(tmp_path):
    """Backfill asks one request per past bar (with the price grid), stores calibrated rows, and serves readings."""
    import asyncio
    from ctb.engine import Engine
    from ctb.kairos.client import KairosResult
    from ctb.models import MODELS

    s = Settings()
    s.db_path = tmp_path / "ctb.db"
    s.symbols = ["TESTUSDT"]
    s.decision_tf, s.atr_tf, s.horizon_bars, s.model_provider = "5", "15", 12, "jev"
    s.readings_backfill_min_gap_s = 0
    eng = Engine(s)
    st = eng.store["TESTUSDT"]
    st.bars["5"] = _bars(600, 300_000)
    st.bars["15"] = _bars(300, 900_000)
    st.bars["60"] = _bars(200, 3_600_000)
    st.bars["240"] = _bars(100, 14_400_000)
    asked = []

    class Stub:
        spec = MODELS["jev"]
        configured = True

        async def ask(self, state, questions, task_profile=None):
            asked.append((state, questions))
            ans = {}
            for q, d in questions.items():
                if d["type"] == "noul":
                    # scenario reads rise with the hypothetical close
                    pct = state["price_scenarios"]["scenarios"][int(q[4:])]["close_vs_last_price_pct"] if q.startswith("scn_") else 0
                    ans[q] = {"type": "noul", "noul": min(0.95, max(0.05, 0.4 + pct * 2))}
                else:
                    ids = list(d["criteria"])
                    ans[q] = {"type": "choice", "probabilities": {k: 1 / len(ids) for k in ids}, "choice": ids[0], "confidence": 0.1}
            return KairosResult(answers=ans, usage={}, metadata={}, latency_ms=1, attempts=1, request_bytes=1)

    eng.kairos = Stub()
    eng.run = {"id": None}  # set by Engine.start() in the app

    async def run():
        res = eng.start_backfill("TESTUSDT", 5)
        assert res["ok"]
        await eng.backfills["TESTUSDT"]["task"]

    asyncio.run(run())
    assert len(asked) == 5 and eng.budget.used() == 5
    state, qs = asked[0]
    assert "price_scenarios" in state and sum(q.startswith("scn_") for q in qs) == 11
    out = eng.readings("TESTUSDT")
    assert len(out["readings"]) == 5 and all(r["backfill"] for r in out["readings"])
    r = out["readings"][-1]
    assert len(r["surface"]) == 11 and r["surface"][0][1] < r["surface"][-1][1]
    assert out["summary"]["flip"] is not None and out["summary"]["accuracy"]["n"] == 0
    # a second run skips bars that already have a reading
    asked.clear()
    asyncio.run(run())
    assert asked == []


def test_live_decision_gets_price_grid_only_for_uncapped_models(tmp_path):
    from ctb.engine import Engine
    from ctb.kairos.client import SystemOneClient
    from ctb.kairos.questions import build_questions
    from ctb.models import MODELS

    s = Settings()
    s.db_path = tmp_path / "ctb.db"
    s.symbols = ["TESTUSDT"]
    s.decision_tf = "5"
    eng = Engine(s)
    eng.store["TESTUSDT"].bars["5"] = _bars(300)
    price = eng.store["TESTUSDT"].bars["5"][-1].c
    for provider, expect in (("jev", 11), ("kairos", 0)):
        eng.kairos = SystemOneClient(MODELS[provider], None)
        state, qs, meta = {}, build_questions(50, 80, 120), {"price": price, "horizon_min": 120}
        n0 = len(qs)
        eng._add_scenarios("TESTUSDT", state, qs, meta)
        assert len(qs) - n0 == expect
        assert ("price_scenarios" in state) == bool(expect)
        if expect:
            assert meta["qset"].startswith("perp-v2.0+scn") and len(meta["scenarios"]) == 11
    nets = Engine._nets({"direction": {"p": 0.7}}, {"direction": {"p": 0.4}}, {"kairos": {"direction": {"p": 0.55}}})
    assert nets == {"real": 0.7, "mirror": 0.6, "kairos": 0.55}
