from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from bf42.con import ObjectLibrary  # noqa: E402
from bf42.kit import (  # noqa: E402
    BONE_SLOTS,
    add_spawner_laid_kits,
    PRIMARY_ITEM_INDEX,
    Kit,
    TeamLoadout,
    bind_pads,
    browsable,
    carried_templates,
    classify,
    collect,
    expanded_init,
    kit_parts,
    level_loadouts,
    level_pads,
    overrides_air_movement,
    parse_level_kits,
    pose_candidate_sets,
    pose_candidates,
    primary_weapon,
    spawner_laid_kits,
    spell_soldiers,
)

# The real vanilla install, if this machine has one. `RealPatchTests` below
# is the end-to-end regression for the bug this module was fixed for: Wake's
# `_003` patch rebinds the US side to Marine kits, and only reading the base
# archive (the old behaviour) reports the dead `USSoldier`/`US_*` binding it
# replaced.
BF1942_LEVELS = (Path.home() / ".wine/drive_c/EA Games/Battlefield 1942/Mods"
                 "/bf1942/Archives/bf1942/levels")
WAKE_RFA = BF1942_LEVELS / "Wake.rfa"


class BoneNameTests(unittest.TestCase):
    """`setBoneName` is the whole of Refractor's kit-appearance channel."""

    def parse(self, body: str) -> ObjectLibrary:
        library = ObjectLibrary()
        library.add_con("Objects/Items/USKit/Common/Objects.con", body)
        return library

    def test_a_kit_part_records_the_bone_it_hangs_on(self) -> None:
        library = self.parse("""
ObjectTemplate.create KitPart Medic_helm_us
ObjectTemplate.geometry Medic_helm_us
ObjectTemplate.setBoneName A
ObjectTemplate.setCopyLinksCount 0
""")
        self.assertEqual("A", library.object("Medic_helm_us").bone_name)

    def test_a_quoted_bone_keeps_its_space(self) -> None:
        # GCMOD's `Sprint2` is the only quoted bone in the install, and taking
        # the first whitespace token would silently truncate it to `"Bip01`.
        library = self.parse("""
ObjectTemplate.create ActiveKitPart Sprint2
ObjectTemplate.geometry rebel_scout_mesh
ObjectTemplate.setBoneName "Bip01 R UpperArm"
""")
        self.assertEqual("Bip01 R UpperArm", library.object("Sprint2").bone_name)

    def test_a_template_without_one_reports_none(self) -> None:
        library = self.parse("""
ObjectTemplate.create SimpleObject Crate
ObjectTemplate.geometry Crate_m1
""")
        self.assertIsNone(library.object("Crate").bone_name)

    def test_the_engine_offers_exactly_three_slots(self) -> None:
        # A census of all 16 installed mods finds `A`, `backpack` and `HipPack`
        # and nothing else. If this set grows, the viewer's slot rows and the
        # bind-rotation table both need to grow with it.
        self.assertEqual({"a", "backpack", "hippack"}, set(BONE_SLOTS))


class KitClassifyTests(unittest.TestCase):
    def test_a_plain_nation_and_class_resolve(self) -> None:
        nation, theatre, unit, cls = classify(
            "Objects/Items/USKit/Medic/Objects.con")
        self.assertEqual(("us", None, None, "medic"), (nation, theatre, unit, cls))

    def test_a_theatre_suffix_is_not_part_of_the_nation(self) -> None:
        # `GerKitdesert` is the Afrika Korps — the kits GermanDesertSoldier
        # actually wears. An expression anchored on `kit/` misses all five.
        nation, theatre, unit, cls = classify(
            "Objects/Items/GerKitdesert/Scout/Objects.con")
        self.assertEqual(("ger", "desert", None, "scout"), (nation, theatre, unit, cls))

    def test_a_unit_segment_does_not_break_the_match(self) -> None:
        # FH and FHSW file kits one folder deeper, under the unit that fields them.
        nation, theatre, unit, cls = classify(
            "objects/Items/JapKit/SNLF/1SNLF_OfficerMp18/Objects.con")
        self.assertEqual(("jap", None, "snlf", "1snlf_officermp18"),
                         (nation, theatre, unit, cls))

    def test_something_outside_the_items_tree_is_not_a_kit_path(self) -> None:
        self.assertEqual((None, None, None, None),
                         classify("Objects/Soldiers/USSoldier/Objects.con"))


class KitPartTests(unittest.TestCase):
    def library(self) -> ObjectLibrary:
        library = ObjectLibrary()
        library.add_con("Objects/Items/USKit/Medic/Objects.con", """
ObjectTemplate.create Kit US_Medic
ObjectTemplate.setType Medic
ObjectTemplate.setKitTeam 2
ObjectTemplate.geometry Kit_Allies_Medic
ObjectTemplate.addTemplate Medic_helm_us
ObjectTemplate.addTemplate US_Medic_hippack
ObjectTemplate.addTemplate nochute
ObjectTemplate.addTemplate Thompson
""")
        library.add_con("Objects/Items/USKit/Common/Objects.con", """
ObjectTemplate.create KitPart Medic_helm_us
ObjectTemplate.geometry Medic_helm_us
ObjectTemplate.setBoneName A

ObjectTemplate.create KitPart US_Medic_hippack
ObjectTemplate.geometry US_Medic_hippack
ObjectTemplate.setBoneName HipPack

ObjectTemplate.create ActiveKitPart nochute
ObjectTemplate.setBoneName backpack
ObjectTemplate.OverrideAirMovementInhibitations 1
""")
        library.add_con("Objects/HandWeapons/Thompson/Objects.con", """
ObjectTemplate.create ProjectileLauncher Thompson
""")
        return library

    def test_worn_parts_are_split_from_carried_weapons(self) -> None:
        library = self.library()
        worn, carried = kit_parts(library, library.object("US_Medic"))
        self.assertEqual([("head", "Medic_helm_us"), ("hip", "US_Medic_hippack")],
                         [(part.slot, part.template) for part in worn])
        self.assertIn("Thompson", carried)

    def test_a_bone_without_a_mesh_is_behaviour_not_appearance(self) -> None:
        # EoD's `nochute` and FH's `Chutedisabler` sit on `backpack` and carry
        # nothing but a parachute flag. Listing them as worn puts a permanent
        # "not extracted" row on every EoD kit for a thing never meant to be seen.
        library = self.library()
        worn, _ = kit_parts(library, library.object("US_Medic"))
        self.assertNotIn("nochute", [part.template for part in worn])

    def test_a_nochute_part_overrides_air_movement(self) -> None:
        """`overrideAirMovementInhibitations` on an `ActiveKitPart` the kit
        wears keeps the soldier out of free fall (PARA-1); the word is read
        back from the part's own create block, case and all."""
        library = self.library()
        sources = {
            "Objects/Items/USKit/Common/Objects.con": b"""
ObjectTemplate.create KitPart Medic_helm_us
ObjectTemplate.setBoneName A

rem ObjectTemplate.OverrideAirMovementInhibitations 1 belongs to the next one
ObjectTemplate.create ActiveKitPart nochute
ObjectTemplate.setBoneName backpack
ObjectTemplate.OverrideAirMovementInhibitations 1
""",
        }
        self.assertTrue(overrides_air_movement(
            library, library.object("US_Medic"), sources.get))
        # The same part with the word off, or a kit without the part.
        sources["Objects/Items/USKit/Common/Objects.con"] = sources[
            "Objects/Items/USKit/Common/Objects.con"].replace(b"Inhibitations 1", b"Inhibitations 0")
        self.assertFalse(overrides_air_movement(
            library, library.object("US_Medic"), sources.get))
        library.add_con("Objects/Items/USKit/Assault/Objects.con", """
ObjectTemplate.create Kit US_Assault
ObjectTemplate.addTemplate Medic_helm_us
ObjectTemplate.addTemplate Thompson
""")
        self.assertFalse(overrides_air_movement(
            library, library.object("US_Assault"), lambda path: None))

    def test_a_geometryless_part_resolves_through_its_holder(self) -> None:
        # FH writes `ObjectTemplate.geometry` with no argument and hangs the
        # real mesh off a `<Name>Holder` child, which is how it mixes bare heads
        # and soft caps into one helmet roll.
        library = ObjectLibrary()
        library.add_con("Objects/Items/GerKit/Winter/Objects.con", """
ObjectTemplate.create Kit German_Winter
ObjectTemplate.addTemplate German_Helmets3
""")
        library.add_con("Objects/Items/GerKit/Common/Objects.con", """
ObjectTemplate.create KitPart German_Helmets3
ObjectTemplate.geometry
ObjectTemplate.setBoneName A
ObjectTemplate.addTemplate German_CapHolder
ObjectTemplate.setPosition -0.005/0/0

ObjectTemplate.create SimpleObject German_CapHolder
ObjectTemplate.geometry GerCap_M1
""")
        worn, _ = kit_parts(library, library.object("German_Winter"))
        self.assertEqual(1, len(worn))
        self.assertEqual("GerCap_M1", worn[0].geometry)
        self.assertTrue(worn[0].via_holder)

    def test_a_random_roll_keeps_every_variant(self) -> None:
        # `setRandomGeometries 3` means "pick among VCHat1..VCHat3", and the
        # bare name is deliberately absent from the library. Miss this and every
        # Viet Cong rifleman reports bare-headed.
        library = ObjectLibrary()
        library.add_con("objects/Items/VCKit/Rifleman/Objects.con", """
ObjectTemplate.create Kit VC_Rifleman
ObjectTemplate.addTemplate VCHat
ObjectTemplate.setRandomGeometries 3
""")
        library.add_con("objects/Items/BaseKit/Objects.con", """
ObjectTemplate.create KitPart VCHat1
ObjectTemplate.geometry VCHat
ObjectTemplate.setBoneName A

ObjectTemplate.create KitPart VCHat2
ObjectTemplate.geometry VCHat_green
ObjectTemplate.setBoneName A

ObjectTemplate.create KitPart VCHat3
ObjectTemplate.geometry VCHat
ObjectTemplate.setBoneName A
""")
        worn, _ = kit_parts(library, library.object("VC_Rifleman"))
        self.assertEqual(1, len(worn))
        self.assertEqual("VCHat1", worn[0].template)
        self.assertEqual(["VCHat2", "VCHat3"], worn[0].alternatives)

    def test_the_class_comes_from_setType_not_the_folder(self) -> None:
        kits = collect(self.library())
        self.assertEqual("Medic", kits["us_medic"].kit_class)
        self.assertEqual("US", kits["us_medic"].nation)
        self.assertEqual(2, kits["us_medic"].team)
        # The kit's own geometry is the mesh it becomes when dropped, not
        # something the soldier wears.
        self.assertEqual("Kit_Allies_Medic", kits["us_medic"].pickup)


