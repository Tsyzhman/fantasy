"""Replay Sports.ru transfer rankings against deduplicated Fantasy H2H decisions.

@spec spec://modules/machete/FEAT-001-global-ranking-strategy#transfer-ranking
"""

import argparse
import collections
import csv
import datetime as dt
import gzip
import heapq
import itertools
import json
import math
import statistics
from pathlib import Path

import numpy as np


MOSCOW = dt.timezone(dt.timedelta(hours=3))
LEAGUES = {338: "fnl", 63: "rfpl", 47: "epl", 87: "la_liga", 55: "seria_a",
           54: "bundesliga", 53: "france", 48: "championship", 57: "eredivisie",
           61: "portugal", 71: "turkey", 42: "ucl", 73: "liga_europa"}
TRAIN_THROUGH = dt.date(2026, 10, 19)
ORIGINAL = (0.03, 0.02, 0.08)
NEUTRAL = (0.0, 0.0, 0.0)
PROPOSED = (0.02, 0.0, 0.02)
GRID = tuple(itertools.product(
    (-0.04, -0.02, 0.0, 0.02, 0.03, 0.04),
    (0.0, 0.01, 0.02, 0.04),
    (0.0, 0.01, 0.02, 0.04, 0.06, 0.08)
))


def rows(path):
    with gzip.open(path, "rt", encoding="utf-8-sig", newline="") as file:
        yield from csv.DictReader(file)


def timestamp(text, tz=dt.UTC):
    value = dt.datetime.fromisoformat(text)
    return value.replace(tzinfo=value.tzinfo or tz).astimezone(dt.UTC)


def own(value):
    return isinstance(value, (int, float)) and 0 <= value <= 100


def round_snapshots(path):
    snapshots = collections.defaultdict(dict)
    conflicts = set()
    with gzip.open(path, "rt", encoding="utf-8") as file:
        for line in file:
            (league, ordinal, _provider_round, deadline, kickoff, captured, _digest,
             player, _internal, provider, ownership, price, position, points, difficulty,
             marked_starter, minutes, calculated, updated, confidence, counts,
             starts5, risk, rest, risk_observed, risk_expires) = json.loads(line)
            if league not in LEAGUES or provider != "SPORTS_RU" or not player.isdecimal():
                continue
            start = timestamp(kickoff)
            cutoff = min(start, timestamp(deadline))
            capture = timestamp(captured)
            if capture >= cutoff or not calculated or timestamp(calculated) >= cutoff or (updated and timestamp(updated) >= cutoff):
                continue
            key = (LEAGUES[league], ordinal, start)
            fresh_history = (starts5 is not None and starts5 >= 4 and risk is not None and risk <= 0.40
                             and rest is not None and rest <= 28 and risk_observed and risk_expires
                             and timestamp(risk_observed) <= capture < timestamp(risk_expires))
            starter = (marked_starter is True or fresh_history) and minutes is not None and minutes >= 50
            fixture = bool(counts and counts[0] > 0)
            item = (starter and fixture, price, position, points or [], difficulty or [], ownership, confidence)
            if player in snapshots[key]:
                conflicts.add((key, player))
            snapshots[key][player] = item
    for key, player in conflicts:
        del snapshots[key][player]
    return snapshots


def round_times(folder):
    starts = {}
    for row in rows(folder / "market.csv.gz"):
        if not row["kickoff"] or not row["fixture_id"]:
            continue
        key = (row["cid"], row["tour"])
        start = timestamp(row["kickoff"], MOSCOW)
        starts[key] = min(starts.get(key, start), start)
    return starts


def resolve_package(change, players):
    n = int(change["number"])
    buys = tuple(players.get((change["cid"], code)) for code in change["buy_codes"].split("|"))
    sells = tuple(players.get((change["cid"], code)) for code in change["sell_codes"].split("|"))
    if len(buys) != n or len(sells) != n or any(not item or item[0].startswith(("n:", "amb:")) for item in buys + sells):
        return None
    if len({item[0] for item in buys + sells}) != 2 * n:
        return None
    return buys, sells


def sample_case(change, buys, sells, league, year, entry):
    return dict(league=league, year=year, round=entry["round"], day=entry["start"],
                cid=change["cid"], tour=change["tour"], team=change["team"], manager=change["manager"],
                source=change["source"], group=change["group"], buy=buys, sell=sells,
                gain=float(change["base_gain_1"]), hold3=float(change["base_gain_3"]) if change["base_gain_3"] else None)


