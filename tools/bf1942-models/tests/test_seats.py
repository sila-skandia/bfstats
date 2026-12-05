"""`viewer/seats.js` under node: seat survey, occupancy and the manned-gun
aim/fire runtime, exercised with plain `THREE.Object3D` trees rather than a
real extracted glb.

Same pattern as `test_ground.py` — one node run producing a JSON blob, the
vendored three.js stood up as an importable `three` package so `seats.js`
imports byte-for-byte (the file under test is the file the page loads).
`seats.js` has no dependency on `flight.js`/`wheeled-vehicle.js`/a GLTFLoader by
design (`VehicleOccupancy`'s `classes` are dependency-injected — see its own
doc), so unlike `test_ground.py` nothing else needs copying alongside it.

The Defgun/Sherman node shapes the harness builds are transcribed from
BRIEFING2.md's own scene survey (control tags, EntryPoint radii, rig axes,
FireArms stats) — the real glb is not in the repository, but this is the same
shape `bf42/assemble.py`/`con.py` produce for both.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

ROOT = Path(__file__).resolve().parents[1]
VIEWER = ROOT / "viewer"
HARNESS = Path(__file__).resolve().parent / "test_seats_harness.mjs"

MODULES = {
    "seats.js": VIEWER / "seats.js",
    "seat-survey.js": VIEWER / "seat-survey.js",
    "camera-pivot.js": VIEWER / "camera-pivot.js",
    "turret-rig.js": VIEWER / "turret-rig.js",
    "rest-pose.js": VIEWER / "rest-pose.js",
    "vehicle-occupancy.js": VIEWER / "vehicle-occupancy.js",
    "entry-points.js": VIEWER / "entry-points.js",
    "spawned-craft.js": VIEWER / "spawned-craft.js",
    "drive-history.js": VIEWER / "drive-history.js",
    "fire-state.js": VIEWER / "fire-state.js",
    # fire-state.js runs a seat gun's cone (XHIT-15).
    "deviation.js": VIEWER / "deviation.js",
    # `bomb-release.js` (the salvo arithmetic, the release speed and the
    # drag law) and `torpedo-run.js` (an aircraft torpedo's water run),
    # both reached through gunfire.js / seats.js.
    "bomb-release.js": VIEWER / "bomb-release.js",
    "torpedo-run.js": VIEWER / "torpedo-run.js",
    # `seat-dots.js` is `seatDots()`'s state resolution, imported by
    # `seats.js`.
    "seat-dots.js": VIEWER / "seat-dots.js",
    # `gunfire.js` and the four modules it imports, so the rate-of-fire
    # cadence below is measured against the real `GunFire.advance`/`setFiring`
    # the page loads rather than a re-implementation of them in the harness.
    "gunfire.js": VIEWER / "gunfire.js",
    "round-visuals.js": VIEWER / "round-visuals.js",
    "round-impact.js": VIEWER / "round-impact.js",
    "projectile-flight.js": VIEWER / "projectile-flight.js",
    "round-launch.js": VIEWER / "round-launch.js",
    # round-launch.js builds a rocket's motor (features/rocket-flight).
    "rocket-motor.js": VIEWER / "rocket-motor.js",
    "engine-revs.js": VIEWER / "engine-revs.js",
    "proximity-fuse.js": VIEWER / "proximity-fuse.js",
    "gun-groups.js": VIEWER / "gun-groups.js",
    "gun-recoil.js": VIEWER / "gun-recoil.js",
    "loaded-rounds.js": VIEWER / "loaded-rounds.js",
    "camera-dof.js": VIEWER / "camera-dof.js",
    "gun-cycle.js": VIEWER / "gun-cycle.js",
    "fire-timer.js": VIEWER / "fire-timer.js",
    "idle-vehicle.js": VIEWER / "idle-vehicle.js",
    "world-collider.js": VIEWER / "world-collider.js",
    "static-index.js": VIEWER / "static-index.js",
    "collision-meshes.js": VIEWER / "collision-meshes.js",
    "drivable-mask.js": VIEWER / "drivable-mask.js",
    "collision-materials.js": VIEWER / "collision-materials.js",
    "heightfield.js": VIEWER / "heightfield.js",
    "physics.js": VIEWER / "physics.js",
    "walking-body.js": VIEWER / "walking-body.js",
    "rigid-body.js": VIEWER / "rigid-body.js",
    "soldier-resolve.js": VIEWER / "soldier-resolve.js",
    "deck-carry.js": VIEWER / "deck-carry.js",
    "soldier-pose.js": VIEWER / "soldier-pose.js",
    "soldier-locomotion.js": VIEWER / "soldier-locomotion.js",
    "point-body.js": VIEWER / "point-body.js",
    "fixed-step.js": VIEWER / "fixed-step.js",
    "parachute.js": VIEWER / "parachute.js",
    "effects-core.js": VIEWER / "effects-core.js",
    "projectile-damage.js": VIEWER / "projectile-damage.js",
    "crash-damage.js": VIEWER / "crash-damage.js",
    "contact-response.js": VIEWER / "contact-response.js",
    "node_modules/three/three.module.js": VIEWER / "vendor" / "three.module.js",
}
THREE_PACKAGE = json.dumps({
    "name": "three", "version": "0.0.0", "type": "module",
    "main": "three.module.js", "exports": "./three.module.js",
})


def run_harness() -> dict:
    if shutil.which("node") is None:
        raise unittest.SkipTest("node is not installed")
    for source in MODULES.values():
        if not source.exists():
            raise unittest.SkipTest(f"{source.name} is not in the tree")
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        for name, source in MODULES.items():
            target = work / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
        (work / "node_modules" / "three" / "package.json").write_text(THREE_PACKAGE)
        (work / "package.json").write_text('{"type":"module"}\n')
        shutil.copyfile(HARNESS, work / "harness.mjs")
        proc = subprocess.run(
            ["node", str(work / "harness.mjs")],
            capture_output=True, text=True, timeout=300)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


class SeatsModuleTests(unittest.TestCase):
    results: dict

    @classmethod
    def setUpClass(cls) -> None:
        cls.results = run_harness()

    # --- classification (GUN-10, verify-r6.md) ------------------------------

    def test_a_ships_landing_craft_is_split_off_as_its_own_vehicle(self) -> None:
        # `HatsuzukiDaihatsuSpawner` & co.: the engine spawns the craft as an
        # object of its own; the exporter bakes it under the ship. Since
        # 63a5bbe6b (FEEDBACK 83) the craft rides her ship's spawner until its
        # helm opens the throttle, as a deck aircraft does, so it is held.
        c = self.results["spawnedCraft"]
        self.assertEqual(c["craftParent"], "spawners")
        self.assertEqual(c["seatParent"], "Hatsuzuki")
        self.assertEqual(c["drift"], 0)
        self.assertEqual(c["craftHoldHost"], "Hatsuzuki")

    def test_a_carriers_deck_aircraft_is_split_off_and_held(self) -> None:
        # Brief Q: `Enterprise_corsairSpawner` / `ShokakuZeroSpawner` spawn the
        # plane as an object of its own (`ObjectSpawner::spawnObject`
        # 0x083140a0); a nested VCAir PCO with mass leaves the ship, its own
        # gunner seat (no mass) goes with it, and the spawner's hold keeps the
        # ship and the pose on her, which follows her when she moves.
        c = self.results["spawnedCraft"]
        self.assertEqual(c["moved"], ["Daihatsu", "Zero", "MH-53", "AV-8A"])
        self.assertEqual(c["planeParent"], "spawners")
        self.assertEqual(c["gunnerParent"], "Zero")
        self.assertEqual(c["planeDrift"], 0)
        self.assertEqual(c["roots"], ["AV-8A", "Daihatsu", "Hatsuzuki", "MH-53", "Zero"])
        self.assertEqual(c["holdHost"], "Hatsuzuki")
        self.assertLess(c["heldOffDeck"], 1e-9)

    def test_a_spawner_that_says_hold_object_0_holds_nothing(self) -> None:
        # DC's Nimitz MH-53 and UH-60 pads and the Enterprise's Harrier pads
        # write `holdObject 0`: the craft is free from the first tick, where
        # the page once pinned it to the deck until its first engine turned.
        c = self.results["spawnedCraft"]
        self.assertIsNone(c["looseHold"])
        self.assertEqual(c["keptHoldHost"], "Hatsuzuki")

    def test_defgun_root_is_a_manned_gun(self) -> None:
        self.assertEqual("gun", self.results["classify"]["defgunRoot"])

    def test_sherman_root_is_a_tank(self) -> None:
        self.assertEqual("tank", self.results["classify"]["shermanRoot"])

    def test_sherman_hull_gunner_seat_is_a_manned_gun(self) -> None:
        self.assertEqual("gun", self.results["classify"]["shermanGunnerSeat"])

    def test_a_root_with_no_engine_motion_or_firearms_is_a_bare_seat(self) -> None:
        self.assertEqual("seat", self.results["classify"]["bareSeat"])

    def test_a_ship_helm_is_a_drive_seat(self) -> None:
        """`c_ETShip = 9` -- bit 0 set, so `PhysicsEngine::updatePhysics`
        (`0x0824cbb0`) runs the aircraft thrust body for it, and bit 3 adds the
        water rule. There is no ship propulsion code in the engine to be
        missing, so a helm was never honestly a passenger seat; `ship.js` is
        the drive model and `'ship'` is the kind."""
        self.assertEqual("ship", self.results["classify"]["shipRoot"])

    def test_a_hull_with_two_engine_types_is_driven_by_its_category(self) -> None:
        """Every Engine runs its own physics in the engine (a land engine
        returns at `updatePhysics`'s second instruction, `0x0824cc20`, and
        drives its springs; a `c_ETShip` pushes only under water,
        `0x0824cc89`), so the viewer's one drive per hull is picked by the
        hull's `setVehicleCategory` and the engine that model owns, not by
        the last Engine the walk meets."""
        kinds = self.results["mixedEngines"]
        self.assertEqual("tank", kinds["bmp2"])
        self.assertEqual("ground", kinds["brdm2"])
        self.assertEqual("ship", kinds["elco80"])
        self.assertEqual("air", kinds["huey"])
        self.assertEqual("tank", kinds["charB1"])
        # No driven spring in the tree: the land model has nothing to push.
        self.assertEqual("ship", kinds["lvt4"])
        self.assertEqual("ship", kinds["uncategorised"])

    def test_a_propeller_sled_drives_on_the_ground(self) -> None:
        """A `VCLand` hull whose only Engine is a `c_ETPlane` and which
        carries wheel springs and no `Wing` (FH's and FHSW's NKL26 aerosan)
        is a land hull pushed by its propeller (`AmphibiousKit`'s air screw),
        not an aeroplane: flown, it fell 373 m out of the behaviour audit's
        level flight (2026-10-28). A wing, a VCAir category or no wheel at
        all keeps the old answer."""
        kinds = self.results["propellerSled"]
        self.assertEqual("ground", kinds["nkl26"])
        self.assertEqual("air", kinds["winged"])
        self.assertEqual("air", kinds["gasExplosion"])
        self.assertEqual("air", kinds["wheelless"])
        self.assertEqual("air", kinds["vcair"])

    def test_a_ridden_rocket_flies_on_its_rocket_motor(self) -> None:
        """DC's Guided_Tomahawk (FA-29) is `VCAir` with a `c_ETRocket` and a
        `c_ETTorpedo` and no `c_ETPlane`: it is an aircraft, flown on the
        rocket motor (PHY-20), where it was a bare seat that hung at the
        Fletcher's barrel (2026-11-27). A torpedo motor alone does not fly."""
        kinds = self.results["mixedEngines"]
        self.assertEqual("air", kinds["tomahawk"])
        self.assertNotEqual("air", kinds["torpedoOnly"])

    def test_a_root_without_mobile_physics_runs_its_engine_and_never_moves(self) -> None:
        """PHY-17: `setPhysicsNodeComponent` (`0x081dd490`) gives a template
        whose `+0x70` bit 0 is clear a `StaticPhysicsNode`, whose update and
        every adder is a bare `ret`, so DC's `Nimitz_Static*`
        (`hasMobilePhysics 0`, a `c_ETShip` aboard) never moves; its Engine's
        own PhysicsEngine still runs, so the helm is a ship's that stands
        still (`ship.js` `staticBody`, `test_ship.py`). Until 2026-11-27 it
        was a bare seat and the helm was silent. A static root with no ship's
        engine drives nothing; vanilla's Enterprise is still a ship."""
        static = self.results["staticRoot"]
        self.assertEqual("ship", static["nimitzStatic"])
        self.assertTrue(static["drivable"])
        self.assertEqual("seat", static["staticPlane"])
        self.assertEqual(1, static["entries"])
        self.assertEqual("ship", static["enterprise"])
        self.assertEqual("ship", static["stampedMobile"])

    # --- seat order matches SEAT-24's own reading ---------------------------

    def test_root_is_always_seat_position_zero(self) -> None:
        # SEAT-24 (verify-r5.md): Sherman driver = setSelectKey PIMenuSelect1
        # (position 0, key 1); shermanBrowning_PCO1 = PIMenuSelect2 (position
        # 1, key 2). `order[0]` must be the root regardless of traversal.
        order = self.results["seatOrder"]
        self.assertEqual("Sherman", order[0])
        self.assertEqual("shermanBrowning_PCO1", order[1])

    def test_a_nested_pco_buckets_by_control_tag_not_by_its_own_node_name(self) -> None:
        # Confirmed against the live Wake scene headless this round: a second
        # Sherman instance's `shermanBrowning_PCO1` node is itself renamed
        # `shermanBrowning_PCO1_1` (scene-wide name disambiguation) while its
        # own descendants keep reporting the bare name as `control` --
        # bucketing the PCO by its own (possibly renamed) node name instead
        # split one seat into an empty `.node`-only half and a fully-armed
        # half with no `.node`, and pushed the real gunner to seat position 2.
        r = self.results["renamedGunnerNode"]
        self.assertEqual(["Sherman", "shermanBrowning_PCO1"], r["order"])
        self.assertTrue(r["gunnerSeatExists"])
        self.assertTrue(r["gunnerSeatHasNode"])
        self.assertEqual(["Browning"], r["gunnerSeatFireArms"])
        self.assertEqual(1, r["gunnerSeatAxisCount"])
        self.assertEqual("gun", r["gunnerKind"])

    # --- two PlayerControlObjects of one template are two seats -------------

    def test_a_second_pco_of_the_same_template_is_a_seat_of_its_own(self) -> None:
        r = self.results["twinDeckGuns"]
        self.assertEqual(["Ship", "ShipRearPCO", "ShipDeckMGPCO", "ShipDeckMGPCO#2"], r["order"])
        for seat, child, side in ((r["first"], 1, "left"), (r["second"], 2, "right")):
            self.assertEqual("ShipDeckMGPCO", seat["id"])
            self.assertEqual(child, seat["node"])
            # The seat, the camera, the traverse and the gun are those of its own mount, not both.
            self.assertEqual([child], seat["seatObjects"])
            self.assertEqual(child, seat["camera"])
            self.assertEqual([child], seat["yawPeers"])
            self.assertEqual(1, seat["fireArms"])
            self.assertEqual(side, seat["hud"])
            self.assertEqual("gun", seat["kind"])

    # --- every PlayerControlObject's own EntryPoint is found ----------------

    def test_findAllVehicleRoots_sees_the_bare_gun_and_the_tank(self) -> None:
        roots = self.results["entryPoints"]["roots"]
        self.assertIn("Defgun", roots)
        self.assertIn("Sherman", roots)
        # Only true PCO roots -- a nested seat is not its own root.
        self.assertNotIn("shermanBrowning_PCO1", roots)

    def test_listEntryPoints_tags_each_door_with_its_own_seat(self) -> None:
        entries = self.results["entryPoints"]["shermanEntries"]
        by_node = {e["node"]: e["seatId"] for e in entries}
        self.assertEqual("Sherman", by_node["ShermanEntry"])
        self.assertEqual("shermanBrowning_PCO1", by_node["ShermanEntry_2"])

    # --- pickNearest: round 3's second disclosed gap ------------------------
    # (SEAT-22's declaration-order convention applied to a tied door; see
    # verify-r5.md and the harness's own comment for the real Sherman/M3A1
    # numbers this is checked against.)

    def test_pickNearest_returns_null_on_an_empty_or_fully_disqualified_list(self) -> None:
        r = self.results["pickNearest"]
        self.assertIsNone(r["emptyIsNull"])
        self.assertIsNone(r["allDisqualifiedIsNull"])

    def test_pickNearest_breaks_an_exact_tie_by_declaration_order(self) -> None:
        r = self.results["pickNearest"]
        self.assertEqual("first", r["exactTieKeepsFirstDeclared"])
        # Order is `candidates`' own order, not always "the first id
        # alphabetically" -- swapping the two swaps which one is "first".
        self.assertEqual("second", r["exactTieKeepsFirstDeclaredReversed"])

    def test_pickNearest_is_not_swayed_by_the_sherman_s_own_measured_float_noise(self) -> None:
        # The actual bug this fixes: a plain `distance < best` compare lets a
        # candidate a few ULPs closer win regardless of declared order --
        # exactly the Sherman's driver/gunner door pair (~1.1e-13 m apart).
        r = self.results["pickNearest"]
        self.assertEqual("first", r["noiseAboveKeepsFirstDeclared"])
        self.assertEqual("first", r["noiseBelowKeepsFirstDeclared"])

    def test_pickNearest_breaks_a_four_way_tie_the_same_way(self) -> None:
        # M3A1's own shape: four passenger EntryPoints compose to a bit-exact
        # (zero-gap) tie at its one side door.
        self.assertEqual("a", self.results["pickNearest"]["fourWayTieKeepsFirstDeclared"])

    def test_pickNearest_still_prefers_a_genuinely_closer_candidate(self) -> None:
        # The tie-break must never mask a real difference -- only noise within
        # TIE_EPSILON is ignored, and TIE_EPSILON (1e-6 m) sits several orders
        # of magnitude below any real gap between two distinct doors.
        self.assertTrue(self.results["pickNearest"]["genuinelyCloserWinsRegardlessOfOrder"])

    def test_pickNearest_never_returns_a_radius_disqualified_candidate(self) -> None:
        self.assertEqual(
            "genuinelyFarther",
            self.results["pickNearest"]["disqualifiedNeverWinsOverAnyRealCandidate"],
        )

    def test_pickNearest_epsilon_is_far_above_measured_noise_and_far_below_a_real_gap(self) -> None:
        # Measured this round (scratchpad/t2/dump.json): the Sherman's own
        # tied doors differ by ~1.1457e-13 m; two genuinely different doors on
        # any vanilla vehicle are metres apart, not micrometres.
        epsilon = self.results["pickNearest"]["epsilon"]
        self.assertGreater(epsilon, 1.1457e-13 * 1000)
        self.assertLess(epsilon, 0.01)

    # --- VehicleOccupancy: drivetrain injection, seat switching -------------

    def test_ensureDrive_builds_lazily_through_the_injected_class(self) -> None:
        occ = self.results["occupancy"]
        self.assertTrue(occ["beforeDriveNull"])
        self.assertTrue(occ["driveIsFakeInstance"])
        self.assertEqual("tank", occ["rootKind"])

    def test_a_gunner_seat_gets_its_own_rig(self) -> None:
        # Was `test_turret_exists_only_for_a_gun_seat`, whose other half
        # asserted that a tank's ROOT never gets one. That was true of the
        # code and false of the game — see
        # `test_a_tanks_driving_seat_aims_its_own_main_gun`.
        occ = self.results["occupancy"]
        self.assertTrue(occ["gunnerTurretIsRig"])
        self.assertEqual(1, occ["gunnerAxisCount"])

    def test_active_fire_arms_scope_to_the_active_seat_only(self) -> None:
        self.assertEqual(["Browning"], self.results["occupancy"]["gunnerFireArms"])

    def test_a_tanks_driving_seat_aims_its_own_main_gun(self) -> None:
        # The defect this closes: `setActiveSeat` asked `classifySeat` for
        # `'gun'`, which is exactly the answer an Engine at the root takes
        # away, so a Sherman's driver got no aim rig — and `applyRig` re-posed
        # `ShermanTower`/`ShermanGunBase` to hull-forward every frame from a
        # surface table nothing writes `c_PIMouseLookX/Y` into. Both axes are
        # in our own extracted data and always were: a free 35 deg/s traverse
        # and a -20..+5 elevation, under the tank's OWN control.
        occ = self.results["occupancy"]
        self.assertEqual("tank", occ["rootKind"])
        self.assertTrue(occ["rootTurretIsRig"])
        self.assertEqual(["pitch", "yaw"], occ["rootTurretAxes"])
        self.assertTrue(occ["rootTurretFreeYaw"])

    def test_the_rig_claims_the_mouse_axes_and_leaves_the_steering_alone(self) -> None:
        # A seat can declare both. The V-100's driving seat carries a turret
        # and a steered front axle, and thirteen vehicles across vanilla and
        # the mods have that shape. The rig takes the two the mouse reaches
        # and no others; the steering bundles stay `applyRig`'s to pose.
        sel = self.results["aimAxisSelection"]
        self.assertEqual(["c_PIMouseLookX", "c_PIMouseLookY"], sel["aimInputs"])
        self.assertTrue(sel["mixedHasAim"])
        self.assertEqual(["pitch", "yaw"], sel["mixedRigAxes"])
        self.assertEqual(["c_PIMouseLookX", "c_PIMouseLookY"], sel["mixedRigInputs"])
        self.assertEqual(["V-100GunBase", "V-100Turret"], sel["mixedRigNodes"])

    def test_an_aim_axis_beats_a_non_aim_one_for_the_same_slot(self) -> None:
        # `surveyVehicle` keeps one bundle per axis NAME. First-wins handed
        # the V-100's `yaw` slot to whichever front wheel it traversed first
        # and left the turret unreachable; an axis the mouse actually reaches
        # now takes the slot from one it does not.
        self.assertEqual("V-100Turret",
                         self.results["aimAxisSelection"]["mixedYawSlotNode"])

    def test_a_steered_wheel_is_not_peered_under_the_turret(self) -> None:
        # Same-axis-same-input guard (Issue 4): the V-100's `yaw` slot winner
        # is the turret (`c_PIMouseLookX`), but the losing steered wheels
        # (`c_PIYaw`) must NOT be peered under it — otherwise every turret
        # `_apply` welds the front wheels to the turret angle. Replacement
        # still happens; only the peering is gated.
        sel = self.results["aimAxisSelection"]
        self.assertEqual(1, sel["mixedYawPeerCount"])
        self.assertEqual(["V-100Turret"], sel["mixedYawPeers"])

    def test_two_bundles_same_axis_and_input_are_both_peered(self) -> None:
        # Fletcher dual-turret shape (Issue 4): `Fletcher_cannon` +
        # `Fletcher_cannon_Front`, identical specs, same seat/axis/input.
        # Both land in `peers` and a single `TurretAxis` drives both. The
        # first bundle keeps the slot; the second is peered, not replacing.
        dual = self.results["dualTurret"]
        self.assertEqual(["Fletcher_cannon", "Fletcher_cannon_Front"],
                         dual["yawPeerNames"])
        self.assertEqual(2, dual["yawPeerCount"])
        self.assertEqual("Fletcher_cannon", dual["yawSlotNode"])
        self.assertEqual("c_PIMouseLookX", dual["yawSlotInput"])
        self.assertEqual(1, dual["singleRigAxis"])
        self.assertEqual(2, dual["rigPeerCount"])

    def test_a_single_rig_axis_drives_both_peers_together(self) -> None:
        dual = self.results["dualTurret"]
        self.assertTrue(dual["bothPeersMove"])
        self.assertTrue(dual["peersMoveTogether"])

    def test_peer_helpers_unwrap_winner_first_for_cameraRidesTurret(self) -> None:
        # `map.html` `cameraRidesTurret` needs every node one aim axis drives,
        # not just `axis.node`. `turretPeerNodes(seat, name)` /
        # `axisPeerNodes(entry)` unwrap the `{node, spec, peers}` shape.
        dual = self.results["dualTurret"]
        self.assertEqual(["Fletcher_cannon", "Fletcher_cannon_Front"],
                         dual["helperSeat"])
        self.assertEqual(["Fletcher_cannon", "Fletcher_cannon_Front"],
                         dual["helperAxis"])
        self.assertEqual(0, dual["helperMissingAxis"])

    def test_stationary_browning_pitch_prefers_the_movable_axis(self) -> None:
        # Point is first and declares pitch at maxSpeed 0; Rotation owns the
        # real elevation. Without a maxSpeed preference, elevation stays dead.
        sel = self.results["aimAxisSelection"]
        self.assertEqual("StationaryBrowningPoint", sel["browningYawNode"])
        self.assertEqual("StationaryBrowningRotation", sel["browningPitchNode"])

    def test_one_bundle_carries_the_traverse_and_the_elevation(self) -> None:
        # GUN-20: Forgotten Hope's tripod MG42 binds yaw and pitch on ONE
        # RotationalBundle. Each axis is its own servo, and the bundle is
        # posed from both angles at once; the second axis written used to
        # replace the first, so the gun elevated and never panned.
        two = self.results["twoAxisBundle"]
        self.assertEqual(["yaw:StationaryMG42PointRotation",
                          "pitch:StationaryMG42PointRotation"], two["rigAxes"])
        # 15 ticks at 70 deg/s, the 5000 deg/s^2 ramp done inside the first.
        self.assertAlmostEqual(35.0, two["panned"]["yaw"], delta=0.1)
        self.assertAlmostEqual(0.0, two["panned"]["pitch"], delta=0.01)
        self.assertAlmostEqual(0.0, two["raised"]["yaw"], delta=0.01)
        self.assertAlmostEqual(-21.0, two["raised"]["pitch"], delta=0.1)
        # Both at once: the traverse carries the elevation (yaw outermost),
        # so the line's heading and elevation are the two angles themselves.
        self.assertAlmostEqual(35.0, two["diag"]["yaw"], delta=0.1)
        self.assertAlmostEqual(-35.0, two["diag"]["pitch"], delta=0.1)
        self.assertEqual([35.0, -35.0], two["diagAngles"])
        self.assertEqual([-60.0, 60.0], two["yawLimits"])

    def test_a_bot_points_a_two_axis_bundle(self) -> None:
        # `pointAlong` turns the elevation about the traversed X axis.
        self.assertLess(self.results["twoAxisBundle"]["pointAlongError"], 0.05)

    def test_a_zero_speed_axis_is_no_peer_of_the_one_that_moves(self) -> None:
        # Vanilla's Stationary_Browning: `Point` traverses and declares a
        # pitch with `setMaxSpeed 0`, `Rotation` elevates and declares a yaw
        # with 0. Each bundle runs its own servo (GUN-20), so a zero-speed
        # axis stays at rest: peering it under the live one elevated `Point`
        # as well as `Rotation` (twice the angle) and wiped its traverse.
        two = self.results["twoAxisBundle"]
        self.assertEqual(["StationaryBrowningRotation"], two["browningPitchPeers"])
        self.assertEqual(["StationaryBrowningPoint"], two["browningYawPeers"])
        # 6 ticks at 90 deg/s with the fallback 90 deg/s^2 ramp: 0.2 s of
        # acceleration is 18 deg/s, 2.1 degrees travelled on each axis.
        self.assertAlmostEqual(two["browning"]["yaw"], -two["browning"]["pitch"], delta=0.05)
        self.assertGreater(two["browning"]["yaw"], 1.0)
        self.assertAlmostEqual(0.0, two["browningPointPitch"], delta=0.001)

    def test_a_vehicle_with_nothing_to_aim_gets_no_rig(self) -> None:
        # Willy steers and nothing else, so the mouse stays the camera's.
        sel = self.results["aimAxisSelection"]
        self.assertFalse(sel["jeepHasAim"])
        self.assertTrue(sel["jeepTurretNull"])

    def test_a_turret_stays_where_it_was_left_across_a_seat_switch(self) -> None:
        # Rebuilding the rig on every seat change lost the angle: climb from
        # a Sherman's driving seat to its hull gun and back and the tower
        # snapped to hull-forward. One rig per seat, kept.
        across = self.results["turretAcrossSeats"]
        self.assertGreater(across["traversed"], 30.0)
        self.assertTrue(across["rigWhileAwayIsTheGunners"])
        self.assertTrue(across["sameRigOnReturn"])
        self.assertEqual(across["traversed"], across["angleOnReturn"])

    def test_the_mouse_pushed_right_traverses_right(self) -> None:
        # `lookDelta` used to negate before calling `aim`, borrowed from the
        # soldier's own `look()` whose yaw counts the other way, and that
        # landed on top of RIG_SIGN's flip inside `_apply`. The two together
        # inverted both axes on every manned gun in the viewer. +X is the
        # vehicle's own right (TANK-10/12's `side` convention).
        self.assertGreater(self.results["aimSense"]["rightwardsX"], 0.1)

    def test_hitpoints_hud_is_the_roots_shared_by_every_seat(self) -> None:
        # R2-31 (verify-r2.md, corrected): one Armor per vehicle, not per
        # seat. `shermanBrowning_PCO1` does declare its own `setVehicleIcon`
        # and `setVehicleIconPos`, so `activeHud()` returns the seat's block —
        # what keeps the invariant is that the block carries no hitpoints, and
        # that `feedVehicleHud` reads them off the ROOT seat rather than off
        # `activeHud()`.
        occ = self.results["occupancy"]
        self.assertEqual("Vehicle/Icon_sherman.tga", occ["rootHudIcon"])
        self.assertEqual("Vehicle/Icon_sherman.tga", occ["gunnerHudIcon"])
        self.assertTrue(occ["gunnerHudHasNoHitpoints"])
        self.assertEqual(105, occ["rootHudHitpoints"])
        self.assertTrue(occ["gunnerFallsBackWhenItHasNone"])

    def test_a_levels_own_vehicle_hud_words_lay_over_the_seats_block(self) -> None:
        # VHUD-14: Kasserine Pass redefines `Sherman` with `Icon_shermank`
        # and its own dot position; the model variant and the baked scene
        # carry the chain's copy, so the viewer lays the level's words over
        # the seat block where it reads it, and only those two words.
        o = self.results["levelHudOverlay"]
        self.assertEqual("Vehicle/Icon_sherman.tga", o["plain"]["rootIcon"])
        self.assertEqual("Vehicle/Icon_shermank.tga", o["rootIcon"])
        self.assertTrue(o["rootKeepsItsOtherWords"])
        self.assertEqual("Vehicle/Icon_sherman.tga", o["rootSourceUntouched"])
        # a template the level did not redefine keeps its own picture
        self.assertEqual("Vehicle/Icon_sherman.tga", o["gunnerIcon"])
        self.assertEqual([58, 100], o["rootDot"])
        self.assertEqual("Vehicle/Icon_sherman.tga", o["throwingOverlayIsIgnored"])
        self.assertEqual("Vehicle/Icon_sherman.tga", o["cleared"])

    def test_exit_location_falls_back_to_the_root_when_the_seat_has_none(self) -> None:
        self.assertTrue(self.results["occupancy"]["exitLocationFallsBackToRoot"])

    # --- the vehicle HUD: the dial's trigger and the seat dots --------------

    def test_the_turret_dial_needs_the_word_and_an_inside_view(self) -> None:
        # VHUD-9: `ShowTurretIcon = (seatCamera.getViewMode() == 3) &&
        # pcoTemplate.getHasTurretIcon()` (client `0x006ae597`–`0x006ae5d1`).
        # The viewer used to show it for any seat with a traverse, in any
        # view, which is wrong twice over.
        trigger = self.results["turretIconTrigger"]
        self.assertTrue(trigger["driverInside"])
        self.assertFalse(trigger["driverChase"])

    def test_a_casemate_hull_gets_no_dial_even_though_its_gun_traverses(self) -> None:
        # The Wespe aims, within its mantlet, and never declares
        # `setHasTurretIcon` — no vanilla casemate hull does. That is the
        # whole reason the trigger is the word and not the rig.
        trigger = self.results["turretIconTrigger"]
        self.assertTrue(trigger["casemateHasAim"])
        self.assertFalse(trigger["casemateInside"])

    def test_a_hull_gunner_gets_no_dial_because_its_own_pco_lacks_the_word(self) -> None:
        # The engine queries the CONTROLLED PCO's template, and the word lives
        # on vehicle roots only — so `activeHud()`'s root fallback must not be
        # used here or every seat of a Sherman would inherit the driver's dial.
        self.assertFalse(self.results["turretIconTrigger"]["gunnerInside"])

    def test_a_scene_baked_before_the_word_shows_no_dial(self) -> None:
        # Absent reads as no, never as "unknown, so show it". The lead's
        # re-extract is what turns it back on, for the vehicles that earn it.
        self.assertFalse(self.results["turretIconTrigger"]["staleExtractInside"])

    def test_seat_dots_come_from_each_pcos_own_setVehicleIconPos(self) -> None:
        # VHUD-11: the positions were never "live-bound per vehicle" — every
        # PCO declares its own, root and seats alike, and `con.py` simply had
        # no hit for the word. Sherman root 54/103, `shermanBrowning_PCO1`
        # 32/61, both verbatim from `Objects.con`. Six slots are always
        # returned, the layout's own six leaves; the Sherman declares two, so
        # the other four are blank with no position.
        dots = self.results["seatDots"]["shermanFromTheDriversSeat"]
        self.assertEqual(
            [(54, 103), (32, 61)] + [(None, None)] * 4,
            [(d["x"], d["y"]) for d in dots])

    def test_the_dot_you_are_sitting_in_is_the_local_one(self) -> None:
        # VHUD-2's five-state table (vtable `0x0093f300`): 0 blank, 1 local,
        # 2 empty, 3 friend, 4 enemy. Without an occupant table the viewer
        # answers what it can know — you are 1 and every other declared seat
        # is 2; the seats the vehicle does not declare are blank.
        driver = self.results["seatDots"]["shermanFromTheDriversSeat"]
        gunner = self.results["seatDots"]["shermanFromTheGunnersSeat"]
        self.assertEqual([1, 2, 0, 0, 0, 0], [d["state"] for d in driver])
        self.assertEqual([2, 1, 0, 0, 0, 0], [d["state"] for d in gunner])

    def test_a_six_seat_vehicle_fills_all_six_dots(self) -> None:
        # The layout has six `occupied-seat` leaves and the engine six
        # `VehiclePosX1..6`/`Y1..6` pairs; the Hanomag has exactly six PCOs.
        dots = self.results["seatDots"]["hanomagFromTheThirdSeat"]
        self.assertEqual(6, self.results["seatDots"]["hanomagSeatCount"])
        self.assertEqual([(39, 75), (40, 65), (30, 59), (41, 55), (20, 49), (31, 45)],
                         [(d["x"], d["y"]) for d in dots])
        self.assertEqual([2, 2, 1, 2, 2, 2], [d["state"] for d in dots])

    def test_a_seat_with_no_extracted_position_draws_no_dot_at_all(self) -> None:
        # VHUD-2's state 0 is "draws nothing", and that is the honest answer
        # for a scene baked before `con.py` learned `setVehicleIconPos`: the
        # layout's own rects are the variable pair's authored placeholders (a
        # 5px staircase from (247,457)), not seat positions, so a dot drawn
        # there asserts a seat layout the data does not carry. The Defgun
        # declares one seat with no position, so all six slots are blank.
        dots = self.results["seatDots"]["defgunDots"]
        self.assertEqual([(None, None)] * 6, [(d["x"], d["y"]) for d in dots])
        self.assertEqual([0] * 6, [d["state"] for d in dots])

    def test_a_mixed_vehicle_drops_only_the_seats_that_have_no_position(self)\
            -> None:
        # Per dot, not per vehicle: a half-re-extracted tree must still place
        # the seats it does carry.
        dots = self.results["seatDots"]["mixedFromTheRoot"]
        self.assertEqual(
            [(54, 103), (None, None)] + [(None, None)] * 4,
            [(d["x"], d["y"]) for d in dots])
        self.assertEqual([1, 0, 0, 0, 0, 0], [d["state"] for d in dots])

    def test_an_occupant_s_seat_reads_by_their_team_against_the_local_one(self) -> None:
        # The live half of VHUD-2's table: the gunner is sitting in position
        # 1, and the driver's seat (position 0) is filled by an occupant row.
        # Same team is the friend dot (3), the other team the enemy dot (4);
        # the seats the vehicle does not declare stay blank (0).
        friend = self.results["seatDots"]["shermanGunnerWithFriendDriver"]
        enemy = self.results["seatDots"]["shermanGunnerWithEnemyDriver"]
        self.assertEqual([3, 1, 0, 0, 0, 0], [d["state"] for d in friend])
        self.assertEqual([4, 1, 0, 0, 0, 0], [d["state"] for d in enemy])

    def test_the_local_seat_beats_an_occupant_row_on_it(self) -> None:
        # A stale or racing row naming the seat the local player is in cannot
        # flip his own dot to enemy: local is local.
        dots = self.results["seatDots"]["shermanGunnerRowOnTheLocalSeat"]
        self.assertEqual([2, 1, 0, 0, 0, 0], [d["state"] for d in dots])

    def test_a_six_seat_vehicle_shows_its_crew(self) -> None:
        # The Hanomag from its third seat, two enemy passengers in the
        # driver's and fourth passenger's seats.
        dots = self.results["seatDots"]["hanomagCrew"]
        self.assertEqual([4, 2, 1, 2, 4, 2], [d["state"] for d in dots])

    # --- TurretAxis: the engine's velocity servo (ledger GUN-2) -------------
    #
    # Every assertion below pins one clause of GUN-2's closed form, read out
    # of `RotationalBundle::calculateAndClipAngle` (lnxded `0x081d7490`, all
    # 361 instructions re-traced independently in the 2026-09-19 round).

    def test_maxSpeed_is_the_gain_one_unit_of_input_buys(self) -> None:
        # GUN-2: `speed -> sign(acceleration) * input * maxSpeed`. `maxSpeed`
        # is a GAIN, deg/s per unit of input, and GUN-2b now says what a unit
        # of input is: `0.001 * counts-per-second * (5*sensitivity + 0.1)`.
        # So input 1 is exactly `setMaxSpeed`, and a hand moving 1000 counts a
        # second on the shipped 0.25 profile delivers 1.35 of them — 47.25
        # deg/s on a Sherman tower, 94.5 on an MG42, both minus the sliver
        # spent ramping to it.
        servo = self.results["turretServo"]
        self.assertAlmostEqual(1.35, servo["shippedAxisAtThousandCounts"], places=6)
        self.assertAlmostEqual(servo["shermanMaxSpeed"], servo["shermanUnitDegPerSec"],
                               delta=1.0)
        self.assertAlmostEqual(47.25, servo["shermanThousandExpected"], places=2)
        self.assertAlmostEqual(servo["shermanThousandExpected"],
                               servo["shermanThousandDegPerSec"], delta=1.0)
        self.assertAlmostEqual(94.5, servo["mg42ThousandExpected"], places=2)
        self.assertAlmostEqual(servo["mg42ThousandExpected"],
                               servo["mg42ThousandDegPerSec"], delta=3.0)

    def test_an_input_above_one_really_does_exceed_maxSpeed(self) -> None:
        # The retired `TURRET_SPEED_SCALE` model normalised the hand's ask into
        # ±1 against a scaled ceiling, so every hand faster than that ceiling
        # traversed at exactly the same rate. The engine has no such clamp
        # outside its `rememberExcessInput` branch, which no turret, manned gun
        # or tank in 18 installs declares — input 4 on a Sherman tower really
        # is 140 deg/s, and the only ceiling is the wire's own ±16.
        servo = self.results["turretServo"]
        self.assertAlmostEqual(140.0, servo["shermanFastSteadySpeed"], places=4)

    def test_the_velocity_register_ramps_at_its_own_acceleration(self) -> None:
        # `|acceleration|` deg/s^2, the axis's own `setAcceleration` when the
        # extract carries it, and now scaled by nothing at all: 350 deg/s^2
        # reaches the 35 deg/s that input 1 commands in exactly a tenth of a
        # second, which is the game's own `maxSpeed/acceleration` ratio.
        servo = self.results["turretServo"]
        self.assertAlmostEqual(35.0, servo["ownAccelAtTenth"], delta=0.5)

    def test_an_axis_without_one_takes_the_engine_default(self) -> None:
        # An axis with no `acceleration` gets the template's own 0.1 deg/s^2
        # (`RotationalBundleTemplate` ctor, lnxded 0x081d923c, GUN-2), not
        # the 90 mid-band guess this used to assert: 0.01 deg/s after a
        # tenth of a second, 0.05 after half of one -- all but still, as an
        # axis that never says `setAcceleration` is in the game.
        servo = self.results["turretServo"]
        self.assertAlmostEqual(0.1, servo["fallbackAcceleration"], places=6)
        self.assertAlmostEqual(0.01, servo["fallbackAccelAtTenth"], delta=0.005)
        self.assertAlmostEqual(0.05, servo["fallbackAccelAtHalf"], delta=0.005)

    def test_a_zero_max_speed_axis_is_not_stepped(self) -> None:
        # GUN-20: `RotationalBundle::handleUpdate` skips `calculateAndClipAngle`
        # for a slot whose `maxSpeed` is exactly 0 (lnxded 0x081d79b0..ec), so
        # neither the continuous term nor the clip moves it.
        servo = self.results["turretServo"]
        self.assertEqual(0, servo["zeroSpeedContinuousAngle"])
        self.assertEqual(0, servo["zeroSpeedClipAngle"])

    def test_there_is_no_input_bank_so_a_flick_does_not_coast(self) -> None:
        # The `+0x128` register a previous reading of this file modelled as a
        # ±40 degree bank of aim is an INPUT BACKLOG in input units, and it
        # exists only under `rememberExcessInput` — which no turret, manned
        # gun or tank in any of 18 installs declares. So a one-frame flick
        # turns the axis by exactly one tick of servo and what follows is only
        # the velocity register ramping down: 1.11 deg in the tick, and under
        # two degrees of travel in the whole second after. The bank model gave
        # the same flick 19.7 deg of coast.
        servo = self.results["turretServo"]
        self.assertAlmostEqual(1.111, servo["flickOneTickDegrees"], delta=0.01)
        self.assertLess(servo["flickCoastDegrees"], 2.0)

    def test_a_bounded_axis_clamps_at_its_declared_bounds(self) -> None:
        # `angle > max -> max`, else `angle < min -> min`, on the authored
        # components and in that order. Nothing zeroes the velocity register
        # at a bound, so a reversed input answers straight off the stop.
        servo = self.results["turretServo"]
        self.assertEqual(servo["declaredMax"], servo["clampedAtMax"])
        self.assertEqual(servo["declaredMin"], servo["afterReverse"])

    def test_the_wrap_gate_is_both_bounds_zero_not_a_zero_width_range(self) -> None:
        # GUN-2's correction, and the one with the most data behind it: the
        # engine wraps only when `minRotation == 0 && maxRotation == 0` (the
        # template default). `min == max == 45` PINS at 45 — 151 input-bound
        # axes across 13 installs author such a range, three of them in
        # vanilla, and the old `lo == hi` rule spun every one of them.
        servo = self.results["turretServo"]
        self.assertTrue(servo["freeWrapped"])
        self.assertEqual(45, servo["zeroWidthRangePins"])

    def test_continuous_rotation_is_added_every_tick(self) -> None:
        # `angle += speed*dt + continousRotationSpeed*dt`, unconditionally, in
        # the non-`automaticReset` path. Fed no input at all, an axis carrying
        # `setContinousRotationSpeed 12` turns 12 degrees in a second; fed a
        # 60 deg/s ask as well, it turns 72 — the term rides on top of the
        # traverse rather than replacing it.
        servo = self.results["turretServo"]
        self.assertAlmostEqual(12.0, servo["continuousOnlyDegrees"], delta=0.2)
        self.assertAlmostEqual(72.0, servo["continuousPlusInputDegrees"], delta=0.5)

    def test_automatic_reset_is_a_rate_law_that_returns_to_rest(self) -> None:
        # A different control law, not a variation: the angle ramps straight
        # toward `input * maxRotation` at `|acceleration|` deg/s — a RATE, so
        # one tick from rest moves exactly `acceleration * dt` — with no
        # velocity register and no continuous term. Release and the target is
        # zero, so the part drives itself home at the same rate. That is what
        # a steering wheel is, and 221 vanilla templates declare it.
        servo = self.results["turretServo"]
        self.assertEqual(servo["wheelRatePerTick"], servo["wheelOneTickDegrees"])
        self.assertEqual(servo["wheelMaxRotation"], servo["wheelHeld"])
        self.assertTrue(servo["wheelSpeedRegisterStaysZero"])
        self.assertEqual(0, servo["wheelHome"])

    def test_a_critically_damaged_vehicle_traverses_at_one_fifth(self) -> None:
        # HP-15, which retires ARM-6. `RotationalBundle::handlePlayerInput`
        # multiplies all three input axes by the double at `ds:0x86c8678` =
        # 0.2 while `SimpleObject+0xee` is set. `step`'s `inputScale` is that
        # multiplier's seam; `map.html` supplies it.
        servo = self.results["turretServo"]
        self.assertAlmostEqual(0.2, servo["criticallyDamagedDegrees"] / servo["healthyDegrees"],
                               delta=0.01)

    def test_the_penalty_is_spent_once_and_a_fast_hand_cannot_outrun_it(self) -> None:
        # The seam between two wave-2 streams. Each added HP-15's 0.2, in a
        # different shape — one in `aim()`, one in `step()` — and git merged
        # both silently. Spent twice the ratio would be 0.04; spent once it is
        # 0.2 whatever the hand is doing, and a wreck (scale 0) does not move
        # at all. The fast case runs at input 16, the wire's own ceiling and so
        # the fastest hand the engine can encode.
        servo = self.results["turretServo"]
        self.assertAlmostEqual(0.2, servo["rigCriticalFastRatio"], delta=0.01)
        self.assertAlmostEqual(0.2, servo["rigCriticalSlowRatio"], delta=0.01)
        self.assertEqual(0, servo["rigWreckDegrees"])

    # --- FireState: gate order, heat/overheat, reload (GUN-12) --------------

    def test_firing_decrements_ammo_one_per_shot(self) -> None:
        shots = self.results["fireState"]["shots"]
        ammos = [s["ammo"] for s in shots if s["canFire"]]
        self.assertEqual(ammos, sorted(ammos, reverse=True))
        self.assertEqual(3, ammos[0])

    def test_empty_mag_blocks_fire_until_reload_completes(self) -> None:
        shots = self.results["fireState"]["shots"]
        # The 4th attempt (index 3) is after 3 shots emptied a magSize-3 mag.
        self.assertFalse(shots[3]["canFire"])

    def test_reload_takes_about_reloadTime_and_refills_from_the_pouch(self) -> None:
        self.assertTrue(self.results["fireState"]["reloadTookAboutReloadTime"])
        after = self.results["fireState"]["afterReload"]
        self.assertEqual(3, after["ammo"])
        # `numOfMag 2` is two magazines in total, not two spares beside a
        # third in the gun — the same reading map.html's hand weapon has
        # always used (`hw.mags = magazines - 1`, which is what puts a
        # Thompson's confirmed 30/4 on the HUD rather than 30/5). So the
        # fixture starts with one spare and the reload spends it.
        self.assertEqual(0, after["magsLeft"])
        self.assertTrue(after["canFire"])

    def test_heat_is_not_clamped_and_blocks_fire_from_one(self) -> None:
        # `Fire` adds `heatAddWhenFire` with no clamp and refuses a pull made
        # at heat 1 or more (ledger GUN-14, lnxded 0x0828a0d3).
        fs = self.results["fireState"]
        self.assertAlmostEqual(1.2, fs["heatAfterShots"], places=3)
        self.assertFalse(fs["overheatedCanFire"])

    def test_overheat_locks_for_the_declared_delay_then_the_barrel_drains(self) -> None:
        # GUN-15: nothing drains while the lockout runs, so a gun that went
        # past 1 is still hot when it ends and fires again only once the
        # per-tick drain has taken it under 1.
        fs = self.results["fireState"]
        self.assertAlmostEqual(2.0, fs["overheatRemainingAfterShots"], delta=0.2)
        self.assertAlmostEqual(1.2, fs["heatInLockout"], places=3)
        self.assertFalse(fs["canFireAfterLockout"])
        self.assertTrue(fs["canFireAfterCooldown"])

    def test_unlimited_ammo_sentinel_never_blocks_on_ammo(self) -> None:
        self.assertTrue(self.results["fireState"]["unlimitedNeverBlocksOnAmmo"])

    # --- held trigger x rate-of-fire, ticked in real time (round 3's bug
    # report: "held the trigger for 25 stepped frames ... ammo stayed at 499
    # of 499") -----------------------------------------------------------

    def test_held_trigger_fires_immediately_not_after_a_full_period(self) -> None:
        # `GunFire.setFiring`'s own "first round leaves immediately": a
        # 5-second-cadence gun (roundOfFire 0.2, the Defgun's own number)
        # still spends its first round well inside a 25-frame (0.42s) window,
        # not only once a whole period has elapsed.
        self.assertEqual(498, self.results["heldTriggerCadence"]["after25Frames"])

    def test_held_trigger_fires_the_second_round_only_after_its_own_period(self) -> None:
        # 400 frames is ~6.7s, past the Defgun's 5s cadence -- exactly one
        # more round than the 25-frame check, not a burst of them.
        self.assertEqual(497, self.results["heldTriggerCadence"]["after400Frames"])

    def test_releasing_the_trigger_stops_the_cadence(self) -> None:
        self.assertEqual(497, self.results["heldTriggerCadence"]["afterRelease"])

    def test_tapping_the_trigger_cannot_outrun_the_rate_of_fire(self) -> None:
        # The defect this pair of assertions exists for: `setFiring` used to
        # zero the cooldown on every rising edge, so a Sherman's cannon
        # (roundOfFire 0.35, one shell every 2.86 s) fired 28 shells in a
        # second of tapping — its whole magazine. Tapping and holding must
        # now agree, because the timer is the gun's, not the trigger's.
        cadence = self.results["triggerCadence"]
        self.assertEqual(1, cadence["tappedShotsInOneSecond"])
        self.assertEqual(4, cadence["heldShotsInTenSeconds"])

    def test_a_rested_gun_is_ready_on_the_press_and_owes_no_backlog(self) -> None:
        # The other half of not resetting on the edge: a gun left idle for
        # ten periods must not have banked ten rounds for the `while` inside
        # `advance` to fire off in the frame the trigger goes down. One shot
        # to start it, one on the press ten seconds later, and no more.
        self.assertEqual(2, self.results["triggerCadence"]["shotsAfterRestingTenSeconds"])

    # --- chainOnShot and readWorldPose: the small plumbing helpers ----------

    def test_chainOnShot_calls_the_previous_handler_then_the_new_one(self) -> None:
        chain = self.results["chainOnShot"]
        self.assertEqual(["first", "second"], chain["order"])
        self.assertTrue(chain["sawGroup"])

    def test_readWorldPose_follows_a_moved_parent(self) -> None:
        pose = self.results["readWorldPose"]
        self.assertEqual([10, 2, 0], pose["before"])
        self.assertEqual([10, 2, 5], pose["after"])

    # --- seat pose animation strings (SEAT-9) ---------------------------------

    def test_a_passenger_seat_carries_its_pose_animation_strings(self) -> None:
        # SEAT-9: `seatAnimationUpperBody`/`seatAnimationLowerBody` name the
        # animation states `setUseSeat` resolves. They come through the assembled
        # glb's `extras.seat.poseAnimation` and the survey carries them as-is.
        pose = self.results["seatPose"]
        self.assertTrue(pose["hasPoseAnimation"])
        self.assertEqual("Ub_PassengerInWilly", pose["upperBody"])
        self.assertEqual("Lb_PassengerInWilly", pose["lowerBody"])

    def test_a_passenger_seat_carries_its_cvm_camera_view_flags(self) -> None:
        # camera-modes.md §3: CVM* booleans say which views (C) a seat offers.
        pose = self.results["seatPose"]
        self.assertEqual({"CVMInside": True, "CVMChase": False}, pose["cameraViewModes"])

    def test_a_driver_seat_has_no_pose_animation(self) -> None:
        # The root seat declares no `seatAnimation*` strings — it falls back to
        # the soldier's own template, so `poseAnimation` stays null.
        self.assertTrue(self.results["seatPose"]["driverHasNoPose"])

    # --- stationary gun carriage (A/D yaws the Nebelwerfer's whole mount) -----

    def test_a_static_gun_root_yaws_its_carriage_from_the_strafe_keys(self) -> None:
        c = self.results["carriage"]
        self.assertTrue(c["isCarriageNode"])
        # The mouse tower keeps the yaw slot; the carriage is not an aim axis.
        self.assertTrue(c["yawAxisIsTower"])
        self.assertEqual(["c_PIMouseLookX", "c_PIMouseLookY"], c["axesDriven"])
        # 5 deg/s for two seconds, rotated the right-hand way (RIG_SIGN.yaw).
        self.assertAlmostEqual(-10.0, c["yawDegAfter2sD"], delta=0.2)
        # The servo coasts down at |acceleration| (a tenth of a degree), then holds.
        self.assertLess(c["heldAfterRelease"], 0.005)
        self.assertEqual(0.0, c["towerUntouched"])

    def test_a_carriage_needs_a_root_that_never_moves_and_has_no_drivetrain(self) -> None:
        c = self.results["carriage"]
        self.assertEqual({"carriage": False, "aim": True}, c["mobileHull"])
        self.assertEqual({"carriage": False, "aim": True}, c["engineHull"])
        self.assertEqual({"carriage": False, "aim": True}, c["unstamped"])

    # --- a manned gun's round selector (FHSWEurope al_marj's Flak 18/36) ------

    def test_a_gun_seat_steps_its_round_selector_on_its_keys(self) -> None:
        k = self.results["keySelector"]
        self.assertEqual(["Flak18/36GunSelector/roll", "Flak18/36_SightShieldOpen/roll"], sorted(k["keyAxes"]))
        # S: AA (-180) and the sight shield open (85), and both stay; W: APHE
        # (0) and shut, and stay; a tap moves the selector all the way (GUN-2).
        self.assertEqual([[-180, 85], [-180, 85], [0, 0], [0, 0], [-180, 85], [-180, 85]],
                         [[round(a), round(b)] for a, b in k["rows"]])

    def test_a_wrecked_gun_takes_no_keys(self) -> None:
        self.assertEqual(-180, round(self.results["keySelector"]["dead"]))

    def test_a_drivetrain_root_leaves_its_levers_to_the_drive(self) -> None:
        k = self.results["keySelector"]
        self.assertNotIn(k["rootKind"], ("air", "ground", "tank", "ship"))
        self.assertIn(k["driveRootKind"], ("tank", "ground"))
        self.assertEqual(0, k["driveRootKeyAxes"])


    # --- a door on the arrows (BF1918's Bunkertuer) ---------------------------

    def test_a_seat_whose_only_bundle_is_a_key_lever_has_a_rig(self) -> None:
        d = self.results["doorLever"]
        self.assertEqual("seat", d["seatKind"])
        self.assertTrue(d["rig"])
        self.assertEqual(0, d["aimAxes"])
        self.assertEqual(["BunkertuerGunBase/yaw"], d["keyAxes"])

    def test_the_door_swings_on_its_key_and_stays(self) -> None:
        # Arrow up 1 s: on its way; 6 s: open at its 90 deg stop; let go: it
        # stays (no automaticReset); arrow down 10 s: shut. The mouse moves
        # nothing (the rig has no aim axis).
        rows = self.results["doorLever"]["rows"]
        self.assertGreater(rows[0], 0)
        self.assertLess(rows[0], 90)
        self.assertEqual([90, 90, 0], [round(r) for r in rows[1:]])


if __name__ == "__main__":
    unittest.main()
