#!/usr/bin/env python3
"""
Backtests the NexTrade swing rule with backtest-lab (india-trading-skills
v1.3.0, MIT, (c) 2026 Shubham Kumar), without modifying the skill.

  python -I tools/backtest/backtest-scanner.py --skills <...>/india-trading-skills/1.3.0/skills \
      --data <data-dir> [--broker upstox] [--capital 100000] [--json out.json] [--trades-csv t.csv]

Inputs: <data-dir>/daily/*.csv (fetch-history.js) and <data-dir>/signals/*.json
(scanner-signals.js: the real Scanner.gs replayed day by day).

Two strategies are added at runtime:
  nextrade-swing  the live rule's own calls: buy at the next open after a SWING BUY
                  close; sell at the next open after a SWING SELL close, or at the
                  stop 2 x ATR(14) under the fill (resting from the first day). No
                  target, no time exit.
  random-entry    the same exits after random entry days: the baseline the
                  breakout entry has to beat.
Only the stop distance is wrapped (it comes per signal from the scanner's ATR).
Fills, gaps, slippage, charges, metrics, walk-forward and Monte Carlo are
backtest-lab's. Section 2 runs backtest-lab's own donchian-breakout (entry 20,
exit 63 by default: --entry-n / --exit-n, matching CONFIG.SWING_RULE) on the same
data: it is the same rule written independently, so the two should agree
closely; a gap would mean Scanner.gs does not do what was tested.

Educational analysis, not investment advice. A backtest describes the past.
"""
from __future__ import annotations

import argparse
import csv
import json
import random
import statistics
import sys
import zlib
from datetime import date
from pathlib import Path

HOLD_OUT = date(2025, 1, 1)     # the 20-day entry was chosen on data before this day; the 3-month
                                # exit by a walk-forward that ran to Dec 2026, so 2025-26 is no longer untouched


class PerSignal(list):
    """Per-bar stop distance as a fraction of price."""


def load_lab(skills: Path):
    scripts = skills / "backtest-lab" / "scripts"
    if not (scripts / "backtest.py").is_file():
        raise SystemExit(f"error: backtest-lab not found under {skills}")
    sys.path.insert(0, str(scripts))
    import backtest as bt  # noqa: E402
    return bt


def install(bt, signals: dict) -> None:
    bt.PARAM_TYPES.update({"rate": (float, 0, 1), "seed": (int, 0, 10 ** 6)})
    placeholders = {"stop_atr": 0.0, "stop_pct": 1.0, "target_r": 0.0, "max_hold": 0}   # stop replaced per signal
    bt.STRATEGIES["nextrade-swing"] = {
        "idea": "NexTrade swing rule: SWING BUY / SWING SELL calls from Scanner.gs, 2 x ATR stop.",
        "defaults": dict(placeholders)}
    bt.STRATEGIES["random-entry"] = {
        "idea": "Baseline: random entry days, the same SWING SELL exits and stop as the rule.",
        "defaults": {"rate": 0.05, "seed": 1, **placeholders}}
    orig_build, orig_stop = bt.build_signals, bt._stop_distance

    def build_signals(s, strategy, p):
        if strategy not in ("nextrade-swing", "random-entry"):
            return orig_build(s, strategy, p)
        key = (strategy, tuple(sorted(p.items())))
        if key in s._sig:
            return s._sig[key]
        by_date = signals[s.name]
        n = s.n
        el, xl, stop = [False] * n, [False] * n, PerSignal([None] * n)
        rng = random.Random(int(p.get("seed", 0)) * 1_000_003 + zlib.crc32(s.name.encode()))
        warm = None
        for i, d in enumerate(s.dates):
            row = by_date.get(d.isoformat())
            if row is None or row[0] is None:
                continue
            label, sf = row
            warm = i if warm is None else warm
            stop[i] = sf
            xl[i] = label == "SWING SELL"
            if strategy == "nextrade-swing":
                el[i] = label == "SWING BUY"
            else:
                el[i] = bool(sf) and not xl[i] and rng.random() < p["rate"]
        out = {"entry_long": el, "exit_long": xl, "entry_short": [False] * n, "exit_short": [False] * n,
               "atr": stop, "warmup": n if warm is None else warm}
        s._sig[key] = out
        return out

    def stop_distance(p, atr, i, price):
        if isinstance(atr, PerSignal):
            return price * atr[i] if atr[i] else None
        return orig_stop(p, atr, i, price)

    bt.build_signals, bt._stop_distance = build_signals, stop_distance


