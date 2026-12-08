"""The strategic AI orders a unit only into an area its vehicle group is routed to
(`viewer/strategic-ai.js` `_canReach`, ledger AI-201, `tests/strategic_vehicle_groups_harness.mjs`).

`AIStrategicArea::getDistances` 0x0863f530 gives a target that does not allow a
group (`allowsSomeVehicleGroups` 0x08644d50) no route for it, and
`collectResources` 0x0863eb50 takes a bot only from an area with one: Midway's
carriers were sent to the land `Base` and sailed to the world's corner.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VIEWER = ROOT / "viewer"
HARNESS = Path(__file__).resolve().parent / "strategic_vehicle_groups_harness.mjs"
MODULES = ("strategic.js", "strategic-layer.js", "strategic-ai.js", "doctrine.js", "doctrine-squad.js",
           "doctrine-garrison.js", "doctrine-landing.js", "bot-vehicle.js", "bot-behaviours.js", "bot-vehicle-air.js", "control-point-law.js")


def run_harness() -> dict:
    if shutil.which("node") is None:
        raise unittest.SkipTest("node is not installed")
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        for name in MODULES:
            shutil.copyfile(VIEWER / name, work / name)
        shutil.copyfile(HARNESS, work / "harness.mjs")
        (work / "package.json").write_text('{"type":"module"}\n')
        proc = subprocess.run(["node", str(work / "harness.mjs")], capture_output=True, text=True, timeout=120)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


class VehicleGroupOrderTests(unittest.TestCase):
    r: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.r = run_harness()

    def test_a_helm_is_routed_only_to_the_sea_areas(self) -> None:
        # `setVehicle 2 Boat` is in Midway's sea group; Base and EastSide allow only land and any.
        for k in ("b", "b2"):
            self.assertEqual({"Base": False, "EastSide": False, "NorthSea": True, "SouthSea": True}, self.r["grouped"]["reach"][k])

    def test_a_ship_gunner_is_the_sea_group_too(self) -> None:
        # `setVehicle 9 BoatFixed`.
        self.assertFalse(self.r["grouped"]["reach"]["g"]["Base"])
        self.assertTrue(self.r["grouped"]["reach"]["g"]["NorthSea"])

    def test_a_soldier_on_the_beach_is_routed_only_to_the_land_areas(self) -> None:
        # `setVehicle 3 Infantery` is in the land group; the sea areas allow only any and sea.
        self.assertEqual({"Base": True, "EastSide": True, "NorthSea": False, "SouthSea": False}, self.r["grouped"]["reach"]["s"])

    def test_no_order_sends_a_unit_into_an_area_its_group_does_not_enter(self) -> None:
        seen = self.r["grouped"]["seen"]
        for k in ("b", "g", "b2", "b3", "b4", "b5"):
            self.assertTrue(set(seen[k]) <= {"NorthSea", "SouthSea"}, (k, seen[k]))
        self.assertTrue(set(seen["s"]) <= {"Base", "EastSide"}, seen["s"])

    def test_a_level_with_no_groups_routes_everyone_everywhere(self) -> None:
        for k, v in self.r["ungrouped"]["reach"].items():
            self.assertTrue(all(v.values()), (k, v))


if __name__ == "__main__":
    unittest.main()
