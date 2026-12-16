"""The parked vehicles a replay lets go: `viewer/release-geometry.js`, the
level's `releaseParkedVehicles` (`level-statics.js`) and the level's paint
read before (replay-assets.js `levelSkins`), under node through
`release_geometry_harness.mjs`; map.html's `letParkedVehiclesGo`, the level
load's call to it (`releaseParkedAtLoad`) and the replay's read as text.

features/replay-performance, "A phone's memory". The sentence these tests
defend:

    a replay draws the recording's own hulls and hides the level's for good,
    so it lets their geometry, materials and textures go (on Sector 318,
    167 MiB of arrays, 13,026 materials and 109 MB of textures), on a page
    opened on a recording as its level loads, before the warm-up compiles
    those materials and uploads those textures, and keeps every node: its
    name, place and userData, a collision primitive still one, the static
    index's own triangles untouched; a geometry, material or texture
    something outside the group uses is left whole, and so is the level's
    paint the replay's hulls wear, read before the release and handed back
    after.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).resolve().parent / "release_geometry_harness.mjs"
VIEWER = Path(__file__).resolve().parent.parent / "viewer"


class ReleaseGeometryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        if shutil.which("node") is None:
            raise unittest.SkipTest("node is not installed")
        proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=120)
        if proc.returncode != 0:
            raise AssertionError(proc.stderr)
        cls.r = json.loads(proc.stdout)

    def test_every_mesh_under_the_group_is_emptied_and_its_geometry_disposed(self) -> None:
        first = self.r["first"]
        released = first["released"]
        # Six meshes over five geometries (hull and turret share one); the
        # jeep's is the wreck's too, so it is not let go.
        self.assertEqual(6, released["meshes"])
        self.assertEqual(4, released["geometries"])
        self.assertEqual(first["expectBytes"], released["bytes"])
        self.assertEqual([True] * 6, first["emptied"])
        self.assertEqual([0, 0, 0, 0], first["vertices"])
        self.assertEqual({"armour": 1, "collisionGeometry": 1, "trackGeometry": 1, "twoGeometry": 1,
                          "jeepGeometry": 0}, first["geometryDisposed"])
        # A geometry two meshes shared leaves them one empty one.
        self.assertTrue(first["sharedOneEmpty"])

    def test_every_material_only_the_group_draws_is_disposed(self) -> None:
        first = self.r["first"]
        self.assertEqual(5, first["released"]["materials"])
        self.assertEqual({"paint": 1, "collisionMaterial": 1, "trackMaterial": 1, "skinMaterial": 1,
                          "twoSecond": 1, "willy": 0}, first["materialDisposed"])
        # Every mesh, the two-material one too, holds the one material that
        # samples and draws nothing.
        self.assertTrue(first["releasedMaterial"])
        self.assertTrue(first["releasedDrawsNothing"])

    def test_every_texture_only_those_materials_sample_is_disposed(self) -> None:
        first = self.r["first"]
        released = first["released"]
        # The paint and its lightmap; not the track's texture, which a wall
        # outside samples, nor the level's paint the caller keeps, nor the
        # jeep's, whose material the wreck draws.
        self.assertEqual(2, released["textures"])
        self.assertEqual({"paintTex": 1, "lightTex": 1, "sharedTex": 0, "skinTex": 0, "willyTex": 0},
                         first["textureDisposed"])
        self.assertAlmostEqual(first["expectTextureBytes"], released["textureBytes"], places=3)

    def test_every_node_stays_as_it_was(self) -> None:
        first = self.r["first"]
        # Names, kinds, parents and world matrices, node for node: what
        # map.html `levelVehicles` reads for the stand-ins.
        self.assertTrue(first["sameTree"])
        self.assertEqual("tiger_hull_m1", first["namesKept"][0])

    def test_a_collision_primitive_is_still_one(self) -> None:
        first = self.r["first"]
        self.assertTrue(first["collisionStill"])
        self.assertEqual(61, first["collisionUserData"])

    def test_what_is_drawn_outside_the_group_is_left_whole(self) -> None:
        first = self.r["first"]
        self.assertTrue(first["outsideKept"])
        self.assertEqual(24, first["outsideVertices"])
        self.assertTrue(first["wallKept"])
        self.assertEqual(72, first["arraysIntact"])
        # A group with nothing around it has nothing outside it.
        self.assertEqual({"geometries": 5, "materials": 6, "textures": 5}, self.r["alone"])

    def test_an_emptied_group_measures_and_casts_to_nothing(self) -> None:
        after = self.r["after"]
        self.assertIsNone(after["err"])
        self.assertTrue(after["boxEmpty"])
        self.assertEqual([], after["hits"])

    def test_it_lets_go_once(self) -> None:
        nothing = {"meshes": 0, "geometries": 0, "bytes": 0, "materials": 0, "textures": 0, "textureBytes": 0}
        self.assertEqual(nothing, self.r["again"])
        late = self.r["late"]
        self.assertEqual((1, 1, 1, 1), (late["meshes"], late["geometries"], late["materials"], late["textures"]))
        self.assertEqual(nothing, self.r["none"])

    def test_the_level_lets_its_spawners_group_go(self) -> None:
        self.assertIsNone(self.r["noGroup"])
        self.assertEqual({"meshes": 6, "geometries": 4, "materials": 5, "textures": 2, "wreckWhole": True},
                         self.r["level"])

    def test_a_replay_hides_the_level_vehicles_for_good_and_lets_them_go(self) -> None:
        html = (VIEWER / "map.html").read_text(encoding="utf-8")
        start = html.index("function letParkedVehiclesGo(keep = null) {")
        body = html[start:html.index("\n}\n", start)]
        self.assertIn("optVehicles.checked = false", body)
        self.assertIn("optVehicles.disabled = true", body)
        self.assertRegex(body, re.escape("setAttribute('title', \"A replay draws the recording's own vehicles\")"))
        self.assertIn("level.releaseParkedVehicles?.({ keep: keep ? new Set(keep.values()) : null })", body)
        # The replay's load asks the same (a dropped recording's page, or
        # what came since the level's load).
        self.assertIn("hideBakedVehicles: ({ keep = null } = {}) => letParkedVehiclesGo(keep),", html)
        load = (VIEWER / "level-load.js").read_text(encoding="utf-8")
        self.assertIn("releaseParkedVehicles: statics.releaseParkedVehicles,", load)

    def test_a_page_opened_on_a_recording_lets_them_go_before_the_warm_up(self) -> None:
        html = (VIEWER / "map.html").read_text(encoding="utf-8")
        # Only for a recording read, not refused, and not a proving ground,
        # set before the first level shows.
        decided = html.index("replayLevel = Boolean(replayInfo) && !refusal && !PROVING;")
        self.assertLess(html.index("const replayInfo = replayUrl ? await recordingInfo(replayUrl)"), decided)
        self.assertLess(decided, html.index("await level.show(first);", decided))
        self.assertEqual(1, len(re.findall(r"(?<!let )replayLevel = ", html)))
        # The level load's hook: the paint read first, then the release.
        hook = html[html.index("releaseParkedAtLoad: () => {"):]
        hook = hook[:hook.index("\n    },")]
        self.assertIn("if (replayLevel) letParkedVehiclesGo(levelSkins(level.currentRoot));", hook)
        self.assertIn("import { levelSkins } from './replay-assets.js';", html)
        load = (VIEWER / "level-load.js").read_text(encoding="utf-8")
        self.assertEqual(1, load.count("page.releaseParkedAtLoad?.();"))
        at = load.index("page.releaseParkedAtLoad?.();")
        # After the collider and the vehicles' bodies have read the parked
        # vehicles...
        for before in ("terrain.buildCollider(level.currentRoot", "page.setupVehicleBodies();"):
            self.assertLess(load.index(before), at, before)
        # ...before the remaster sets its shadows up over the level, which
        # would merge them into its proxies and hold instances for them
        # (test_remaster_shadow_batch.py), and before the visibility pass and
        # the warm-up, which would compile their materials and upload their
        # textures.
        self.assertLess(at, load.index("remasterHooks.scene?.levelLoaded("))
        self.assertLess(at, load.index("statics.applyVisibility();", at))
        self.assertLess(load.index("statics.applyVisibility();", at), load.index("warm.warmLevel(library)", at))
        # No frame is drawn between the release and the visibility pass:
        # nothing between them waits.
        self.assertNotIn("await", load[at:load.index("statics.applyVisibility();", at)])

    def test_the_level_paint_is_read_before_and_handed_back_after(self) -> None:
        skins = self.r["skins"]
        self.assertEqual(["sherma_i"], skins["keys"])
        # The same map, its texture kept and whole...
        self.assertTrue(skins["same"])
        self.assertTrue(skins["kept"])
        self.assertEqual(0, skins["disposed"])
        # ...though the level draws it nowhere now: a fresh read would find
        # none.
        self.assertTrue(skins["shermanEmptied"])
        self.assertFalse(skins["stillDrawn"])
        # The paint, its lightmap and the mantlet's texture go; the
        # Sherman's stays.
        self.assertEqual(3, skins["releasedTextures"])
        # Each level its own read; no level, nothing.
        self.assertTrue(skins["otherRoot"])
        self.assertEqual(0, skins["none"])

    def test_the_replay_keeps_the_level_paint_its_hulls_wear(self) -> None:
        # The level's paint is read off the parked vehicles before they are
        # let go, and kept: the replay's hulls wear it (replay-assets.js
        # `levelSkins`, cached for the level once read).
        replay = (VIEWER / "replay.js").read_text(encoding="utf-8")
        start = replay.index("  async load() {")
        head = replay[start:start + 400]
        self.assertIn("this.ctx.hideBakedVehicles({ keep: this.assets?.levelSkins?.() ?? null });", head)
        assets = (VIEWER / "replay-assets.js").read_text(encoding="utf-8")
        self.assertIn("if (this.skins?.root !== root) this.skins = { root, skins: levelSkins(root) };", assets)


if __name__ == "__main__":
    unittest.main()