# ---------------------------------------------------------------------------
def pooled(trades: list) -> dict:
    n = len(trades)
    if not n:
        return {"trades": 0}
    rs = [t["r_multiple"] for t in trades if t.get("r_multiple") is not None]
    wins = [t for t in trades if t["outcome"] == "win"]
    pos, neg = sum(r for r in rs if r > 0), -sum(r for r in rs if r < 0)
    mean = statistics.fmean(rs) if rs else None
    sd = statistics.stdev(rs) if len(rs) > 1 else None
    gross = sum(max(0.0, t["gross_pnl"]) for t in trades)
    reasons: dict = {}
    for t in trades:
        key = t["exit_reason"].split(" (")[0]
        reasons[key] = reasons.get(key, 0) + 1
    return {"trades": n, "win_rate_pct": len(wins) / n * 100, "expectancy_r": mean,
            "median_r": statistics.median(rs) if rs else None,
            "t_stat": mean / (sd / len(rs) ** 0.5) if (sd and mean is not None) else None,
            "profit_factor_r": pos / neg if neg > 0 else None,
            "avg_bars_held": statistics.fmean(t["bars_held"] for t in trades),
            "charges_pct_of_gross_profit": sum(t["charges"] for t in trades) / gross * 100 if gross > 0 else None,
            "exit_reasons": reasons}


def by_year(trades: list) -> list:
    years: dict = {}
    for t in trades:
        years.setdefault(t["exit_date"][:4], []).append(t["r_multiple"] or 0.0)
    return [{"year": y, "trades": len(v), "expectancy_r": statistics.fmean(v), "total_r": sum(v)}
            for y, v in sorted(years.items())]


def med(vals):
    vals = [v for v in vals if v is not None]
    return statistics.median(vals) if vals else None


