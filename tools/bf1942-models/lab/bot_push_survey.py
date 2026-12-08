#!/usr/bin/env python3
"""How retail bots spread out in the first minutes of a round: ground truth for a port's bots.

    python3 lab/bot_push_survey.py scenario <map> [--mod bf1942] [--bots 32] [--minutes 25] [--mode GPM_COOP] [--lod-on]
        write lab/scenarios/survey-<map>.json (the run is then `lab.py start` of it)
    python3 lab/bot_push_survey.py analyse <run dir | replay.ndjson> --out <dir> [--map <name>] [--md]
        turn a server recording into <out>/<map>.json: the table row and every bot's track
    python3 lab/bot_push_survey.py table <dir>
        one markdown table from the <map>.json files in a directory

The input is a server recording (`features/server-replay-recorder`), 30 samples a
second of every object, with `p` rows that say which object each player (bot)
sits in, `cp` rows for the control points and `e` rows for spawns and deaths.

Definitions (all times are round seconds: 0 is the first moment the round is
playing, status 1):

- A team's *main base* is the control point it owns at the start that its bots'
  spawns are nearest to (the median of its bots' first positions).
- *near main* at T: bots alive at T within `NEAR_M` (100 m) of their own main
  base. *idle* is the stricter reading, alive and within `NEAR_M` of main and
  on foot or in a parked hull that has not moved `IDLE_MOVE_M` in the last 30 s.
- *left main*: a bot's first moment 150 m from its main base (`LEFT_M`); the
  row gives how many of the bots that ever spawned had left by 1, 2, 5 and 10
  minutes and the first and median time.
- *flag visit*: a bot within `VISIT_M` (60 m) of a control point, other than
  its own main base, at any sample; the row lists, per team, the distinct bots
  that visited each flag in the first 10 minutes and when the first got there.
- *heading*: for each bot that has left main by 2 minutes, the flag it was
  closest to in direction at the moment it was 250 m out (or the last sample it
  had before then), as a count per flag.
- *flag changes*: every control point owner change after the round starts.
"""

from __future__ import annotations

import argparse
import json
import math
import statistics
import sys
from collections import defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
NEAR_M = 100.0
LEFT_M = 150.0
VISIT_M = 60.0
IDLE_MOVE_M = 25.0
SAMPLE_S = 1.5
CHECKPOINTS = (60, 120, 300, 600)


def d2(a, b) -> float:
    return math.hypot(a[0] - b[0], a[2] - b[2])