def three_round_margin(incoming, outgoing):
    streams = [p[3] for p in incoming + outgoing]
    if any(len(stream) < 3 or any(not isinstance(value, (int, float)) for value in stream[:3]) for stream in streams):
        return None
    return sum(sum(p[3][:3]) for p in incoming) - sum(sum(p[3][:3]) for p in outgoing)


def calibration_examples(archive, snapshots):
    data = archive / "season-ledger/data"
    key_by_round = collections.defaultdict(list)
    for key in snapshots:
        key_by_round[key[:2]].append(key)
    matched, distributions, best = {}, collections.defaultdict(collections.Counter), collections.defaultdict(list)
    # Keep one representative for each gain to illustrate ordinary wins without retaining every row.
    recent = {}
    packages, slots = collections.defaultdict(dict), collections.defaultdict(dict)
    audit = collections.Counter()
    for changes_file in sorted(data.glob("*/*/changes.csv.gz")):
        folder = changes_file.parent
        league, year = folder.parent.name, int(folder.name)
        rounds = {(row["cid"], row["tour"]): row for row in rows(folder / "rounds.csv.gz") if row["closed"] == "1"}
        players = {(row["cid"], row["code"]): (row["player_key"], row["name"], row["position"])
                   for row in rows(folder / "players.csv.gz")}
        joined, outcomes = {}, {}
        if year == 26 and league in LEAGUES.values():
            starts = round_times(folder)
            for identifiers, entry in rounds.items():
                kickoff = starts.get(identifiers)
                if kickoff is None:
                    continue
                candidates = [key for key in key_by_round[league, int(entry["round"])]
                              if abs((key[2] - kickoff).total_seconds()) <= 60]
                if len(candidates) == 1:
                    joined[identifiers] = candidates[0]
                    matched[candidates[0]] = dt.date.fromisoformat(entry["end"])
            audit["matched_h2h_rounds"] += len(joined)
            for row in rows(folder / "flows.csv.gz"):
                key = (row["cid"], row["tour"])
                player = players.get((row["cid"], row["code"]))
                if key in joined and player and row["fp"]:
                    outcomes[key, player[0]] = (float(row["fp"]), float(row["fp_3"]) if row["fp_3"] else None)

        seen = set()
        for change in rows(changes_file):
            n = int(change["number"])
            identifiers = change["cid"], change["tour"]
            if n not in (1, 2, 3) or change["group"] not in ("T", "O") or not change["base_gain_1"] or identifiers not in rounds:
                continue
            package = resolve_package(change, players)
            if package is None:
                continue
            buys, sells = package
            buy_ids = tuple(sorted(item[0] for item in buys))
            sell_ids = tuple(sorted(item[0] for item in sells))
            entry = rounds[identifiers]
            key = (entry["start"], change["manager"], buy_ids, sell_ids)
            if key in seen:
                continue
            seen.add(key)
            group = change["group"]
            gain = float(change["base_gain_1"])
            distributions[group, n][gain] += 1
            if gain > 0:
                record = sample_case(change, buys, sells, league, year, entry)
                rank_key = (gain, league, entry["start"], buy_ids, sell_ids)
                top = best[group, n]
                if all(key != rank_key for key, _ in top) and (len(top) < 18 or rank_key > top[0][0]):
                    heapq.heappush(top, (rank_key, record))
                    if len(top) > 18:
                        heapq.heappop(top)
                if year >= 25:
                    example_key = (group, n, gain)
                    prior = recent.get(example_key)
                    if prior is None or (change["source"] == "sheet", year) > (prior["source"] == "sheet", prior["year"]):
                        recent[example_key] = record

            snapshot_key = joined.get(identifiers)
            if not snapshot_key:
                continue
            universe = snapshots[snapshot_key]
            if not set(buy_ids + sell_ids) <= universe.keys():
                continue
            ins, outs = [universe[k] for k in buy_ids], [universe[k] for k in sell_ids]
            audit["identified_packages"] += 1
            if not all(isinstance(p[1], (int, float)) and p[3] and isinstance(p[3][0], (int, float)) for p in ins + outs):
                continue
            if sorted(p[2] for p in ins) != sorted(p[2] for p in outs):
                continue
            for (p, incoming) in zip(buy_ids, ins):
                position = incoming[2]
                same_position_in = [other for other in ins if other[2] == position]
                same_position_out = [(q, other) for q, other in zip(sell_ids, outs) if other[2] == position]
                if not incoming[0] or len(same_position_in) != 1 or len(same_position_out) != 1:
                    continue
                q, outgoing = same_position_out[0]
                before, after = outcomes.get((identifiers, q)), outcomes.get((identifiers, p))
                margin = incoming[3][0] - outgoing[3][0]
                if before is None or after is None or margin <= 0:
                    continue
                hold3 = after[1] - before[1] if before[1] is not None and after[1] is not None else None
                targets = slots[snapshot_key, (q,), round(incoming[1] * 2)]
                option = targets.setdefault((p,), dict(gain=after[0] - before[0], hold3=hold3, margin=margin,
                                                      margin3=three_round_margin([incoming], [outgoing]), buys=(p,), groups=set()))
                option["groups"].add(group)
            if not all(p[0] for p in ins):
                continue
            margin = sum(p[3][0] for p in ins) - sum(p[3][0] for p in outs)
            if margin <= 0:
                continue
            spent = sum(p[1] for p in ins)
            context_key = (snapshot_key, sell_ids, round(spent * 2))
            targets = packages[context_key]
            if buy_ids in targets:
                targets[buy_ids]["groups"].add(group)
                continue
            targets[buy_ids] = dict(gain=gain, hold3=float(change["base_gain_3"]) if change["base_gain_3"] else None,
                                    margin=margin, margin3=three_round_margin(ins, outs), buys=buy_ids, groups={group})
            audit["distinct_packages"] += 1

    summary = {}
    for (group, n), counts in sorted(distributions.items()):
        total, wins = sum(counts.values()), sum(v for k, v in counts.items() if k > 0)
        median = statistics.median(k for k in sorted(counts) if k > 0 for _ in range(counts[k])) if wins else None
        key = f"{group}{n}"
        summary[key] = dict(total=total, wins=wins, mean=sum(k*v for k,v in counts.items())/total, median_win=median,
                            best=[x[1] for x in sorted(best[group, n], reverse=True)],
                            typical=recent.get((group, n, median)))
    return packages, slots, matched, summary, audit


