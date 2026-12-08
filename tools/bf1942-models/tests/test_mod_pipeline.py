"""`mod_pipeline.py`: the recipe is ordered, resumable and fails closed.

No game install and no extracted tree are needed except where a test says so
(those skip cleanly). Nothing here runs an extractor or a browser.
"""

# watches: tools/bf1942-models/extract_*.py
# (the folders it scans; scripts/select_model_tests.py)

from __future__ import annotations

import glob
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import mod_pipeline as M  # noqa: E402

REPO = ROOT.parents[1]
FH_TREE = ROOT / "viewer" / "maps" / "mods" / "fh" / "maps.json"


def _fh_tree_extracted() -> bool:
    """Whether this machine holds the FH tree itself, not just its manifests.

    A checkout can carry `maps.json` and `models.json` with only a few of the
    files they list (a machine that never ran the FH extraction keeps the
    published manifests, the loading screens and a handful of glbs); the
    checks below read the levels and count the models, so they need it whole."""
    if not FH_TREE.is_file():
        return False
    models = ROOT / "viewer" / "models" / "mods" / "fh"
    try:
        rows = json.loads((models / "models.json").read_text())
    except (OSError, ValueError):
        return False
    levels = json.loads(FH_TREE.read_text())
    on_disk = sum(1 for _ in models.glob("*.glb"))
    return (on_disk >= len(rows)
            and all((FH_TREE.parent / Path(r["glb"]).parent.name / "scene.json").is_file()
                    for r in levels if r.get("glb")))


FH_EXTRACTED = _fh_tree_extracted()
GAME = Path.home() / ".wine/drive_c/EA Games/Battlefield 1942"


def names():
    return [s.name for s in M.STEPS]