def read(path: Path) -> dict:
    """The recording's bots, control points and events, reduced to what the survey needs."""
    root_pids: dict[int, set[int]] = defaultdict(set)   # object -> the players sitting in it
    pid_root: dict[int, int] = {}
    tmpl: dict[int, str] = {}
    team: dict[int, int] = {}
    bots: set[int] = set()
    names: dict[int, str] = {}
    cps: dict[int, dict] = {}
    cp_log: list[tuple[float, int, int]] = []   # (t, cp id, team)
    tracks: dict[int, list] = defaultdict(list)  # pid -> [t, x, y, z, root] per sample
    last_sample: dict[int, float] = {}
    status: list[tuple[float, int]] = []
    spawns: dict[int, list] = defaultdict(list)  # pid -> [(t, root, tmpl)]
    deaths: dict[int, list] = defaultdict(list)
    level = mode = ""
    t_end = 0.0
    with path.open(encoding="utf-8", errors="replace") as f:
        for line in f:
            if not line.strip():
                continue
            try:
                r = json.loads(line)
            except ValueError:
                continue
            k = r.get("k")
            t = r.get("t", 0.0)
            if isinstance(t, (int, float)):
                t_end = max(t_end, t)
            if k == "s":
                for o in r["o"]:
                    pids = root_pids.get(o[0])
                    if not pids or len(o) < 4 or "amera" in tmpl.get(o[0], ""):
                        continue     # a dead bot sits in a free camera: not a body on the map
                    for pid in pids:
                        if pid in bots and t - last_sample.get(pid, -1e9) >= SAMPLE_S:
                            last_sample[pid] = t
                            tracks[pid].append((round(t, 2), o[1], o[2], o[3], o[0]))
            elif k == "o":
                tmpl[r["id"]] = r.get("tmpl", "")
            elif k == "p":
                for o in r["p"]:
                    pid, tm, _veh, root = o[0], o[1], o[2], o[3]
                    team[pid] = tm
                    old = pid_root.get(pid)
                    if old == root:
                        continue
                    if old is not None:
                        root_pids[old].discard(pid)
                    pid_root[pid] = root
                    root_pids[root].add(pid)
                    if pid in bots:
                        spawns[pid].append((t, root, tmpl.get(root, "")))
                        last_sample.pop(pid, None)
            elif k == "d":
                oid = r["id"]
                for pid in list(root_pids.get(oid, ())):
                    deaths[pid].append(t)
                    root_pids[oid].discard(pid)
                    pid_root.pop(pid, None)
            elif k == "cp":
                c = cps.setdefault(r["id"], {"name": None, "tmpl": None, "pos": None, "team0": None})
                for key in ("name", "tmpl", "pos"):
                    if r.get(key) is not None:
                        c[key] = r[key]
                if c["team0"] is None:
                    c["team0"] = r.get("team")
                cp_log.append((t, r["id"], r.get("team")))
            elif k == "e":
                e = r.get("e")
                if e == "gameStatus":
                    status.append((t, r.get("status")))
                elif e == "setLevel":
                    level = str(r.get("level", "")).replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]
                    mode = r.get("mode", "")
                elif e == "createPlayer":
                    names[r["pid"]] = r.get("name", "")
                    team[r["pid"]] = r.get("team")
                    if r.get("ai"):
                        bots.add(r["pid"])
                elif e == "setTeam":
                    team[r["pid"]] = r.get("team")
                elif e == "destroyObject":
                    oid = r.get("netId")
                    for pid in list(root_pids.get(oid, ())):
                        deaths[pid].append(t)
                        root_pids[oid].discard(pid)
                        pid_root.pop(pid, None)
    t0 = next((t for t, s in status if s == 1), None)
    return dict(level=level, mode=mode, bots=sorted(bots), team=team, names=names, cps=cps, cp_log=cp_log,
                tracks=tracks, status=status, spawns=spawns, deaths=deaths, tmpl=tmpl, t0=t0, t_end=t_end)


def at(track: list, t: float, max_gap: float = 6.0):
    """The sample at or before `t` (None if it is older than `max_gap`)."""
    lo, hi = 0, len(track)
    while lo < hi:
        mid = (lo + hi) // 2
        if track[mid][0] <= t:
            lo = mid + 1
        else:
            hi = mid
    if not lo:
        return None
    s = track[lo - 1]
    return s if t - s[0] <= max_gap else None


