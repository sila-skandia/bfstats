"""The player keeps his side when the flag he committed changes hands (B78).

Eagle's Nest, offline: an Allied player took a flag, spawned there and died;
the reinforcement wave held his commit while the Axis took the flag back, and
the wave stood him on it as a German (`world-players.js` `spawnPlayer` gives
a player the side of the flag he stands on). A neutral flag stood him too.
Retail's server refuses a group of another side (`GameServer::spawnPlayer`
0x0814cb3e), and a neutral point's group is no side's: `viewer/spawning.js`
now refuses both, reopens the spawn screen, and no longer lets a number key
put a joined player on the other side's flag. Driven in node over a stub
page by `tests/deploy_side_harness.mjs`.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).resolve().parent / "deploy_side_harness.mjs"


@unittest.skipIf(shutil.which("node") is None, "node is not installed")
class DeploySideTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=120)
        if proc.returncode != 0:
            raise AssertionError(proc.stderr)
        cls.r = json.loads(proc.stdout)

    def test_the_first_life_on_a_taken_flag_is_his_side(self) -> None:
        first = self.r["taken"]["first"]
        self.assertEqual((first["soldier"], first["stoodOn"], first["playerTeam"]), ("alive", "Bridge", 2))

    def test_the_wave_does_not_stand_him_on_a_flag_the_enemy_took_back(self) -> None:
        wave = self.r["taken"]["wave"]
        self.assertFalse(wave["ret"])
        self.assertEqual(wave["soldier"], "none")
        self.assertIsNone(wave["playerTeam"])
        self.assertEqual(wave["tab"], 2)

    def test_the_screen_comes_back_up_for_another_pick(self) -> None:
        for case in ("taken", "neutral"):
            wave = self.r[case]["wave"]
            self.assertTrue(wave["screenOpen"], case)
            self.assertEqual(wave["offered"], ["Allied_Base"], case)

    def test_the_wave_does_not_stand_him_on_a_neutral_flag(self) -> None:
        wave = self.r["neutral"]["wave"]
        self.assertFalse(wave["ret"])
        self.assertEqual(wave["soldier"], "none")

    def test_a_number_key_keeps_a_joined_player_on_his_side(self) -> None:
        for case in ("taken", "neutral"):
            for op in ("selectLost", "selectEnemyBase"):
                row = self.r[case][op]
                self.assertFalse(row["ret"], f"{case} {op}")
                self.assertEqual(row["tab"], 2, f"{case} {op}")

    def test_his_own_base_respawns_him_on_his_side(self) -> None:
        for case in ("taken", "neutral"):
            respawn = self.r[case]["respawn"]
            self.assertTrue(self.r[case]["selectOwnBase"]["ret"], case)
            self.assertEqual((respawn["soldier"], respawn["stoodOn"], respawn["playerTeam"]),
                             ("alive", "Allied_Base", 2), case)

    def test_before_the_first_spawn_the_flag_still_picks_the_side(self) -> None:
        join = self.r["join"]
        self.assertEqual((join["select"]["ret"], join["select"]["tab"]), (True, 1))
        self.assertEqual((join["commit"]["stoodOn"], join["commit"]["playerTeam"]), ("Axis_Base", 1))

    def test_a_redeploy_is_refused_on_a_flag_lost_under_him(self) -> None:
        self.assertFalse(self.r["advance"]["ret"])

    def test_the_world_never_stands_a_side_on_the_other_sides_flag(self) -> None:
        # A dead bot's last flag and a stuck bot's redeploy ask the world directly.
        world = self.r["world"]
        self.assertIsNone(world["enemy"])
        self.assertIsNone(world["enemyBase"])
        self.assertEqual(world["team"], 2)
        self.assertFalse(world["walked"], "a refused redeploy does not walk the point list")
        self.assertEqual((world["neutral"], world["own"], world["teamAfter"]), ("Bridge", "Allied_Base", 2))

    def test_a_side_with_no_flag_of_its_own_spawns_on_a_neutral_one(self) -> None:
        row = self.r["noOwnFlag"]
        self.assertEqual(row["select"]["offered"], ["Bridge"])
        self.assertEqual((row["commit"]["stoodOn"], row["commit"]["playerTeam"]), ("Bridge", 2))


if __name__ == "__main__":
    unittest.main()