class CollectEveryKitTests(unittest.TestCase):
    """The engine finds a kit by name; its folder is only a label."""

    def library(self) -> ObjectLibrary:
        library = ObjectLibrary()
        # bf1918 files by period rather than as `<Nation>Kit/`.
        library.add_con("objects/Items/Austrian_Kit_Early/Officer/Objects.con", """
ObjectTemplate.create Kit kuk_Officer2
ObjectTemplate.setType Assault
ObjectTemplate.addTemplate Steyr_M1912
""")
        # FHSW declares a quarter of its kits inside the level that binds them.
        library.add_con("bf1942/levels/Way_to_Paris-1946/Objects/2OfficerStenMk2Night/Objects.con", """
ObjectTemplate.create Kit 1Canadian_OfficerStenMk2Night
ObjectTemplate.addTemplate StenMk2
""")
        library.add_con("Objects/Items/USKit/Medic/Objects.con", """
ObjectTemplate.create Kit US_Medic
ObjectTemplate.setType Medic
""")
        return library

    def test_a_kit_filed_outside_the_convention_is_collected(self) -> None:
        kit = collect(self.library())["kuk_officer2"]
        # The period folder still names its army: `Austrian_` resolves
        # (roster.NATION_LABELS, SIDE-3).
        self.assertEqual("Austro-Hungarian", kit.nation)
        self.assertEqual("Assault", kit.kit_class)
        self.assertEqual(["Steyr_M1912"], kit.carried)

    def test_a_kit_a_level_declares_for_itself_is_collected(self) -> None:
        kit = collect(self.library())["1canadian_officerstenmk2night"]
        self.assertEqual("Base", kit.kit_class)
        self.assertEqual(["StenMk2"], kit.carried)

    def test_a_kit_filed_by_the_convention_keeps_its_nation(self) -> None:
        self.assertEqual("US", collect(self.library())["us_medic"].nation)

    def test_a_level_declared_kit_takes_its_nation_from_its_name(self) -> None:
        # DC Final files two anti-air kits inside DC_First_Light; the name's
        # prefix is the only label they carry.
        library = self.library()
        library.add_con("bf1942/levels/DC_First_Light/objects/AntiAir2/Objects.con", """
ObjectTemplate.create Kit US_AA2
""")
        library.add_con("bf1942/levels/DC_First_Light/objects/Iraq_AntiAir2/Objects.con", """
ObjectTemplate.create Kit Iraq_AA2
""")
        kits = collect(library)
        self.assertEqual("US", kits["us_aa2"].nation)
        self.assertEqual("Iraqi", kits["iraq_aa2"].nation)

    def test_desert_combat_iraqi_kits_have_a_nation(self) -> None:
        library = self.library()
        library.add_con("OBJECTS/items/IraqKit/Assault/Objects.con", """
ObjectTemplate.create Kit Iraq_Assault
ObjectTemplate.setType Assault
""")
        self.assertEqual("Iraqi", collect(library)["iraq_assault"].nation)


class PoseCandidateTests(unittest.TestCase):
    """Which weapons to pose a kit's wearer holding, best first."""

    POSABLE = {"thompson": "Thompson", "colt": "Colt", "mp18": "Mp18"}

    def kit(self, primary: str | None, carried: list[str]) -> Kit:
        return Kit(template="K", source="", nation=None, kit_class="Base",
                   carried=list(carried), primary=primary)

    def test_the_spawn_weapon_comes_first(self) -> None:
        kit = self.kit("Thompson", ["KnifeAllies", "Colt", "Thompson"])
        self.assertEqual(["Thompson", "Colt"], pose_candidates(kit, self.POSABLE))

    def test_a_name_comes_back_as_the_pose_files_spell_it(self) -> None:
        self.assertEqual(["Mp18"], pose_candidates(self.kit("MP18", ["MP18"]), self.POSABLE))

    def test_without_a_spawn_weapon_the_posable_items_keep_their_order(self) -> None:
        kit = self.kit(None, ["nochute", "Colt", "Binoculars", "Thompson"])
        self.assertEqual(["Colt", "Thompson"], pose_candidates(kit, self.POSABLE))

    def test_a_kit_with_nothing_posable_has_no_candidates(self) -> None:
        self.assertEqual([], pose_candidates(self.kit(None, ["Binoculars"]), self.POSABLE))


