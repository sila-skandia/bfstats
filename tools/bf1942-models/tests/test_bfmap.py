"""`viewer/bfmap.js` -- the HUD minimap's zoom and rotation, driven headless by
`bfmap_harness.mjs`.

The module reproduces the engine's `BfMap` zoom and rotation law, read out of
the client (BF1942.exe, sha256 60c9452d...cd3699) and confirmed by a second
reader (W4-F, 2026-09-21). The addresses the module's header carries:

  * `N` (`c_PIZoomMap`) steps a 3-value counter; the HUD frame writes
    `BfMap+0x48 = level + 0.5`.
  * `BfMap+0x44` eases toward `+0x48` at rate 6 (`BfMap__animate` 0x00468fb0),
    and the texture crop is `pow(2.3, (1 - z) * [+0x44])`, where the 2.3 is a
    DOUBLE at 0x008d62a0 (2.2999999523...), not a float.
  * The displayed rotation `+0x64` is recomputed every frame with no easing as
    `(1 - z) * wrapped(+0x68)` (the shorter +-2*PI winding); with the static
    byte `+0x58` set (`game.setStaticMinimap 1`, the shipped default) the map
    stays north-up.

So the closed minimap crops by 2.3^(level+0.5) at steady state -- a factor of
2.3 between each of the three levels -- and the open spawn map crops by 1
(whole map) whatever the level.

The crop is of the whole map texture: `minimap_screenTransform` 0x00469360
divides the offset from the widget's centre by `nodeSize * crop` and adds the
centre `(1 - z) * player + z * 0.5`, the player's uv being what the setter
0x00467810 stores (W4-B, 2026-09-21). So the closed widget's width covers
0.659 / 0.287 / 0.125 of the map, centred on the player with no edge clamp.
"""

from __future__ import annotations

import json
import math
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VIEWER = ROOT / "viewer"
HARNESS = Path(__file__).with_name("bfmap_harness.mjs")
MODULES = {"bfmap.js": VIEWER / "bfmap.js"}