def analyse(path: Path, map_name: str | None = None) -> dict:
    rec = read(path)
    t0 = rec["t0"]
    if t0 is None:
        t0 = min((tr[0][0] for tr in rec["tracks"].values() if tr), default=0.0)
    horizon = rec["t_end"] - t0
    cps = {cid: c for cid, c in rec["cps"].items() if c["pos"]}
    teams = sorted({rec["team"].get(p) for p in rec["bots"]} - {None})

    # a team's main base: the control point it starts with that its bots first appear nearest to
    mains: dict[int, int] = {}
    first_pos: dict[int, list] = defaultdict(list)
    for pid in rec["bots"]:
        tr = rec["tracks"].get(pid)
        if tr:
            first_pos[rec["team"][pid]].append(tr[0][1:4])
    for tm in teams:
        pts = first_pos.get(tm)
        owned = [cid for cid, c in cps.items() if c["team0"] == tm]
        if not pts or not owned:
            continue
        mx = statistics.median(p[0] for p in pts)
        mz = statistics.median(p[2] for p in pts)
        mains[tm] = min(owned, key=lambda cid: math.hypot(cps[cid]["pos"][0] - mx, cps[cid]["pos"][2] - mz))

    # flag ownership over time, after the round starts
    owner = {cid: c["team0"] for cid, c in cps.items()}
    changes = []
    for t, cid, tm in rec["cp_log"]:
        if t < (t0 or 0):
            owner[cid] = tm
            continue
        if owner.get(cid) != tm:
            changes.append({"t": round(t - t0, 1), "cp": cps[cid]["name"] if cid in cps else cid,
                            "from": owner.get(cid), "to": tm})
            owner[cid] = tm
    flag_timeline = [{"t": 0.0, "owner": {cps[c]["name"]: cps[c]["team0"] for c in cps}}]
    # rebuild the timeline from the changes
    own_names = {cps[c]["name"]: cps[c]["team0"] for c in cps}
    for ch in changes:
        own_names[ch["cp"]] = ch["to"]
        flag_timeline.append({"t": ch["t"], "owner": dict(own_names)})

    def changes_by(sec: float) -> int:
        return sum(1 for c in changes if c["t"] <= sec)

    # per bot
    bot_rows = {}
    left_times: dict[int, list] = defaultdict(list)
    near_at = {tm: {s: 0 for s in CHECKPOINTS} for tm in teams}
    idle_at = {tm: {s: 0 for s in CHECKPOINTS} for tm in teams}
    alive_at = {tm: {s: 0 for s in CHECKPOINTS} for tm in teams}
    visits: dict[int, dict[str, dict]] = {tm: defaultdict(dict) for tm in teams}
    heading_at_left: dict[int, dict[str, int]] = {tm: defaultdict(int) for tm in teams}
    spawned_by = {tm: {s: set() for s in CHECKPOINTS} for tm in teams}
    left_by = {tm: {s: set() for s in CHECKPOINTS} for tm in teams}
    vehicle_use: dict[int, dict[str, int]] = {tm: defaultdict(int) for tm in teams}
    flag_list = [(c["name"], c["pos"], cid) for cid, c in cps.items()]

    for pid in rec["bots"]:
        tm = rec["team"].get(pid)
        tr = rec["tracks"].get(pid)
        if tm not in mains or not tr:
            continue
        main = cps[mains[tm]]["pos"]
        # one row per life: a bot's track broken wherever its root changes to a new soldier after a death
        rows = [[round(s[0] - t0, 1), round(s[1], 1), round(s[3], 1), s[4]] for s in tr if s[0] >= t0 - 1]
        bot_rows[str(pid)] = {"name": rec["names"].get(pid, ""), "team": tm, "track": rows}
        seen_left = False
        for s in tr:
            ts = s[0] - t0
            if ts < -1:
                continue
            dist = d2(s[1:4], main)
            if not seen_left and dist >= LEFT_M:
                seen_left = True
                left_times[tm].append(ts)
                for c in CHECKPOINTS:
                    if ts <= c:
                        left_by[tm][c].add(pid)
                # the flag it points at: direction of travel from the sample 10 s earlier
                prev = at(tr, s[0] - 10.0, 12.0)
                if prev:
                    vx, vz = s[1] - prev[1], s[3] - prev[3]
                    best, ba = None, 9.0
                    for name, pos, cid in flag_list:
                        if cid == mains[tm]:
                            continue
                        wx, wz = pos[0] - s[1], pos[2] - s[3]
                        den = math.hypot(vx, vz) * math.hypot(wx, wz)
                        if den < 1e-6:
                            continue
                        ang = math.acos(max(-1, min(1, (vx * wx + vz * wz) / den)))
                        if ang < ba:
                            best, ba = name, ang
                    if best:
                        heading_at_left[tm][best] += 1
            if 0 <= ts <= 600:
                for name, pos, cid in flag_list:
                    if cid != mains[tm] and d2(s[1:4], pos) <= VISIT_M:
                        v = visits[tm][name]
                        v.setdefault("bots", set()).add(pid)
                        v["first"] = min(v.get("first", 1e9), ts)
        for c in CHECKPOINTS:
            if tr[0][0] - t0 <= c:
                spawned_by[tm][c].add(pid)
            s = at(tr, t0 + c)
            if not s:
                continue
            alive_at[tm][c] += 1
            near = d2(s[1:4], main) <= NEAR_M
            if near:
                near_at[tm][c] += 1
                back = at(tr, t0 + c - 30, 40)
                if back and d2(s[1:4], back[1:4]) < IDLE_MOVE_M:
                    idle_at[tm][c] += 1
        for sp in rec["spawns"].get(pid, []):
            kind = sp[2] or "?"
            if "oldier" not in kind and 0 <= sp[0] - t0 <= 600:
                vehicle_use[tm][kind] += 1

    row = {
        "map": map_name or rec["level"], "mode": rec["mode"], "bots": len(rec["bots"]),
        "recorded_s": round(horizon, 1), "round_t0_s": t0,
        "main_base": {str(tm): cps[mains[tm]]["name"] for tm in mains},
        "control_points": {c["name"]: {"pos": [round(c["pos"][0], 1), round(c["pos"][2], 1)], "team0": c["team0"]}
                           for c in cps.values()},
        "first_flag_change_s": changes[0]["t"] if changes else None,
        "flag_changes_by_s": {str(s): changes_by(s) for s in CHECKPOINTS},
        "flag_changes_10min": changes_by(600),
        "per_team": {},
    }
    for tm in mains:
        lt = sorted(left_times[tm])
        row["per_team"][str(tm)] = {
            "main_base": cps[mains[tm]]["name"],
            "bots_seen": len({p for p in rec["bots"] if rec["team"].get(p) == tm and rec["tracks"].get(p)}),
            "first_left_s": round(lt[0], 1) if lt else None,
            "median_left_s": round(statistics.median(lt), 1) if lt else None,
            "left_main_by_s": {str(c): len(left_by[tm][c]) for c in CHECKPOINTS},
            "alive_at_s": {str(c): alive_at[tm][c] for c in CHECKPOINTS},
            "near_main_100m_at_s": {str(c): near_at[tm][c] for c in CHECKPOINTS},
            "idle_near_main_at_s": {str(c): idle_at[tm][c] for c in CHECKPOINTS},
            "flag_visits_10min": {n: {"bots": len(v["bots"]), "first_s": round(v["first"], 1)}
                                  for n, v in sorted(visits[tm].items(), key=lambda kv: kv[1]["first"])},
            "heading_when_leaving": dict(sorted(heading_at_left[tm].items(), key=lambda kv: -kv[1])),
            "vehicle_spawns_10min": dict(sorted(vehicle_use[tm].items(), key=lambda kv: -kv[1])),
        }
    return {"row": row, "flag_changes": changes, "flag_timeline": flag_timeline, "bots": bot_rows}