class RandomItemTests(unittest.TestCase):
    """A kit's `setRandomGeometries` child is a roll, never an item of its
    own name (ledger KIT-1): FHSW's British tank commander, as its files
    declare him."""

    def library(self) -> ObjectLibrary:
        library = ObjectLibrary()
        library.add_con("Objects/Items/BritKit/5TankCommanderNo2Smoke2R/Objects.con", """
ObjectTemplate.create Kit 5GB_TankCommanderNo2Smoke2R
ObjectTemplate.setType Engineer
ObjectTemplate.addTemplate Brit_TankOfficer_Beret
ObjectTemplate.addTemplate RandomGBTankcommander
ObjectTemplate.setRandomGeometries 4
ObjectTemplate.addTemplate KnifeAllies
ObjectTemplate.addTemplate RandomSmokeItem4M8
ObjectTemplate.setRandomGeometries 3
ObjectTemplate.addTemplate RepairPack
""")
        library.add_con("Objects/Items/BritKit/Common/Objects.con", """
ObjectTemplate.create KitPart Brit_TankOfficer_Beret
ObjectTemplate.geometry Brit_TankOfficer_Beret
ObjectTemplate.setBoneName A
""")
        # `!_PACK_COMMON/Compressed.con`: three No2s and a Sten, each its own
        # template including the weapon it is.
        library.add_con("Objects/HandWeapons/!_PACK_COMMON/Compressed.con", """
ObjectTemplate.create HandFireArms RandomGBTankcommander1
ObjectTemplate.itemIndex 3
ObjectTemplate.create HandFireArms RandomGBTankcommander2
ObjectTemplate.itemIndex 3
ObjectTemplate.create HandFireArms RandomGBTankcommander3
ObjectTemplate.itemIndex 3
ObjectTemplate.create HandFireArms randomGBTankCommander4
ObjectTemplate.itemIndex 3
ObjectTemplate.create HandFireArms RandomSmokeItem4M81
ObjectTemplate.itemIndex 4
ObjectTemplate.create HandFireArms KnifeAllies
ObjectTemplate.itemIndex 1
ObjectTemplate.create HandFireArms RepairPack
ObjectTemplate.itemIndex 6
""")
        return library

    def kit(self) -> Kit:
        return collect(self.library())["5gb_tankcommanderno2smoke2r"]

    def test_every_rolled_child_is_listed_in_roll_order(self) -> None:
        rolled = self.kit().random
        self.assertEqual([("RandomGBTankcommander", 4), ("RandomSmokeItem4M8", 3)],
                         [(r.template, r.count) for r in rolled])

    def test_each_variant_is_spelled_as_its_create_line_or_absent(self) -> None:
        tank, smoke = self.kit().random
        self.assertEqual(["RandomGBTankcommander1", "RandomGBTankcommander2",
                          "RandomGBTankcommander3", "randomGBTankCommander4"], tank.variants)
        # A roll the mod never declared a template for gives nothing (KIT-3).
        self.assertEqual(["RandomSmokeItem4M81", None, None], smoke.variants)

    def test_a_rolled_spawn_weapon_is_the_primary_by_its_bundle_name(self) -> None:
        # Its variants sit at slot 3; which one is in hand is the spawn's roll.
        self.assertEqual("RandomGBTankcommander", self.kit().primary)

    def test_the_carried_list_keeps_the_bundle(self) -> None:
        self.assertEqual(["RandomGBTankcommander", "KnifeAllies", "RandomSmokeItem4M8",
                          "RepairPack"], self.kit().carried)

    def test_variants_of_a_bundle_and_of_a_plain_item(self) -> None:
        kit = self.kit()
        self.assertEqual(["RandomSmokeItem4M81"], kit.variants_of("randomsmokeitem4m8"))
        self.assertIsNone(kit.variants_of("KnifeAllies"))

    def test_every_variant_leads_a_pose_job_of_its_own(self) -> None:
        kit = self.kit()
        posable = {"randomgbtankcommander1": "RandomGBTankcommander1",
                   "randomgbtankcommander2": "RandomGBTankcommander2",
                   "randomgbtankcommander3": "RandomGBTankcommander3",
                   "randomgbtankcommander4": "RandomGBTankcommander4",
                   "knifeallies": "KnifeAllies"}
        self.assertEqual(
            [("RandomGBTankcommander1", "KnifeAllies"), ("RandomGBTankcommander2", "KnifeAllies"),
             ("RandomGBTankcommander3", "KnifeAllies"), ("RandomGBTankcommander4", "KnifeAllies")],
            pose_candidate_sets(kit, posable))

    def test_a_kit_with_nothing_rolled_is_one_pose_job(self) -> None:
        kit = Kit(template="K", source="", nation=None, kit_class="Base",
                  carried=["Thompson", "Colt"], primary="Thompson")
        self.assertEqual([("Thompson", "Colt")],
                         pose_candidate_sets(kit, {"thompson": "Thompson", "colt": "Colt"}))


class SpellSoldiersTests(unittest.TestCase):
    """The engine finds a template whatever its case (ledger LOAD-7); the
    files are named after its `create` line."""

    def test_a_team_skin_is_respelled_as_the_template_spells_it(self) -> None:
        library = ObjectLibrary()
        library.add_con("Objects/Soldiers/French/Objects.con",
                        "ObjectTemplate.create BFSoldier FrenchSoldier\n")
        teams = parse_level_kits("game.setTeamSkin 2 frenchsoldier\n"
                                 "game.setTeamSkin 1 NoSuchSoldier\n")
        loadouts = {"Counterattack-1950": teams}
        spell_soldiers(loadouts, library)
        self.assertEqual("FrenchSoldier", teams[2].soldier)
        # A name the library lacks is kept as the level wrote it.
        self.assertEqual("NoSuchSoldier", teams[1].soldier)


class BrowsableTests(unittest.TestCase):
    def kit(self, name: str, *, levels: list[str]) -> Kit:
        return Kit(template=name, source="", nation="Viet Cong",
                   kit_class="Scout", levels=list(levels))

    def test_a_kit_no_level_binds_is_not_browsable(self) -> None:
        kits = {"a": self.kit("VC_Scout", levels=["Ia_Drang"]),
                "b": self.kit("VC_Unused", levels=[])}
        self.assertEqual(["VC_Scout"], [k.template for k in browsable(kits)])

    def test_a_parachute_twin_folds_into_its_base_kit(self) -> None:
        # EoD ships every kit twice; 115 of the 116 `_CHUTE` pairs differ from
        # their base by one flag. Folding them takes 194 bound kits to 102.
        base = self.kit("VC_Scout", levels=["Ia_Drang"])
        twin = self.kit("VC_Scout_CHUTE", levels=["Hue"])
        kept = browsable({"vc_scout": base, "vc_scout_chute": twin})
        self.assertEqual(["VC_Scout"], [k.template for k in kept])
        # The twin's maps are not lost with it — a parachute map fields the kit
        # just as much as a ground one.
        self.assertEqual(["Hue", "Ia_Drang"], sorted(kept[0].levels))

    def test_a_twin_whose_base_is_dead_survives_on_its_own(self) -> None:
        # Otherwise the only copy of that loadout disappears silently.
        base = self.kit("VC_Scout", levels=[])
        twin = self.kit("VC_Scout_CHUTE", levels=["Hue"])
        kept = browsable({"vc_scout": base, "vc_scout_chute": twin})
        self.assertEqual(["VC_Scout_CHUTE"], [k.template for k in kept])


