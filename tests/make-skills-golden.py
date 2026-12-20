"""Regenerates tests/fixtures/skills-golden.json from the india-trading-skills scripts.

The NexTrade trade check (website/trade-check.js) and market regime
(apps-script/Skills.gs) are ports of these scripts; tests/trade-check.test.js
checks the ports give the same answers. Run only when the skills pack changes:

    python -I tests/make-skills-golden.py <path to india-trading-skills>/skills

Needs Python 3.10+ (stdlib only). It does not touch the network.
"""
import csv
import datetime as dt
import importlib.util
import json
import math
import os
import sys
import tempfile

SKILLS = sys.argv[1]
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "skills-golden.json")


def load(rel, name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(SKILLS, rel))
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


charges = load("trading-costs/scripts/charges.py", "skill_charges")
risk = load("position-sizing/scripts/risk.py", "skill_risk")
discipline = load("trading-discipline/scripts/discipline.py", "skill_discipline")
regime = load("market-regime/scripts/regime.py", "skill_regime")

out = {"charges": [], "breakeven": [], "sizing": [], "breaker": [], "trail": [], "regime": []}

# ---- charges and breakevens -------------------------------------------------
trades = [(1800, 1900, 100), (2450, 2465, 200), (152.35, 149.1, 37), (500, 0, 10), (98.6, 104.25, 3)]
for broker in ("upstox", "zerodha", "groww", "angelone", "dhan"):
    for seg in ("delivery", "intraday"):
        for buy, sell, qty in trades:
            r = charges.calculate(seg, buy, sell, qty, broker=broker)
            out["charges"].append({k: r[k] for k in (
                "segment", "broker_key", "buy", "sell", "qty", "brokerage", "stt", "exchange_txn", "sebi_fee",
                "ipft", "stamp_duty", "gst", "dp_charges", "total_charges", "gross_pnl", "net_pnl")})
        for buy, qty in ((1800, 100), (152.35, 37), (2450, 1)):
            out["breakeven"].append({"broker": broker, "segment": seg, "side": "long", "entry": buy, "qty": qty,
                                     "price": charges.breakeven_sell(seg, buy, qty, broker=broker)})
        out["breakeven"].append({"broker": broker, "segment": "intraday", "side": "short", "entry": 2465, "qty": 200,
                                 "price": charges.breakeven_buy_for_short("intraday", 2465, 200, broker=broker)})
    # Option buys (premiums per unit; qty = lots x lot size). Appended after the cash cases.
    for buy, sell, qty in ((120, 150, 130), (95.5, 71.3, 65), (12.4, 0.05, 650), (204.85, 312.6, 30)):
        r = charges.calculate("options", buy, sell, qty, broker=broker)
        out["charges"].append({k: r[k] for k in (
            "segment", "broker_key", "buy", "sell", "qty", "brokerage", "stt", "exchange_txn", "sebi_fee",
            "ipft", "stamp_duty", "gst", "dp_charges", "total_charges", "gross_pnl", "net_pnl")})
    for buy, qty in ((95.5, 65), (12.4, 650)):
        out["breakeven"].append({"broker": broker, "segment": "options", "side": "long", "entry": buy, "qty": qty,
                                 "price": charges.breakeven_sell("options", buy, qty, broker=broker)})

# ---- sizing: brute force with the skills' exact charges ----------------------
def brute_size(capital, risk_pct, entry, stop, seg, broker, max_alloc=20.0, lev=1.0):
    lev = lev if seg == "intraday" else 1.0
    budget = capital * (risk_pct / lev) / 100
    cap_qty = math.floor(capital * max_alloc / 100 * lev / entry)
    best = 0
    for q in range(1, cap_qty + 1):
        if stop < entry:
            c = charges.calculate(seg, entry, stop, q, broker=broker)["total_charges"]
        else:
            c = charges.calculate(seg, stop, entry, q, broker=broker)["total_charges"]
        if abs(entry - stop) * q + c <= budget + 0.005:
            best = q
        else:
            break
    return best