class RecipeShape(unittest.TestCase):
    def test_names_are_unique_and_after_refers_to_earlier_steps(self):
        n = names()
        self.assertEqual(len(n), len(set(n)))
        for i, s in enumerate(M.STEPS):
            for a in s.after:
                self.assertIn(a, n[:i], f"{s.name} must come after {a}")

    def test_every_tree_gets_its_soldiers_faces(self):
        # `soldier-face.js` fetches `poses/faces/faces.json` on every level;
        # dc_final, the first tree built after it landed, had none and 404'd
        # on all 48 levels (2026-11-27).
        step = next(s for s in M.STEPS if s.name == "poses_faces")
        self.assertIn("--faces", step.cmds[0])
        self.assertIn(("{models}/poses/faces/faces.json", 1), step.outputs)
        self.assertIn("poses_faces", M.GLB_WRITERS)

    def test_ordering_constraints_the_owner_found_by_hand(self):
        pos = {n: i for i, n in enumerate(names())}
        # build_mods_manifest.py after the work it counts, thumbs after the
        # manifest, and the manifest again after thumbs (and last)
        for dep in ("models", "levels", "kits", "viewmodels"):
            self.assertLess(pos[dep], pos["manifest"])
        self.assertLess(pos["manifest"], pos["thumbs"])
        self.assertLess(pos["thumbs"], pos["manifest_final"])
        # manifest_final is the last extract step; only the quick behaviour
        # check of the new levels (a verify-kind step) follows it
        extract = [s.name for s in M.STEPS if s.kind == "extract"]
        self.assertEqual("manifest_final", extract[-1])
        self.assertEqual(pos["v_behaviour_new"], len(pos) - 1)
        # extract_kits and extract_viewmodel read maps.json, so levels first
        self.assertLess(pos["levels"], pos["kits"])
        self.assertLess(pos["levels"], pos["viewmodels"])
        self.assertLess(pos["kits"], pos["viewmodels"])
        self.assertIn("{maps}/maps.json", M.step_by_name("kits").needs)
        self.assertIn("{maps}/maps.json", M.step_by_name("viewmodels").needs)
        # flag cloth after the bakes, optimise after flag cloth
        self.assertLess(pos["levels"], pos["flag_cloth"])
        self.assertLess(pos["flag_cloth"], pos["optimise"])

    def test_every_extractor_is_a_step_or_explained(self):
        used = {t for s in M.STEPS for c in s.cmds for t in c if t.endswith((".py", ".mjs"))}
        for p in glob.glob(str(ROOT / "extract_*.py")):
            n = os.path.basename(p)
            self.assertTrue(n in used or n in M.NOT_A_STEP,
                            f"{n} is neither a recipe step nor in NOT_A_STEP")
        for n in M.NOT_A_STEP:
            self.assertTrue((ROOT / n).is_file(), n)

    def test_every_script_a_step_names_exists(self):
        for s in M.STEPS:
            for c in s.cmds:
                for t in c:
                    if t.endswith((".py", ".mjs")):
                        self.assertTrue((ROOT / t).is_file(), f"{s.name}: {t}")

    def test_no_step_runs_a_subset_extract_into_the_tree(self):
        # models.json is rewritten by any extract_models run; the only step that
        # may run it is the full `models` step, and extract_models.py itself is
        # reached only through reextract_models_subset's scratch directory
        for s in M.STEPS:
            for c in s.cmds:
                self.assertNotIn("extract_models.py", c)

    def test_expansion_leaves_no_unresolved_tokens(self):
        for cfg in M.MODS.values():
            ctx = M.Context(cfg=cfg, levels=["a"], level_names=["A"])
            for s in M.STEPS:
                if s.when and not getattr(cfg, s.when):
                    continue
                for argv in M.build_argv(s, ctx):
                    for tok in argv:
                        self.assertNotIn("{", tok, f"{cfg.id}/{s.name}: {tok}")

    def test_per_mod_flags(self):
        fhsw = M.Context(cfg=M.MODS["fhsw"], levels=["x"])
        kits = M.build_argv(M.step_by_name("kits"), fhsw)[0]
        # The map page drops a dead man's kit as its pickup mesh, in every tree.
        for cfg in M.MODS.values():
            argv = M.build_argv(M.step_by_name("kits"), M.Context(cfg=cfg, levels=["x"]))[0]
            self.assertNotIn("--no-pickups", argv, cfg.id)
        self.assertIn("--maps", kits)
        self.assertNotIn("--level-all", M.build_argv(M.step_by_name("models"), fhsw)[0])
        dc = M.Context(cfg=M.MODS["desertcombat"], levels=["x"])
        self.assertTrue(M.MODS["desertcombat"].pose_matrix)
        sel = [s.name for s in M.select_steps(None, None, M.MODS["desertcombat"])]
        self.assertIn("poses_matrix", sel)
        self.assertNotIn("poses_matrix", [s.name for s in M.select_steps(None, None, M.MODS["fh"])])
        del dc

    def test_a_subset_extract_moves_its_templates_files_and_nothing_tree_wide(self):
        import tempfile
        d = Path(tempfile.mkdtemp())
        scratch, tree = d / "scratch", d / "tree"
        scratch.mkdir(); tree.mkdir()
        for name, body in (("Essen_Silos.glb", b"glb"), ("Essen_Silos.report.json", b"{}"),
                           ("damage.json", b"subset table"), ("models.json", b"[]")):
            (scratch / name).write_bytes(body)
        (tree / "damage.json").write_bytes(b"the tree's table")
        self.assertEqual(M.copy_changed(scratch, tree), ["Essen_Silos.glb", "Essen_Silos.report.json"])
        self.assertEqual((tree / "damage.json").read_bytes(), b"the tree's table")
        self.assertFalse((tree / "models.json").exists())

    def test_every_mod_exports_its_levels_own_placed_objects(self):
        # Leyte of Kamikaze's hangars and fortress gun: declared by the level
        # alone, placed by its spawners, drawn by nothing in a replay until the
        # step ran for every mod (2026-12-08). Scoped to the run's levels; the
        # re-declared vehicles only where the mod has them.
        step = M.step_by_name("level_variants")
        self.assertFalse(step.when)
        for cfg in M.MODS.values():
            self.assertIn("level_variants", [s.name for s in M.select_steps(None, None, cfg)], cfg.id)
        fhsw = M.build_argv(step, M.Context(cfg=M.MODS["fhsw"], levels=["leyte_of_kamikaze"],
                                            level_names=["Leyte_of_Kamikaze"]))[0]
        self.assertEqual(fhsw[fhsw.index("--levels") + 1], "Leyte_of_Kamikaze")
        self.assertNotIn("--all-levels", fhsw)
        self.assertNotIn("--redeclared", fhsw)
        xpack2 = M.build_argv(step, M.Context(cfg=M.MODS["xpack2"], levels=["raid_on_agheila"]))[0]
        self.assertIn("--redeclared", xpack2)

    def test_a_plain_run_bakes_only_levels_with_no_scene_and_force_rebakes(self):
        ctx = M.Context(cfg=M.MODS["fh"], levels=["a"], level_names=["A"])
        argv = M.build_argv(M.step_by_name("levels"), ctx)[0]
        self.assertIn("--skip-existing", argv)
        ctx.force = True
        self.assertNotIn("--skip-existing", M.build_argv(M.step_by_name("levels"), ctx)[0])
        args = M.build_parser().parse_args(["run", "--mod", "fh", "--no-gates"])
        self.assertTrue(args.no_gates)

    def test_refresh_rebakes_the_level_and_updates_the_whole_mod_tables_incrementally(self):
        ctx = M.Context(cfg=M.MODS["fh"], levels=["a"], level_names=["A"])
        steps = {n: M.step_by_name(n) for n in ("levels", "kits", "loadouts", "poses_kit", "viewmodels", "optimise")}
        with tempfile.TemporaryDirectory() as t:
            state = M.State(Path(t) / "state.json")
            for name, st in steps.items():
                state.set(name, status="done", hash=M.command_hash(M.build_argv(st, ctx, game_dir=False)), inputs="fp")
            with mock.patch.object(M, "input_fingerprint", return_value="fp"), \
                    mock.patch.object(M, "check_needs", return_value=[]), \
                    mock.patch.object(M, "check_outputs", return_value=[{"ok": True}]):
                plain = {n: M._start(st, ctx, state, force=False, dry_run=False)[1] for n, st in steps.items()}
                ctx.refresh = ["a"]
                rows = {n: M._start(st, ctx, state, force=False, dry_run=False) for n, st in steps.items()}
        self.assertEqual(set(plain.values()), {"skip"})  # an edited level leaves every input set the same
        self.assertEqual(rows["levels"][1], "run")
        self.assertEqual(rows["kits"][1], "run")
        self.assertFalse(rows["kits"][0].get("delta"))
        for n in ("loadouts", "poses_kit", "viewmodels"):
            self.assertEqual(rows[n][1], "run", n)
            self.assertTrue(rows[n][0].get("delta"), n)
        self.assertEqual(rows["optimise"][1], "skip")
        self.assertEqual(M.step_by_name("loadouts").refresh_arg, "--refresh")

    def test_the_worker_count_is_not_a_steps_identity(self):
        """A run at `-j 8` after one at `-j 18` re-ran FHSW's 70-minute
        models pass and every other done step: the hash held the `-j` value.
        A record from before, which does, still names the same recipe."""
        models = M.step_by_name("models")
        ctx = M.Context(cfg=M.MODS["fhsw"], levels=["a"], level_names=["A"])
        ctx.jobs = 18
        legacy = M.command_hash(M.build_argv(models, ctx, game_dir=False))
        new = M.recipe_hash(models, ctx)
        ctx.jobs = 8
        self.assertEqual(M.recipe_hash(models, ctx), new)
        self.assertIn("8", M.build_argv(models, ctx)[0])
        self.assertTrue(M.same_recipe(legacy, models, ctx, new))
        self.assertTrue(M.same_recipe(new, models, ctx, new))
        self.assertFalse(M.same_recipe(M.recipe_hash(M.step_by_name("kits"), ctx), models, ctx, new))
        with tempfile.TemporaryDirectory() as t:
            state = M.State(Path(t) / "state.json")
            state.set("models", status="done", hash=legacy, inputs="fp")
            with mock.patch.object(M, "input_fingerprint", return_value="fp"), \
                    mock.patch.object(M, "check_needs", return_value=[]), \
                    mock.patch.object(M, "check_outputs", return_value=[{"ok": True}]):
                self.assertEqual(M._start(models, ctx, state, force=False, dry_run=False)[1], "skip")

    def test_no_verify_stops_after_the_steps(self):
        args = M.build_parser().parse_args(["run", "--mod", "fh", "--levels", "a", "--only-steps", "levels",
                                            "--no-verify"])
        self.assertTrue(args.no_verify)
        ok = [{"status": "skipped-done", "step": "levels", "argv": [], "needs_missing": [], "outputs": []}]
        with tempfile.TemporaryDirectory() as t, \
                mock.patch.object(M, "OUT_ROOT", Path(t)), \
                mock.patch.object(M, "_work_dir", return_value=Path(t)), \
                mock.patch.object(M, "make_context", return_value=M.Context(cfg=M.MODS["fh"], levels=["a"],
                                                                            level_names=["A"])), \
                mock.patch.object(M, "run_steps", return_value=ok), \
                mock.patch.object(M, "_gate_phase") as gates, \
                redirect_stdout(io.StringIO()):
            self.assertEqual(M.cmd_run(args), 0)
        gates.assert_not_called()

    def test_levels_expand_to_names_not_directories(self):
        ctx = M.Context(cfg=M.MODS["fh"], levels=["gold_beach-1944"],
                        level_names=["Gold_Beach-1944"])
        argv = M.build_argv(M.step_by_name("levels"), ctx)[0]
        self.assertIn("Gold_Beach-1944", argv)
        self.assertNotIn("gold_beach-1944", argv)

    def test_owner_port_is_refused(self):
        with self.assertRaises(SystemExit):
            M.ViewerServer(5273)
        args = M.build_parser().parse_args(["gates", "--mod", "fh", "--port", "5273"])
        with self.assertRaises(SystemExit):
            M.make_context(args)

    def test_a_port_another_run_serves_is_refused(self):
        # 2026-10-19: a thumbs run started while gates served 5312 shot the
        # gates' server, which stopped under it an hour later.
        import socket
        with socket.socket() as other:
            other.bind(("127.0.0.1", 0))
            other.listen()
            port = other.getsockname()[1]
            with self.assertRaises(SystemExit) as cm:
                M.ViewerServer(port).__enter__()
        self.assertIn("--port", str(cm.exception))

    def test_unknown_mod_names_the_fix(self):
        with self.assertRaises(SystemExit) as cm:
            M.resolve_mod("nosuchmod")
        self.assertIn("MODS", str(cm.exception))
        self.assertEqual("fh", M.resolve_mod("FH").id)

    def test_readme_step_table_is_current(self):
        readme = REPO / "features" / "mod-extraction-pipeline" / "README.md"
        text = readme.read_text()
        self.assertIn(M.PROSE_BEGIN, text)
        self.assertIn(M.steps_markdown().strip(), text,
                      "run `python3 mod_pipeline.py prose --write-readme`")