class PrimaryWeaponTests(unittest.TestCase):
    """The weapon in hand on spawn is the kit's `HandFireArms` at `itemIndex 3`."""

    def library(self) -> ObjectLibrary:
        library = ObjectLibrary()
        # The German scout, as the kit file spells its weapons — lower-case
        # `k98Sniper` and `walterp38` — with the knife declared first, the way
        # `JapKit/Scout` orders its binoculars last and its grenade before.
        library.add_con("Objects/Items/GerKit/Scout/Objects.con", """
ObjectTemplate.create Kit German_Scout
ObjectTemplate.setType Scout
ObjectTemplate.setKitTeam 1
ObjectTemplate.geometry Kit_Axis_Scout
ObjectTemplate.addTemplate German_Helmet
ObjectTemplate.addTemplate KnifeAxis
ObjectTemplate.addTemplate k98Sniper
ObjectTemplate.addTemplate walterp38
ObjectTemplate.addTemplate Binoculars
ObjectTemplate.addTemplate GrenadeAxis
""")
        library.add_con("Objects/Items/GerKit/Common/Objects.con", """
ObjectTemplate.create KitPart German_Helmet
ObjectTemplate.geometry German_Helmet
ObjectTemplate.setBoneName A
""")
        library.add_con("Objects/HandWeapons/K98/Objects.con", """
ObjectTemplate.create HandFireArms K98
ObjectTemplate.itemIndex 3
ObjectTemplate.projectileTemplate K98Projectile

ObjectTemplate.create HandFireArms K98Sniper
ObjectTemplate.itemIndex 3
ObjectTemplate.projectileTemplate K98Projectile
""")
        library.add_con("Objects/HandWeapons/WalterP38/Objects.con", """
ObjectTemplate.create HandFireArms WalterP38
ObjectTemplate.itemIndex 2
""")
        library.add_con("Objects/HandWeapons/KnifeAxis/Objects.con", """
ObjectTemplate.create HandFireArms KnifeAxis
ObjectTemplate.itemIndex 1
""")
        library.add_con("Objects/HandWeapons/Binoculars/Objects.con", """
ObjectTemplate.create HandFireArms Binoculars
ObjectTemplate.itemIndex 5
""")
        library.add_con("Objects/HandWeapons/GrenadeAxis/Objects.con", """
ObjectTemplate.create HandFireArms GrenadeAxis
ObjectTemplate.itemIndex 4
""")
        return library

    def test_item_index_is_read_onto_the_weapon(self) -> None:
        library = self.library()
        self.assertEqual(3, library.object("K98Sniper").item_index)
        self.assertEqual(2, library.object("WalterP38").item_index)
        self.assertIsNone(library.object("German_Scout").item_index)

    def test_the_primary_is_the_slot_3_weapon_not_the_first_declared(self) -> None:
        # The knife is declared first and the pistol is a HandFireArms too;
        # neither is what the soldier appears holding.
        library = self.library()
        self.assertEqual("K98Sniper",
                         primary_weapon(library, library.object("German_Scout")))

    def test_the_primary_is_spelled_as_its_own_create_line(self) -> None:
        # The kit says `k98Sniper`; the glb is `K98Sniper.glb`, named from the
        # weapon's declaration. A case-mismatched URL is a 404.
        library = self.library()
        self.assertEqual("K98Sniper",
                         primary_weapon(library, library.object("German_Scout")))
        self.assertEqual(3, PRIMARY_ITEM_INDEX)

    def test_collect_records_the_primary_on_the_kit(self) -> None:
        kits = collect(self.library())
        self.assertEqual("K98Sniper", kits["german_scout"].primary)

    def test_two_weapons_at_slot_3_spawn_with_the_first_declared(self) -> None:
        # "The order is important, first the best weapons!" — GerKit/Assault.
        library = ObjectLibrary()
        library.add_con("Objects/Items/USKit/Assault/Objects.con", """
ObjectTemplate.create Kit Us_Assault
ObjectTemplate.addTemplate Bar1918
ObjectTemplate.addTemplate Thompson
""")
        library.add_con("Objects/HandWeapons/Bar1918/Objects.con", """
ObjectTemplate.create HandFireArms Bar1918
ObjectTemplate.itemIndex 3
""")
        library.add_con("Objects/HandWeapons/Thompson/Objects.con", """
ObjectTemplate.create HandFireArms Thompson
ObjectTemplate.itemIndex 3
""")
        self.assertEqual("Bar1918",
                         primary_weapon(library, library.object("Us_Assault")))

    def test_a_weapon_behind_a_wrapper_is_still_found(self) -> None:
        # A mod that bundles its weapons: the kit names the wrapper, the
        # wrapper names the HandFireArms.
        library = ObjectLibrary()
        library.add_con("Objects/Items/NVAKit/Assault/Objects.con", """
ObjectTemplate.create Kit NVA_Assault
ObjectTemplate.addTemplate NVA_Rifle_Bundle
""")
        library.add_con("Objects/HandWeapons/AK47/Objects.con", """
ObjectTemplate.create Bundle NVA_Rifle_Bundle
ObjectTemplate.addTemplate AK47

ObjectTemplate.create HandFireArms AK47
ObjectTemplate.itemIndex 3
""")
        self.assertEqual(["NVA_Rifle_Bundle", "AK47"],
                         carried_templates(library, library.object("NVA_Assault")))
        self.assertEqual("AK47",
                         primary_weapon(library, library.object("NVA_Assault")))

    def test_a_kit_with_nothing_at_slot_3_has_no_primary(self) -> None:
        # EoD's pilot kits: a pistol and a knife, nothing to raise on spawn.
        library = ObjectLibrary()
        library.add_con("Objects/Items/USKit/JetPilot/Objects.con", """
ObjectTemplate.create Kit US_JetPilot
ObjectTemplate.addTemplate Colt
ObjectTemplate.addTemplate KnifeAllies
""")
        library.add_con("Objects/HandWeapons/Colt/Objects.con", """
ObjectTemplate.create HandFireArms Colt
ObjectTemplate.itemIndex 2

ObjectTemplate.create HandFireArms KnifeAllies
ObjectTemplate.itemIndex 1
""")
        self.assertIsNone(primary_weapon(library, library.object("US_JetPilot")))


class LevelKitTests(unittest.TestCase):
    """`Init.con`'s `setTeamSkin` / `setKit` lines, replayed as the engine does."""

    def test_each_team_gets_its_soldier_and_a_kit_per_slot(self) -> None:
        teams = parse_level_kits("""
game.setTeamSkin 1 JapaneseSoldier
game.setKit 1 0 Jap_Scout
game.setKit 1 1 Jap_Assault
game.setKit 1 2 Jap_AT
game.setTeamSkin 2 USSoldier
game.setKit 2 0 US_Scout
game.setKit 2 2 Us_AT
""")
        self.assertEqual({1, 2}, set(teams))
        self.assertEqual("JapaneseSoldier", teams[1].soldier)
        self.assertEqual({0: "Jap_Scout", 1: "Jap_Assault", 2: "Jap_AT"}, teams[1].slots)
        self.assertEqual("USSoldier", teams[2].soldier)
        self.assertEqual({0: "US_Scout", 2: "Us_AT"}, teams[2].slots)

    def test_a_later_binding_replaces_the_slot(self) -> None:
        teams = parse_level_kits("""
game.setTeamSkin 2 CanadianSoldier
game.setKit 2 0 Canadian_Scout
game.setKit 2 1 Canadian_Assault
game.setTeamSkin 2 BritishSoldier
game.setKit 2 0 GB_Scout
game.setKit 2 1 GB_Assault
""")
        self.assertEqual("BritishSoldier", teams[2].soldier)
        self.assertEqual({0: "GB_Scout", 1: "GB_Assault"}, teams[2].slots)

    def test_a_beginrem_block_does_not_replace_the_binding(self) -> None:
        # Liberation_of_Caen sets team 2 twice: the live Canadian binding, then
        # the British one the level author parked in `beginrem .. endrem`. The
        # engine's parser does not execute that block — a MoonGamers round's
        # recorded join database carries the `Canadian_*` kit objects — so the
        # Canadians keep the team.
        teams = parse_level_kits("""
game.setTeamSkin 2 CanadianSoldier
game.setKit 2 0 Canadian_Scout
game.setKit 2 1 Canadian_Assault
beginrem
game.setTeamSkin 2 BritishSoldier
game.setKit 2 0 GB_Scout
game.setKit 2 1 GB_Assault
endrem
""")
        self.assertEqual("CanadianSoldier", teams[2].soldier)
        self.assertEqual({0: "Canadian_Scout", 1: "Canadian_Assault"}, teams[2].slots)

    def test_case_and_indentation_do_not_matter(self) -> None:
        teams = parse_level_kits("   Game.SetKit 1 4 German_Engineer\n")
        self.assertEqual({4: "German_Engineer"}, teams[1].slots)
        self.assertIsNone(teams[1].soldier)

    def test_unrelated_lines_are_ignored(self) -> None:
        teams = parse_level_kits("""
game.setNumberOfTickets 1 200
game.setTeamSkin 1 GermanSoldier
rem game.setKit 1 0 Commented_Out
""")
        self.assertEqual({1: "GermanSoldier"}, {t: v.soldier for t, v in teams.items()})
        self.assertEqual({}, teams[1].slots)


