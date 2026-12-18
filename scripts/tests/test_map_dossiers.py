from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import extract_map_dossiers as dossiers  # noqa: E402


def files(**pages: str) -> dossiers.LevelFiles:
    """A LevelFiles holding exactly the con text given, keyed as the real one keys."""
    out = dossiers.LevelFiles()
    for key, text in pages.items():
        out._files[key.replace("__", "/")] = dossiers.strip_comments(text)
    return out


PLACEMENTS = """
Object.create AxisBase
Object.absolutePosition 1792/60/1792
Object.rotation 0/0/0
"""

TEMPLATES = """
ObjectTemplate.create ControlPoint AxisBase
ObjectTemplate.team 1
"""


class MapFrameTests(unittest.TestCase):
    """Which rectangle the minimap art covers.

    The art frames the level's active combat area, not the world. Most levels
    declare none and the two coincide — which is why `x / worldSize` passed for
    so long — but 142 of the 1018 installed levels declare a sub-world one and
    every marker lands wrong on those.
    """

    def test_no_declaration_spans_the_world(self) -> None:
        self.assertEqual(
            dossiers.map_frame(files(**{"init.con": ""}), 2048.0),
            (0.0, 0.0, 2048.0, 2048.0))

    def test_berlin_declares_a_quarter_of_its_world(self) -> None:
        frame = dossiers.map_frame(
            files(**{"init.con": "Game.setActiveCombatArea 1536 1536 512 512"}), 2048.0)
        self.assertEqual(frame, (1536.0, 1536.0, 512.0, 512.0))

    def test_declaration_is_origin_plus_size_not_two_corners(self) -> None:
        """Berlin's last two values are smaller than its first two.

        Read as corners that rectangle is inside out, so origin-plus-extent is
        the only reading that can be right.
        """
        frame = dossiers.map_frame(
            files(**{"init.con": "Game.setActiveCombatArea 1536 1536 512 512"}), 2048.0)
        min_x, min_z, size_x, size_z = frame
        self.assertEqual((min_x + size_x, min_z + size_z), (2048.0, 2048.0))

    def test_a_zero_sized_declaration_falls_back_to_the_world(self) -> None:
        """Guards the division in `parse_control_points`."""
        self.assertEqual(
            dossiers.map_frame(
                files(**{"init.con": "Game.setActiveCombatArea 0 0 0 0"}), 1024.0),
            (0.0, 0.0, 1024.0, 1024.0))

    def test_no_world_size_and_no_declaration_is_unplottable(self) -> None:
        self.assertIsNone(dossiers.map_frame(files(**{"init.con": ""}), None))

    def test_a_level_with_no_init_con(self) -> None:
        self.assertEqual(dossiers.map_frame(files(), 512.0), (0.0, 0.0, 512.0, 512.0))


class ControlPointProjectionTests(unittest.TestCase):
    def _point(self, frame, placements: str = PLACEMENTS) -> dict:
        return dossiers.parse_control_points(
            files(**{"conquest__controlpoints.con": placements,
                     "conquest__controlpointtemplates.con": TEMPLATES}),
            frame)[0]

    def test_world_framing(self) -> None:
        point = self._point((0.0, 0.0, 2048.0, 2048.0))
        self.assertEqual(point["x"], 0.875)
        self.assertEqual(point["y"], 0.125)      # z inverts: screen runs top-down

    def test_berlin_framing_moves_the_same_point(self) -> None:
        """The regression this exists for.

        `1792/60/1792` sits in the middle of Berlin's combat area, but under
        the world rule it reads as the top-right corner — which is where all
        four of Berlin's flags used to land, on featureless rubble.
        """
        point = self._point((1536.0, 1536.0, 512.0, 512.0))
        self.assertEqual(point["x"], 0.5)
        self.assertEqual(point["y"], 0.5)

    def test_corners_map_to_corners(self) -> None:
        frame = (360.0, 460.0, 1229.0, 1229.0)          # Liberation of Caen
        sw = self._point(frame, "Object.create AxisBase\nObject.absolutePosition 360/0/460\n")
        self.assertEqual((sw["x"], sw["y"]), (0.0, 1.0))
        ne = self._point(frame, "Object.create AxisBase\nObject.absolutePosition 1589/0/1689\n")
        self.assertEqual((ne["x"], ne["y"]), (1.0, 0.0))

    def test_a_point_outside_the_frame_is_clamped(self) -> None:
        point = self._point((1536.0, 1536.0, 512.0, 512.0),
                            "Object.create AxisBase\nObject.absolutePosition 0/0/0\n")
        self.assertEqual((point["x"], point["y"]), (0.0, 1.0))

    def test_no_frame_means_no_coordinates(self) -> None:
        """A level with no world size still lists its flags, just unplotted."""
        point = self._point(None)
        self.assertNotIn("x", point)
        self.assertNotIn("y", point)
        self.assertEqual(point["team"], 1)

    def test_team_comes_from_the_template(self) -> None:
        self.assertEqual(self._point((0.0, 0.0, 2048.0, 2048.0))["team"], 1)


