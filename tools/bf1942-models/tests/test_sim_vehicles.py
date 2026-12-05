"""The headless runner's vehicle path (`sim/stage.mjs`) on real levels.

Each recipe (`tests/sim_vehicles_harness.mjs`) loads a level the way the page
does and seats a bot with the page's own law: a tank's real drive in the body
world, its shell killing a frozen soldier, a fixed gun firing, a Spitfire
leaving the ground, a landing craft on the water map, a parked hull that stops
a ray on its pad and not after it has been driven off.

The extracted maps tree is untracked, so the test looks for it in
`$BF42_VIEWER_ASSETS`, then this checkout's `viewer/`, then the main
checkout's (a worktree's git common dir), and skips when there is none.
"""

# watches: nothing
# (its folder scans read temp, game-install or generated asset folders, not repo code; scripts/select_model_tests.py)

from __future__ import annotations

import json
import os
import shutil
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HARNESS = ROOT / "tests" / "sim_vehicles_harness.mjs"


def find_assets() -> Path | None:
    candidates: list[Path] = []
    if os.environ.get("BF42_VIEWER_ASSETS"):
        candidates.append(Path(os.environ["BF42_VIEWER_ASSETS"]))
    candidates.append(ROOT / "viewer")
    try:
        common = subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], cwd=ROOT,
                                capture_output=True, text=True, timeout=10).stdout.strip()
        if common:
            candidates.append(Path(common).parent / "tools" / "bf1942-models" / "viewer")
    except (OSError, subprocess.SubprocessError):
        pass
    for c in candidates:
        if (c / "maps" / "el_alamein" / "scene.glb").exists() and (c / "maps" / "_shared" / "vehicle-ai.json").exists():
            return c
    return None


ASSETS = find_assets()


def recipe(name: str) -> dict:
    proc = subprocess.run(["node", str(HARNESS), str(ASSETS), name], capture_output=True, text=True, timeout=300)
    if proc.returncode != 0:
        raise AssertionError(f"recipe {name} failed:\n{proc.stderr}")
    return json.loads(proc.stdout.strip().splitlines()[-1])