def _fake_archives(content: dict[str, dict[str, bytes]], broken: frozenset[str] = frozenset()):
    """A stand-in for `RfaArchive`, keyed by filename rather than real bytes.

    See `tests/test_roster.py`'s copy of this helper for the full rationale;
    duplicated here rather than imported so each test module stays
    self-contained, matching this suite's existing convention.
    """
    class _FakeArchive:
        def __init__(self, path: Path) -> None:
            if path.name in broken:
                raise ValueError(f"synthetic corruption: {path.name}")
            self._payloads = content.get(path.name, {})
            self.entries = list(self._payloads)

        def read(self, name: str) -> bytes:
            return self._payloads[name]

    return _FakeArchive


class LevelLoadoutsPatchTests(unittest.TestCase):
    """`level_loadouts` reads a level's numbered patch over its base.

    The five vanilla Pacific `_003` layers rebind the US side from
    `USSoldier`/`US_*` to `USMarineSoldier`/`USMarine_*`; the base archive
    alone (the old behaviour) reports kits the game never actually deals.
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.levels_dir = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_inherited_root_uses_parent_patches_and_child_includes(self) -> None:
        from bf42.rfa import write_rfa

        child, base = [self.levels_dir / "Mods" / name for name in ("Infantry", "bf1942")]
        levels = Path("Archives/bf1942/levels")
        for mod in (child, base):
            (mod / levels).mkdir(parents=True)
        root = "bf1942/levels/Berlin/"
        write_rfa(base / levels / "Berlin.rfa", {
            root + "Init.con": b"game.setKit 1 0 Old\n",
            root + "Slots.con": b"game.setKit 1 1 Parent\n"})
        write_rfa(base / levels / "Berlin_003.rfa", {
            root + "Init.con": b"game.setKit 1 0 Patched\nrun Slots\n"})
        path = child / levels / "berlin.rfa"
        write_rfa(path, {root + "Menu/Init.con": b"game.setKit 1 0 Menu\n",
                         root + "Slots.con": b"game.setKit 1 1 Child\n"})
        teams = level_loadouts([("berlin", path)], [child, base])["berlin"]
        self.assertEqual({0: "Patched", 1: "Child"}, teams[1].slots)

    def test_a_patched_level_reports_the_patched_kits(self) -> None:
        (self.levels_dir / "Wake.rfa").touch()
        (self.levels_dir / "Wake_003.rfa").touch()
        content = {
            "Wake.rfa": {"bf1942/levels/Wake/Init.con": b"""
game.setTeamSkin 2 USSoldier
game.setKit 2 4 US_Engineer
"""},
            "Wake_003.rfa": {"bf1942/levels/Wake/Init.con": b"""
game.setTeamSkin 2 USMarineSoldier
game.setKit 2 4 USMarine_Engineer
"""},
        }
        with mock.patch("bf42.rfa.RfaArchive", _fake_archives(content)):
            loadouts = level_loadouts([("Wake", self.levels_dir / "Wake.rfa")])

        team2 = loadouts["Wake"][2]
        self.assertEqual("USMarineSoldier", team2.soldier)
        self.assertEqual("USMarine_Engineer", team2.slots[4])

    def test_a_level_with_no_patch_is_unaffected(self) -> None:
        (self.levels_dir / "El_Alamein.rfa").touch()
        content = {
            "El_Alamein.rfa": {"bf1942/levels/El_Alamein/Init.con": b"""
game.setTeamSkin 1 GermanDesertSoldier
game.setKit 1 4 GerKitdesert_Engineer
"""},
        }
        with mock.patch("bf42.rfa.RfaArchive", _fake_archives(content)):
            loadouts = level_loadouts([("El_Alamein", self.levels_dir / "El_Alamein.rfa")])

        self.assertEqual("GermanDesertSoldier", loadouts["El_Alamein"][1].soldier)

    def test_the_root_init_con_is_read_not_the_first_of_that_name(self) -> None:
        # DC_Coastal_Hammer's index lists `CustomObjects/INIT.con` (no kits)
        # ahead of the root `Init.con` the engine runs; the old pick took it
        # and the level came out `{}`, so both sides spawned with fallbacks.
        (self.levels_dir / "DC_Coastal_Hammer.rfa").touch()
        content = {
            "DC_Coastal_Hammer.rfa": {
                "bf1942/levels/DC_Coastal_Hammer/CustomObjects/INIT.con":
                    b"run Objects\n",
                "bf1942/levels/DC_Coastal_Hammer/Init.con": b"""