def md_table(rows: list[dict]) -> str:
    out = ["| map | main bases (team 1 / 2) | first bot left main (s, team 1 / 2) | left main by 2 min | still near main (100 m) at 2 / 5 / 10 min, of alive | first flag change (s) | flag changes in 10 min |",
           "|---|---|---|---|---|---|---|"]
    for r in rows:
        pt = r["per_team"]
        a, b = pt.get("1", {}), pt.get("2", {})

        def trio(x, key):
            return "/".join(f"{x[key][str(c)]}" for c in (120, 300, 600)) if x else "-"
        near = " vs ".join(
            f"{trio(x, 'near_main_100m_at_s')} of {'/'.join(str(x['alive_at_s'][str(c)]) for c in (120, 300, 600))}" if x else "-"
            for x in (a, b))
        out.append("| {m} | {ma} / {mb} | {fa} / {fb} | {la} / {lb} | {near} | {ff} | {fc} |".format(
            m=r["map"], ma=a.get("main_base", "-"), mb=b.get("main_base", "-"),
            fa=a.get("first_left_s", "-"), fb=b.get("first_left_s", "-"),
            la=a.get("left_main_by_s", {}).get("120", "-"), lb=b.get("left_main_by_s", {}).get("120", "-"),
            near=near, ff=r["first_flag_change_s"], fc=r["flag_changes_10min"]))
    return "\n".join(out)