class Resume(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = Path(self.tmp.name)
        self.paths = {k: t / k for k in ("models", "maps", "shared", "models_root", "maps_root")}
        for p in self.paths.values():
            p.mkdir()
        self.ctx = M.Context(cfg=M.MODS["fh"], levels=["l1"], paths=self.paths)
        self.state = M.State(t / "state.json")
        self.out = self.paths["models"] / "out.txt"

    def tearDown(self):
        self.tmp.cleanup()

    def step(self, code, minimum=1):
        return M.Step("t", "test", cmds=(("python3", "-c", code),),
                      outputs=((str(self.out), minimum),))

    def run_one(self, step, **kw):
        kw.setdefault("dry_run", False)
        kw.setdefault("force", False)
        with mock.patch.object(M, "OUT_ROOT", Path(self.tmp.name)):
            return M.run_steps([step], self.ctx, self.state,
                               log_dir=Path(self.tmp.name) / "logs", **kw)[0]

    def test_done_is_skipped_then_redone_when_the_output_goes(self):
        step = self.step(f"open({str(self.out)!r},'w').write('x')")
        self.assertEqual("done", self.run_one(step)["status"])
        self.assertEqual("skipped-done", self.run_one(step)["status"])
        self.out.unlink()
        self.assertEqual("done", self.run_one(step)["status"])
        self.assertEqual("done", self.run_one(step, force=True)["status"])

    def test_exit_zero_with_no_output_is_a_failure(self):
        row = self.run_one(self.step("pass"))
        self.assertEqual("failed-outputs", row["status"])
        self.assertEqual("failed", self.state.get("t")["status"])

    def test_a_tolerated_exit_needs_the_marker_and_is_done_with_findings(self):
        code = f"import sys; open({str(self.out)!r},'w').write('x'); print('skins.json: 3', file=sys.stderr); raise SystemExit(1)"
        step = M.Step("t", "test", cmds=(("python3", "-c", code),),
                      outputs=((str(self.out), 1),), tolerate_rc=(1,), done_marker="skins.json:")
        row = self.run_one(step)
        self.assertEqual("done-with-findings", row["status"])
        self.assertEqual("done", self.state.get("t")["status"])
        crash = f"open({str(self.out)!r},'w').write('x'); raise SystemExit(1)"
        step = M.Step("t2", "test", cmds=(("python3", "-c", crash),),
                      outputs=((str(self.out), 1),), tolerate_rc=(1,), done_marker="skins.json:")
        self.assertEqual("failed", self.run_one(step)["status"])

    def gap_step(self, reason):
        code = (f"import sys; open({str(self.out)!r},'w').write('x'); "
                f"print('  level weapon unposed: GermanSoldier + Stg44 (through l1): {reason}', file=sys.stderr); "
                "raise SystemExit(2)")
        return M.Step("t", "test", cmds=(("python3", "-c", code),), outputs=((str(self.out), 1),),
                      gap_rc=(2,), gap_marker="level weapon unposed:", gap_pattern=r"no \S+ state with a 3P clip")

    def test_a_gap_in_the_mods_own_data_counts_as_done_and_is_not_rerun(self):
        step = self.gap_step("no Ub_StandAimStg44 state with a 3P clip")
        row = self.run_one(step)
        self.assertEqual("done-with-findings", row["status"])
        self.assertEqual(1, len(row["gaps"]))
        self.assertEqual("done", self.state.get("t")["status"])
        self.assertEqual(1, len(self.state.get("t")["gaps"]))
        self.assertEqual("skipped-done", self.run_one(step)["status"])

    def test_any_other_reason_for_the_same_exit_stays_a_failure(self):
        row = self.run_one(self.gap_step("the pose export crashed"))
        self.assertEqual("failed", row["status"])
        self.assertEqual("failed", self.state.get("t")["status"])

    def test_gaps_of_an_earlier_run_in_the_appended_log_are_not_this_runs(self):
        log = "=== 2026-11-24T08:00:00 x\n  level weapon unposed: A + B (through l1): no clip state with a 3P clip\n" \
              "=== rc=2 2026-11-24T08:01:00\n=== 2026-11-24T09:00:00 x\nall fine\n=== rc=2 2026-11-24T09:01:00\n"
        step = self.gap_step("")
        self.assertIsNone(M.known_gaps(step, 2, log))
        self.assertEqual(1, len(M.known_gaps(step, 2, log.split("=== 2026-11-24T09")[0])))

    def test_a_step_recorded_failed_before_gaps_counted_is_judged_from_its_log(self):
        step = self.gap_step("no Ub_StandAimStg44 state with a 3P clip")
        # the record an older pipeline left: failed, rc 2, the log it wrote
        with mock.patch.object(M, "OUT_ROOT", Path(self.tmp.name)):
            first = self.run_one(step)
        self.assertEqual("done-with-findings", first["status"])
        self.state.set("t", status="failed", gaps=None)
        del self.state.data["steps"]["t"]["gaps"]
        with mock.patch.object(M, "HERE", Path(self.tmp.name)):
            self.state.set("t", log=str(Path(self.tmp.name) / "logs" / "t.log"))
            row = self.run_one(step)
        self.assertEqual("skipped-done", row["status"])
        self.assertEqual("done", self.state.get("t")["status"])

    def test_nonzero_exit_fails_and_stops(self):
        row = self.run_one(self.step("raise SystemExit(3)"))
        self.assertEqual("failed", row["status"])
        self.assertEqual(3, row["rc"])

    def test_dry_run_runs_nothing(self):
        step = self.step(f"open({str(self.out)!r},'w').write('x')")
        row = self.run_one(step, dry_run=True)
        self.assertEqual("would-run", row["status"])
        self.assertFalse(self.out.exists())

    def test_missing_input_blocks(self):
        step = M.Step("t", "test", cmds=(("python3", "-c", "pass"),),
                      needs=(str(self.paths["maps"] / "maps.json"),))
        self.assertEqual("failed-needs", self.run_one(step)["status"])

    def test_a_changed_command_reruns(self):
        a = self.step(f"open({str(self.out)!r},'w').write('1')")
        b = self.step(f"open({str(self.out)!r},'w').write('2')")
        self.run_one(a)
        self.assertEqual("done", self.run_one(b)["status"])
        self.assertEqual("2", self.out.read_text())


class Adopt(unittest.TestCase):
    """`adopt`: a tree brought from the volume (hydrate_tree.py) is recorded, not rebuilt."""

    setUp = Resume.setUp
    tearDown = Resume.tearDown
    step = Resume.step
    run_one = Resume.run_one

    def adopt(self, steps):
        import argparse
        args = argparse.Namespace(mod="fh", levels=None, pick=None, all_own_levels=False,
                                  only_steps=None, dry_run=False,
                                  state_file=str(self.state.path), jobs=4, port=M.DEFAULT_PORT,
                                  min_free_gb=1.0, game_dir=None)
        with mock.patch.object(M, "make_context", return_value=self.ctx), \
                mock.patch.object(M, "select_steps", return_value=steps), \
                redirect_stdout(io.StringIO()) as out:
            M.cmd_adopt(args)
        self.state = M.State(self.state.path)
        return out.getvalue()

    def test_a_present_step_is_recorded_and_then_skipped_without_running(self):
        self.out.write_text("from the volume")
        # The command would fail if it ran: adoption must make it up to date.
        step = self.step("raise SystemExit(3)")
        self.state.set("t", status="running", hash="from-a-killed-run")
        self.assertIn("adopted 1 step(s): t", self.adopt([step]))
        self.assertEqual("done", self.state.get("t")["status"])
        self.assertIn("was running", self.state.get("t")["adopted"])
        self.assertEqual("skipped-done", self.run_one(step)["status"])
        self.assertEqual("from the volume", self.out.read_text())

    def test_a_step_with_an_output_short_is_named_and_left_alone(self):
        step = self.step("raise SystemExit(3)")
        said = self.adopt([step])
        self.assertIn("not adopted, t:", said)
        self.assertEqual({}, self.state.get("t"))

    def test_verification_steps_are_never_recorded(self):
        self.out.write_text("x")
        v = M.Step("v_t", "verify", kind="verify", action="check_all_outputs",
                   outputs=((str(self.out), 1),))
        self.assertIn("adopted 0 step(s)", self.adopt([v]))
        self.assertEqual({}, self.state.get("v_t"))


class DiskGuard(unittest.TestCase):
    def test_a_step_is_killed_below_the_floor(self):
        with tempfile.TemporaryDirectory() as d:
            started = time.time()
            with mock.patch.object(M, "free_gb", return_value=1.0), \
                    mock.patch.object(M, "GUARD_POLL_S", 0.2), \
                    mock.patch.object(M.time, "sleep", lambda s: None):
                with self.assertRaises(M.DiskGuardTripped):
                    M.run_argv(["sleep", "60"], log=Path(d) / "l.log", guard=True,
                               min_free_gb=15, chromium=False)
            self.assertLess(time.time() - started, 20)
            self.assertIn("GUARD", (Path(d) / "l.log").read_text())

    def test_no_guard_no_kill(self):
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(M, "free_gb", return_value=1.0), \
                mock.patch.object(M, "GUARD_POLL_S", 0.2):
            rc = M.run_argv(["sleep", "0.5"], log=Path(d) / "l.log", guard=False,
                            min_free_gb=15, chromium=False)
            self.assertEqual(0, rc)

    def test_chromium_steps_take_the_lock_before_starting(self):
        events = []

        class Lock:
            def __enter__(self):
                events.append("lock")

            def __exit__(self, *a):
                events.append("unlock")
                return False

        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(M, "chromium_lock", Lock), \
                mock.patch.object(M.subprocess, "Popen") as popen:
            popen.side_effect = lambda *a, **k: (events.append("start"), mock.Mock(
                wait=lambda timeout=None: 0, pid=1))[1]
            M.run_argv(["node", "x.mjs"], log=Path(d) / "l.log", guard=False,
                       min_free_gb=0, chromium=True)
        self.assertEqual(["lock", "start", "unlock"], events)

    @unittest.skipUnless(shutil.which("flock"), "needs the flock CLI (util-linux; not on macOS)")
    def test_the_lock_is_the_flock_cli_lock(self):
        # the real path is the owner's convention; the behaviour is tested on a temp file
        self.assertEqual("/tmp/claude-1000/chromium.lock", M.CHROMIUM_LOCK)
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(M, "CHROMIUM_LOCK", str(Path(d) / "c.lock")):
            with M.chromium_lock():
                r = subprocess.run(["flock", "-n", M.CHROMIUM_LOCK, "true"])
                self.assertNotEqual(0, r.returncode)
            r = subprocess.run(["flock", "-n", M.CHROMIUM_LOCK, "true"])
            self.assertEqual(0, r.returncode)


class Thumbs(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        (self.dir / "thumbs").mkdir()
        (self.dir / "thumbs" / "a.png").write_bytes(b"x")
        self.write([{"name": "A", "glb": "A.glb", "thumb": "thumbs/a.png"},
                    {"name": "B", "glb": "B.glb"}])

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, rows):
        (self.dir / "models.json").write_text(json.dumps(rows))

    def read(self):
        return json.loads((self.dir / "models.json").read_text())

    def test_a_rewrite_that_drops_the_keys_has_them_put_back(self):
        with M.ThumbGuard(self.dir):
            self.write([{"name": "A", "glb": "A.glb"}, {"name": "B", "glb": "B.glb"}])
        self.assertEqual("thumbs/a.png", self.read()[0]["thumb"])

    def test_a_key_whose_file_is_gone_is_not_resurrected(self):
        with M.ThumbGuard(self.dir):
            (self.dir / "thumbs" / "a.png").unlink()
            self.write([{"name": "A", "glb": "A.glb"}])
        self.assertNotIn("thumb", self.read()[0])

    def test_subset_copy_moves_only_changed_files_and_keeps_models_json(self):
        scratch = self.dir / "scratch"
        scratch.mkdir()
        (self.dir / "A.glb").write_bytes(b"old")
        (self.dir / "B.glb").write_bytes(b"same")
        (scratch / "A.glb").write_bytes(b"new")
        (scratch / "B.glb").write_bytes(b"same")
        (scratch / "models.json").write_text(json.dumps([{"name": "A", "glb": "A.glb", "triangles": 9}]))
        before = (self.dir / "models.json").read_text()
        written = M.copy_changed(scratch, self.dir)
        self.assertEqual(["A.glb"], written)
        self.assertEqual(before, (self.dir / "models.json").read_text())
        n = M.merge_manifest(self.dir / "models.json", scratch / "models.json")
        self.assertEqual(1, n)
        rows = {r["name"]: r for r in self.read()}
        self.assertEqual(9, rows["A"]["triangles"])
        self.assertEqual("thumbs/a.png", rows["A"]["thumb"])      # thumb key kept
        self.assertIn("B", rows)                                  # untouched row kept

    def test_subset_plan_never_targets_the_tree(self):
        ctx = M.Context(cfg=M.MODS["fh"], levels=[])
        with mock.patch.object(M, "OUT_ROOT", self.dir):
            plan = M.reextract_models_subset(ctx, ["GMC"], dry_run=True)
        out = plan["argv"][plan["argv"].index("--out") + 1]
        self.assertNotEqual(str(ctx.paths["models"]), out)
        self.assertTrue(out.startswith(str(self.dir)))


def F(gate, sev, cause="c", level="", accepted=False, rf=None, item="x"):
    return M.Finding(gate=gate, check=gate, level=level, item=item, severity=sev,
                     cause_key=cause, evidence="e" if accepted else "", accepted=accepted,
                     retail_faithful=rf)


def ran(name, findings=(), levels=None):
    return M.GateResult(name, "ran", findings=list(findings), levels_covered=levels)


class Tiers(unittest.TestCase):
    def gates(self, **over):
        g = {n: ran(n) for n in M.REQUIRED_GATES}
        g.update(over)
        return g

    def tier(self, findings=(), modwide=(), **over):
        gates = self.gates(**over)
        return M.level_tier("l", list(findings), gates, list(modwide))

    def test_clean_is_ready(self):
        self.assertEqual("ready", self.tier()[0])

    def test_a_gate_that_is_not_installed_is_unverified_never_ready(self):
        t, why = self.tier(behaviour=M.GateResult("behaviour", "not-installed", "absent"))
        self.assertEqual("unverified", t)
        self.assertTrue(any("behaviour" in w for w in why))

    def test_a_gate_that_failed_to_run_or_was_a_sample_is_unverified(self):
        for status in ("failed-to-run", "partial", "skipped"):
            self.assertEqual("unverified",
                             self.tier(render=M.GateResult("render", status))[0], status)

    def test_a_gate_that_skipped_this_level_is_unverified(self):
        self.assertEqual("unverified", self.tier(rules=ran("rules", levels=["other"]))[0])
        self.assertEqual("ready", self.tier(rules=ran("rules", levels=["L"]))[0])

    def test_blocked_names_the_uncovered_gate_too_and_is_never_ready(self):
        t, why = self.tier([F("static", "blocker")],
                           render=M.GateResult("render", "not-installed"))
        self.assertEqual("blocked", t)
        self.assertTrue(any("gate render" in w for w in why))

    def test_open_blocker_and_major_block(self):
        self.assertEqual("blocked", self.tier([F("static", "blocker")])[0])
        self.assertEqual("blocked", self.tier([F("behaviour", "major")])[0])

    def test_accepted_with_evidence_does_not_block(self):
        self.assertEqual("ready", self.tier([F("static", "major", accepted=True, rf=True)])[0])

    def test_minor_is_ready_with_notes(self):
        self.assertEqual("ready-with-notes", self.tier([F("static", "minor")])[0])

    def test_modwide_open_findings_cap_a_level_at_notes(self):
        t, why = self.tier(modwide=[F("static", "major", cause="glb-missing")])
        self.assertEqual("ready-with-notes", t)
        self.assertIn("glb-missing", why[0])

    def test_retail_faithful_without_evidence_stays_open(self):
        rows = [{"check": "drive", "level": "l", "template_or_kit": "T", "severity": "major",
                 "cause_key": "k", "evidence": "", "retail_faithful": True}]
        f = M.normalise_external(rows, "behaviour")[0]
        self.assertFalse(f.accepted)
        self.assertTrue(f.open_bad)
        rows[0]["evidence"] = "ledger PHY-17: the engine does the same"
        g = M.normalise_external(rows, "behaviour")[0]
        self.assertTrue(g.accepted)
        self.assertFalse(g.open_bad)


class Normalise(unittest.TestCase):
    def test_static_legacy_and_common_schema(self):
        acc = {"engine-without-script": "retail is silent too"}
        legacy = {"audit": "sound", "cause": "engine-without-script", "subject": "Ark",
                  "detail": "d", "level": "", "pos": None}
        f = M.normalise_static([legacy], acc)[0]
        self.assertTrue(f.accepted)
        self.assertEqual("retail is silent too", f.accepted_reason)
        new = {"audit": "textures", "cause": "texture-opaque-white", "subject": "x.png",
               "detail": "", "level": None, "severity": "major", "cause_key": "texture-opaque-white",
               "owning_script": "extract_all.py", "evidence": "", "accepted": False}
        g = M.normalise_static([new], acc)[0]
        self.assertEqual("blocker", g.severity)       # a white texture is a visible defect
        self.assertEqual("extract_all.py", g.owning_script)
        self.assertEqual("", g.level)

    def test_load_rows_reads_list_and_wrapper(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "a.json"
            p.write_text(json.dumps([{"cause_key": "k"}]))
            self.assertEqual(([{"cause_key": "k"}], None), M._load_rows(p))
            p.write_text(json.dumps({"findings": [{"cause_key": "k"}],
                                     "levels": [{"level": "A"}, {"level": "B"}]}))
            rows, lv = M._load_rows(p)
            self.assertEqual(1, len(rows))
            self.assertEqual(["A", "B"], lv)

    def test_render_output_is_parsed_per_level(self):
        text = ("rendered 21 frames (3 models, 6 levels); flagged 2\n"
                "  level:iwo_jima:cp1: 90 colours, white 31.0%, magenta 0.00%, black 0.0% of frame\n"
                "  Tiger: 1200 px, white 80%, magenta 0%, black 0%\n")
        head, fs = M.parse_render_output(text)
        self.assertEqual(6, head["levels"])
        self.assertEqual(["iwo_jima", ""], [f.level for f in fs])
        self.assertTrue(all(f.open_bad for f in fs))
        self.assertIsNone(M.parse_render_output("Traceback ...")[0])

    def test_the_render_audits_placeholder_line_is_not_a_finding(self):
        text = ("rendered 2 frames (3 models, 0 levels); flagged 0\n"
                "skipped 1 placeholder models (one triangle under 0.25 m): AxiskillerCage5mHard\n")
        head, fs = M.parse_render_output(text)
        self.assertEqual(0, head["flagged"])
        self.assertEqual([], fs)


class Reuse(unittest.TestCase):
    def test_reuse_merges_saved_gate_output_without_running_anything(self):
        with tempfile.TemporaryDirectory() as d:
            work = Path(d)
            (work / "static.json").write_text(json.dumps([
                {"audit": "textures", "cause": "texture-opaque-white", "subject": "a.png",
                 "detail": "", "level": ""}]))
            (work / "behaviour.json").write_text(json.dumps({
                "findings": [], "levels": [{"level": "Gold_Beach-1944"}]}))
            (work / "render.txt").write_text("rendered 3 frames (0 models, 1 levels); flagged 0\n")
            ctx = M.Context(cfg=M.MODS["fh"], levels=["gold_beach-1944"],
                            level_names=["Gold_Beach-1944"], reuse=True)
            with mock.patch.object(M, "_run_capture", side_effect=AssertionError("ran")):
                st = M.gate_static(ctx, work)
                be = M.gate_behaviour(ctx, work, "http://x")
                rn = M.gate_render(ctx, work, "http://x")
            self.assertEqual("ran", st.status)
            self.assertEqual("blocker", st.findings[0].severity)
            self.assertEqual(["gold_beach-1944"], be.levels_covered)
            self.assertEqual("ran", rn.status)

    def test_render_that_covered_fewer_levels_than_baked_is_not_a_pass(self):
        with tempfile.TemporaryDirectory() as d:
            work = Path(d)
            (work / "render.txt").write_text("rendered 3 frames (0 models, 1 levels); flagged 0\n")
            ctx = M.Context(cfg=M.MODS["fh"], levels=["a", "b"], level_names=["A", "B"], reuse=True)
            self.assertEqual("failed-to-run", M.gate_render(ctx, work, "http://x").status)


class RuleChecks(unittest.TestCase):
    RAW = {"beach": {"team": 2, "radius": 5.0, "areaValue": 0.0, "spawnGroupId": 1,
                     "secondSpawnGroupId": None, "objectSpawnerId": 1,
                     "unableToChangeTeam": True, "timeToGetControl": 9999.0,
                     "timeToLoseControl": 9999.0, "disableIfEnemyInsideRadius": False,
                     "disableWhenLosingControl": False, "loseControlWhenEnemyClose": False,
                     "loseControlWhenNotClose": False, "minNrToTakeControl": None,
                     "onlyTakeableByTeam": None}}

    def test_equal_scene_has_no_disagreement(self):
        self.assertEqual([], M.compare_control_points([{"name": "beach", **self.RAW["beach"]}],
                                                      self.RAW))

    def test_a_changed_capture_field_is_named(self):
        cp = {"name": "beach", **self.RAW["beach"], "onlyTakeableByTeam": 2}
        out = M.compare_control_points([cp], self.RAW)
        self.assertEqual(1, len(out))
        self.assertEqual("capture-rule-field-differs", out[0][1])
        self.assertIn("onlyTakeableByTeam", out[0][2])

    def test_a_point_on_one_side_only(self):
        causes = {c for _i, c, _e in M.compare_control_points(
            [{"name": "ghost", **self.RAW["beach"]}], self.RAW)}
        self.assertEqual({"cp-not-in-script", "cp-not-in-scene"}, causes)

    def test_null_and_zero_booleans_agree(self):
        self.assertTrue(M._same(None, 0))
        self.assertTrue(M._same(True, 1))
        self.assertFalse(M._same(2, None))

    @unittest.skipUnless(FH_EXTRACTED and (GAME / "Mods" / "FH").is_dir(),
                         "needs the FH tree and the game install")
    def test_a_tampered_scene_is_caught_against_the_real_archive(self):
        paths = M.tree_paths("fh")
        with tempfile.TemporaryDirectory() as d:
            t = Path(d)
            lvl = "gold_beach-1944"
            (t / lvl).mkdir()
            scene = json.loads((paths["maps"] / lvl / "scene.json").read_text())
            for mode in scene["modes"].values():
                for cp in mode["controlPoints"]:
                    if cp["name"] == "front":
                        cp["onlyTakeableByTeam"] = None
            (t / lvl / "scene.json").write_text(json.dumps(scene))
            (t / "maps.json").write_text("[]")
            ctx = M.Context(cfg=M.MODS["fh"], levels=[lvl], level_names=["Gold_Beach-1944"],
                            paths={**paths, "maps": t})
            res = M.gate_rules(ctx, t)
            self.assertEqual("ran", res.status)
            bad = [f for f in res.findings if f.cause_key == "capture-rule-field-differs"]
            self.assertTrue(bad, "tampering with `front` was not noticed")
            self.assertIn("onlyTakeableByTeam", bad[0].evidence)


class Scorecard(unittest.TestCase):
    def test_scorecard_fails_closed_and_renders(self):
        with tempfile.TemporaryDirectory() as d:
            t = Path(d)
            (t / "l1").mkdir()
            (t / "l1" / "scene.json").write_text(json.dumps(
                {"objectSpawns": [{"vehicle": "Tiger", "spawner": "s"}]}))
            paths = {**M.tree_paths("fh"), "maps": t}
            ctx = M.Context(cfg=M.MODS["fh"], levels=["l1"], paths=paths)
            gates = {n: ran(n) for n in M.REQUIRED_GATES}
            gates["static"] = ran("static", [
                F("static", "major", cause="glb-missing", item="Tiger.glb"),
                F("static", "accepted", cause="uv-constant", accepted=True, rf=True)])
            gates["behaviour"] = M.GateResult("behaviour", "not-installed", "absent")
            sc = M.build_scorecard(ctx, gates, {})
            self.assertEqual("blocked", sc["levels"]["l1"]["tier"])
            self.assertEqual("blocked", sc["tier"])
            # the template attribution reached the level: Tiger.glb is placed there
            self.assertEqual(1, sc["levels"]["l1"]["counts"]["major"])
            md = M.scorecard_markdown(sc)
            self.assertIn("not-installed", md)
            self.assertIn("uv-constant", md)
            clean = {n: ran(n) for n in M.REQUIRED_GATES}
            clean["behaviour"] = M.GateResult("behaviour", "not-installed", "absent")
            sc2 = M.build_scorecard(ctx, clean, {})
            self.assertEqual("unverified", sc2["levels"]["l1"]["tier"])
            self.assertEqual("unverified", sc2["tier"])
            clean["behaviour"] = ran("behaviour")
            self.assertEqual("ready", M.build_scorecard(ctx, clean, {})["tier"])


class ScorecardScope(unittest.TestCase):
    """2026-10-19: the tree-wide static audit's `ship-off-waterline` on Pasir
    Panjang's sampans was charged to Java, which places a sampan too, and 23 of
    Simusyu_To's 26 open findings were other levels'."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = Path(self.tmp.name)
        for lv in ("java", "pasir"):
            (t / lv).mkdir()
            (t / lv / "scene.json").write_text(json.dumps(
                {"objectSpawns": [{"vehicle": "sampan", "spawner": "s"}]}))
        self.ctx = M.Context(cfg=M.MODS["fh"], levels=["java"], level_names=["Java"],
                             paths={**M.tree_paths("fh"), "maps": t})

    def tearDown(self):
        self.tmp.cleanup()

    def test_a_finding_on_a_baked_level_outside_the_run_reaches_no_level(self):
        gates = {n: ran(n) for n in M.REQUIRED_GATES}
        gates["static"] = ran("static", [
            F("static", "major", cause="ship-off-waterline", level="pasir", item="sampan")])
        sc = M.build_scorecard(self.ctx, gates, {})
        self.assertEqual("ready", sc["levels"]["java"]["tier"])
        self.assertEqual("ready", sc["tier"])
        self.assertEqual(1, sc["other_levels_open"])
        self.assertIn("did not gate", M.scorecard_markdown(sc))

    def test_the_same_finding_on_the_gated_level_still_blocks_it(self):
        gates = {n: ran(n) for n in M.REQUIRED_GATES}
        gates["static"] = ran("static", [
            F("static", "major", cause="ship-off-waterline", level="Java", item="sampan")])
        sc = M.build_scorecard(self.ctx, gates, {})
        self.assertEqual("blocked", sc["levels"]["java"]["tier"])

    def test_a_mod_wide_finding_still_reaches_the_levels_that_place_the_item(self):
        gates = {n: ran(n) for n in M.REQUIRED_GATES}
        gates["render"] = ran("render", [F("render", "blocker", cause="render-error", item="sampan")])
        sc = M.build_scorecard(self.ctx, gates, {})
        self.assertEqual("blocked", sc["levels"]["java"]["tier"])

    def test_a_level_left_uncovered_keeps_the_mod_unverified(self):
        gates = {n: ran(n) for n in M.REQUIRED_GATES}
        gates["behaviour"] = ran("behaviour", levels=[])
        sc = M.build_scorecard(self.ctx, gates, {})
        self.assertEqual("unverified", sc["levels"]["java"]["tier"])
        self.assertEqual("unverified", sc["tier"])


class ModScope(unittest.TestCase):
    def test_a_level_nobody_exported_is_listed_but_blocks_no_tier(self):
        ctx = M.Context(cfg=M.MODS["fh"], levels=["a"], level_names=["A"],
                        paths={**M.tree_paths("fh"), "maps": Path("/nonexistent")})
        gates = {n: ran(n) for n in M.REQUIRED_GATES}
        gates["completeness"] = ran("completeness", [
            F("completeness", "major", cause="level-not-extracted", level="apennines")])
        sc = M.build_scorecard(ctx, gates, {})
        self.assertEqual("ready", sc["tier"])
        self.assertEqual(1, len(sc["mod_scope"]))


class RulesTemplates(unittest.TestCase):
    def test_created_names_skip_rem_and_read_every_create(self):
        got = M._created_names([b"ObjectTemplate.create ObjectSpawner pad1\r\n"
                                b"rem ObjectTemplate.create PlayerControlObject Gone\r\n"
                                b"  objecttemplate.activeSafe SimpleObject Crate\r\n"])
        self.assertEqual({"pad1", "crate"}, got)


class BehaviourScope(unittest.TestCase):
    """2026-10-19: `gates --levels <10>` drove `audit_behaviour.mjs --levels all`
    (114 FHSW levels) under one 7,200 s budget; it finished two levels, neither
    of them gated, and the gate read `timed out` on both mods."""

    def ctx(self):
        return M.Context(cfg=M.MODS["fh"], levels=["a", "b"], level_names=["A", "B"])

    def test_the_sweep_drives_the_runs_levels_with_a_budget_per_level(self):
        seen = {}

        def fake(argv, timeout=7200, chromium=False):
            seen["argv"], seen["timeout"] = argv, timeout
            raise subprocess.TimeoutExpired(argv, timeout)
        with tempfile.TemporaryDirectory() as d, mock.patch.object(M, "_run_capture", fake):
            res = M.gate_behaviour(self.ctx(), Path(d), "http://x")
        self.assertEqual("A,B", seen["argv"][seen["argv"].index("--levels") + 1])
        self.assertEqual(2 * M.BEHAVIOUR_LEVEL_TIMEOUT_S, seen["timeout"])
        self.assertEqual("failed-to-run", res.status)

    def test_a_sweep_out_of_time_keeps_the_levels_it_finished(self):
        def fake(argv, timeout=7200, chromium=False):
            out = Path(argv[argv.index("--json") + 1])
            out.write_text(json.dumps({"levels": [{"level": "A", "duration_s": 900}],
                                       "findings": [], "tested": []}))
            raise subprocess.TimeoutExpired(argv, timeout)
        ctx = self.ctx()
        with tempfile.TemporaryDirectory() as d, mock.patch.object(M, "_run_capture", fake):
            res = M.gate_behaviour(ctx, Path(d), "http://x")
        self.assertEqual("ran", res.status)
        self.assertEqual(["a"], res.levels_covered)
        self.assertIn("timed out", res.detail)
        gates = {n: ran(n) for n in M.REQUIRED_GATES}
        gates["behaviour"] = res
        ctx.paths = {**M.tree_paths("fh"), "maps": Path("/nonexistent")}
        sc = M.build_scorecard(ctx, gates, {})
        self.assertEqual("ready", sc["levels"]["a"]["tier"])
        self.assertEqual("unverified", sc["levels"]["b"]["tier"])


class MergeBehaviour(unittest.TestCase):
    def test_a_rerun_replaces_only_its_levels(self):
        base = {"mod": "fh", "levels": [{"level": "A"}, {"level": "B"}],
                "findings": [{"level": "A", "cause_key": "x"}, {"level": "B", "cause_key": "level.harness-failure"}],
                "tested": [{"level": "A"}, {"level": "B"}]}
        part = {"levels": [{"level": "B", "vehicles_tested": 9}], "findings": [], "tested": [{"level": "B"}]}
        out = M.merge_behaviour(base, part, ["b"])
        self.assertEqual([{"level": "A", "cause_key": "x"}], out["findings"])
        self.assertEqual(["A", "B"], [r["level"] for r in out["levels"]])
        self.assertEqual(9, out["levels"][1]["vehicles_tested"])


class HarnessFailures(unittest.TestCase):
    def test_a_level_the_harness_could_not_stage_is_unverified_not_blocked(self):
        ctx = M.Context(cfg=M.MODS["fh"], levels=["a", "b"], level_names=["A", "B"],
                        paths={**M.tree_paths("fh"), "maps": Path("/nonexistent")})
        gates = {n: ran(n) for n in M.REQUIRED_GATES}
        gates["behaviour"] = M.GateResult("behaviour", "ran", findings=[
            M.Finding("behaviour", "level.load", "A", "-", "blocker", "level.harness-failure",
                      "browser.newPage: Target page, context or browser has been closed")])
        sc = M.build_scorecard(ctx, gates, {})
        self.assertEqual("unverified", sc["levels"]["a"]["tier"])
        self.assertEqual("ready", sc["levels"]["b"]["tier"])
        self.assertEqual([], sc["blockers"])


class Verify(unittest.TestCase):
    @unittest.skipUnless(FH_EXTRACTED, "needs the extracted FH tree")
    def test_fh_verification_steps_pass(self):
        ctx = M.Context(cfg=M.MODS["fh"], levels=[], level_names=[])
        ctx.levels, ctx.level_names = M.baked_levels(ctx)
        for row in M.run_verify_steps(ctx, None, record=False):
            self.assertEqual("pass", row["status"], json.dumps(row)[:400])


if __name__ == "__main__":
    unittest.main()


class InputSets(unittest.TestCase):
    """A step that reads a manifest runs again when the manifest's SET changes
    (a level added to maps.json), not when another key of it is rewritten."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = Path(self.tmp.name)
        self.paths = {k: t / k for k in ("models", "maps", "shared", "models_root", "maps_root")}
        for p in self.paths.values():
            p.mkdir()
        self.ctx = M.Context(cfg=M.MODS["fh"], levels=["l1"], paths=self.paths)
        self.state = M.State(t / "state.json")
        self.out = self.paths["models"] / "out.txt"
        self.maps = self.paths["maps"] / "maps.json"
        self.maps.write_text(json.dumps([{"name": "L1", "report": "l1/scene.json"}]))

    def tearDown(self):
        self.tmp.cleanup()

    def step(self):
        return M.Step("t", "test", cmds=(("python3", "-c", f"open({str(self.out)!r},'w').write('x')"),),
                      inputs=(str(self.maps),), outputs=((str(self.out), 1),))

    def run_one(self, step, **kw):
        kw.setdefault("dry_run", False)
        kw.setdefault("force", False)
        with mock.patch.object(M, "OUT_ROOT", Path(self.tmp.name)):
            return M.run_steps([step], self.ctx, self.state,
                               log_dir=Path(self.tmp.name) / "logs", **kw)[0]

    def test_a_new_level_reruns_a_done_step_and_the_dry_run_says_why(self):
        self.assertEqual("done", self.run_one(self.step())["status"])
        self.assertEqual("skipped-done", self.run_one(self.step())["status"])
        self.maps.write_text(json.dumps([{"name": "L1", "report": "l1/scene.json"},
                                         {"name": "L2", "report": "l2/scene.json"}]))
        plan = self.run_one(self.step(), dry_run=True)
        self.assertTrue(plan["status"].startswith("would-run (inputs changed"), plan["status"])
        row = self.run_one(self.step())
        self.assertEqual("done", row["status"])
        self.assertIn("inputs changed", row["reason"])
        self.assertEqual("skipped-done", self.run_one(self.step())["status"])

    def test_another_key_of_the_manifest_is_not_a_change(self):
        self.run_one(self.step())
        self.maps.write_text(json.dumps([{"name": "L1", "report": "l1/scene.json",
                                          "loading": {"title": "L1"}}]))
        self.assertEqual("skipped-done", self.run_one(self.step())["status"])

    def test_the_set_of_each_manifest_kind(self):
        t = Path(self.tmp.name)
        kits = t / "kits.json"
        kits.write_text(json.dumps({"kits": [{"name": "K", "levels": ["B", "a"]}]}))
        self.assertEqual(["K:a,b"], M.manifest_set(kits))
        models = t / "models.json"
        models.write_text(json.dumps([{"name": "Tiger", "thumb": "x"}, {"name": "Bf109"}]))
        self.assertEqual(["Bf109", "Tiger"], M.manifest_set(models))
        self.assertEqual(["l1"], M.manifest_set(self.maps))
        self.assertEqual([], M.manifest_set(t / "nothing.json"))

    def test_the_steps_that_read_the_level_set_declare_it(self):
        for name in ("kits", "loadouts", "viewmodels", "loading", "hud", "flag_cloth",
                     "optimise", "manifest", "manifest_final"):
            self.assertIn("{maps}/maps.json", M.step_by_name(name).inputs, name)
        for name in ("poses_kit", "poses_shared", "poses_matrix", "viewmodels"):
            self.assertIn("{models}/kits.json", M.step_by_name(name).inputs, name)
        self.assertIn("{models}/models.json", M.step_by_name("thumbs").inputs)


class LevelCoverage(unittest.TestCase):
    """`v_levels`: a level with a scene and nothing else is named."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = Path(self.tmp.name)
        self.paths = {"models": t / "models", "maps": t / "maps", "shared": t / "maps" / "_shared",
                      "models_root": t / "models", "maps_root": t / "maps"}
        for p in self.paths.values():
            p.mkdir(parents=True, exist_ok=True)
        (self.paths["models"] / "viewmodels").mkdir()
        self.ctx = M.Context(cfg=M.MODS["fh"], levels=["a", "b"], paths=self.paths)
        for lvl in ("a", "b"):
            d = self.paths["maps"] / lvl
            d.mkdir()
            (d / "scene.glb").write_bytes(b"glTF")
            (d / "scene.glb.gz").write_bytes(b"gz")
        (self.paths["maps"] / "maps.json").write_text(json.dumps([
            {"name": "A", "report": "a/scene.json", "loading": {"title": "A"}},
            {"name": "B", "report": "b/scene.json"}]))
        (self.paths["models"] / "kits.json").write_text(json.dumps({"kits": [{"name": "K", "levels": ["A"]}]}))
        (self.paths["shared"] / "loadouts.json").write_text(json.dumps({"levels": {"a": {}}}))
        (self.paths["models"] / "viewmodels" / "skins.json").write_text(json.dumps({"levels": {"a": {}}}))

    def tearDown(self):
        self.tmp.cleanup()

    def test_the_level_added_by_a_bake_alone_is_named_in_every_row(self):
        rows = {r["what"]: r for r in M.check_level_coverage(self.ctx)}
        for what, r in rows.items():
            if "scene.glb.gz" in what:
                self.assertTrue(r["ok"], what)
            else:
                self.assertFalse(r["ok"], what)
                self.assertEqual(["b"], r["examples"], what)

    def test_a_level_considered_but_repainting_nothing_is_covered(self):
        skins = self.paths["models"] / "viewmodels" / "skins.json"
        skins.write_text(json.dumps({"levels": {"a": {}}, "considered": ["a", "B"]}))
        rows = {r["what"]: r for r in M.check_level_coverage(self.ctx)}
        paint = next(r for w, r in rows.items() if "first-person paint" in w)
        self.assertTrue(paint["ok"], paint)

    def test_a_stale_gz_is_named(self):
        gz = self.paths["maps"] / "a" / "scene.glb.gz"
        os.utime(gz, (1, 1))
        rows = {r["what"]: r for r in M.check_level_coverage(self.ctx)}
        stale = next(r for w, r in rows.items() if "scene.glb.gz" in w)
        self.assertEqual(["a"], stale["examples"])

    def test_v_levels_is_a_verify_step(self):
        self.assertIn("v_levels", [s.name for s in M.VERIFY_STEPS])
        self.assertIn("check_level_coverage", M.VERIFY_HOOKS)


class PickLevels(unittest.TestCase):
    """`--pick N`: unbaked own levels, single-player first, the rest random and repeatable."""

    OWN = [(n, Path(f"/a/{n}.rfa")) for n in ("Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot")]

    def test_single_player_first_then_random_and_baked_excluded(self):
        sp = lambda p: p.stem in ("Echo", "Charlie")  # noqa: E731
        pick = M.pick_levels(self.OWN, {"alpha"}, 4, has_sp=sp, seed=1)
        self.assertEqual(["Charlie", "Echo"], pick["chosen"][:2])
        self.assertEqual(["Charlie", "Echo"], pick["singleplayer"])
        self.assertEqual(2, len(pick["random"]))
        self.assertNotIn("Alpha", pick["chosen"])
        self.assertEqual(5, pick["candidates"])
        self.assertEqual(pick["chosen"], M.pick_levels(self.OWN, {"alpha"}, 4, has_sp=sp, seed=1)["chosen"])

    def test_random_only_ignores_single_player(self):
        pick = M.pick_levels(self.OWN, set(), 3, has_sp=lambda p: True, prefer_sp=False, seed=7)
        self.assertEqual([], pick["singleplayer"])
        self.assertEqual(3, len(pick["random"]))

    def test_parser_takes_pick(self):
        args = M.build_parser().parse_args(["run", "--mod", "fhsw", "--pick", "10", "--seed", "3", "--no-gates"])
        self.assertEqual(10, args.pick)
        args = M.build_parser().parse_args(["pick", "--mod", "fhsw"])
        self.assertEqual(10, args.pick)


class ParallelSchedule(unittest.TestCase):
    """The runner starts steps side by side while the order, the locks and the
    core budget hold. Each script records when it started and stopped, so the
    checks are about order and overlap, not about how fast the machine is."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = Path(self.tmp.name)
        self.t = t
        self.paths = {k: t / k for k in ("models", "maps", "shared", "models_root", "maps_root")}
        for p in self.paths.values():
            p.mkdir()
        self.ctx = M.Context(cfg=M.MODS["fh"], levels=["l1"], paths=self.paths, jobs=2)
        self.state = M.State(t / "state.json")
        self.patch = mock.patch.object(M, "OUT_ROOT", t)
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.tmp.cleanup()

    def timed(self, name, seconds, *, after=(), cores=False, fail=False, name_step=None):
        """A step that writes `<name>.out` and its start and stop times."""
        mark = self.t / name
        code = (
            "import sys, time\n"
            f"open({str(mark) + '.start'!r}, 'w').write(repr(time.time()))\n"
            + (f"raise SystemExit({seconds!r})\n" if fail else
               f"time.sleep({seconds!r})\n"
               f"open({str(mark) + '.stop'!r}, 'w').write(repr(time.time()))\n"
               f"open({str(mark) + '.out'!r}, 'w').write('x')\n")
        )
        argv = ["python3", "-c", code] + (["{jobs}"] if cores else [])
        return M.Step(name_step or name, "test", cmds=(tuple(argv),),
                      outputs=((str(mark) + ".out", 1),), after=tuple(after))

    def interval(self, name):
        start = float((self.t / f"{name}.start").read_text())
        stop = float((self.t / f"{name}.stop").read_text())
        return start, stop

    def run_all(self, steps):
        return M.run_steps(steps, self.ctx, self.state, dry_run=False, force=False,
                           log_dir=self.t / "logs")

    def test_independent_steps_overlap(self):
        rows = self.run_all([self.timed("a", 0.8), self.timed("b", 0.8)])
        self.assertEqual(["done", "done"], [r["status"] for r in rows])
        (a0, a1), (b0, b1) = self.interval("a"), self.interval("b")
        self.assertLess(b0, a1, "b should start before a has finished")
        self.assertLess(a0, b1, "a should start before b has finished")

    def test_after_is_respected(self):
        rows = self.run_all([self.timed("a", 0.4), self.timed("b", 0.1, after=("a",))])
        self.assertEqual(["done", "done"], [r["status"] for r in rows])
        (_a0, a1), (b0, _b1) = self.interval("a"), self.interval("b")
        self.assertGreaterEqual(b0, a1)

    def test_steps_sharing_a_lock_never_overlap(self):
        # Both names write glbs (`GLB_WRITERS`), so they share the glb lock.
        steps = [self.timed("levels", 0.5), self.timed("effects", 0.5)]
        self.assertEqual({"glb"} & set(M.step_locks(steps[0])), {"glb"})
        self.run_all(steps)
        (a0, a1), (b0, b1) = self.interval("levels"), self.interval("effects")
        self.assertTrue(a1 <= b0 or b1 <= a0, "two glb writers ran at once")

    def test_a_failure_starts_nothing_new(self):
        steps = [self.timed("boom", 3, fail=True),
                 self.timed("later", 0.1, after=("boom",))]
        rows = self.run_all(steps)
        self.assertEqual(["boom"], [r["step"] for r in rows])
        self.assertEqual("failed", rows[0]["status"])
        self.assertFalse((self.t / "later.start").exists())

    def test_a_full_width_step_runs_alone(self):
        # ctx.jobs is 2: a step of two cores with a one-core step beside it is
        # three cores on a budget of 2.5, so the one-core step waits.
        steps = [self.timed("wide", 0.6, cores=True), self.timed("narrow", 0.1)]
        self.run_all(steps)
        (_w0, w1), (n0, _n1) = self.interval("wide"), self.interval("narrow")
        self.assertGreaterEqual(n0, w1)

    def test_locks_name_the_files_steps_write(self):
        a = M.Step("x", "t", cmds=(("true",),), outputs=(("{maps}/maps.json", 1),))
        b = M.Step("y", "t", cmds=(("true",),), outputs=(("{maps}/maps.json", 1),))
        c = M.Step("z", "t", cmds=(("true",),), outputs=(("{shared}/loadouts.json", 1),))
        self.assertTrue(M.step_locks(a) & M.step_locks(b))
        self.assertFalse(M.step_locks(a) & M.step_locks(c))


class MemoryScopeTests(unittest.TestCase):
    """2026-10-20: the static pass ran the 62 GB PC out of memory twice. Every
    command now runs in a capped scope of one capped pipeline slice."""

    def test_a_step_runs_in_a_capped_scope_of_the_pipeline_slice(self):
        with mock.patch.object(M, "mem_total_gb", return_value=62.0):
            argv = M.scoped_argv(["python3", "x.py"], 24.0)
            self.assertEqual(["systemd-run", "--user", "--scope", "--quiet"], argv[:4])
            self.assertIn(f"--slice={M.PIPELINE_SLICE}", argv)
            self.assertIn("MemoryMax=24G", argv)
            self.assertIn("MemorySwapMax=0", argv)
            self.assertEqual(["python3", "x.py"], argv[-2:])
            # never above what the slice leaves the desktop
            self.assertIn("MemoryMax=50G", M.scoped_argv(["x"], 200.0))

    def test_a_sigkill_is_a_memory_cap(self):
        self.assertTrue(M.killed_at_cap(-9))
        self.assertTrue(M.killed_at_cap(137))
        self.assertFalse(M.killed_at_cap(1))
        self.assertFalse(M.killed_at_cap(-15))

    def test_a_scoped_step_killed_by_the_oom_killer_says_so(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(M, "memory_scoped", return_value=True), \
                mock.patch.object(M, "scoped_argv", side_effect=lambda argv, cap: argv):
            log = Path(tmp) / "step.log"
            with self.assertRaises(M.MemoryCapTripped):
                M.run_argv(["sh", "-c", "kill -9 $$"], log=log, guard=False,
                           min_free_gb=0, chromium=False, memory_gb=24.0)
            self.assertIn("MEMORY: killed at its 24 GB cap", log.read_text())

    def test_an_unscoped_run_is_unchanged(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(M, "memory_scoped", return_value=False):
            rc = M.run_argv(["sh", "-c", "exit 3"], log=Path(tmp) / "l.log", guard=False,
                            min_free_gb=0, chromium=False)
            self.assertEqual(3, rc)


class LevelArchiveTests(unittest.TestCase):
    """FHSW's `_TEXTURE_*` packs sit in levels/ beside the levels; the picker
    offered them as levels to bake (2026-10-20)."""

    def test_a_texture_pack_is_not_a_level(self):
        from bf42.rfa import write_rfa
        with tempfile.TemporaryDirectory() as tmp:
            level = Path(tmp) / "Bizerte-1943.rfa"
            pack = Path(tmp) / "_TEXTURE_GENERAL.rfa"
            write_rfa(level, {"bf1942/levels/Bizerte-1943/Init.con": b"rem\n"})
            write_rfa(pack, {"bf1942/levels/_TEXTURE_GENERAL/texture/a.dds": b"DDS "})
            self.assertTrue(M.is_level_archive(level))
            self.assertFalse(M.is_level_archive(pack))
            # unreadable: kept, so the bake names the problem
            bad = Path(tmp) / "broken.rfa"
            bad.write_bytes(b"\0" * 7)
            self.assertTrue(M.is_level_archive(bad))