game.setTeamSkin 1 IraqSoldier
game.setKit 1 0 Iraq_Sniper
game.setTeamSkin 2 USSoldier
game.setKit 2 0 US_Sniper
""",
                "bf1942/levels/DC_Coastal_Hammer/Init/Terrain.con": b"",
                "bf1942/levels/DC_Coastal_Hammer/Menu/Init.con": b"",
            },
        }
        with mock.patch("bf42.rfa.RfaArchive", _fake_archives(content)):
            loadouts = level_loadouts(
                [("DC_Coastal_Hammer", self.levels_dir / "DC_Coastal_Hammer.rfa")])
        teams = loadouts["DC_Coastal_Hammer"]
        self.assertEqual("IraqSoldier", teams[1].soldier)
        self.assertEqual({0: "US_Sniper"}, teams[2].slots)

    def test_a_level_with_only_nested_init_cons_binds_nothing(self) -> None:
        (self.levels_dir / "Nested.rfa").touch()
        content = {"Nested.rfa": {
            "bf1942/levels/Nested/Objects/INIT.con": b"game.setKit 1 0 X\n",
            "bf1942/levels/Nested/Menu/Init.con": b"game.setKit 1 0 Y\n"}}
        with mock.patch("bf42.rfa.RfaArchive", _fake_archives(content)):
            loadouts = level_loadouts([("Nested", self.levels_dir / "Nested.rfa")])
        self.assertEqual({}, loadouts)

    def test_a_level_whose_base_wont_open_is_dropped_not_crashed(self) -> None:
        (self.levels_dir / "Tobruk.rfa").touch()
        with mock.patch("bf42.rfa.RfaArchive",
                        _fake_archives({}, broken=frozenset({"Tobruk.rfa"}))):
            loadouts = level_loadouts([("Tobruk", self.levels_dir / "Tobruk.rfa")])
        self.assertEqual({}, loadouts)


@unittest.skipUnless(WAKE_RFA.exists(), "needs the BF1942 install")
class RealWakePatchTests(unittest.TestCase):
    """End-to-end against the real archives: the bug this fix was for.

    `Wake_003.rfa` sits next to `Wake.rfa` in the real install and rewrites
    `game.setTeamSkin 2` from `USSoldier` to `USMarineSoldier`. A screenshot
    of Wake's US Engineer in-game shows Marine camo sleeves and an M1 Garand,
    not the Army `USSoldier` skin the base archive alone would report.
    """

    @classmethod
    def setUpClass(cls) -> None:
        cls.loadouts = level_loadouts([("Wake", WAKE_RFA)])

    def test_team_2_is_rebound_to_the_marine_soldier(self) -> None:
        self.assertEqual("USMarineSoldier", self.loadouts["Wake"][2].soldier)

    def test_team_2_kits_are_the_marine_variants(self) -> None:
        slots = self.loadouts["Wake"][2].slots
        # US_Scout, Us_Assault, US_AT, US_Medic, US_Engineer -> their
        # USMarine_* counterparts, slots 0..4 per the task's own mapping.
        for slot in range(5):
            self.assertTrue(slots[slot].lower().startswith("usmarine"),
                            f"slot {slot} still reads {slots[slot]!r}")

    def test_team_1_is_unaffected(self) -> None:
        # Only the US side's binding was patched.
        self.assertEqual("JapaneseSoldier", self.loadouts["Wake"][1].soldier)


DC_FINAL_LEVELS = (Path.home() / ".wine/drive_c/EA Games/Battlefield 1942/Mods"
                   "/DC_Final/Archives/BF1942/levels")
COASTAL_HAMMER_RFA = DC_FINAL_LEVELS / "DC_Coastal_Hammer.rfa"


@unittest.skipUnless(COASTAL_HAMMER_RFA.exists(), "needs the DC Final install")
class RealCoastalHammerTests(unittest.TestCase):
    """DC_Coastal_Hammer's archive lists `CustomObjects/INIT.con` before the
    root `Init.con`; the level's six kits a side are in the root one."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.loadouts = level_loadouts([("DC_Coastal_Hammer", COASTAL_HAMMER_RFA)])

    def test_both_sides_get_their_soldier_and_six_kits(self) -> None:
        teams = self.loadouts["DC_Coastal_Hammer"]
        self.assertEqual("IraqSoldier", teams[1].soldier)
        self.assertEqual("USSoldier", teams[2].soldier)
        self.assertEqual(list(range(6)), sorted(teams[1].slots))
        self.assertEqual(list(range(6)), sorted(teams[2].slots))


class LevelPadTests(unittest.TestCase):
    """`level_pads`: what a level's placed ObjectSpawners name, every layer.

    Desert Combat 0.7 hands out its M82 and Stinger kits only from pads, so a
    kit sweep that read `game.setKit` alone never saw them (kit-pickups).
    """

    LEVEL = "bf1942/levels/DC_Test/"

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.levels_dir = Path(self._tmp.name)
        (self.levels_dir / "DC_Test.rfa").touch()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def pads(self, files: dict[str, bytes]) -> dict:
        content = {"DC_Test.rfa": {self.LEVEL + name: body for name, body in files.items()}}
        with mock.patch("bf42.level.RfaArchive", _fake_archives(content)):
            return level_pads([("DC_Test", self.levels_dir / "DC_Test.rfa")])

    def test_placed_spawners_in_every_layer_name_their_templates(self) -> None:
        pads = self.pads({
            "Init.con": b"game.setTeamSkin 1 IraqSoldier\ngame.setTeamSkin 2 USSoldier\n",
            "Conquest/ObjectSpawnTemplates.con": b"""
ObjectTemplate.create ObjectSpawner m82sniperspawner
ObjectTemplate.setObjectTemplate 1 US_Sniper_Hvy
ObjectTemplate.setObjectTemplate 2 US_Sniper_Hvy
ObjectTemplate.create ObjectSpawner unplacedspawner
ObjectTemplate.setObjectTemplate 2 US_Unplaced
""",
            "Conquest/ObjectSpawns.con": b"""
Object.create m82sniperspawner
Object.absolutePosition 10/20/30
Object.setTeam 2
""",
            "Ctf/ObjectSpawnTemplates.con": b"""
ObjectTemplate.create ObjectSpawner aaspawner
ObjectTemplate.setObjectTemplate 1 Iraq_AA
ObjectTemplate.setObjectTemplate 2 us_aa
""",
            "Ctf/ObjectSpawns.con": b"Object.create aaspawner\nObject.absolutePosition 1/2/3\n",
        })
        # A spawner no `ObjectSpawns.con` places spawns nothing; both sides'
        # entries of a placed one count.
        self.assertEqual({"us_sniper_hvy": "US_Sniper_Hvy", "iraq_aa": "Iraq_AA",
                          "us_aa": "us_aa"}, pads["DC_Test"])

    def test_a_malformed_layer_does_not_lose_the_others(self) -> None:
        # FHSW's telemark-1943 carries `Object.absolutePosition` with no argument.
        pads = self.pads({
            "Conquest/ObjectSpawnTemplates.con":
                b"ObjectTemplate.create ObjectSpawner s\nObjectTemplate.setObjectTemplate 2 US_AA\n",
            "Conquest/ObjectSpawns.con": b"Object.create s\nObject.absolutePosition 1/2/3\n",
            "Tdm/ObjectSpawnTemplates.con":
                b"ObjectTemplate.create ObjectSpawner t\nObjectTemplate.setObjectTemplate 2 M1A1\n",
            "Tdm/ObjectSpawns.con": b"Object.create t\nObject.absolutePosition\n",
        })
        self.assertEqual({"us_aa": "US_AA"}, pads["DC_Test"])

    def test_placed_statics_are_named_from_every_statics_file(self) -> None:
        # A placed object can lay a kit through a spawner of its own tree
        # (FHSW's `FH_cola_m1` cola machine), so the statics' names ride
        # along for `add_spawner_laid_kits` to walk. moscow-1942's machines
        # are only in its modes' `AdditionalStaticObjects.con`.
        pads = self.pads({
            "StaticObjects.con":
                b"Object.create fh_cola_m1\nObject.absolutePosition 1/2/3\n"
                b"Object.create barn_m1\nObject.absolutePosition 4/5/6\n",
            "Conquest/AdditionalStaticObjects.con":
                b"Object.create jihanki_m1\nObject.absolutePosition 7/8/9\n",
        })
        self.assertEqual({"fh_cola_m1": "fh_cola_m1", "barn_m1": "barn_m1",
                          "jihanki_m1": "jihanki_m1"}, pads["DC_Test"])

    def test_a_malformed_statics_file_does_not_lose_the_spawners(self) -> None:
        pads = self.pads({
            "Conquest/ObjectSpawnTemplates.con":
                b"ObjectTemplate.create ObjectSpawner s\nObjectTemplate.setObjectTemplate 2 US_AA\n",
            "Conquest/ObjectSpawns.con": b"Object.create s\nObject.absolutePosition 1/2/3\n",
            "StaticObjects.con": b"Object.create broken_m1\nObject.absolutePosition\n",
        })
        self.assertEqual({"us_aa": "US_AA"}, pads["DC_Test"])

    def test_a_spawner_also_placed_as_a_static_keeps_the_spawner_spelling(self) -> None:
        # The spawner path answered first long before statics were read;
        # a name both place stays the spawner's.
        pads = self.pads({
            "Conquest/ObjectSpawnTemplates.con":
                b"ObjectTemplate.create ObjectSpawner s\nObjectTemplate.setObjectTemplate 2 US_AA\n",
            "Conquest/ObjectSpawns.con": b"Object.create s\nObject.absolutePosition 1/2/3\n",
            "StaticObjects.con": b"Object.create us_aa\nObject.absolutePosition 4/5/6\n",
        })
        self.assertEqual({"us_aa": "US_AA"}, pads["DC_Test"])

    def test_a_level_whose_archive_wont_open_is_skipped(self) -> None:
        with mock.patch("bf42.level.RfaArchive",
                        _fake_archives({}, broken=frozenset({"DC_Test.rfa"}))):
            self.assertEqual({}, level_pads([("DC_Test", self.levels_dir / "DC_Test.rfa")]))