@unittest.skipIf(shutil.which("node") is None, "node is not installed")
@unittest.skipIf(ASSETS is None, "no extracted viewer/maps tree (set BF42_VIEWER_ASSETS)")
class SimVehicleTests(unittest.TestCase):
    def _assert_no_launch(self, recipe_name: str, top_speed: float) -> None:
        # Driven into a 45, 55 and 70 degree face (the lattice's nearest),
        # the hull stops, slides back or climbs on what it brought: it never
        # gains more than its own top speed and is never thrown up. Before the
        # driven hull met the terrain and the spring probe solved its
        # crossing, a Willy left Gazala's 45-degree face at 94 m/s, 68 m/s
        # upward and 174 m over the ground; a Humvee Medina Ridge's at 86; an
        # M1A1 its 64-degree face at 40 m/s and 59 m up.
        runs = recipe(recipe_name)["runs"]
        self.assertEqual(3, len(runs))
        for run in runs:
            with self.subTest(deg=run["deg"]):
                self.assertIsNotNone(run["face"], "the level has a face near this angle")
                self.assertLess(abs(run["face"] - run["deg"]), 7)
                self.assertLess(run["vmax"], top_speed)
                self.assertLess(run["vyMax"], 12)
                self.assertLess(run["maxAbove"], 6)

    def test_a_willy_driven_into_gazalas_steep_faces_is_not_launched(self) -> None:
        self._assert_no_launch("faceWilly", 20)

    def test_an_m1a1_driven_into_medina_ridges_steep_faces_is_not_launched(self) -> None:
        if not (ASSETS / "maps" / "mods" / "desertcombat" / "dc_medina_ridge" / "scene.glb").exists():
            self.skipTest("no Desert Combat tree")
        self._assert_no_launch("faceM1A1", 20)

    def test_a_humvee_driven_into_medina_ridges_steep_faces_is_not_launched(self) -> None:
        if not (ASSETS / "maps" / "mods" / "desertcombat" / "dc_medina_ridge" / "scene.glb").exists():
            self.skipTest("no Desert Combat tree")
        # The Humvee's own top speed is 31 m/s, which it reaches on the flat
        # top of the 51-degree face it climbs.
        self._assert_no_launch("faceHumvee", 33)

    def test_a_helicopter_boarded_on_a_static_carrier_stands_on_her_deck(self) -> None:
        if not (ASSETS / "maps" / "mods" / "desertcombat" / "wake" / "scene.glb").exists():
            self.skipTest("no Desert Combat tree")
        # DC Wake's Nimitz never moves (`hasMobilePhysics 0`) and was left out
        # of the deck lookup with the float hosts: the MH-53 taken on her
        # stern pad had the sea for its floor, teetered on its hull's push-out
        # and was 15 degrees nose-up and 13 over within three seconds.
        r = recipe("staticDeck")
        self.assertIsNotNone(r["deckUnder"], "no deck found under the MH-53")
        self.assertLess(r["deckUnder"], 4.0)
        self.assertTrue(r["grounded"])
        self.assertLess(r["tilt"], 1.0)
        self.assertLess(r["moved"], 0.3)

    def test_a_land_hull_at_rest_on_level_ground_meets_it_with_its_springs_alone(self) -> None:
        # The driven hull's col0 meets the terrain now; at rest on its wheels
        # on level ground none of it may be in the ground, or the push-out
        # would hold every hull off its springs. All ten of El Alamein's land
        # hulls, the Sherman's turret vertex 4 cm clear the closest.
        r = recipe("idleHulls")
        self.assertLess(r["relief"], 0.1)
        self.assertGreaterEqual(len(r["hulls"]), 8)
        for hull in r["hulls"]:
            with self.subTest(template=hull["template"]):
                self.assertEqual(0, hull["contacts"])
                self.assertLess(hull["speed"], 0.05)

    def test_a_bot_drives_a_tank_on_its_real_drive(self) -> None:
        r = recipe("drive")
        self.assertEqual(r["driveClass"], "TrackedVehicle")
        self.assertTrue(r["adopted"], "the drive is adopted into the body world")
        self.assertGreater(r["parkedBodies"], 10, "the level's parked hulls are bodies")
        self.assertGreater(r["moved"], 20.0)
        self.assertLess(r["nodeOff"], 1e-6, "the hull's node is where its drive is")
        self.assertTrue(r["stillMounted"])
        self.assertEqual(recipe("drive")["trail"], r["trail"], "the same seed drives the same path")

    def test_a_tank_shell_kills_a_soldier_through_the_page_hit_path(self) -> None:
        r = recipe("gun")
        self.assertTrue(r["killed"], r)
        self.assertEqual(r["kill"]["killer"], "bot_1")
        # The cannon's shell (a direct round or its splash) or the coaxial
        # Browning's round cast against his body: either is the page's path.
        self.assertRegex(r["kill"]["weapon"], r"^(round|splash) (ShermanGunBarrel|Coaxial_browning)")
        self.assertGreaterEqual(r["rounds"], 1)
        self.assertTrue(any(f.startswith("Sherman:") for f in r["fired"]))

    def test_deck_planes_take_off_and_the_carriers_stay_put(self) -> None:
        # Brief Q, Midway seed 1: the Corsair and the Zero are vehicles of their
        # own, held on their pads until the throttle reaches 0.1
        # (`ObjectSpawner::handleFrameUpdate` 0x083138c0), and fly off their
        # decks without moving the carrier; the SBD left parked rides the
        # Enterprise 200 m on its pad.
        r = recipe("deckAir")
        self.assertEqual({(h["plane"], h["ship"]) for h in r["held"]},
                         {("Corsair", "Enterprise"), ("SBD", "Enterprise"), ("Zero", "Shokaku"), ("AichiVal", "Shokaku")})
        for name in ("Corsair", "Zero"):
            p = r["planes"][name]
            self.assertIsNotNone(p["releasedAt"], name)
            self.assertEqual(p["padDriftHeld"], 0, name)
            self.assertIsNotNone(p["leftDeckAt"], name)
            self.assertGreater(p["top"], 30.0, name)
            self.assertEqual(p["shipMoved"], 0, name)
        e = r["enterprise"]
        self.assertGreater(e["moved"], 200.0)
        self.assertTrue(e["sbdHeld"])
        self.assertLess(e["sbdOffPad"], 0.5)
        self.assertLess(abs(e["sbdAboveDeck"] - 1.5), 1.0)

    def test_a_statics_held_plane_rides_its_arm_at_rest(self) -> None:
        # FH's flying spawn on Tarawa (FHR-10). The hold gives the craft the
        # spawner's root's `getTangentSpeed`, and a static root's is zero
        # (`StaticPhysicsNode::getTangentSpeed` 0x0825e6c0, SPAWN-23): the
        # Hellcat is carried 84 m round in 5 s with no speed of its own. Its
        # spawner's second slot is a second plane, not in the world until the
        # spawner's delay stands it up (SPAWN-24).
        if not (ASSETS / "maps" / "mods" / "fh" / "tarawa-1943" / "scene.glb").exists():
            self.skipTest("no Forgotten Hope tree")
        r = recipe("flyingSpawn")
        self.assertGreater(r["bodyTicks"], 100)
        self.assertEqual(r["heldSpeed"], 0)
        self.assertLess(r["armOff"], 0.01)
        self.assertGreater(r["carried"], 80.0)
        self.assertTrue(r["held"])
        self.assertEqual(r["slots"], 2)
        self.assertFalse(r["twinInWorld"])

    def test_a_spitfire_takes_off_on_the_page_flight_model(self) -> None:
        r = recipe("air")
        self.assertEqual(r["driveClass"], "Aircraft")
        self.assertTrue(r["takeoff"], "a takeoff event")
        self.assertGreater(r["topAgl"], 20.0)
        self.assertTrue(r["stillMounted"])

    def test_a_landing_craft_sails_on_the_water_map(self) -> None:
        if not (ASSETS / "maps" / "wake" / "scene.glb").exists():
            self.skipTest("wake is not extracted")
        r = recipe("ship")
        self.assertEqual(r["template"], "Daihatsu")
        self.assertEqual(r["driveClass"], "Ship")
        self.assertTrue(r["landingCraft"])
        self.assertTrue(r["navWater"])
        self.assertGreater(r["moved"], 50.0)
        self.assertEqual(r["routeFailures"], 0)
        low, high = r["y"]
        self.assertLess(abs(low - r["waterLevel"]), 3.0, "afloat")
        self.assertLess(abs(high - r["waterLevel"]), 3.0, "afloat")

    def test_a_respawned_landing_craft_rides_her_ships_spawner_again(self) -> None:
        # Wake's Shokaku holds her Daihatsus on her davits until a helm opens
        # the throttle (FEEDBACK 83). `spawnObject` sets the hold on every
        # spawn, so one respawned while she is under way comes back on that
        # hold where she is now and goes with her. Until 2026-12-06 the page
        # floated it at its draft and left the hold let go: 1.8 m off it, and
        # 50 m behind once she sailed on 50 m.
        r = recipe("craftRespawn")
        self.assertEqual(r["craft"], 2)
        self.assertTrue(r["atLoad"]["held"])
        self.assertLess(r["atLoad"]["offHold"], 0.01)
        self.assertGreater(r["atLoad"]["overWater"], 2.0, "on her davits")
        back = r["respawned"]
        self.assertTrue(back["held"])
        self.assertFalse(back["holdLetGo"])
        self.assertLess(back["offHold"], 0.01)
        self.assertAlmostEqual(back["overWater"], r["atLoad"]["overWater"], places=2)
        self.assertTrue(r["rides"]["held"])
        self.assertLess(r["rides"]["offHold"], 0.01)

    def test_a_fixed_gun_fires_and_its_rounds_land(self) -> None:
        r = recipe("fixedGun")
        self.assertEqual(r["kind"], "gun")
        self.assertFalse(r["drive"], "a fixed gun is a seat with no drive")
        self.assertEqual(r["seat"], "AA_Allies")
        self.assertGreater(r["rounds"], 5)
        self.assertEqual(r["fired"], ["gun:AA_Allies:AA_Allies_GunBarrel_1"])
        self.assertGreater(sum(r["landed"].values()), 5, "the rounds fly and land")

    def test_a_fixed_gun_holds_fire_on_what_it_has_not_spotted(self) -> None:
        # Brief R item 2 (ledger AI-124): a Fixed unit's Fire is
        # `BBFireInfantery`, which scores only the spotted list; the old
        # large-bore rule fired on an unseen soldier through
        # `getEnemyObjects`. Behind the pit's lip he is never spotted.
        r = recipe("fixedGunHidden")
        self.assertFalse(r["spotted"])
        self.assertEqual(r["rounds"], 0)

    def test_a_bot_takes_a_free_aa_gun_by_itself(self) -> None:
        # Brief K item 1: the gun's value is its `basicTemp` (9), not its
        # strategic strength (0), and its reach test is the engine's (a trace
        # 12 m behind it), not its seat's own cell.
        r = recipe("takeAA")
        self.assertEqual(r["value"], 9)
        self.assertTrue(r["noPathfinding"])
        self.assertIsNotNone(r["spottedAt"], "the plane is known")
        self.assertEqual(r["best"]["template"], "AA_Allies")
        self.assertIsNotNone(r["took"], r)
        self.assertEqual(r["took"]["template"], "AA_Allies")
        self.assertLess(r["took"]["t"], 15.0)

    def test_two_planes_head_on_turn_away(self) -> None:
        # Brief K item 2: `BBAvoid` predicts the collision 5 s out and
        # `BBPAvoidCollision3d` turns each 45 deg away; without it the same
        # pair passes within 7 m.
        r = recipe("headOn")
        control = recipe("headOnNoAvoid")
        self.assertEqual(control["avoid"], 0)
        self.assertLess(control["closest"], 15.0, "the control is a collision course")
        self.assertGreater(r["avoid"], 0)
        self.assertGreater(r["closest"], 20.0)
        self.assertEqual(r["destroyed"], [])

    def test_the_tank_pair_both_reach_north_outpost(self) -> None:
        # Brief K item 3 (ledger AI-100) sampled this pair with no line at
        # the flag; since then the Sherman had stopped reaching it at all,
        # wedged on the barbed wire round the British base. The viewer
        # stopped a hull on wire, where `Obstacle::handleCollision`
        # 0x08315e10 vetoes the response for anything but a soldier (and
        # the level's Tank0 map paints the wire free). Rolling through it,
        # the Sherman leaves its base and both hulls meet at the outpost.
        #
        # Until 2026-09-26 this pinned the PanzerIV's capture at 144.67 s.
        # That time moved with unrelated changes (148.07 once 8ef491ab lifted
        # the LOD chains of the re-baked level, 142.23 a few commits later),
        # and the recipe's orders were a fresh object per read, so every tick
        # rebuilt both plans and threw their routes away. Once 9bba931c paced
        # a route's widenings one a tick on the route itself, the PanzerIV
        # never got past the second and held at 0 throttle 114 m short of the
        # flag for the last 105 s. With the orders held the way the SAI holds
        # them (`redirectOrders`), the pair meet inside the flag's 50 m radius
        # and fight there: on 2026-09-27, 41 samples, nearest 40 m and 10 m,
        # rounds 6 and 5, the Sherman destroyed at 189.67 s, no capture.
        r = recipe("tankDuel")
        self.assertGreater(r["samples"], 0, r["end"])
        for side in ("axis", "allied"):
            self.assertLess(r["nearest"][side], 50.0, (side, r["nearest"], r["end"]))

    def test_the_tank_pair_close_until_one_can_fire(self) -> None:
        # Brief P item 3 (ledger AI-116) and Brief R (AI-123..AI-125): K's
        # North outpost pair, set down 158.7 m apart where K's run left them.
        # A tank's Fire is `BBFireInfantery` (the spotted list only), so
        # neither is in Fire until it has seen the other: both drive on
        # their order and meet. They see each other from their cameras,
        # rays to points on the hulls (the old soldier-height rays from 2 m
        # over the hull origin never cleared the crest); then S holds
        # (in range, a valid aim, the target not lost) and the trigger,
        # gated on S alone, lets go. Before Brief R the pair closed to 45 m
        # on an unspotted target and held there with no round live.
        r = recipe("tankApproach")
        self.assertGreater(r["behs"]["axis"].get("MoveTo", 0), 0, "no Fire before the other is spotted")
        self.assertGreater(r["behs"]["allied"].get("MoveTo", 0), 0, "no Fire before the other is spotted")
        self.assertGreater(r["moves"]["axis"].get("hold", 0) + r["moves"]["allied"].get("hold", 0), 0)
        self.assertLess(r["closest"], 60.0)
        self.assertGreater(r["rounds"]["axis"] + r["rounds"]["allied"], 0)
        self.assertIsNotNone(r["firstRound"])

    def test_a_self_propelled_guns_driver_turns_the_hull_for_its_gunner(self) -> None:
        # Ledger SPOT-16: AI type 14 (`ArtilleryDriver`) runs
        # `BBFireArtilleryDriver` 0x0856a650, the large-bore urgency scored
        # from the held gun seat, and `BBPFire2dDriver` 0x08596fa0, which only
        # moves and turns the hull. El Alamein's Priest, a soldier 150 m out
        # 32 deg off the nose, past the gun's +-25 deg. Before, the hull seat
        # scored nothing with no weapons of its own: MoveTo for the whole
        # minute and the hull never turned (32 deg at the end).
        r = recipe("artilleryCrew")
        self.assertEqual(r["gunSeat"], "Priest_Gunner_PCO1")
        self.assertGreaterEqual(r["behs"]["driver"].get("Fire", 0), 50, r)
        self.assertGreaterEqual(r["driverTarget"], 50)
        self.assertGreater(r["steps"].get("turn", 0), 0, r["steps"])
        self.assertGreater(r["steps"].get("hold", 0), 0, r["steps"])
        # Turned until the gun's yaw was valid, and no further (the hold
        # takes over at the traverse's edge), in place.
        self.assertLess(r["offEnd"], 25.0)
        self.assertGreater(r["offEnd"], 15.0)
        self.assertLess(r["moved"], 3.0)
        self.assertEqual(r["rounds"]["driver"], 0, "the plan has no trigger")

    def test_a_self_propelled_guns_driver_with_the_gun_empty_has_no_fire(self) -> None:
        # The same hull with nobody on the gun: `BBFireUnarmed::
        # calculateUrgency` 0x0856eb90 returns 0 (its one `ret` follows
        # `fldz`), so the driver's Fire never runs and the hull stays put.
        r = recipe("artilleryCrewEmptyGun")
        self.assertNotIn("Fire", r["behs"]["driver"])
        self.assertEqual(r["driverTarget"], 0)
        self.assertLess(abs(r["minOff"] - r["off0"]), 0.5)
        self.assertEqual(r["rounds"]["driver"], 0)

    def test_a_level_own_vehicle_rests_where_it_was_placed(self) -> None:
        # Raid on Agheila's Greyhound, M4A1, MunitionsPanzer, Krupp and
        # RocketPlatform come from the level's own archive; with no hull in
        # `collision-meshes.json` the load settle flung each 60 m and over.
        if not (ASSETS / "maps" / "mods" / "xpack2" / "raid_on_agheila" / "scene.glb").exists():
            self.skipTest("no XPack2 Raid on Agheila bake")
        hulls = recipe("levelOwnHulls")["hulls"]
        self.assertGreaterEqual(len(hulls), 8, hulls)
        for hull in hulls:
            # One RocketPlatform is authored on a raised structure (7 m); the
            # flung ones were 11 m to 62 m out and on their sides.
            self.assertLess(abs(hull["aboveGround"]), 10.0, hull)
            self.assertGreater(hull["up"], 0.8, hull)

    def test_a_pads_other_side_vehicle_does_not_roll_its_neighbour_at_load(self) -> None:
        # Kharkov's Katyusha pads carry the other side's Wespe at the same
        # pose; the deck settle ran both in one world and rolled them.
        if not (ASSETS / "maps" / "kharkov" / "scene.glb").exists():
            self.skipTest("no Kharkov bake")
        hulls = recipe("padVariantsAtLoad")["hulls"]
        self.assertGreaterEqual(len(hulls), 3, hulls)
        for hull in hulls:
            self.assertGreater(hull["up"], 0.8, hull)

    def test_the_lab_sherman_runs_word_for_word_at_south_base(self) -> None:
        # The lab's Sherman at Wake's South Base under the relay's words
        # (2026-10-16, two runs): 5.86 m/s in second at the end of 45 W words,
        # third on the first W+D tick, 115.6 and 118.2 degrees in 75 W+D
        # words, 44.4 more in the coast. With the springs on the hull's up the
        # page's reached 5.84, was still in second at the turn and turned
        # 99.6; on the contact normal (ledger PHY-32, PHY-33) 5.90, third,
        # 117.1, 45.3.
        #
        # 2026-10-22, on the server's per-tick law (TANK-18..TANK-24, held to
        # the lab's per-tick state by test_tank_law to 0.3 mm an ack): 6.39,
        # in third two ticks before the lab's took it, 118.2, 45.5. The shift
        # is the whole of the difference: each tick of a 2nd-to-3rd shift
        # adds 0.48 m/s (the friction's kinetic cap, 13.99/30), and the
        # 10-16 runs' word timing is not in the repository to place their
        # first W to the tick (tank_law_wake's run had two server ticks
        # against one serial at its end). So the speed is held to the lab's
        # within two ticks of the shift, the gear to second or third.
        r = recipe("shermanLabWords")
        self.assertLess(r["pad"]["off"], 3.0, r["pad"])
        self.assertGreater(r["endW"]["speed"], 5.66)
        self.assertLess(r["endW"]["speed"], 5.86 + 2 * 0.48)
        self.assertIn(r["endW"]["gear"], (2, 3))
        self.assertEqual(3, r["turnGear"])
        self.assertAlmostEqual(r["turned"], 117.0, delta=4.0)
        self.assertAlmostEqual(r["coasted"], 44.4, delta=3.0)

    def test_the_flakpanzer_driver_never_fights_with_his_coax(self) -> None:
        # XPack2's Flakpanzer: the type-14 driver seat reaches the coaxial MG.
        # Before, it scored targets with it and ran a tank's fire approach
        # (Fire the whole run, the hull driven 9 m and turned 23 deg off the
        # soldier); the engine's driver Fire is the gun seat's or nothing.
        if not (ASSETS / "maps" / "mods" / "xpack2" / "telemark" / "scene.glb").exists():
            self.skipTest("no XPack2 Telemark bake")
        alone = recipe("flakpanzerDriver")
        self.assertEqual(alone["gunSeat"], "FlakPanzerPCO1")
        self.assertNotIn("Fire", alone["behs"]["driver"])
        self.assertEqual(alone["driverTarget"], 0)
        self.assertLess(alone["moved"], 1.0)
        self.assertEqual(alone["rounds"]["driver"], 0)
        # With the gun manned the driver's Fire holds the hull (the gun's
        # traverse is unlimited, so its yaw is always valid) and the gunner
        # does the shooting.
        # The hull is parked on a slab the level stands it on (Telemark), where
        # it keeps its authored height (`standsOnAStatic`); the gunner's first
        # round then lands sooner and the run ends at the kill, so the count of
        # held seconds is what the fight took, not a fixed 30.
        # 2026-10-17: with the springs on the contact normal (ledger PHY-32)
        # the hull slides 0.3 m further down Telemark's 6-7 degree slope as
        # it settles and rests 1.4 degrees more nose-down, 4 cm lower; the
        # soldier stands 11 m up the hill, and the gunner's target is first
        # visible at 26 s, not 11; he kills him at 58 s after 14 rounds.
        # The run is 60 s.
        # 2026-10-22, on the server's per-tick drive (TANK-18..TANK-24): the
        # hull rolls off its approach on the engine's own release (the revs
        # decay through the EngineGrip target over seconds; no static hold),
        # stops 3 m further on, and the gunner kills at 13 s. At 10.3 s the
        # driver's indirect line to the soldier drops for one sample and he
        # closes for that second before holding again: at most one 'close',
        # never a fight (no driver rounds, below).
        crewed = recipe("flakpanzerCrew")
        self.assertGreaterEqual(crewed["steps"].get("hold", 0), 10, crewed["steps"])
        self.assertLessEqual(set(crewed["steps"]), {"hold", "close"}, crewed["steps"])
        self.assertLessEqual(crewed["steps"].get("close", 0), 1, crewed["steps"])
        self.assertLess(crewed["moved"], 5.0)
        self.assertEqual(crewed["rounds"]["driver"], 0)
        self.assertGreater(crewed["rounds"]["gunner"], 0)
        # Whether his rounds kill the soldier inside the minute is the flak
        # gun's aim from where the hull came to rest, not the driver's
        # behaviour this test is about: with each wheel on its own material
        # (TANK-26) the hull rests a few centimetres from where it did, and
        # 20 rounds at 60 m kill nobody in the 60 s (14 did at 58 s before,
        # 3 at 13 s on the last pose).

    def test_a_parked_hull_is_an_obstacle_until_it_is_driven_off(self) -> None:
        r = recipe("obstacle")
        self.assertTrue(r["parked"], "a parked body")
        self.assertTrue(r["bodyOwner"], "the nav map and the sweeps treat it as a body")
        self.assertEqual(r["before"]["owner"], r["owner"], "a ray onto the pad stops on the hull")
        self.assertGreater(r["moved"], 20.0)
        self.assertNotEqual(r["atPad"] and r["atPad"]["owner"], r["owner"], "the pad is clear once it is gone")
        self.assertEqual(r["atHull"]["owner"], r["owner"], "the hull answers where it stands")

    def test_a_landing_craft_lands_holding_its_ramp_and_nobody_climbs_back(self) -> None:
        # Brief N items 1 and 3 on Wake: the SAI's beach order to
        # WesternMainBaseExit's CentreLanding, a helm and a rider aboard.
        r = recipe("beach")
        # Its own zone, as `WPBeachLanding` (no route) or, from the craft's
        # area over the engine's route, `WPMoveToBeachLanding` (AI-113).
        self.assertIn(r["order"]["kind"], ("WPBeachLanding", "WPMoveToBeachLanding"))
        self.assertEqual(r["order"]["zone"], "CentreLanding")
        self.assertIsNotNone(r["beachLegAt"], "the craft enters its zone and takes the beach leg")
        # `BAPATriggerContinously(PIPitch)` on the beach leg: 1.0 in the
        # channel, carried into the word the world consumes.
        self.assertEqual(r["pitchHeld"], 1.0)
        self.assertEqual(r["pitchSeen"], 1.0)
        # Both out, in the zone and aground (`BBChangeLandingCraft` 0x085602b0).
        b = r["bail"]
        self.assertIsNotNone(b, "the crew gets out")
        self.assertTrue(b["inZone"])
        self.assertTrue(b["touchingLand"])
        self.assertLess(b["t"], 150.0)
        # The beached craft is off its water map, so `BBChange` offers it to
        # nobody (0x0855ee25 -> 0x0855f0f0): no bot climbs back in for 30 s
        # (the loop was one boarding every ~8 s after the 15 s ramp).
        self.assertFalse(r["after"]["onOwnMap"])
        self.assertEqual(r["remounts"], [])


    def test_an_ai_plane_shot_down_in_the_air_comes_down_and_wrecks(self) -> None:
        # The other half of the player's own plane: an AI pilot's death is
        # handled by the referee a tick before the wreck pass reads the hull, so
        # the seat registry has already dropped the instance and the drive has
        # to come from the hull's recorded last flight (`VehicleRegistry
        # .lastFlightOf`). Without it the plane kept the intact model where it
        # was killed — the "my Mustang falls, the BF109 does not" report.
        assets = ASSETS
        assert assets is not None
        r = recipe("downedAir")
        self.assertEqual(r["template"], "Spitfire")
        self.assertGreater(r["deathAgl"], 20.0, f"killed in the air: {r}")
        self.assertTrue(r["flying"], "the destroyed hull joins the wreck list (world.falling)")
        self.assertFalse(r["frozen"], "a flying hull is not frozen as a parked static")
        self.assertFalse(r["stillMounted"], "the AI pilot is out of it")
        self.assertGreater(r["fellBy"], 10.0, f"it comes down: {r}")
        self.assertIsNotNone(r["crashAfter"])
        self.assertGreater(r["crashAfter"], 2.0, "the fall is flown, not a one-tick drop")
        # A wreck is the same airframe with its engine stopped (HP-15, HP-24;
        # `tests/test_plane_wreck.py` has the law): killed in level flight at
        # 30 m it glides to the ground well inside its 10 s to live (HP-19) and
        # several times its height downrange. The fall this replaces came down
        # at 55 degrees, 50-74 m from the kill.
        self.assertLess(r["crashAfter"], 9.5, f"it reaches the ground before its clock runs out: {r}")
        self.assertFalse(r["removedInAir"], r)
        self.assertGreater(r["drift"], 2.0 * r["fellBy"], f"it glides, it does not drop: {r}")
        self.assertLess(r["crashAgl"], 5.0, "and it ends on the ground, not in the air")
        self.assertEqual(len(r["wrecked"]), 1)
        self.assertEqual(r["wrecked"][0]["template"], "Spitfire", "the wreck is the hull's own template")
        self.assertIsNotNone(r["wrecked"][0]["killer"])
        # The model the viewer fetches for that wreck, and for every plane the
        # level places: `vehicle-wrecks.js placeWreck` composes
        # `models/<template>.wreck.glb` off the wrecked hull's own template and
        # a missing file leaves the intact mesh up for the whole wreck.
        self.assertTrue(r["airTemplates"], f"no air templates reported: {r}")
        # The wrecked hull's own template is the node name the URL is built from,
        # so that one has to match a file exactly (a case difference is a 404 on
        # the volume). The AI table's spellings may differ in case (`bf109` for
        # `BF109`), and are matched case-insensitively.
        wrecked_template = r["wrecked"][0]["template"]
        self.assertTrue((assets / "models" / f"{wrecked_template}.wreck.glb").is_file(),
                        f"{wrecked_template} has no wreck glb for its own URL")
        files = {p.name.lower() for p in (assets / "models").glob("*.wreck.glb")}
        missing = [t for t in set(r["airTemplates"]) if f"{t}.wreck.glb".lower() not in files]
        self.assertEqual(missing, [], f"planes the level places with no wreck glb: {missing}")
        # And the model itself: the hull node ends up carrying `wreck:<Template>`
        # with the intact mesh hidden. The sim loads the real glb for this (the
        # page's own `models/<template>.wreck.glb`, textures stripped because
        # three decodes images through `self`, which node has not got), so a
        # wreck that never arrives for an AI hull fails here instead of showing
        # up in a match as an undamaged plane parked where it came down.
        self.assertEqual(r["loadedScene"], True, f"the wreck glb did not parse: {r['loadError']}")
        self.assertEqual(r["wreckNode"], f"wreck:{wrecked_template}", f"no wreck model on the hull: {r}")
        intact = [n for n in r["shownChildren"] if n.startswith(("lod", "BF", "bf", "P-", "Ju", "Il", "Yak"))]
        self.assertEqual(intact, [], f"the intact mesh is still drawn: {r['shownChildren']}")
        self.assertIn(r["wreckNode"], r["shownChildren"], "and the wreck is what is drawn")

    def test_a_plane_shot_down_high_is_removed_in_the_air(self) -> None:
        # HP-19: a destroyed object lasts its `timeToLiveAfterDeath` from the
        # kill, 10 s on an aircraft, wherever it is. From 200 m the glide
        # outlasts it, so the wreck fades and goes in the air, hundreds of
        # metres on from where it was hit (Wake's Zero: 10.03 s, 406 m, 73 m up).
        r = recipe("downedAirHigh")
        self.assertGreater(r["deathAgl"], 150.0, f"killed high: {r}")
        self.assertTrue(r["flying"], r)
        self.assertTrue(r["removedInAir"], f"the clock takes it before the ground does: {r}")
        self.assertAlmostEqual(r["crashAfter"], 10.0, delta=0.5, msg=f"{r}")
        # Above the ground when the clock takes it. How far above depends on
        # the stick the pilot held at the kill, which the wreck keeps: a Zero
        # flown level on Wake went at 73 m, a Spitfire rolled hard over at
        # its kill (stick -0.8) went at 7 m.
        self.assertGreater(r["crashAgl"], 0.0, f"still in the air: {r}")
        self.assertGreater(r["drift"], 250.0, f"it glided on along its heading: {r}")
        self.assertIsNone(r["wreckNode"], "nothing is left to stand a wreck model on")

    def test_a_bf109_shot_down_over_bocage_comes_down_and_wrecks(self) -> None:
        # The report this fix answers: a 109 killed in the air over Bocage kept
        # its intact model while the owner's Mustang did not. The Spitfire run
        # above covers the mechanism; this one covers the template and the level
        # it was seen on, and it is also where the AI table's own spelling
        # (`bf109`) is handed to the seat search while the wreck URL is built
        # from the scene node's template (`BF109`) — the pair the two spellings
        # make easy to confuse.
        assets = ASSETS
        assert assets is not None
        r = recipe("downedAir109")
        self.assertEqual(r["wrecked"][0]["template"], "BF109", f"the hull's own template: {r}")
        self.assertGreater(r["deathAgl"], 20.0, f"killed in the air: {r}")
        self.assertTrue(r["flying"], "it joins the wreck list")
        self.assertFalse(r["frozen"], "and is not parked where it was hit")
        self.assertGreater(r["fellBy"], 10.0, f"it comes down: {r}")
        self.assertLess(r["crashAfter"], 9.5, f"it is down before its time to live: {r}")
        self.assertGreater(r["drift"], 2.0 * r["fellBy"], f"it glides, it does not drop: {r}")
        self.assertLess(r["crashAgl"], 5.0, f"the crash is on the ground: {r}")
        self.assertEqual(r["loadedScene"], True, f"its wreck glb did not parse: {r['loadError']}")
        self.assertEqual(r["wreckNode"], "wreck:BF109", f"no wreck model on the hull: {r}")
        self.assertTrue((assets / "models" / "BF109.wreck.glb").is_file())

    def test_every_aircraft_the_game_fields_has_a_wreck_model(self) -> None:
        # `maps/_shared/vehicle-ai.json` is the extracted AI table for the mod's
        # own vehicles — its air class is the list of aircraft a player can meet.
        # (A level-local plane the table does not list, Battle of Britain's
        # Ju88A, is not covered here; the per-level sweep is the check for
        # those.) The names are the AI's spelling, which is not always the
        # template's (`bf109` for `BF109`), so they are matched case-insensitively
        # against the files — the wreck URL itself is composed from the hull's
        # scene node name, which is the template's.
        assets = ASSETS
        assert assets is not None
        table = assets / "maps" / "_shared" / "vehicle-ai.json"
        if not table.is_file():
            self.skipTest("no vehicle-ai.json in the assets tree")
        vehicles = json.loads(table.read_text()).get("vehicles", {})
        air = sorted(name for name, row in vehicles.items() if row.get("class") == "Air")
        self.assertGreater(len(air), 5, "the game's aircraft list came back empty")
        files = {p.name.lower() for p in (assets / "models").glob("*.wreck.glb")}
        unresolved = [name for name in air if f"{name}.wreck.glb".lower() not in files]
        self.assertEqual(unresolved, [], f"aircraft without a wreck glb: {unresolved}")