def signals(snapshot, history, player, horizon):
    _, _, _, _, difficulty, ownership, confidence = snapshot[player]
    valid = [past[player][5] for past in history if player in past and own(past[player][5])]
    older = statistics.median(valid) if len(valid) >= 2 else None
    confidence = min(1, max(0, confidence)) if isinstance(confidence, (int, float)) else 0.5
    current = max(0.0, 1 - ownership / 22) * confidence if own(ownership) else 0.0
    historical = min(1.0, older / 25) if older is not None else 0.0
    def ease(index):
        return (3 - difficulty[index]) / 2 if index < len(difficulty) and difficulty[index] in (1, 2, 3, 4, 5) else 0.0
    matchup = ease(0)
    if horizon == 3:
        matchup = 0.75 * matchup + 0.125 * (ease(1) + ease(2))
    return current, historical, matchup


def alternatives(packages, matched, snapshots, horizon=1):
    by_league = collections.defaultdict(list)
    for key in matched:
        by_league[key[0]].append(key)
    history_cache = {}
    result = []
    for (key, sells, _cost_group), choices in packages.items():
        if len(choices) < 2 or key[2].date() <= TRAIN_THROUGH < matched[key]:
            continue
        options = [choices[player_ids] for player_ids in sorted(choices)]
        if horizon == 3:
            options = [{**option, "gain": option["hold3"], "margin": option["margin3"]} for option in options
                       if option["hold3"] is not None and option["margin3"] is not None and option["margin3"] > 0]
        if len({x["gain"] for x in options}) < 2:
            continue
        if key not in history_cache:
            previous = [p for p in by_league[key[0]] if matched[p] < key[2].astimezone(MOSCOW).date() and p[2] < key[2]]
            history_cache[key] = [snapshots[p] for p in sorted(previous, key=lambda p:p[2])[-4:]]
        history = history_cache[key]
        rated = [{**option, "signals": [signals(snapshots[key], history, p, horizon) for p in option["buys"]]} for option in options]
        result.append((key[0], key[2], len(sells), rated))
    return result


def choose(options, weights):
    def score(row):
        multipliers = [math.prod(1 + w * x for w, x in zip(weights, signal)) for signal in row["signals"]]
        return row["margin"] * statistics.mean(multipliers)
    return max(options, key=score)