class BindPadsTests(unittest.TestCase):
    """`bind_pads`: a kit on a pad is live there, and anyone can take it."""

    def setUp(self) -> None:
        self.kits = {
            "us_sniper_hvy": Kit("US_Sniper_hvy", "x", "US", "Scout", team=2),
            "us_sniper": Kit("US_Sniper", "x", "US", "Scout", team=2,
                             levels=["L"], soldiers=["USSoldier"], slots=[0]),
            "teamless": Kit("Teamless", "x", None, "Base"),
        }
        self.loadouts = {"L": {1: TeamLoadout("IraqSoldier"),
                               2: TeamLoadout("USSoldier", {0: "US_Sniper"})}}
        self.pads = {"L": {"us_sniper_hvy": "US_Sniper_Hvy", "us_sniper": "US_Sniper",
                           "teamless": "Teamless", "ust": "UST", "m1a1": "M1A1"}}

    def test_a_pad_only_kit_is_live_and_drawn_on_its_own_side(self) -> None:
        self.assertEqual(3, bind_pads(self.kits, self.loadouts, self.pads))
        m82 = self.kits["us_sniper_hvy"]
        self.assertTrue(m82.live)
        self.assertEqual(["L"], m82.levels)
        self.assertEqual(["L"], m82.pads)
        self.assertEqual([], m82.slots)
        self.assertEqual(["USSoldier"], m82.soldiers)            # setKitTeam 2
        self.assertEqual(["IraqSoldier", "USSoldier"], m82.pickup_soldiers)

    def test_a_bound_kit_keeps_its_wearers(self) -> None:
        bind_pads(self.kits, self.loadouts, self.pads)
        sniper = self.kits["us_sniper"]
        self.assertEqual(["USSoldier"], sniper.soldiers)
        self.assertEqual([0], sniper.slots)
        self.assertEqual(["L"], sniper.pads)
        self.assertEqual(["IraqSoldier", "USSoldier"], sniper.pickup_soldiers)

    def test_a_kit_with_no_team_is_drawn_on_every_side(self) -> None:
        bind_pads(self.kits, self.loadouts, self.pads)
        self.assertEqual(["IraqSoldier", "USSoldier"], self.kits["teamless"].soldiers)

    def test_only_the_levels_asked_for(self) -> None:
        self.assertEqual(0, bind_pads(self.kits, self.loadouts, self.pads, {"Other"}))
        self.assertFalse(self.kits["us_sniper_hvy"].live)



class SpawnerLaidKitsTests(unittest.TestCase):
    """`spawner_laid_kits`: the kits an object's own spawners lay down — a
    vehicle's deploy round (FHSW's Hanomag throws `HanomagMGGunProjectile`,
    whose `HanomagMGDeploySpawner` lays `German_FortificationMg34NoMine`),
    followed through a deployed object's guns, and a placed object's own
    ObjectSpawner children (FHSW's `FH_cola_m1` vending machine stands three
    `Us_ColaBottleFighter*` kits, the 2026-10-19 replay-404 audit's gap)."""

    CON = """
ObjectTemplate.create PlayerControlObject Hanomag
ObjectTemplate.addTemplate HanomagMGDeployPCO
ObjectTemplate.create PlayerControlObject HanomagMGDeployPCO
ObjectTemplate.addTemplate HanomagMGGun
ObjectTemplate.create FireArms HanomagMGGun
ObjectTemplate.projectileTemplate HanomagMGGunProjectile
ObjectTemplate.create Projectile HanomagMGGunProjectile
ObjectTemplate.addTemplate HanomagMGDeploySpawner
ObjectTemplate.create ObjectSpawner HanomagMGDeploySpawner
ObjectTemplate.setObjectTemplate 1 German_FortificationMg34NoMine
ObjectTemplate.setObjectTemplate 2 German_FortificationMg34NoMine
ObjectTemplate.create Kit German_FortificationMg34NoMine

ObjectTemplate.create PlayerControlObject Mobile
ObjectTemplate.addTemplate MobileGun
ObjectTemplate.create FireArms MobileGun
ObjectTemplate.projectileTemplate MobileRound
ObjectTemplate.create Projectile MobileRound
ObjectTemplate.addTemplate MobileSpawner
ObjectTemplate.create ObjectSpawner MobileSpawner
ObjectTemplate.setObjectTemplate 1 MobileStatic
ObjectTemplate.create PlayerControlObject MobileStatic
ObjectTemplate.addTemplate StaticGun
ObjectTemplate.create FireArms StaticGun
ObjectTemplate.projectileTemplate StaticRound
ObjectTemplate.create Projectile StaticRound
ObjectTemplate.addTemplate StaticSpawner
ObjectTemplate.create ObjectSpawner StaticSpawner
ObjectTemplate.setObjectTemplate 1 Mobile
ObjectTemplate.setObjectTemplate 2 Crate_Kit
ObjectTemplate.create Kit Crate_Kit

ObjectTemplate.create Bundle FH_cola_m1
ObjectTemplate.geometry FH_cola_m1
ObjectTemplate.addTemplate ColaBottleSpawner
ObjectTemplate.addTemplate ColaBottleSpawner2
ObjectTemplate.create ObjectSpawner ColaBottleSpawner
ObjectTemplate.setObjectTemplate 1 Us_ColaBottleFighter
ObjectTemplate.setObjectTemplate 2 Us_ColaBottleFighter
ObjectTemplate.create ObjectSpawner ColaBottleSpawner2
ObjectTemplate.setObjectTemplate 1 Us_ColaBottleFighter2
ObjectTemplate.setObjectTemplate 2 Us_ColaBottleFighter2
ObjectTemplate.create Kit Us_ColaBottleFighter
ObjectTemplate.create Kit Us_ColaBottleFighter2

ObjectTemplate.create PlayerControlObject Willy
"""

    def setUp(self) -> None:
        self.library = ObjectLibrary()
        self.library.add_con("Objects/Test/Objects.con", self.CON)

    def test_a_vehicles_deploy_round_lays_its_kit(self) -> None:
        self.assertEqual({"german_fortificationmg34nomine": "German_FortificationMg34NoMine"},
                         spawner_laid_kits(self.library, ["Hanomag"]))

    def test_a_deployed_objects_guns_are_followed(self) -> None:
        self.assertEqual({"crate_kit": "Crate_Kit"}, spawner_laid_kits(self.library, ["Mobile"]))

    def test_a_placed_objects_own_spawners_lay_their_kits(self) -> None:
        # The cola machine: a static whose template tree holds the spawners
        # outright, no FireArms or round in between.
        self.assertEqual({"us_colabottlefighter": "Us_ColaBottleFighter",
                          "us_colabottlefighter2": "Us_ColaBottleFighter2"},
                         spawner_laid_kits(self.library, ["FH_cola_m1"]))

    def test_a_vehicle_with_no_such_gun_lays_nothing(self) -> None:
        self.assertEqual({}, spawner_laid_kits(self.library, ["Willy", "NoSuch"]))

    def test_the_pads_gain_the_kits_in_place(self) -> None:
        pads = {"L": {"hanomag": "Hanomag", "willy": "Willy"}, "M": {"willy": "Willy"}}
        self.assertEqual(1, add_spawner_laid_kits(self.library, pads))
        self.assertEqual("German_FortificationMg34NoMine",
                         pads["L"]["german_fortificationmg34nomine"])
        self.assertEqual({"willy": "Willy"}, pads["M"])
        self.assertEqual(0, add_spawner_laid_kits(self.library, pads))

    def test_a_static_in_the_pads_stands_its_bottles(self) -> None:
        # What `level_pads` now carries for a level placing a cola machine,
        # enriched the way `read_chain_levels` enriches it.
        pads = {"stashuv_area": {"fh_cola_m1": "fh_cola_m1"}}
        self.assertEqual(2, add_spawner_laid_kits(self.library, pads))
        self.assertEqual("Us_ColaBottleFighter", pads["stashuv_area"]["us_colabottlefighter"])
        self.assertEqual("Us_ColaBottleFighter2", pads["stashuv_area"]["us_colabottlefighter2"])