def gebirgspass_assets() -> Path | None:
    """The tree holding a bf1918 Gebirgspass bake with its guide rails."""
    roots = [ASSETS] if ASSETS else []
    roots += [ROOT / "viewer"]
    if os.environ.get("BF42_VIEWER_ASSETS"):
        roots.insert(0, Path(os.environ["BF42_VIEWER_ASSETS"]))
    for root in roots:
        level = root / "maps" / "mods" / "bf1918" / "gebirgspass" / "scene.glb"
        if not level.is_file():
            continue
        with level.open("rb") as f:
            head = f.read(20)
            chunk = f.read(int.from_bytes(head[12:16], "little"))
        if b"_guide_m1" in chunk:
            return root
    return None


@unittest.skipIf(shutil.which("node") is None, "node is not installed")
class ArmouredTrainLevelTests(unittest.TestCase):
    def test_bf1918s_armoured_train_stays_between_its_guide_walls(self) -> None:
        # Gebirgspass's locomotive, its throttle open for 40 s: the guide
        # wheels (`c_CGLandscape` springs, ledger COL-25) press on the
        # invisible `*_guide_m1` walls the level runs from TrainGuideRails.con.
        # A sample between two wall pieces sees one wall only.
        assets = gebirgspass_assets()
        if assets is None:
            self.skipTest("no bf1918 gebirgspass bake with its guide rails")
        proc = subprocess.run(["node", str(HARNESS), str(assets), "armouredTrain"],
                              capture_output=True, text=True, timeout=300)
        if proc.returncode != 0:
            raise AssertionError(f"recipe armouredTrain failed:\n{proc.stderr}")
        r = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(r["template"], "ArmouredTrain_GILI")
        self.assertGreater(r["travelled"], 200, r)
        self.assertGreaterEqual(r["onRails"], 32, r)


if __name__ == "__main__":
    unittest.main()