CORAL_SEA_ROOT = """
Game.setNumberOfTickets 2 100
Game.setNumberOfTickets 1 100
Game.setTicketLostPerMin 2 1000
Game.setTicketLostPerMin 1 1000
"""

CORAL_SEA_GAMETYPES = """
Game.setNumberOfTickets 2 150
Game.setNumberOfTickets 1 100
Game.setTicketLostPerMin 2 5
Game.setTicketLostPerMin 1 15
"""


class TicketScriptTests(unittest.TestCase):
    """Which `Conquest.con` the tickets and the bleed are read from.

    The server runs the level's root script and only checks that
    `GameTypes/Conquest.con` exists (ledger TKT-3). The two disagree on 8
    vanilla and pack levels' tickets; Coral Sea is one, and the parity lab
    starts it at the root's 100 / 100.
    """

    @staticmethod
    def _numbers(level: dossiers.LevelFiles) -> list[tuple]:
        return [(t["tickets"], t["ticketLossPerMin"]) for t in dossiers.parse_teams(level)]

    def test_the_root_script_wins(self) -> None:
        self.assertEqual(
            self._numbers(files(**{"conquest.con": CORAL_SEA_ROOT,
                                   "gametypes__conquest.con": CORAL_SEA_GAMETYPES})),
            [(100, 1000), (100, 1000)])

    def test_gametypes_only_when_there_is_no_root_script(self) -> None:
        self.assertEqual(
            self._numbers(files(**{"gametypes__conquest.con": CORAL_SEA_GAMETYPES})),
            [(100, 15), (150, 5)])

    def test_a_root_script_that_sets_nothing_still_wins(self) -> None:
        """The engine runs it, so the GameTypes copy's numbers never apply."""
        self.assertEqual(
            self._numbers(files(**{"conquest.con": "rem no tickets here\n",
                                   "gametypes__conquest.con": CORAL_SEA_GAMETYPES})),
            [(None, None), (None, None)])

    def test_a_parents_root_script_beats_the_mods_own_gametypes_copy(self) -> None:
        """`Game::load` asks for `<level>/conquest.con`, and a mod that ships no
        such file gets its parent's copy of the level: the underlay."""
        level = files(**{"gametypes__conquest.con": CORAL_SEA_GAMETYPES})
        level.underlay(files(**{"conquest.con": CORAL_SEA_ROOT}))
        self.assertEqual(self._numbers(level), [(100, 1000), (100, 1000)])


class PlottableTests(unittest.TestCase):
    """`controlPointsPlottable` is the site's guard against a bad projection.

    It was doing real work: Berlin's flags all bunched into one corner under
    the world rule and the check correctly refused to draw them. With the
    combat-area frame they spread out and the map becomes plottable.
    """

    @staticmethod
    def _pts(coords):
        return [{"name": str(i), "x": x, "y": y} for i, (x, y) in enumerate(coords)]

    def test_bunched_in_a_corner_is_refused(self) -> None:
        self.assertFalse(dossiers.control_points_are_plottable(
            self._pts([(0.89, 0.13), (0.88, 0.04), (0.89, 0.09), (0.83, 0.13)])))

    def test_spread_across_the_frame_is_accepted(self) -> None:
        self.assertTrue(dossiers.control_points_are_plottable(
            self._pts([(0.56, 0.50), (0.51, 0.17), (0.57, 0.38), (0.32, 0.52)])))

    def test_no_placed_points_is_refused(self) -> None:
        self.assertFalse(dossiers.control_points_are_plottable([{"name": "a"}]))