for args in ((100000, 1, 1450, 1410, "delivery", "upstox"), (500000, 1, 1450, 1410, "delivery", "zerodha"),
             (100000, 1, 1000, 995, "intraday", "upstox"), (100000, 1, 1000, 995, "intraday", "upstox", 20, 5),
             (250000, 0.5, 312.4, 318.9, "intraday", "dhan"), (20000, 1, 2450, 2380, "delivery", "upstox"),
             (100000, 2, 98.6, 94.1, "delivery", "groww", 30)):
    capital, rp, e, s, seg, broker = args[:6]
    alloc = args[6] if len(args) > 6 else 20.0
    lev = args[7] if len(args) > 7 else 1.0
    out["sizing"].append({"capital": capital, "riskPct": rp, "entry": e, "stop": s, "segment": seg, "broker": broker,
                          "maxAllocPct": alloc, "leverage": lev, "qty": brute_size(capital, rp, e, s, seg, broker, alloc, lev)})


def brute_lots(capital, risk_pct, entry, stop, broker, lot, max_alloc=20.0):
    """Option buys: whole lots whose loss at the stop (exact charges) fits the budget."""
    budget = capital * risk_pct / 100
    cap_lots = math.floor(capital * max_alloc / 100 / (entry * lot))
    best = 0
    for n in range(1, cap_lots + 1):
        c = charges.calculate("options", entry, stop, n * lot, broker=broker)["total_charges"]
        if (entry - stop) * n * lot + c <= budget + 0.005:
            best = n
        else:
            break
    return best


for capital, rp, e, s, broker, lot, alloc in ((300000, 1, 150, 120, "upstox", 65, 20), (1000000, 1, 95.5, 70.2, "zerodha", 65, 20),
                                             (100000, 1, 110, 80, "upstox", 65, 20), (500000, 2, 40, 25, "groww", 65, 5)):
    n = brute_lots(capital, rp, e, s, broker, lot, alloc)
    out["sizing"].append({"capital": capital, "riskPct": rp, "entry": e, "stop": s, "segment": "options", "broker": broker,
                          "maxAllocPct": alloc, "leverage": 1.0, "lotSize": lot, "lots": n, "qty": n * lot})

# ---- circuit breaker -------------------------------------------------------------
def breaker_case(name, rows, as_of, capital=100000, risk_pct=1.0):
    with tempfile.NamedTemporaryFile("w", suffix=".csv", delete=False, newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["date", "exit_date", "symbol", "side", "entry", "stop", "qty", "pnl"])
        for r in rows:
            w.writerow(r)
        path = fh.name
    try:
        b = discipline.breaker(discipline.load_journal(path), capital, dt.date.fromisoformat(as_of), risk_pct)
    finally:
        os.unlink(path)
    out["breaker"].append({"name": name, "asOf": as_of, "capital": capital, "riskPct": risk_pct, "rows": rows,
                           "status": b["status"], "allowed_risk": b["allowed_risk"], "losing_streak": b["losing_streak"],
                           "reduced_trades_left": b["reduced_trades_left"], "open_risk": b["open_risk"],
                           "periods": [{"period": p["period"], "realised_pnl": p["realised_pnl"], "tripped": p["tripped"]}
                                       for p in b["periods"]]})


breaker_case("clean", [["2026-12-14", "2026-12-14", "TCS", "long", 3500, 3460, 10, 420]], "2026-12-18")
breaker_case("daily limit hit", [["2026-12-18", "2026-12-18", "INFY", "long", 1800, 1700, 20, -2100]], "2026-12-18")
breaker_case("three losses today", [
    ["2026-12-18", "2026-12-18", "A", "long", 100, 98, 100, -150],
    ["2026-12-18", "2026-12-18", "B", "long", 100, 98, 100, -120],
    ["2026-12-18", "2026-12-18", "C", "long", 100, 98, 100, -90]], "2026-12-18")