class Study:
    def __init__(self, bt, data: Path, broker: str, capital: float):
        self.bt, self.data, self.broker, self.capital = bt, data, broker, capital
        self.entry_n, self.exit_n = 20, 63          # CONFIG.SWING_RULE; main() sets them from the options
        self.signals, self.series, self.regime_series = {}, {}, {}
        for f in sorted((data / "signals").glob("*.json")):
            d = json.loads(f.read_text(encoding="utf-8"))
            self.signals[d["symbol"]] = {dt: (d["signal"][i], d["stop_frac"][i]) for i, dt in enumerate(d["dates"])}
        install(bt, self.signals)
        self.nifty = bt.ta.load_csv(str(data / "daily" / "NIFTY.csv"))
        self.notes = []
        for sym in self.signals:
            s = bt.build_series(bt.ta.load_csv(str(data / "daily" / f"{sym}.csv")), sym)
            self.series[sym] = s
            self.notes += [f"{sym}: {x}" for x in s.notes]

    def cfg(self, **kw):
        base = {"capital": self.capital, "segment": "delivery", "broker": self.broker, "slippage_bps": 5.0}
        base.update(kw)
        return self.bt.Config(**base)

    def _regime(self, sym):
        if sym not in self.regime_series:
            s = self.bt.build_series(self.bt.ta.load_csv(str(self.data / "daily" / f"{sym}.csv")), sym)
            self.bt.attach_regime(s, self.nifty, 200, "NIFTY")
            self.regime_series[sym] = s
        return self.regime_series[sym]

    def run(self, strategy: str, params=None, cfg=None, regime: bool = False, with_bh: bool = False,
            part: str = "all") -> dict:
        """part: all | in (before HOLD_OUT) | out (from HOLD_OUT)."""
        bt = self.bt
        cfg = cfg or self.cfg()
        all_trades, per_stock = [], []
        for sym, s0 in self.series.items():
            s = self._regime(sym) if regime else s0
            p = bt.make_params(strategy, params or [])
            warm = max(bt.build_signals(s, strategy, p)["warmup"], 60)
            split = next((k for k, d in enumerate(s.dates) if d >= HOLD_OUT), s.n)
            a, b = {"all": (warm, s.n), "in": (warm, split), "out": (max(warm, split), s.n)}[part]
            if b - a < 60:
                continue
            res, m = bt.run_one(s, strategy, p, cfg, a, b)
            for t in res["trades"]:
                t["symbol"] = sym
            all_trades += res["trades"]
            row = {"symbol": sym, "trades": m["trades"], "expectancy_r": m["expectancy_r"], "cagr_pct": m["cagr_pct"],
                   "sharpe": m["sharpe"], "max_dd_pct": m["max_drawdown_pct"], "exposure_pct": m["exposure_pct"],
                   "net_pnl": m["net_pnl"], "years": m["years"]}
            if with_bh:
                bh = bt.buy_and_hold(s, cfg, a, b, cfg.capital)
                row.update({"bh_cagr_pct": bh and bh["cagr_pct"], "bh_sharpe": bh and bh["sharpe"],
                            "bh_max_dd_pct": bh and bh["max_drawdown_pct"]})
            per_stock.append(row)
        out = {"pooled": pooled(all_trades), "per_stock": per_stock, "trades": all_trades}
        out["stocks"] = len(per_stock)
        out["stocks_positive"] = sum(1 for r in per_stock if r["net_pnl"] > 0)
        out["median_cagr_pct"] = med(r["cagr_pct"] for r in per_stock)
        out["median_sharpe"] = med(r["sharpe"] for r in per_stock)
        out["median_max_dd_pct"] = med(r["max_dd_pct"] for r in per_stock)
        if with_bh:
            out["median_bh_cagr_pct"] = med(r.get("bh_cagr_pct") for r in per_stock)
            out["median_bh_sharpe"] = med(r.get("bh_sharpe") for r in per_stock)
            out["median_bh_max_dd_pct"] = med(r.get("bh_max_dd_pct") for r in per_stock)
            out["beat_bh_sharpe"] = sum(1 for r in per_stock if r["sharpe"] is not None and r.get("bh_sharpe") is not None
                                        and r["sharpe"] > r["bh_sharpe"])
        return out

    def walkforward(self, grid: dict, is_bars=756, oos_bars=252) -> dict:
        """The rule's family (backtest-lab donchian-breakout): does re-choosing its windows hold up?"""
        bt = self.bt
        cfg = self.cfg()
        rows, verdicts = [], {}
        for sym, s in self.series.items():
            base = bt.make_params("donchian-breakout", [f"entry_n={self.entry_n}", f"exit_n={self.exit_n}"])
            try:
                wf = bt.walkforward(s, "donchian-breakout", base, grid, cfg, "sharpe", is_bars, oos_bars, 5, 0)
            except bt.BacktestError:
                continue
            iv = wf["is_vs_oos"]
            v = iv["verdict"].split(":")[0]
            verdicts[v] = verdicts.get(v, 0) + 1
            rows.append({"symbol": sym, "efficiency": iv["efficiency"], "oos_cagr_pct": wf["oos"]["cagr_pct"],
                         "bh_oos_cagr_pct": wf["buy_hold_oos"] and wf["buy_hold_oos"]["cagr_pct"],
                         "oos_trades": wf["oos"]["trades"], "param_changes": iv["param_changes"], "verdict": v})
        return {"stocks": len(rows), "verdicts": verdicts, "median_efficiency": med(r["efficiency"] for r in rows),
                "median_oos_cagr_pct": med(r["oos_cagr_pct"] for r in rows),
                "median_bh_oos_cagr_pct": med(r["bh_oos_cagr_pct"] for r in rows),
                "oos_beats_bh": sum(1 for r in rows if r["oos_cagr_pct"] is not None and r["bh_oos_cagr_pct"] is not None
                                    and r["oos_cagr_pct"] > r["bh_oos_cagr_pct"]),
                "median_param_changes": med(r["param_changes"] for r in rows), "rows": rows}


def fmt(x, d=2, suffix=""):
    return "-" if x is None else f"{x:,.{d}f}{suffix}"


def line(label: str, r: dict) -> str:
    p = r["pooled"]
    if not p["trades"]:
        return f"  {label:<40} no trades"
    return (f"  {label:<40} trades {p['trades']:>5}  win {fmt(p.get('win_rate_pct'), 1, '%'):>6}  "
            f"exp {fmt(p.get('expectancy_r'), 3, 'R'):>8}  PF(R) {fmt(p.get('profit_factor_r'), 2):>5}  "
            f"t {fmt(p.get('t_stat'), 1):>5}  stocks+ {r['stocks_positive']}/{r['stocks']}")