class RemBlockTests(unittest.TestCase):
    """`beginRem` .. `endRem` is dead script to the engine. Vanilla Aberdeen parks
    three machine-gun spawners in one and Liberation of Caen a British kit set."""

    def test_a_block_is_dropped_whole(self) -> None:
        text = "a 1\nbeginRem\ngame.setKit 2 0 GB_Scout\nendRem\nb 2\nrem c 3\n"
        self.assertEqual(dossiers.strip_comments(text), "a 1\nb 2")

    def test_an_unclosed_block_runs_to_the_end(self) -> None:
        self.assertEqual(dossiers.strip_comments("a 1\nBeginRem\nb 2\n"), "a 1")


class IncludeTests(unittest.TestCase):
    def test_init_reads_the_files_it_runs(self) -> None:
        """Begleitgrenadier sets its armies in `Init/BegleitInfantry.con`."""
        level = files(**{
            "init.con": "run Init/BegleitInfantry\nrun Init/Terrain\n",
            "init__begleitinfantry.con": "game.setTeamSkin 1 GermanSoldier\n"
                                         "game.setKit 1 0 1German_OfficerMp40Smoke\n"
                                         "game.setTeamSkin 2 RussianSoldier\n",
        })
        teams = dossiers.parse_teams(level)
        self.assertEqual([t["nation"] for t in teams], ["ger", "rus"])
        self.assertEqual([k["template"] for k in teams[0]["kits"]], ["1German_OfficerMp40Smoke"])

    def test_a_run_resolves_from_the_including_files_folder_first(self) -> None:
        level = files(**{
            "init.con": "run objects/objects\n",
            "objects__objects.con": "run Akebono/go\n",
            "objects__akebono__go.con": "game.assaultTeam 2\n",
        })
        self.assertIn("game.assaultTeam 2", level.expanded("init.con"))

    def test_a_file_that_runs_itself_ends(self) -> None:
        level = files(**{"init.con": "run init\ngame.setTeamSkin 1 USSoldier\n"})
        self.assertEqual(level.expanded("init.con").count("setTeamSkin"), 1)


class KitSlotTests(unittest.TestCase):
    def test_the_last_kit_for_a_slot_wins(self) -> None:
        """Al Nas sets slot 0 twice; FH's Crete sets every slot in both arms of an
        `if v_is_coop`, and the `else` arm is a Conquest server's."""
        level = files(**{"init.con": "game.setKit 2 0 US_Sniper\ngame.setKit 2 1 US_Assault\n"
                                     "game.setKit 2 0 US_Sniper_hvy\n"})
        self.assertEqual([k["template"] for k in dossiers.parse_teams(level)[1]["kits"]],
                         ["US_Sniper_hvy", "US_Assault"])


class KitNationTests(unittest.TestCase):
    def test_shared_kits_keep_both_teams_own_skins(self) -> None:
        level = files(**{"init.con": "game.setTeamSkin 1 GermanSoldier\n"
                                     "game.setTeamSkin 2 RussianSoldier\n"
                                     "game.setKit 1 0 Canadian_Assault\n"
                                     "game.setKit 2 0 canadian_assault\n"})
        self.assertEqual([team["nation"] for team in dossiers.parse_teams(level)], ["ger", "rus"])

    def test_distinct_kits_can_identify_a_borrowed_skin(self) -> None:
        level = files(**{"init.con": "game.setTeamSkin 2 BritishSoldier\n"
                                     "game.setKit 2 0 Canadian_Assault\n"})
        self.assertEqual(dossiers.parse_teams(level)[1]["nation"], "can")

    def test_a_slot_number_is_not_a_nation(self) -> None:
        self.assertEqual(dossiers.nation_of_kits(["1Jap_IJNPilotNpara", "5Jap_IJNSeaman"]), "jp")
        self.assertEqual(dossiers.nation_of_kits(["1USN_PilotNpara"]), "us")

    def test_the_first_slot_decides_over_a_borrowed_kit(self) -> None:
        """Cretan Village: a British skin on Australian kits is Australia."""
        self.assertEqual(dossiers.nation_of_kits(["1Auss_CloseQuartersOwenSmoke3R", "3GB_ATBoys"]), "aus")

    def test_a_borrowed_numbered_kit_names_the_lender_not_the_side(self) -> None:
        """Targu Frumos' Romanians (`1rom1`) carry `3German_` kits."""
        self.assertIsNone(dossiers.nation_of_kits(["1rom1", "2rom2", "3German_ATPanzerfaust"]))

    def test_an_unnumbered_kit_still_places_a_side(self) -> None:
        """EoD's Special Forces are placed by their `US_` engineer."""
        self.assertEqual(dossiers.nation_of_kits(["SF_Rifleman", "SF_Assault", "US_EngineerM16"]), "us")