def estimate(contexts, weights):
    by_league = collections.defaultdict(list)
    for league, _, _, options in contexts:
        by_league[league].append(choose(options, weights)["gain"])
    return statistics.mean(statistics.mean(v) for v in by_league.values()) if by_league else None


def compare(contexts, weights, baseline):
    effects = []
    switches, better, worse = 0, 0, 0
    hold3 = []
    for league, date, n, options in contexts:
        a = choose(options, weights)
        b = choose(options, baseline)
        delta = a["gain"] - b["gain"]
        effects.append((league, date.isocalendar()[:2], delta))
        if a["buys"] != b["buys"]:
            switches += 1
            better += delta > 0
            worse += delta < 0
        if all(o["hold3"] is not None for o in options):
            hold3.append(a["hold3"] - b["hold3"])
    blocks = collections.defaultdict(list)
    for league, week, delta in effects:
        blocks[league, week].append(delta)
    # Resample weeks jointly across leagues. Each sampled week has the same weight.
    weeks = collections.defaultdict(list)
    for (_, week), values in blocks.items():
        weeks[week].append(statistics.mean(values))
    observed = [statistics.mean(values) for values in weeks.values()]
    interval = None
    if len(observed) >= 4:
        boot = np.random.default_rng(1284).choice(observed, size=(5000, len(observed)), replace=True).mean(axis=1)
        interval = [float(x) for x in np.quantile(boot, (0.025, 0.975))]
    return dict(new=estimate(contexts, weights), base=estimate(contexts, baseline), switched=switches,
                better=better, worse=worse, weekly_mean=statistics.mean(observed) if observed else None,
                weekly_interval=interval, weeks=len(weeks), hold3=statistics.mean(hold3) if hold3 else None, hold3_groups=len(hold3))


def fit(contexts, locked_weights=None):
    train = [row for row in contexts if row[1].date() <= TRAIN_THROUGH]
    test = [row for row in contexts if row[1].date() > TRAIN_THROUGH]
    if not train or not test:
        raise ValueError(f"Insufficient chronological coverage: train={len(train)}, test={len(test)}")
    best = None
    weights = locked_weights
    if weights is None:
        trials = [(estimate(train, w), w) for w in GRID]
        best = max(v for v, _ in trials)
        weights = min((w for v, w in trials if v >= best - 0.03), key=lambda w: (sum(map(abs, w)), w))
    variants = {"original": ORIGINAL, "fit": weights, "proposed": PROPOSED,
                "current_only": (0.02, 0, 0), "history_only": (0, 0.02, 0), "matchup_only": (0, 0, 0.08)}
    out = {}
    for name, split in (("train", train), ("test", test)):
        base = dict(contexts=len(split), by_size=dict(collections.Counter(row[2] for row in split)),
                    by_league=dict(collections.Counter(row[0] for row in split)),
                    top_options=sum(any("T" in o["groups"] for o in x[3]) for x in split),
                    dates=[min(x[1] for x in split).date().isoformat(), max(x[1] for x in split).date().isoformat()])
        top = [x for x in split if any("T" in o["groups"] for o in x[3])]
        out[name] = dict(**base, scoring={variants_name: compare(split, w, NEUTRAL) for variants_name, w in variants.items()},
                         fit_vs_original=compare(split, weights, ORIGINAL), proposed_vs_original=compare(split, PROPOSED, ORIGINAL),
                         with_top_vs_original=compare(top, PROPOSED, ORIGINAL))
    return dict(weights=weights, train_best=best, **out)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", required=True, type=Path)
    parser.add_argument("--snapshots", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    snapshots = round_snapshots(args.snapshots)
    packages, slots, matched, examples, audit = calibration_examples(args.archive, snapshots)
    contexts = alternatives(packages, matched, snapshots)
    slot_contexts = alternatives(slots, matched, snapshots)
    horizon_contexts = alternatives(packages, matched, snapshots, horizon=3)
    final = fit(contexts)
    result = dict(archive_examples=examples, audit=dict(audit, valid_snapshots=len(snapshots), candidate_contexts=len(contexts)),
                  fit=final, positional_check=fit(slot_contexts, final["weights"]),
                  horizon_check=fit(horizon_contexts, final["weights"]))
    args.output.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items() if key != "archive_examples"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