def vs_bh(r: dict) -> str:
    return (f"  per stock (median): CAGR {fmt(r['median_cagr_pct'], 1, '%')} vs buy & hold "
            f"{fmt(r['median_bh_cagr_pct'], 1, '%')} | Sharpe {fmt(r['median_sharpe'])} vs {fmt(r['median_bh_sharpe'])} | "
            f"max DD {fmt(r['median_max_dd_pct'], 1, '%')} vs {fmt(r['median_bh_max_dd_pct'], 1, '%')} | "
            f"better Sharpe than B&H on {r['beat_bh_sharpe']}/{r['stocks']}")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--skills", required=True, type=Path)
    ap.add_argument("--data", required=True, type=Path)
    ap.add_argument("--broker", default="upstox")
    ap.add_argument("--capital", type=float, default=100000.0)
    ap.add_argument("--seeds", type=int, default=20)
    ap.add_argument("--entry-n", type=int, default=20, help="CONFIG.SWING_RULE.ENTRY_N")
    ap.add_argument("--exit-n", type=int, default=63, help="CONFIG.SWING_RULE.EXIT_N")
    ap.add_argument("--json", type=Path)
    ap.add_argument("--trades-csv", type=Path)
    a = ap.parse_args(argv)
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")      # ₹ on a Windows console
    bt = load_lab(a.skills)
    st = Study(bt, a.data, a.broker, a.capital)
    st.entry_n, st.exit_n = a.entry_n, a.exit_n
    rule = f"donchian-breakout {a.entry_n}/{a.exit_n}"
    report: dict = {}
    first = min(s.dates[0] for s in st.series.values())
    last = max(s.dates[-1] for s in st.series.values())
    print(f"NEXTRADE SWING RULE (buy the {a.entry_n}-day high, sell the {a.exit_n}-day low) | delivery on NSE via {bt.charges.BROKERS[a.broker]['name']} | "
          f"{bt.charges.inr(a.capital, 0)} per stock | 100% of equity per trade | slippage 5 bps")
    print(f"{first} -> {last} | {len(st.series)} stocks (the app's default list) | signal on close, fill next open | "
          f"charges as of {bt.charges.RATES_AS_OF}")

    print("\n1) RUN: the live rule's calls (Scanner.gs replayed), by period")
    runs = {part: st.run("nextrade-swing", with_bh=True, part=part) for part in ("all", "in", "out")}
    report["rule"] = {part: {k: v for k, v in r.items() if k != "trades"} for part, r in runs.items()}
    for part, label in (("all", "whole period"), ("in", f"before {HOLD_OUT} (rule chosen here)"),
                        ("out", f"from {HOLD_OUT} (hold-out)")):
        print(line(label, runs[part]))
        print(vs_bh(runs[part]))
    main_run = runs["all"]
    p = main_run["pooled"]
    print(f"  whole period: median R {fmt(p['median_r'], 2)} | avg hold {fmt(p['avg_bars_held'], 1)} sessions | "
          f"charges {fmt(p['charges_pct_of_gross_profit'], 1)}% of gross profit | exits {p['exit_reasons']}")
    report["rule_by_year"] = by_year(main_run["trades"])
    print("  by year (exit year): " + "  ".join(f"{y['year']}: {y['trades']} tr {y['expectancy_r']:+.2f}R"
                                               for y in report["rule_by_year"]))

    print(f"\n2) CHECK: backtest-lab's own {rule} (same rule, independent code)")
    lab = st.run("donchian-breakout", [f"entry_n={a.entry_n}", f"exit_n={a.exit_n}"])
    report["lab_donchian"] = lab["pooled"]
    print(line("backtest-lab " + rule, lab))
    print(line("NexTrade Scanner.gs replay", main_run))
    mine = {(t["symbol"], t["entry_date"]) for t in main_run["trades"]}
    theirs = {(t["symbol"], t["entry_date"]) for t in lab["trades"]}
    both = len(mine & theirs)
    report["entry_overlap"] = {"scanner": len(mine), "lab": len(theirs), "same_day": both}
    print(f"  same entry day: {both} of {len(mine)} scanner trades ({both / max(1, len(mine)) * 100:.1f}%), "
          f"{both} of {len(theirs)} backtest-lab trades ({both / max(1, len(theirs)) * 100:.1f}%)")

    print(f"\n3) BASELINE: random entry days, the same exits and stop ({a.seeds} seeds)")
    days = sum(sum(1 for r in sg.values() if r[0] is not None) for sg in st.signals.values())
    rate = len(mine) / max(1, days) * 2.5   # entries are only taken when flat; this gives about as many trades
    rand = [st.run("random-entry", [f"rate={rate:.4f}", f"seed={k}"])["pooled"] for k in range(1, a.seeds + 1)]
    exps = sorted(r["expectancy_r"] for r in rand)
    better = sum(1 for e in exps if e >= p["expectancy_r"])
    report["random"] = {"rate": rate, "expectancy_r": exps, "win_rate_pct": [r["win_rate_pct"] for r in rand],
                        "trades": [r["trades"] for r in rand], "seeds_at_or_above_rule": better}
    print(f"  random expectancy: median {fmt(statistics.median(exps), 3, 'R')}  range {fmt(exps[0], 3)} .. "
          f"{fmt(exps[-1], 3)}R  | win rate median {fmt(statistics.median(r['win_rate_pct'] for r in rand), 1, '%')} | "
          f"trades median {int(statistics.median(r['trades'] for r in rand))}")
    print(f"  rule {fmt(p['expectancy_r'], 3, 'R')}: {better}/{a.seeds} random runs did as well or better")

    print("\n4) STRESS AND FILTERS (whole period)")
    variants = {
        "NIFTY above its 200-day SMA only": st.run("nextrade-swing", regime=True),
        "slippage 15 bps (3x)": st.run("nextrade-swing", cfg=st.cfg(slippage_bps=15.0)),
        "Zerodha charges": st.run("nextrade-swing", cfg=st.cfg(broker="zerodha")),
    }
    report["variants"] = {k: v["pooled"] for k, v in variants.items()}
    for k, v in variants.items():
        print(line(k, v))

    print("\n5) WALK-FORWARD per stock, the rule's family (3y in-sample, 1y out; entry 20/40/55 x exit 20/40/63)")
    wf = st.walkforward({"entry_n": [20, 40, 55], "exit_n": [20, 40, 63]})
    report["walkforward"] = {k: v for k, v in wf.items() if k != "rows"}
    print(f"  {wf['stocks']} stocks | verdicts {wf['verdicts']} | median efficiency {fmt(wf['median_efficiency'])} | "
          f"median OOS CAGR {fmt(wf['median_oos_cagr_pct'], 1, '%')} vs B&H {fmt(wf['median_bh_oos_cagr_pct'], 1, '%')} | "
          f"OOS beats B&H {wf['oos_beats_bh']}/{wf['stocks']} | median parameter changes {fmt(wf['median_param_changes'], 0)}")

    print("\n6) MONTE CARLO: every rule trade in exit order, sized at 0.5% risk (bootstrap, 2000 runs)")
    risk_run = st.run("nextrade-swing", cfg=st.cfg(sizing="risk", size_value=0.5))
    rets = [t["return_pct"] / 100 for t in sorted(risk_run["trades"], key=lambda t: t["exit_date"]) if t["return_pct"] is not None]
    mc = bt.monte_carlo(rets, a.capital, sims=2000, seed=7, method="bootstrap", ruin_dd=25.0)
    report["montecarlo"] = mc
    print(f"  {mc['trades']} trades | max drawdown p50 {fmt(mc['max_drawdown_pct']['p50'], 1, '%')} p95 "
          f"{fmt(mc['max_drawdown_pct']['p95'], 1, '%')} | chance of a 25% drawdown {fmt(mc['risk_of_ruin_pct'], 1, '%')} | "
          f"chance of ending below the start {fmt(mc['prob_loss_pct'], 1, '%')}")

    if st.notes:
        print("\nDATA NOTES")
        for n in st.notes[:12]:
            print("  " + n)
    if a.trades_csv:
        cols = ["symbol", "signal_date", "entry_date", "entry_price", "stop", "exit_date",
                "exit_price", "exit_reason", "qty", "bars_held", "gross_pnl", "charges", "net_pnl", "r_multiple"]
        with open(a.trades_csv, "w", newline="", encoding="utf-8") as fh:
            w = csv.DictWriter(fh, fieldnames=cols, extrasaction="ignore")
            w.writeheader()
            for t in sorted(main_run["trades"], key=lambda t: (t["entry_date"], t["symbol"])):
                w.writerow({k: (round(v, 4) if isinstance(v, float) else v) for k, v in t.items()})
    if a.json:
        a.json.write_text(json.dumps(bt.clean(report), indent=1, default=str), encoding="utf-8")
    print("\nEducational analysis, not investment advice. A backtest describes the past, not your next trade.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