class SpawnerTeamTests(unittest.TestCase):
    """The hull a placed spawner yields is its instance's team; `teamOnVehicle`
    is a bool (features/teamonvehicle-is-a-bool)."""

    TEMPLATES = """
ObjectTemplate.create ObjectSpawner carrierSpawner
ObjectTemplate.setObjectTemplate 2 enterprise
ObjectTemplate.setObjectTemplate 1 shokaku
ObjectTemplate.teamOnVehicle 1
"""

    def _arsenal(self, spawns: str) -> list[tuple]:
        level = files(**{"conquest__objectspawntemplates.con": self.TEMPLATES,
                         "conquest__objectspawns.con": spawns})
        categories = {"enterprise": "sea", "shokaku": "sea"}
        return [(a["team"], a["key"], a["spawnPoints"]) for a in dossiers.parse_arsenal(level, categories)]

    def test_midway_gives_each_fleet_its_own_carrier(self) -> None:
        spawns = ("Object.create carrierSpawner\nObject.absolutePosition 3398/19/2856\nObject.setteam  2\n"
                  "Object.create carrierSpawner\nObject.absolutePosition 681/19/1592\nObject.setteam  1\n")
        self.assertEqual(self._arsenal(spawns), [(1, "shokaku", 1), (2, "enterprise", 1)])

    def test_an_empty_or_depots_only_override_places_no_spawners(self) -> None:
        for spawns in ("", "rem Object.create carrierSpawner\nObject.create hanomagVehicleSupplyDepot\n"):
            with self.subTest(spawns=spawns):
                self.assertEqual(self._arsenal(spawns), [])

    def test_a_missing_placement_script_still_estimates_one_per_template(self) -> None:
        level = files(**{"conquest__objectspawntemplates.con": self.TEMPLATES})
        arsenal = dossiers.parse_arsenal(level, {"enterprise": "sea", "shokaku": "sea"})
        self.assertEqual([(a["team"], a["spawnPoints"]) for a in arsenal], [(1, 1), (2, 1)])

    def test_a_flag_tied_spawner_yields_either_sides_hull(self) -> None:
        spawns = "Object.create carrierSpawner\nObject.setTeam 1\nObject.setControlPointId 102\n"
        self.assertEqual(self._arsenal(spawns), [(1, "shokaku", 1), (2, "enterprise", 1)])

    def test_teamonvehicle_does_not_hide_the_other_side(self) -> None:
        """Coral Sea gives every US hull `teamOnVehicle 1`."""
        level = files(**{"objectivemode__objectspawntemplates.con":
                         "ObjectTemplate.create ObjectSpawner carrierspawner_2\n"
                         "ObjectTemplate.setObjectTemplate 2 yorktown\n"
                         "ObjectTemplate.setObjectTemplate 1\nObjectTemplate.teamOnVehicle 1\n",
                         "objectivemode__objectspawns.con": "Object.create carrierspawner_2\n"})
        arsenal = dossiers.parse_arsenal(level, {"yorktown": "sea"}, mode="objectivemode")
        self.assertEqual([(a["team"], a["key"]) for a in arsenal], [(2, "yorktown")])

    def test_a_factory_yields_the_hulls_its_spawners_hold(self) -> None:
        """Begleitgrenadier: an HQ spawner lays an invisible factory that holds
        the HQ's tank spawners; a flag's once-spawner lays one that brings up
        Soviet SU-85s, whatever team the flag spawner is."""
        templates = (
            "ObjectTemplate.create ObjectSpawner BG_HQ_PanzerIIG_1\n"
            "ObjectTemplate.setObjectTemplate 1 PanzerIIG\nObjectTemplate.setObjectTemplate 2 PanzerIIG\n"
            "ObjectTemplate.team 1\n"
            "ObjectTemplate.create ObjectSpawner BG_HQ_PanzerIIG_2\n"
            "ObjectTemplate.setObjectTemplate 1 PanzerIIG\nObjectTemplate.setObjectTemplate 2 PanzerIIG\n"
            "ObjectTemplate.team 1\n"
            "ObjectTemplate.create PlayerControlObject BG_OldFactory\n"
            "ObjectTemplate.hasMobilePhysics 0\nObjectTemplate.addTemplate lodCNSPAirDummy\n"
            "ObjectTemplate.addTemplate BG_HQ_PanzerIIG_1\nObjectTemplate.setPosition -39/-60/-0.5\n"
            "ObjectTemplate.addTemplate BG_HQ_PanzerIIG_2\n"
            "ObjectTemplate.create ObjectSpawner BG_HQStart\n"
            "ObjectTemplate.setObjectTemplate 1 BG_OldFactory\nObjectTemplate.setObjectTemplate 2 none\n"
            "ObjectTemplate.team 1\n"
            "ObjectTemplate.create ObjectSpawner BG_SU85_NewVehicleSpawner\n"
            "ObjectTemplate.setObjectTemplate 1 SU85\nObjectTemplate.setObjectTemplate 2 SU85\n"
            "ObjectTemplate.team 2\n"
            "ObjectTemplate.create PlayerControlObject BG_SU85_NewFactory\n"
            "ObjectTemplate.addTemplate lodCNSPAirDummy\nObjectTemplate.addTemplate BG_SU85_NewVehicleSpawner\n"
            "ObjectTemplate.create ObjectSpawner BG_SU85_OnceSpawner\n"
            "ObjectTemplate.setObjectTemplate 1 BG_SU85_NewFactory\nObjectTemplate.setObjectTemplate 2 none\n"
            "ObjectTemplate.team 0\n")
        spawns = ("Object.create BG_HQStart\nObject.setTeam 1\n"
                  "Object.create BG_SU85_OnceSpawner\nObject.setTeam 0\nObject.setControlPointId 3\n")
        level = files(**{"conquest__objectspawntemplates.con": templates,
                         "conquest__objectspawns.con": spawns})
        arsenal = dossiers.parse_arsenal(level, {"panzeriig": "land", "su85": "land"})
        self.assertEqual([(a["team"], a["key"], a["spawnPoints"]) for a in arsenal],
                         [(1, "panzeriig", 2), (2, "su85", 1)])