def scenario(map_name: str, mod: str, bots: int, minutes: int, mode: str, lod_on: bool = False) -> Path:
    """The survey scenario. Every bot is at AI LOD 0 (`aiSettings.lodEnable 0`) unless `lod_on`.

    With the default `lodEnable 1` and no human in the round every bot drops to LOD 2 at the round's start (AI-136):
    it slides on a fixed path with no body, no stance and no collision with its team, so a Berlin Co-op survey
    recorded that way (Soviets leaving their base by 120 s, 12.8 kills a minute) is not what a bot beside a human
    does. A bot beside a human is at LOD 0, which the page and the port simulate for every bot; Berlin recorded at
    LOD 0 keeps the Soviets in their base and kills 22.8 a minute (features/unreal-reimagining/handovers/retail-bot-survey.md).
    """
    sc = {
        "name": f"survey-{map_name}-{'coop' if mode == 'GPM_COOP' else 'cq'}",
        "description": f"Bot push survey: {map_name} {mode}, retail AI at {'default LOD (every bot at LOD 2: no human)' if lod_on else 'LOD 0 (lodEnable 0)'}, {bots} bots, server recorder preloaded.",
        "preload": "~/bf1942-lab/server/recorder.so",
        "levels": [{"map": map_name, "mode": mode, "mod": mod}],
        "serverSettings": {"serverMaxPlayers": 32, "serverNumberOfRounds": 1, "serverGameTime": minutes,
                           "serverGameStartDelay": 30, "serverGameRoundStartDelay": 10,
                           "serverTicketRatio": 300},   # a co-op round of 32 bots can end inside 8 minutes (Kursk: 7); 3x tickets keeps it running for 10
        "autoexec": [f"aiSettings.setMaxNBots {bots}"] + ([] if lod_on else ["aiSettings.lodEnable 0"]),
        "human": "No client: the server records itself. `lab.py stop` after the round's 12th minute.",
    }
    p = HERE / "scenarios" / f"survey-{map_name}.json"
    p.write_text(json.dumps(sc, indent=2) + "\n")
    return p


def find_recording(target: Path) -> Path:
    if target.is_file():
        return target
    files = sorted((target / "server").glob("replay_*.ndjson"), key=lambda p: p.stat().st_size)
    if not files:
        sys.exit(f"no server recording in {target}")
    return files[-1]


def main(argv: list[str]) -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("scenario")
    p.add_argument("map")
    p.add_argument("--mod", default="bf1942")
    p.add_argument("--bots", type=int, default=32)
    p.add_argument("--minutes", type=int, default=25)
    p.add_argument("--mode", default="GPM_COOP")
    p.add_argument("--lod-on", action="store_true", help="retail's default AI LOD (every bot at LOD 2 with no human); the default here is LOD 0")
    p = sub.add_parser("analyse")
    p.add_argument("target", type=Path)
    p.add_argument("--out", type=Path, required=True)
    p.add_argument("--map")
    p = sub.add_parser("table")
    p.add_argument("dir", type=Path)
    a = ap.parse_args(argv)
    if a.cmd == "scenario":
        print(scenario(a.map, a.mod, a.bots, a.minutes, a.mode, a.lod_on))
    elif a.cmd == "analyse":
        res = analyse(find_recording(a.target), a.map)
        res["run"] = a.target.name
        a.out.mkdir(parents=True, exist_ok=True)
        out = a.out / f"{res['row']['map']}.json"
        out.write_text(json.dumps(res, separators=(",", ":")))
        print(out)
        print(md_table([res["row"]]))
    else:
        rows = [json.loads(p.read_text())["row"] for p in sorted(a.dir.glob("*.json"))]
        print(md_table(rows))


if __name__ == "__main__":
    main(sys.argv[1:])