DC_LEVELS = (Path.home() / ".wine/drive_c/EA Games/Battlefield 1942/Mods"
             "/DesertCombat/Archives/bf1942/Levels")
BRAGG_RFA = DC_LEVELS / "DC_Operation_Bragg.rfa"


@unittest.skipUnless(BRAGG_RFA.exists(), "needs the Desert Combat install")
class RealDesertCombatPadTests(unittest.TestCase):
    """DC 0.7's pads, read from the archives: the M82 and Stinger kits on
    Desert Shield and Bragg, and Bragg's Talil spawn carriers, which a pad
    names but which are no kits."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.pads = level_pads([("DC_DesertShield", DC_LEVELS / "DC_DesertShield.rfa"),
                               ("DC_Operation_Bragg", BRAGG_RFA)])

    def test_desert_shield_lays_the_m82_kit(self) -> None:
        self.assertEqual("US_Sniper_hvy", self.pads["DC_DesertShield"]["us_sniper_hvy"])

    def test_bragg_lays_both_kits(self) -> None:
        self.assertIn("us_sniper_hvy", self.pads["DC_Operation_Bragg"])
        self.assertIn("us_aa", self.pads["DC_Operation_Bragg"])

    def test_braggs_talil_objects_are_spawn_carriers_not_kits(self) -> None:
        bragg = self.pads["DC_Operation_Bragg"]
        for name in ("ust", "ist", "usk", "isk"):
            self.assertIn(name, bragg)
        from bf42.rfa import RfaArchive
        archive = RfaArchive(BRAGG_RFA)
        script = next(name for name in archive.entries
                      if name.lower().endswith("talilspawns/objects.con"))
        library = ObjectLibrary()
        library.add_con(script, archive.read(script).decode("latin-1"))
        for name in ("UST", "IST", "USK", "ISK"):
            self.assertEqual("playercontrolobject", library.object(name).kind.lower())


class LevelInitConTests(unittest.TestCase):
    def test_the_root_one_wins_over_nested_and_menu(self) -> None:
        from bf42.roster import level_init_con
        names = ["bf1942/levels/L/CustomObjects/INIT.con",
                 "bf1942/levels/L/Menu/Init.con",
                 "bf1942/levels/L/Init/Terrain.con",
                 "bf1942/levels/L/Init.con"]
        self.assertEqual("bf1942/levels/L/Init.con", level_init_con(names))

    def test_case_and_backslashes_do_not_matter(self) -> None:
        from bf42.roster import level_init_con
        self.assertEqual("Bf1942\\Levels\\L\\INIT.CON",
                         level_init_con(["Bf1942\\Levels\\L\\INIT.CON"]))

    def test_none_without_a_root_one(self) -> None:
        from bf42.roster import level_init_con
        self.assertIsNone(level_init_con(["bf1942/levels/L/Menu/Init.con"]))


class _Pool:
    """The two calls `expanded_init` makes of a level pool."""

    def __init__(self, files: dict[str, str]) -> None:
        self.files = files

    def names(self) -> list[str]:
        return list(self.files)

    def try_read(self, name: str) -> bytes | None:
        text = self.files.get(name)
        return None if text is None else text.encode("latin-1")


class InitRunTests(unittest.TestCase):
    """`game.setKit` wherever `Init.con`'s run graph sets it (the 24th CM
    pack's Begleitgrenadier runs `Init/BegleitInfantry`, which sets both
    teams; the level baked with no loadout, 2026-12-08)."""

    ROOT = "bf1942/levels/Begleit/"

    def kits(self, files: dict[str, str]) -> dict[int, TeamLoadout]:
        pool = _Pool({self.ROOT + k: v for k, v in files.items()})
        return parse_level_kits(expanded_init(pool, self.ROOT + "Init.con"))

    def test_a_script_init_con_runs_binds_its_kits(self) -> None:
        teams = self.kits({
            "Init.con": "run objects/go\nrun Init/Infantry\nrun Init/Terrain\n",
            "Init/Infantry.con": ("game.setTeamSkin 1 GermanSoldier16\n"
                                  "game.setKit 1 0 1German_OfficerMp40Smoke\n"
                                  "game.setTeamSkin 2 RussianSoldier\n"
                                  "game.setKit 2 2 3Rus_BG_SKT40_LPG44\n"),
            "Init/Terrain.con": "rem nothing here\n",
        })
        self.assertEqual("GermanSoldier16", teams[1].soldier)
        self.assertEqual("1German_OfficerMp40Smoke", teams[1].slots[0])
        self.assertEqual("3Rus_BG_SKT40_LPG44", teams[2].slots[2])

    def test_a_line_after_the_run_still_wins(self) -> None:
        teams = self.kits({
            "Init.con": "run Init/Infantry\ngame.setKit 1 0 Later\n",
            "Init/Infantry.con": "game.setKit 1 0 Earlier\ngame.setKit 1 1 Kept\n",
        })
        self.assertEqual({0: "Later", 1: "Kept"}, teams[1].slots)

    def test_a_target_resolves_from_its_own_folder_then_the_root(self) -> None:
        teams = self.kits({
            "Init.con": "run Init/go\n",
            "Init/go.con": "run Army\ninclude Init/Other.con\n",
            "Init/Army.con": "game.setKit 1 0 FromFolder\n",
            "Init/Other.con": "game.setKit 2 0 FromRoot\n",
        })
        self.assertEqual("FromFolder", teams[1].slots[0])
        self.assertEqual("FromRoot", teams[2].slots[0])

    def test_a_cycle_and_a_file_the_level_lacks_are_left_alone(self) -> None:
        teams = self.kits({
            "Init.con": "run Init/A\nrun ../../kits/notHere\n",
            "Init/A.con": "game.setKit 1 0 A\nrun ../Init\n",
        })
        self.assertEqual({0: "A"}, teams[1].slots)


BEGLEIT_RFA = (Path.home() / ".wine/drive_c/EA Games/Battlefield 1942/Mods"
               "/FHSW/Archives/bf1942/levels/Begleitgrenadier-1944.rfa")


@unittest.skipUnless(BEGLEIT_RFA.exists(), "the 24th CM pack is not installed")
class BegleitgrenadierLoadoutTests(unittest.TestCase):
    def test_both_teams_are_handed_their_kits(self) -> None:
        teams = level_loadouts([("Begleitgrenadier-1944", BEGLEIT_RFA)])["Begleitgrenadier-1944"]
        self.assertEqual("GermanSoldier16", teams[1].soldier)
        self.assertEqual("RussianSoldier", teams[2].soldier)
        self.assertEqual(5, len(teams[1].slots))
        self.assertEqual("3Rus_BG_SKT40_LPG44", teams[2].slots[2])


if __name__ == "__main__":
    unittest.main()