class LevelVehicleTests(unittest.TestCase):
    """A hull the level declares itself is classified from its own words or
    the mod hull whose LOD it borrows; scripting objects stay unknown."""

    OBJECTS = """
ObjectTemplate.create PlayerControlObject BG_StuGSP65
ObjectTemplate.setVehicleCategory VCLand
ObjectTemplate.setVehicleType VTTankHunter
ObjectTemplate.hasMobilePhysics 1
ObjectTemplate.addTemplate lodStuG3GLateSkirt
ObjectTemplate.create PlayerControlObject KalininBay
ObjectTemplate.setVehicleCategory VCSea
ObjectTemplate.setVehicleType VTCarrier
ObjectTemplate.addTemplate lodKalininBay
ObjectTemplate.create PlayerControlObject F4U-4CR
ObjectTemplate.setVehicleCategory VCAir
ObjectTemplate.setVehicleType VTFighter
ObjectTemplate.hasMobilePhysics 1
ObjectTemplate.addTemplate lodF4U-4CR
ObjectTemplate.create PlayerControlObject Factory_Objective
ObjectTemplate.setVehicleCategory VCLand
ObjectTemplate.setVehicleType VTArtillery
ObjectTemplate.hasMobilePhysics 0
ObjectTemplate.addTemplate lodFactory_Objective
ObjectTemplate.create PlayerControlObject PushCageAllies8m
ObjectTemplate.setVehicleCategory VCLand
ObjectTemplate.setVehicleType VTScoutCar
ObjectTemplate.addTemplate lodPushCageAllies8m
ObjectTemplate.create PlayerControlObject ufo
ObjectTemplate.setVehicleCategory VCAir
ObjectTemplate.setVehicleType VTScoutCar
ObjectTemplate.hasMobilePhysics 1
ObjectTemplate.addTemplate lodHaunebu3
ObjectTemplate.create PlayerControlObject F4U-1D_Dummy
ObjectTemplate.setVehicleCategory VCAir
ObjectTemplate.setVehicleType VTFighter
ObjectTemplate.hasMobilePhysics 1
"""
    LODS = {"lodstug3glateskirt": ("land", "stug3glateskirt"),
            "lodfactoryobjective": ("land", "factoryobjective10000"),
            "lodhaunebu3": ("land", "ju87f")}

    def test_each_hull_reads_as_what_it_is(self) -> None:
        level = files(**{"objects__begleitstug__objects.con": self.OBJECTS})
        self.assertEqual(dossiers.level_vehicles(level, {}, self.LODS), {
            "bgstugsp65": ("land", "stug3glateskirt"),
            "kalininbay": ("sea", "kalininbay"),
            "f4u4cr": ("air", "f4u4cr"),
        })

    def test_the_arsenal_takes_the_level_hull_and_its_icon(self) -> None:
        level = files(**{
            "objects__begleitstug__objects.con": self.OBJECTS,
            "conquest__objectspawntemplates.con":
                "ObjectTemplate.create ObjectSpawner BG_Vehicle1\n"
                "ObjectTemplate.setObjectTemplate 1 BG_StuGSP65\n",
            "conquest__objectspawns.con": "Object.create BG_Vehicle1\n"})
        dossier = dossiers.build_dossier("fhsw", "begleitgrenadier-1944", level, {}, {}, self.LODS)
        self.assertEqual([(a["team"], a["key"], a["category"], a["icon"]) for a in dossier["arsenal"]],
                         [(1, "bgstugsp65", "land", "stug3glateskirt")])

    def test_a_mod_hull_is_left_to_the_mods_archives(self) -> None:
        level = files(**{"objects__begleitstug__objects.con": self.OBJECTS})
        self.assertNotIn("kalininbay", dossiers.level_vehicles(level, {"kalininbay": "sea"}, {}))