breaker_case("five-loss streak then one win", [
    ["2026-12-01", "2026-12-01", "A", "long", 100, 98, 100, -100],
    ["2026-12-02", "2026-12-02", "B", "long", 100, 98, 100, -100],
    ["2026-12-03", "2026-12-03", "C", "long", 100, 98, 100, -100],
    ["2026-12-04", "2026-12-04", "D", "long", 100, 98, 100, -100],
    ["2026-12-07", "2026-12-07", "E", "long", 100, 98, 100, -100],
    ["2026-12-08", "2026-12-08", "F", "long", 100, 98, 100, 300]], "2026-12-10")
breaker_case("open risk eats the room", [
    ["2026-12-18", "2026-12-18", "A", "long", 100, 98, 100, -1500],
    ["2026-12-18", "", "B", "long", 200, 190, 30, ""]], "2026-12-18")
breaker_case("weekly limit", [
    ["2026-12-14", "2026-12-14", "A", "long", 100, 98, 100, -1900],
    ["2026-12-15", "2026-12-15", "B", "long", 100, 98, 100, -1900],
    ["2026-12-16", "2026-12-16", "C", "long", 100, 98, 100, -1300]], "2026-12-18")

# ---- trailing stop --------------------------------------------------------------
for e, s, hc, atr, side in ((750, 720, 745, 14, "long"), (750, 720, 781, 14, "long"), (750, 720, 820, 14, "long"),
                            (750, 720, 820, None, "long"), (500, 520, 455, 9, "short"), (500, 520, 478, 9, "short")):
    t = risk.trail(e, s, hc, atr=atr, side=side)
    out["trail"].append({"entry": e, "stop": s, "best": hc, "atr": atr, "side": side,
                         "R_gained": t["R_gained"], "recommended_stop": t["recommended_stop"]})

# ---- market regime on synthetic NIFTY-like series -----------------------------
def series(kind, n=320, seed=7):
    import random
    rnd = random.Random(seed)
    rows, px, vol = [], 20000.0, 2.0e8
    day = dt.datetime(2025, 9, 1)
    for i in range(n):
        while day.weekday() >= 5:
            day += dt.timedelta(days=1)
        if kind == "uptrend":
            drift = 0.0009
        elif kind == "correction":
            drift = 0.0012 if i < n - 40 else -0.0035
        else:   # rally attempt after a correction
            drift = 0.0012 if i < n - 50 else (-0.004 if i < n - 8 else 0.002)
        ret = drift + rnd.gauss(0, 0.007)
        o = px
        c = px * (1 + ret)
        h = max(o, c) * (1 + abs(rnd.gauss(0, 0.003)))
        lo = min(o, c) * (1 - abs(rnd.gauss(0, 0.003)))
        vol = max(5e7, vol * (1 + rnd.gauss(0, 0.15)))
        o, h, lo, c = (round(x, 2) for x in (o, h, lo, c))
        rows.append({"date": day, "open": o, "high": h, "low": lo, "close": c, "volume": round(vol)})
        px = c
        day += dt.timedelta(days=1)
    return rows


out["regime_bars"] = {}
for kind, seed in (("uptrend", 3), ("correction", 5), ("rally", 11), ("uptrend", 21), ("uptrend", 8), ("correction", 2)):
    rows = series(kind, seed=seed)
    key = kind + "-" + str(seed)
    out["regime_bars"][key] = [[r["date"].date().isoformat(), r["open"], r["high"], r["low"], r["close"], r["volume"]] for r in rows]
    for mode in ("volume", "price-only"):
        res = regime.analyse(rows, "NIFTY", mode=mode)
        out["regime"].append({
            "bars": key, "mode": mode,
            "label": res["regime"]["label"], "ceiling": res["regime"]["exposure_ceiling_pct"],
            "score": res["risk"]["score"], "d25": res["distribution"]["counts"]["d25"],
            "state": res["follow_through"]["current"]["state"], "ftd_pct": res["params"]["ftd_pct"],
            "drawdown_pct": res["trend"]["drawdown_pct"]})

os.makedirs(os.path.dirname(OUT), exist_ok=True)
with open(OUT, "w", encoding="utf-8") as fh:
    json.dump(out, fh, indent=1)
print("wrote", OUT, {k: len(v) for k, v in out.items()})