def run_harness() -> dict:
    if shutil.which("node") is None:
        raise unittest.SkipTest("node is not installed")
    for source in MODULES.values():
        if not source.exists():
            raise unittest.SkipTest(f"{source.name} is not in the tree")
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        for name, source in MODULES.items():
            shutil.copyfile(source, work / name)
        (work / "package.json").write_text('{"type":"module"}\n')
        shutil.copyfile(HARNESS, work / "harness.mjs")
        proc = subprocess.run(
            ["node", str(work / "harness.mjs")],
            capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


class BfMapTests(unittest.TestCase):
    results: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()

    # ---- the constants -----------------------------------------------------

    def test_the_engine_constants(self) -> None:
        c = self.results["constants"]
        self.assertAlmostEqual(2.3, c["cropBase"], places=6)
        self.assertEqual(6, c["zoomEaseRate"])
        self.assertEqual(3, c["zoomLevels"])
        self.assertAlmostEqual(0.01, c["zoomSnap"], places=9)

    # ---- the zoom counter --------------------------------------------------

    def test_n_steps_three_levels_and_wraps(self) -> None:
        s = self.results["step"]
        self.assertEqual(1, s["from0"])
        self.assertEqual(2, s["from1"])
        self.assertEqual(0, s["from2"])
        self.assertEqual([1, 2, 0, 1], s["wrap"])

    def test_the_hud_frame_writes_level_plus_half(self) -> None:
        t = self.results["target"]
        self.assertAlmostEqual(0.5, t["l0"], places=6)
        self.assertAlmostEqual(1.5, t["l1"], places=6)
        self.assertAlmostEqual(2.5, t["l2"], places=6)

    # ---- the +0x44 ease ----------------------------------------------------

    def test_the_easy_is_a_pure_exponential_at_rate_six(self) -> None:
        e = self.results["ease"]
        # One frame of 1/60 s closes (1 - e^(-6/60)) of the gap.
        self.assertAlmostEqual(1 - math.exp(-6 / 60), e["oneFrame"], places=9)
        # After a whole second, 1 - e^-6 of the way.
        self.assertAlmostEqual(1 - math.exp(-6), e["afterOneSecond"], places=9)
        # Stepping a second in 60th-second frames lands within a frame of it.
        self.assertAlmostEqual(1 - math.exp(-6), e["stepped"], places=2)

    def test_a_junk_timestep_holds_the_value(self) -> None:
        e = self.results["ease"]
        self.assertEqual(0.3, e["zeroDt"])
        self.assertEqual(0.3, e["negDt"])
        self.assertEqual(0.3, e["nanDt"])

    # ---- the crop ----------------------------------------------------------

    def test_the_closed_minimap_crops_by_base_to_level_plus_half(self) -> None:
        c = self.results["crop"]
        self.assertAlmostEqual(2.3 ** 0.5, c["closedL0"], places=9)
        self.assertAlmostEqual(2.3 ** 1.5, c["closedL1"], places=9)
        self.assertAlmostEqual(2.3 ** 2.5, c["closedL2"], places=9)

    def test_the_ratio_between_adjacent_levels_is_the_base(self) -> None:
        c = self.results["crop"]
        self.assertAlmostEqual(2.3, c["ratio01"], places=6)
        self.assertAlmostEqual(2.3, c["ratio12"], places=6)

    def test_the_open_spawn_map_crops_by_one_whatever_the_level(self) -> None:
        # z = 1 -> (1 - z) = 0 -> crop 1: the whole map, which is why the zoom
        # only ever shows on the closed widget.
        c = self.results["crop"]
        self.assertAlmostEqual(1.0, c["openL0"], places=9)
        self.assertAlmostEqual(1.0, c["openL2"], places=9)

    # ---- the span (closed widget) -----------------------------------------

    def test_the_span_is_one_over_the_crop_of_the_whole_map(self) -> None:
        # `minimap_screenTransform` 0x00469360 divides the offset from the
        # widget's centre by nodeSize * crop, so the widget's width covers
        # 1 / crop of the texture: 0.659 / 0.287 / 0.125 closed.
        s = self.results["span"]
        self.assertAlmostEqual(2.3 ** -0.5, s["l0"], places=9)
        self.assertAlmostEqual(2.3 ** -1.5, s["l1"], places=9)
        self.assertAlmostEqual(2.3 ** -2.5, s["l2"], places=9)
        self.assertAlmostEqual(0.659, s["l0"], places=3)
        self.assertAlmostEqual(0.287, s["l1"], places=3)
        self.assertAlmostEqual(0.125, s["l2"], places=3)
        self.assertAlmostEqual(2.3, s["ratio01"], places=6)
        self.assertAlmostEqual(2.3, s["ratio12"], places=6)

    def test_the_open_map_spans_the_whole_texture(self) -> None:
        s = self.results["span"]
        self.assertAlmostEqual(1.0, s["openL0"], places=9)
        self.assertAlmostEqual(1.0, s["openL2"], places=9)

    def test_the_centre_runs_from_the_player_to_the_middle_of_the_map(self) -> None:
        c = self.results["centre"]
        self.assertAlmostEqual(0.2, c["closed"]["u"], places=9)
        self.assertAlmostEqual(0.9, c["closed"]["v"], places=9)
        self.assertAlmostEqual(0.5, c["open"]["u"], places=9)
        self.assertAlmostEqual(0.5, c["open"]["v"], places=9)
        self.assertAlmostEqual(0.35, c["half"]["u"], places=9)
        self.assertAlmostEqual(0.7, c["half"]["v"], places=9)

    # ---- the rotation ------------------------------------------------------

    def test_wrap_angle_takes_the_shorter_winding(self) -> None:
        w = self.results["wrap"]
        self.assertAlmostEqual(0.0, w["zero"], places=9)
        self.assertAlmostEqual(math.pi, w["pi"], places=9)
        self.assertAlmostEqual(-math.pi, w["negPi"], places=9)
        self.assertAlmostEqual(-(math.pi - 0.1), w["pastPi"], places=9)
        self.assertAlmostEqual(0.0, w["twoTurns"], places=9)
        self.assertAlmostEqual(-math.pi / 2, w["threeHalf"], places=9)

    def test_static_is_always_north_up(self) -> None:
        # The shipped default: every stock profile sets game.setStaticMinimap 1.
        r = self.results["rotation"]
        self.assertEqual(0.0, r["staticClosed"])
        self.assertEqual(0.0, r["staticOpen"])

    def test_non_static_follows_the_heading_with_no_easing(self) -> None:
        r = self.results["rotation"]
        # Closed (z = 0): -1 * wrapped(heading).
        self.assertAlmostEqual(-1.0, r["closed"], places=9)
        # Open (z = 1): north-up, because (1 - z) = 0.
        self.assertAlmostEqual(0.0, r["open"], places=9)
        # Mid-transition (z = 0.5): half the heading.
        self.assertAlmostEqual(-0.5, r["half"], places=9)
        # The heading is wrapped to the shorter winding first: PI + 0.1 wraps
        # to -(PI - 0.1), and the display rotation negates that.
        self.assertAlmostEqual(math.pi - 0.1, r["wrappedHeading"], places=9)
        self.assertAlmostEqual(0.5, r["neg"], places=9)

    # ---- the window, the marker turn and the art cover ----------------------

    def test_the_window_is_centred_on_the_player_clear_of_the_edge(self) -> None:
        w = self.results["window"]
        self.assertAlmostEqual(0.375, w["mid"]["u0"], places=9)
        self.assertAlmostEqual(0.375, w["mid"]["v0"], places=9)

    def test_the_window_stops_at_the_edge_so_the_art_fills_it(self) -> None:
        # BfMap::update 0x0046a8d5 clamps the centre; the bounds are the
        # setter 0x00467830's immediates. Level 0: u 0.35..0.66, v 0.35..0.67 (the
        # engine's -0.65..-0.33 up from the bottom, flipped to down from the top).
        w = self.results["window"]
        self.assertAlmostEqual(0.35 - 0.125, w["corner"]["u0"], places=9)
        self.assertAlmostEqual(0.67 - 0.125, w["corner"]["v0"], places=9)
        # The carrier case: west edge, level 0, span 0.659: the window's left
        # edge sits at 0.35 - 0.3295 = 0.0205, inside the art.
        self.assertAlmostEqual(0.35 - 0.659 / 2, w["west"]["u0"], places=9)
        self.assertGreaterEqual(w["west"]["u0"], 0)
        # Off the map entirely it rests at the bound (level 1: u 0.14..0.86,
        # v 0.15..0.86).
        self.assertAlmostEqual(0.14 - 0.287 / 2, w["offMap"]["u0"], places=9)
        self.assertAlmostEqual(0.86 - 0.287 / 2, w["offMap"]["v0"], places=9)
        # The state object clamps with its own level.
        self.assertAlmostEqual(0.07 - self.results["span"]["l2"] / 2,
                               w["viaState"]["u0"], places=9)

    def test_every_clamped_window_lies_inside_the_art_at_every_level(self) -> None:
        # The bound is the level's half-span plus a margin: once clamped the
        # window hangs over the art by at most the engine's own slack (level 1
        # is 0.0035 of the map short on each side, under a pixel; the nine art
        # copies fill it).
        slack = 0.005
        for level, b in enumerate(self.results["bounds"]):
            half = self.results["span"][f"l{level}"] / 2
            self.assertLessEqual(half, b["u"][0] + slack)
            self.assertLessEqual(half, b["v"][0] + slack)
            self.assertLessEqual(b["u"][1] + half, 1 + slack)
            self.assertLessEqual(b["v"][1] + half, 1 + slack)

    def test_the_bounds_are_the_setters_float_immediates(self) -> None:
        b = self.results["bounds"]
        self.assertEqual([[0.35, 0.66], [0.14, 0.86], [0.07, 0.93]], [x["u"] for x in b])
        self.assertEqual([[0.35, 0.67], [0.15, 0.86], [0.09, 0.93]], [x["v"] for x in b])
        self.assertEqual([0.31, 0.14, 0.06], [x["pin"] for x in b])

    def test_the_centre_clamps_each_axis_alone(self) -> None:
        c = self.results["centreClamp"]
        self.assertEqual({"u": 0.4, "v": 0.6}, c["inside"])
        self.assertEqual({"u": 0.35, "v": 0.5}, c["west"])
        self.assertEqual({"u": 0.93, "v": 0.93}, c["eastSouth"])
        # A level past the table uses the last row.
        self.assertEqual({"u": 0.07, "v": 0.09}, c["junkLevel"])

    def test_the_players_arrow_is_held_within_the_pin_of_the_centre(self) -> None:
        p = self.results["pin"]
        self.assertAlmostEqual(0.4, p["inside"]["u"], places=9)
        self.assertAlmostEqual(0.1, p["edge"]["u"], places=9)
        self.assertAlmostEqual(0.14 - 0.14, p["off"]["u"], places=9)
        self.assertAlmostEqual(0.86 + 0.14, p["off"]["v"], places=9)

    def test_markers_turn_with_the_canvas_transform(self) -> None:
        t = self.results["turn"]
        self.assertEqual({"x": 10, "y": 20}, t["none"])
        self.assertAlmostEqual(50, t["centre"]["x"], places=9)
        self.assertAlmostEqual(50, t["centre"]["y"], places=9)
        self.assertAlmostEqual(90, t["quarter"]["x"], places=9)
        self.assertAlmostEqual(50, t["quarter"]["y"], places=9)
        # Heading east: the point to the east reads straight up the widget.
        self.assertAlmostEqual(50, t["eastReadsUp"]["x"], places=9)
        self.assertAlmostEqual(10, t["eastReadsUp"]["y"], places=9)

    def test_the_art_cover_grows_with_the_turn_and_is_cut_to_the_art(self) -> None:
        c = self.results["cover"]
        self.assertAlmostEqual(0.25, c["flat"]["src"]["u"], places=9)
        self.assertAlmostEqual(0.5, c["flat"]["src"]["w"], places=9)
        self.assertAlmostEqual(0.0, c["flat"]["dst"]["x"], places=9)
        self.assertAlmostEqual(100.0, c["flat"]["dst"]["w"], places=9)
        want = 0.5 * math.sqrt(2)
        self.assertAlmostEqual(want, c["eighth"]["src"]["w"], places=9)
        self.assertAlmostEqual(0.5 - want / 2, c["eighth"]["src"]["u"], places=9)
        self.assertAlmostEqual(100 * math.sqrt(2), c["eighth"]["dst"]["w"], places=6)
        # Off the left edge: the source starts at 0 and the destination is
        # pushed right by what is missing.
        self.assertAlmostEqual(0.0, c["edge"]["src"]["u"], places=9)
        self.assertAlmostEqual(0.1, c["edge"]["src"]["w"], places=9)
        self.assertAlmostEqual(50.0, c["edge"]["dst"]["x"], places=6)
        self.assertAlmostEqual(50.0, c["edge"]["dst"]["w"], places=6)
        self.assertIsNone(c["off"])

    def test_marks_land_on_the_art_on_a_surface_that_is_not_square(self) -> None:
        # The owner's report, 2026-10-23: on Wake, standing in the north
        # village, the southern flags sat in the sea and slid into place as he
        # walked to them. The art kept its aspect while the marks were
        # stretched to the 561 x 420 widget, so a mark drew at its true place
        # only at the centre.
        s = self.results["surface"]
        for mark, art in ((s["mark"], s["art"]), (s["markTurned"], s["artTurned"])):
            self.assertAlmostEqual(art["x"], mark["x"], places=6)
            self.assertAlmostEqual(art["y"], mark["y"], places=6)
        # Before, the flag's art was a quarter of its offset farther south than
        # its mark: 92 m of Wake on the art, the beach and the surf beyond it.
        gap_m = (s["before"]["y"] - s["mark"]["y"]) / s["pxPerMetreBefore"]
        self.assertGreater(gap_m, 85)
        self.assertEqual({"x": 100, "y": 300}, s["square"])
        self.assertAlmostEqual(561 / 2, s["centre"]["x"], places=6)
        self.assertAlmostEqual(420 / 2, s["centre"]["y"], places=6)

    # ---- the state machine -------------------------------------------------

    def test_the_widget_opens_settled_at_the_middle_level(self) -> None:
        # Retail's default: BfMenu+0xf4 is seeded with 1 at 0x0045e9ea
        # (T-0014.1), so a new game shows 0.287 of the map, not 0.659.
        s = self.results["state"]["initial"]
        self.assertEqual(1, s["level"])
        self.assertAlmostEqual(1.5, s["eased"], places=9)
        self.assertAlmostEqual(2.3 ** -1.5, s["span"], places=9)
        self.assertTrue(s["static"])

    def test_three_n_presses_wrap_the_counter(self) -> None:
        levels = self.results["state"]["cycleLevels"]
        # Start at 1, then 2, wrap to 0, and back to 1.
        self.assertEqual([1, 2, 0, 1], levels)

    def test_the_settled_spans_step_by_the_base(self) -> None:
        spans = self.results["state"]["settled"]
        # Exact, not approximate: the ease stores the target once within 0.01.
        self.assertAlmostEqual(2.3 ** -0.5, spans[0], places=12)
        self.assertAlmostEqual(2.3 ** -1.5, spans[1], places=12)
        self.assertAlmostEqual(2.3 ** -2.5, spans[2], places=12)

    def test_the_ease_snaps_within_a_hundredth(self) -> None:
        self.assertEqual(0.5, self.results["state"]["snaps"])

    def test_the_static_flag_gates_the_rotation(self) -> None:
        s = self.results["state"]
        self.assertEqual(0.0, s["rotationStatic"])
        self.assertAlmostEqual(-1.0, s["rotationDynamic"], places=9)
        # setStatic(true) on a dynamic map restores north-up.
        self.assertEqual(0.0, s["setStatic"])


if __name__ == "__main__":
    unittest.main()

    # --- the map key's open map -------------------------------------------

    def test_the_map_key_eases_open_at_rate_nine(self) -> None:
        o = self.results["open"]
        self.assertEqual(9, o["rate"])
        self.assertAlmostEqual(1 - math.exp(-0.9), o["z1"], places=9)
        self.assertEqual(1, o["opened"]["z"])

    def test_open_the_widget_shows_the_whole_map_north_up(self) -> None:
        o = self.results["open"]["opened"]
        self.assertAlmostEqual(1.0, o["span"], places=9)
        self.assertAlmostEqual(0.0, o["window"]["u0"], places=9)
        self.assertAlmostEqual(0.0, o["window"]["v0"], places=9)
        self.assertEqual(0, o["rotation"])

    def test_closing_returns_to_the_clamped_minimap_window(self) -> None:
        o = self.results["open"]
        self.assertEqual(0, o["closed"]["z"])
        self.assertAlmostEqual(o["closedWindow"]["u0"], o["closed"]["window"]["u0"], places=9)
        self.assertAlmostEqual(o["closedWindow"]["v0"], o["closed"]["window"]["v0"], places=9)

    def test_set_open_can_snap(self) -> None:
        o = self.results["open"]
        self.assertEqual(1, o["snapOpen"])
        self.assertEqual(0, o["snapClosed"])

    def test_the_rect_runs_from_the_corner_to_the_512_square(self) -> None:
        o = self.results["open"]
        self.assertEqual({"x": 620, "y": 30, "w": 175, "h": 175}, o["rectClosed"])
        self.assertEqual({"x": 280, "y": 30, "w": 512, "h": 512}, o["rectOpen"])