class GameModeTests(unittest.TestCase):
    """A level that ships no Conquest is read from the mode it ships."""

    CORAL_SEA = {
        "init.con": "game.setTeamSkin 1 TurboWrenchJapaneseSoldier\n"
                    "game.setKit 1 0 1Jap_IJNPilotNpara\n"
                    "game.setTeamSkin 2 TurboWrenchUSSoldier\n"
                    "game.setKit 2 0 1USN_PilotNpara\n"
                    "game.assaultTeam 1\n"
                    "Game.setNumberOfTickets 1 500\nGame.setNumberOfTickets 2 150\n"
                    "Game.setTicketLostPerMin 1 0\nGame.setTicketLostPerMin 2 0\n",
        "objectivemode.con": "rem sets nothing\n",
        "objectivemode__controlpoints.con": PLACEMENTS,
        "objectivemode__controlpointtemplates.con": TEMPLATES,
    }

    def test_the_mode_a_level_ships(self) -> None:
        self.assertEqual(dossiers.level_mode(files(**self.CORAL_SEA)), "objectivemode")
        self.assertEqual(dossiers.level_mode(files(**{"conquest__controlpoints.con": PLACEMENTS,
                                                      **self.CORAL_SEA})), "conquest")

    def test_an_objective_level_has_teams_flags_and_no_bleed(self) -> None:
        level = files(**self.CORAL_SEA)
        dossier = dossiers.build_dossier("fhsw", "battle_of_coral_sea-1942", level, {}, {})
        self.assertIsNotNone(dossier)
        self.assertEqual([(t["nation"], t["tickets"], t["ticketLossPerMin"], t["isAssault"])
                          for t in dossier["teams"]],
                         [("jp", 500, None, True), ("us", 150, None, False)])
        self.assertEqual([p["id"] for p in dossier["controlPoints"]], ["axisbase"])


if __name__ == "__main__":
    unittest.main()
