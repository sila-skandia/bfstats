from __future__ import annotations

import json
import math
import struct
import sys
import unittest
import unittest.mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from bf42 import gltf, rs, skin, stdmesh  # noqa: E402
from bf42.assemble import (  # noqa: E402
    Assembler,
    DEFAULT_LOD_DISTANCES,
    RETAIL_LOD_MIN_VERTICES,
    Report,
    browse_rig,
    inside_view_alternative,
    is_foreign_skeleton_part,
    ladder_spec_from_positions,
    reaches_first_person,
)
from bf42.con import (  # noqa: E402
    ObjectLibrary,
    ObjectTemplate,
    select_lod_alternative,
)
from bf42.rfa import ArchivePool  # noqa: E402


def glb_document(data: bytes) -> dict:
    json_size, json_kind = struct.unpack_from("<II", data, 12)
    if json_kind != 0x4E4F534A:
        raise AssertionError("GLB does not start with a JSON chunk")
    return json.loads(data[20:20 + json_size].decode("utf-8"))


class CollisionExportTests(unittest.TestCase):
    def test_collision_faces_are_grouped_by_material_with_metadata(self) -> None:
        layer = stdmesh.CollisionLayer(
            unknown=(0, 5),
            vertices=[
                (0.0, 0.0, 0.0),
                (1.0, 0.0, 0.0),
                (1.0, 1.0, 0.0),
                (0.0, 1.0, 0.0),
            ],
            vertex_unknown=[1.0] * 4,
            faces=[
                stdmesh.CollisionFace((0, 1, 2), 50, 0),
                stdmesh.CollisionFace((0, 2, 3), 52, 4),
            ],
        )
        coarse = stdmesh.CollisionLayer(
            unknown=(0, 5),
            vertices=layer.vertices[:3],
            vertex_unknown=[1.0] * 3,
            faces=[stdmesh.CollisionFace((0, 1, 2), 43, 0)],
        )
        mesh = stdmesh.StandardMesh(
            name="TestHull",
            version=10,
            bounds_min=(0.0, 0.0, 0.0),
            bounds_max=(1.0, 1.0, 0.0),
            collision_layers=[coarse, layer],
            lods=[],
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, ObjectLibrary())
        builder = gltf.GlbBuilder()
        report = Report(root="Test", configuration="complex", lod=0)

        collision_meshes = assembler._collision_mesh_indices(
            builder, "TestHull", mesh, report)
        mesh_index, layer_index, role = collision_meshes[0]
        root = builder.add_node(gltf.Node(
            name="Test collision",
            mesh=mesh_index,
            extras={"collision": True, "collisionRole": role},
        ))
        document = glb_document(builder.build([root], extras=report.as_dict()))

        self.assertEqual(1, layer_index)
        self.assertEqual("detailed", role)
        self.assertEqual(2, report.collision_triangles)
        self.assertEqual([50, 52], sorted(set(report.collision_materials)))
        self.assertEqual(
            [50, 52],
            [
                primitive["extras"]["defenseMaterial"]
                for primitive in document["meshes"][0]["primitives"]
            ],
        )
        self.assertTrue(document["nodes"][0]["extras"]["collision"])

    def test_include_collision_false_does_not_attach_nodes(self) -> None:
        pool = ArchivePool()
        assembler = Assembler(
            pool, pool, pool, ObjectLibrary(), include_collision=False)
        builder = gltf.GlbBuilder()
        report = Report(root="Test", configuration="complex", lod=0)
        mesh = stdmesh.StandardMesh(
            name="TestHull", version=10,
            bounds_min=(0.0, 0.0, 0.0), bounds_max=(1.0, 1.0, 0.0),
            collision_layers=[], lods=[],
        )
        assembler._geom_collisions["testhull"] = assembler._collision_mesh_indices(
            builder, "TestHull", mesh, report) if assembler.include_collision else []
        self.assertEqual([], assembler._geom_collisions["testhull"])
        self.assertEqual(0, report.collision_parts)


# Battle of Britain's factory, in the shape that trapped people in it: a
# `DistCompareSelector2` with `hasDestroyedLod 1` over Complex / Simple /
# Wreck, where the wreck's collision hull is the biggest of the three.
FACTORY_CON = """
ObjectTemplate.create PlayerControlObject Britain_Factory
ObjectTemplate.addTemplate lodFactory

ObjectTemplate.create LodObject lodFactory
ObjectTemplate.lodSelector FactoryLodSelector
ObjectTemplate.addTemplate FactoryComplex
ObjectTemplate.addTemplate FactorySimple
ObjectTemplate.addTemplate FactoryWreck

ObjectTemplate.create Bundle FactoryComplex
ObjectTemplate.geometry Britain_factory_m1
ObjectTemplate.setHasCollisionPhysics 1

ObjectTemplate.create SimpleObject FactorySimple
ObjectTemplate.geometry Britain_Factory_L1

ObjectTemplate.create SimpleObject FactoryWreck
ObjectTemplate.geometry Britain_Factory_Wreck_m1

LodSelectorTemplate.create DistCompareSelector2 FactoryLodSelector
LodSelectorTemplate.hasDestroyedLod 1
LodSelectorTemplate.addLodDistance 300

GeometryTemplate.create StandardMesh Britain_factory_m1
GeometryTemplate.create StandardMesh Britain_Factory_L1
GeometryTemplate.create StandardMesh Britain_Factory_Wreck_m1
"""

# A real LOD ladder with no destroyed state: the low rung carries the hull,
# and it still has to be allowed to.
LADDER_CON = """
ObjectTemplate.create LodObject lodHut
ObjectTemplate.lodSelector HutSelector
ObjectTemplate.addTemplate HutHigh
ObjectTemplate.addTemplate HutLow

ObjectTemplate.create SimpleObject HutHigh
ObjectTemplate.geometry hut_m1

ObjectTemplate.create SimpleObject HutLow
ObjectTemplate.geometry hut_m2

LodSelectorTemplate.create DistanceSelector HutSelector
LodSelectorTemplate.addLodDistance 70

GeometryTemplate.create StandardMesh hut_m1
GeometryTemplate.create StandardMesh hut_m2
"""


class DestroyedLodCollisionTests(unittest.TestCase):
    """A standing building does not wear the collision hull of its own wreck.

    `_collision_alternative` picks whichever LodObject alternative carries the
    most collision triangles, on the reasoning that a drawn mesh with no hull
    still owes the world one. For a vehicle's or a building's WRECK that is
    the wrong donor: the wreck is a destroyed state, not a rung, and grafting
    its rubble onto the intact object leaves a building you can see the inside
    of and cannot walk through. Battle of Britain's factory drew its own
    210-triangle hull and `Britain_Factory_Wreck_m1`'s 244 on top of it.
    `hasDestroyedLod 1` is the engine's own word for which alternative that is,
    declared on 34 selectors in vanilla, and the last child is the one it
    means in all 34.
    """

    def _assembler(self, con_text: str, triangles: dict[str, int]):
        library = ObjectLibrary()
        library.add_con("Objects/Test/Objects.con", con_text)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        assembler._collision_triangles = lambda name: triangles.get(name.lower(), 0)
        return library, assembler

    def test_the_wreck_is_never_the_donor(self) -> None:
        library, assembler = self._assembler(FACTORY_CON, {
            "factorycomplex": 210, "factorysimple": 0, "factorywreck": 244,
        })
        lod = library.object("lodFactory")
        donor = assembler._collision_alternative(lod.children, lod)
        self.assertEqual("FactoryComplex", donor.template)

    def test_the_drawn_alternative_owes_no_extra_hull_at_all(self) -> None:
        # The whole point: with the wreck out of the pool the donor IS the
        # alternative being drawn, so `collision_makeup` never fires and no
        # second hull is added.
        library, assembler = self._assembler(FACTORY_CON, {
            "factorycomplex": 210, "factorysimple": 0, "factorywreck": 244,
        })
        lod = library.object("lodFactory")
        drawn = select_lod_alternative(
            lod.children, "complex", library.selector(lod.lod_selector))
        donor = assembler._collision_alternative(lod.children, lod)
        self.assertEqual(drawn.template, donor.template)

    def test_a_real_lod_ladder_still_borrows_its_low_rungs_hull(self) -> None:
        library, assembler = self._assembler(LADDER_CON, {
            "huthigh": 0, "hutlow": 96,
        })
        lod = library.object("lodHut")
        donor = assembler._collision_alternative(lod.children, lod)
        self.assertEqual("HutLow", donor.template)

    def test_the_selector_word_is_read(self) -> None:
        library, _ = self._assembler(FACTORY_CON, {})
        self.assertTrue(library.selector("FactoryLodSelector").has_destroyed_lod)
        library2, _ = self._assembler(LADDER_CON, {})
        self.assertFalse(library2.selector("HutSelector").has_destroyed_lod)


class InvisiblePartTests(unittest.TestCase):
    """`createInvisible 1` stops an object being drawn, not being built.

    A Spring so hidden is still a PhysicsSpring with a ResponsePhysics whose
    col0 vertices `checkVsTerrain` probes, and the vehicles that author one
    stand on it: the KettenKrad's two wheels behind its tracks, the R75's and
    HD_XA42's third wheel, the LVT4's two driven wheels. It is kept as a node
    with its physics and its geometry's name and probes, and nothing drawn.
    Anything else hidden is still left out.
    """

    CON = """
ObjectTemplate.create Bundle Boat
ObjectTemplate.addTemplate Hull
ObjectTemplate.addTemplate LandEngine
ObjectTemplate.addTemplate HiddenPanel

ObjectTemplate.create SimpleObject Hull
ObjectTemplate.geometry TestHull

ObjectTemplate.create Engine LandEngine
ObjectTemplate.addTemplate HiddenWheel
ObjectTemplate.setPosition 0/-0.6/1.2

ObjectTemplate.create Spring HiddenWheel
ObjectTemplate.geometry Willy_WheelR_M1
ObjectTemplate.Grip c_PGFRollGrip
ObjectTemplate.setStrength 25
ObjectTemplate.setDamping 5
ObjectTemplate.createInvisible 1

ObjectTemplate.create SimpleObject HiddenPanel
ObjectTemplate.geometry TestPanel
ObjectTemplate.createInvisible 1

GeometryTemplate.create StandardMesh TestHull
GeometryTemplate.create StandardMesh Willy_WheelR_M1
GeometryTemplate.create StandardMesh TestPanel
"""

    def _build(self, name: str):
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Sea/Test/Objects.con", self.CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        report = Report(root="Boat", configuration="complex", lod=0)
        return builder, report, assembler.build_node(builder, name, report)

    def test_a_hidden_spring_is_kept_undrawn(self) -> None:
        builder, report, index = self._build("HiddenWheel")
        self.assertIsNotNone(index)
        node = builder.node(index)
        self.assertIsNone(node.mesh)
        self.assertEqual("Spring", node.extras["templateKind"])
        self.assertEqual("Willy_WheelR_M1", node.extras["geometry"])
        self.assertEqual("c_PGFRollGrip", node.extras["physics"]["grip"])
        self.assertEqual(25, node.extras["physics"]["strength"])
        # Nothing drawn was asked for: no render mesh, no part counted.
        self.assertEqual(0, report.parts)
        self.assertEqual(0, report.triangles)

    def test_its_engine_keeps_it_where_the_con_places_it(self) -> None:
        builder, _, index = self._build("LandEngine")
        engine = builder.node(index)
        wheel = next(builder.node(i) for i in engine.children
                     if builder.node(i).extras.get("templateKind") == "Spring")
        self.assertAlmostEqual(-0.6, wheel.translation[1])

    def test_anything_else_hidden_is_still_left_out(self) -> None:
        _, report, index = self._build("HiddenPanel")
        self.assertIsNone(index)
        self.assertEqual([], report.missing_meshes)
        self.assertNotIn("TestPanel", report.missing_geometry_templates)


class FirstPersonLodTests(unittest.TestCase):
    def test_distance_lod_falls_back_from_cockpit_mesh_to_third_person(self) -> None:
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Sea/Test/Objects.con",
            """
ObjectTemplate.create RotationalBundle Helm
ObjectTemplate.addTemplate lodHelm
ObjectTemplate.setMinRotation 0/0/-60
ObjectTemplate.setMaxRotation 0/0/60
ObjectTemplate.setInputToRoll c_PIYaw

ObjectTemplate.create LodObject lodHelm
ObjectTemplate.addTemplate HighHelm
ObjectTemplate.addTemplate LowHelm

ObjectTemplate.create SimpleObject HighHelm
ObjectTemplate.geometry 1P_PT_Str_M1

ObjectTemplate.create AnimatedBundle LowHelm
ObjectTemplate.geometry PT_Steering_M1

GeometryTemplate.create StandardMesh 1P_PT_Str_M1
GeometryTemplate.create StandardMesh PT_Steering_M1
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        report = Report(root="Helm", configuration="complex", lod=0)

        # As the cockpit half of its pair, the 1P alternative is the cockpit
        # export's, never this one's.
        self.assertIsNone(assembler.build_node(
            builder, "HighHelm", report, in_cockpit_pair=True))
        self.assertEqual([], report.missing_meshes)

        assembler.build_node(builder, "lodHelm", report)
        self.assertIn("PT_Steering_M1", report.missing_meshes)
        self.assertNotIn("1P_PT_Str_M1", report.missing_meshes)
        self.assertEqual(["lodHelm -> LowHelm"], report.selected_lod_alternatives)

    STANDALONE_CON = """
ObjectTemplate.create PlayerControlObject Plane
ObjectTemplate.addTemplate Plane_PCO1

ObjectTemplate.create PlayerControlObject Plane_PCO1
ObjectTemplate.addTemplate RearGunMount
ObjectTemplate.addTemplate lodRearSight

ObjectTemplate.create RotationalBundle RearGunMount
ObjectTemplate.geometry 1p_Plane_gunmount_m1
ObjectTemplate.addTemplate RearGuns

ObjectTemplate.create FireArms RearGuns
ObjectTemplate.geometry 1p_Plane_guns_m1

ObjectTemplate.create LodObject lodRearSight
ObjectTemplate.addTemplate RearSightOutside
ObjectTemplate.addTemplate RearSightInside

ObjectTemplate.create SimpleObject RearSightOutside
ObjectTemplate.geometry Plane_sight_m1

ObjectTemplate.create SimpleObject RearSightInside
ObjectTemplate.geometry 1p_Plane_sight_m1

ObjectTemplate.create BFSoldier Pilot
ObjectTemplate.addTemplate PilotBody
ObjectTemplate.addTemplate PilotArms1P

ObjectTemplate.create SimpleObject PilotBody
ObjectTemplate.geometry Pilot_body_m1

ObjectTemplate.create SimpleObject PilotArms1P
ObjectTemplate.geometry 1p_Pilot_arms_m1

GeometryTemplate.create StandardMesh 1p_Plane_gunmount_m1
GeometryTemplate.create StandardMesh 1p_Plane_guns_m1
GeometryTemplate.create StandardMesh Plane_sight_m1
GeometryTemplate.create StandardMesh 1p_Plane_sight_m1
GeometryTemplate.create StandardMesh Pilot_body_m1
GeometryTemplate.create StandardMesh 1p_Pilot_arms_m1
"""

    def _standalone_report(self, root: str, *, first_person: bool = False) -> Report:
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Air/Plane/Objects.con", self.STANDALONE_CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, first_person=first_person)
        report = Report(root=root, configuration="complex", lod=0,
                        first_person=first_person)
        assembler.build_node(gltf.GlbBuilder(), root, report)
        return report

    def test_a_1p_part_nothing_chooses_against_is_drawn_from_outside(self) -> None:
        # The SBD's rear twin guns and their mount: `1p_` meshes on a FireArms
        # and a RotationalBundle that no LodObject pairs with an outside mesh.
        # The engine draws them from every view; left out, the gunner held air.
        report = self._standalone_report("Plane")
        self.assertIn("1p_Plane_gunmount_m1", report.missing_meshes)
        self.assertIn("1p_Plane_guns_m1", report.missing_meshes)
        self.assertEqual(["RearGunMount [1p_Plane_gunmount_m1]",
                          "RearGuns [1p_Plane_guns_m1]"],
                         report.standalone_first_person)
        # A cockpit pair still gives this export its outside half only.
        self.assertIn("Plane_sight_m1", report.missing_meshes)
        self.assertNotIn("1p_Plane_sight_m1", report.missing_meshes)

    def test_a_soldiers_1p_body_stays_out_of_the_ordinary_export(self) -> None:
        report = self._standalone_report("Pilot")
        self.assertIn("Pilot_body_m1", report.missing_meshes)
        self.assertNotIn("1p_Pilot_arms_m1", report.missing_meshes)
        self.assertEqual([], report.standalone_first_person)

    def test_the_cockpit_export_keeps_a_standalone_1p_part_too(self) -> None:
        report = self._standalone_report("Plane", first_person=True)
        self.assertIn("1p_Plane_sight_m1", report.missing_meshes)
        self.assertIn("1p_Plane_guns_m1", report.missing_meshes)
        self.assertNotIn("Plane_sight_m1", report.missing_meshes)


# A propeller LodObject exactly as every vanilla plane declares one: a
# `CompareSelector` bound to engine input, `addLodComparison 0.07`, and two
# alternatives whose names match neither role `select_lod_alternative` knows.
PROPELLER_CON = """
ObjectTemplate.create PlayerControlObject Corsair
ObjectTemplate.addTemplate CorsairEngine

ObjectTemplate.create Engine CorsairEngine
ObjectTemplate.addTemplate lodCorsairPropeller
ObjectTemplate.setMinRotation 0/0/-3000
ObjectTemplate.setMaxRotation 0/0/5000
ObjectTemplate.setMaxSpeed 0/0/500
ObjectTemplate.setInputToRoll c_PIThrottle

ObjectTemplate.create LodObject lodCorsairPropeller
ObjectTemplate.lodSelector CorsairPropSelector
ObjectTemplate.addTemplate CorsairPropellerStatic
ObjectTemplate.addTemplate CorsairPropellerBlurred

ObjectTemplate.create SimpleObject CorsairPropellerStatic
ObjectTemplate.geometry Corsair_prp1

ObjectTemplate.create SimpleObject CorsairPropellerBlurred
ObjectTemplate.geometry Corsair_prp2

LodSelectorTemplate.create CompareSelector CorsairPropSelector
LodSelectorTemplate.addLodComparison 0.07

GeometryTemplate.create StandardMesh Corsair_prp1
GeometryTemplate.create StandardMesh Corsair_prp2
"""


def propeller_library() -> ObjectLibrary:
    library = ObjectLibrary()
    library.add_con("Objects/Vehicles/Air/Corsair/Objects.con", PROPELLER_CON)
    return library


# The bf109's own shape: a cockpit LodObject whose alternatives are named
# `...Static` / `...Blurred` like a propeller's, under the `DistCompareSelector`
# every other cockpit uses. Vanilla's single counter-example to the naming
# convention `is_propeller_blur_pair` reads.
BF109_COCKPIT_CON = """
ObjectTemplate.create PlayerControlObject BF109
ObjectTemplate.addTemplate lodbf109Cockpit

ObjectTemplate.create LodObject lodbf109Cockpit
ObjectTemplate.lodSelector bf109cockpitSelector
ObjectTemplate.addTemplate bf109CockpitStatic
ObjectTemplate.addTemplate bf109CockpitBlurred

ObjectTemplate.create SimpleObject bf109CockpitStatic
ObjectTemplate.geometry bf109_Fus_m1

ObjectTemplate.create SimpleObject bf109CockpitBlurred
ObjectTemplate.geometry 1P_bf109_M1

LodSelectorTemplate.create DistCompareSelector bf109cockpitSelector
LodSelectorTemplate.addLodDistance 10
LodSelectorTemplate.addLodComparison 0.5

GeometryTemplate.create StandardMesh bf109_Fus_m1
GeometryTemplate.create StandardMesh 1P_bf109_M1
"""


def bf109_cockpit_library() -> ObjectLibrary:
    library = ObjectLibrary()
    library.add_con("Objects/Vehicles/Air/bf109/Objects.con", BF109_COCKPIT_CON)
    return library


class PropellerBlurExportTests(unittest.TestCase):
    def test_third_person_export_keeps_both_the_blade_and_the_blurred_disc(self) -> None:
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, propeller_library(), include_collision=False)
        builder = gltf.GlbBuilder()
        report = Report(root="Corsair", configuration="complex", lod=0)
        stub_meshes(assembler, builder, "Corsair_prp1", "Corsair_prp2")

        root = assembler.build_node(builder, "Corsair", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        # Neither is skipped: this is the one LodObject in the whole exporter
        # where both alternatives are meant to survive to the glb.
        self.assertIn("CorsairPropellerStatic", names)
        self.assertIn("CorsairPropellerBlurred", names)
        self.assertEqual(
            ["lodCorsairPropeller -> CorsairPropellerStatic + CorsairPropellerBlurred"],
            report.selected_lod_alternatives,
        )
        self.assertEqual([], report.skipped_lod_alternatives)

    def test_the_wrapper_stamps_the_swap_and_the_engines_declared_threshold(self) -> None:
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, propeller_library(), include_collision=False)
        builder = gltf.GlbBuilder()
        report = Report(root="Corsair", configuration="complex", lod=0)
        stub_meshes(assembler, builder, "Corsair_prp1", "Corsair_prp2")

        root = assembler.build_node(builder, "Corsair", report)
        document = glb_document(builder.build([root], extras={}))
        blur = next(node["extras"]["propellerBlur"] for node in document["nodes"]
                    if node["name"] == "lodCorsairPropeller")

        self.assertEqual("CorsairPropellerStatic", blur["static"])
        self.assertEqual("CorsairPropellerBlurred", blur["blurred"])
        self.assertEqual("CompareSelector", blur["selectorKind"])
        self.assertEqual([0.07], blur["comparisons"])
        self.assertEqual(
            ["lodCorsairPropeller: CorsairPropellerStatic / CorsairPropellerBlurred "
             "at [0.07]"],
            report.propeller_blurs,
        )

    def test_a_cockpit_export_never_reaches_for_the_blur_pair(self) -> None:
        # The blur pair is a third-person concern only — neither propeller
        # mesh is first person, so a cockpit export prunes the whole subtree
        # (the same reachability guard every other non-1P branch loses to)
        # and `propellerBlur` is never computed at all.
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, propeller_library(),
                              first_person=True, include_collision=False)
        builder = gltf.GlbBuilder()
        report = Report(root="lodCorsairPropeller", configuration="complex", lod=0,
                        first_person=True)
        stub_meshes(assembler, builder, "Corsair_prp1", "Corsair_prp2")

        root = assembler.build_node(builder, "lodCorsairPropeller", report)

        self.assertIsNone(root)
        self.assertEqual([], report.propeller_blurs)

    def test_a_cockpit_named_like_a_propeller_is_a_cockpit(self) -> None:
        # Read by name alone this exported as a propeller pair, and the
        # viewer then bound the bf109's 1P interior to the throttle: below
        # half power it drew the fuselage from the pilot's eye point instead
        # of the cockpit. The `DistCompareSelector` is the tell.
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, bf109_cockpit_library(),
                              include_collision=False)
        builder = gltf.GlbBuilder()
        report = Report(root="BF109", configuration="complex", lod=0)
        stub_meshes(assembler, builder, "bf109_Fus_m1", "1P_bf109_M1")

        root = assembler.build_node(builder, "BF109", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        # No stamp, and the ordinary cockpit rule applies instead: the
        # exterior is kept and the 1P alternative left to the cockpit export.
        self.assertEqual([], report.propeller_blurs)
        self.assertNotIn("propellerBlur", document["nodes"][
            names.index("lodbf109Cockpit")].get("extras", {}))
        self.assertIn("bf109CockpitStatic", names)
        self.assertNotIn("bf109CockpitBlurred", names)

    def test_every_lod_object_carries_its_selector_class(self) -> None:
        # `findLodGeometry` (COL-14) takes the first LodObject whose selector
        # is a `DistCompareSelector`, so the class goes on every LodObject's
        # node: the cockpit's here, a propeller's `CompareSelector` beside its
        # `propellerBlur` stamp. DC's AH-6 puts a control stick's
        # `DistanceSelector` LOD ahead of its cockpit's.
        for library, root, lod, kind, meshes in (
                (bf109_cockpit_library(), "BF109", "lodbf109Cockpit", "DistCompareSelector",
                 ("bf109_Fus_m1", "1P_bf109_M1")),
                (propeller_library(), "Corsair", "lodCorsairPropeller", "CompareSelector",
                 ("Corsair_prp1", "Corsair_prp2"))):
            pool = ArchivePool()
            assembler = Assembler(pool, pool, pool, library, include_collision=False)
            builder = gltf.GlbBuilder()
            report = Report(root=root, configuration="complex", lod=0)
            stub_meshes(assembler, builder, *meshes)
            document = glb_document(builder.build([assembler.build_node(builder, root, report)], extras={}))
            extras = next(node["extras"] for node in document["nodes"] if node["name"] == lod)
            self.assertEqual(kind, extras["selectorKind"], lod)


# A cut-down Corsair with the shape that matters: a PCO, a configuration
# LodObject, a cockpit LodObject whose first alternative is the hull, a camera,
# and one control surface that has nothing to do with first person.
COCKPIT_CON = """
ObjectTemplate.create PlayerControlObject Corsair
ObjectTemplate.addTemplate lodCorsair

ObjectTemplate.create LodObject lodCorsair
ObjectTemplate.addTemplate CorsairComplex
ObjectTemplate.addTemplate CorsairWreck

ObjectTemplate.create Bundle CorsairComplex
ObjectTemplate.addTemplate lodCorsairCockpit
ObjectTemplate.setPosition 0/0.5/0
ObjectTemplate.addTemplate CorsairCamera
ObjectTemplate.addTemplate CorsairRudder

ObjectTemplate.create LodObject lodCorsairCockpit
ObjectTemplate.addTemplate CorsairCockpitExternal
ObjectTemplate.addTemplate CorsairCockpitInternal
ObjectTemplate.lodSelector CorsairCockpitSelector

ObjectTemplate.create Bundle CorsairCockpitExternal
ObjectTemplate.geometry Corsair_Hull_M1

ObjectTemplate.create SimpleObject CorsairCockpitInternal
ObjectTemplate.geometry 1P_Corsair

ObjectTemplate.create Camera CorsairCamera

ObjectTemplate.create Wing CorsairRudder
ObjectTemplate.geometry Corsair_Rudder_M1

ObjectTemplate.create Bundle CorsairWreck
ObjectTemplate.geometry Corsair_Wreck_M1

LodSelectorTemplate.create DistCompareSelector CorsairCockpitSelector
LodSelectorTemplate.addLodDistance 20
LodSelectorTemplate.addLodComparison 0.5

GeometryTemplate.create StandardMesh Corsair_Hull_M1
GeometryTemplate.create StandardMesh 1P_Corsair
GeometryTemplate.create StandardMesh Corsair_Rudder_M1
GeometryTemplate.create StandardMesh Corsair_Wreck_M1
"""


def cockpit_library() -> ObjectLibrary:
    library = ObjectLibrary()
    library.add_con("Objects/Vehicles/Air/Corsair/Objects.con", COCKPIT_CON)
    return library


def stub_meshes(assembler: Assembler, builder: gltf.GlbBuilder, *names: str) -> None:
    """Stand in for the `.sm` files an archive-less test has no way to supply.

    `build_node` drops a node with neither a mesh nor a surviving child, so a
    test about tree *shape* needs something behind each geometry name. The
    geometry cache is exactly the seam the archive lookup fills, and seeding it
    keeps the mesh reader out of a test that is not about the mesh reader.
    """
    triangle = gltf.Primitive(
        positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
        indices=[0, 1, 2],
    )
    for name in names:
        assembler._geom_mesh[name.lower()] = (
            builder.add_mesh(name, [triangle]), 1)


class SkeletonIkExportTests(unittest.TestCase):
    def test_ik_stays_on_the_part_that_declares_it(self) -> None:
        # The Willys pins both hands on `WillySteeringDummy`, the part that
        # turns with the wheel, and the offsets are in that part's frame. An
        # earlier pass gathered them onto the vehicle root, where a viewer can
        # no longer tell what they are relative to -- and gathered them once
        # per child of the declaring part, so a part with three children wrote
        # six hands and a leaf wrote none.
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Land/Willy/Objects.con",
            """
ObjectTemplate.create PlayerControlObject Willy
ObjectTemplate.geometry Willy_Hull_M1
ObjectTemplate.addTemplate WillySteeringDummy

ObjectTemplate.create AnimatedBundle WillySteeringDummy
ObjectTemplate.addTemplate WillyWheel
ObjectTemplate.addSkeletonIK Bip01_R_Hand 0.24/-0.1/-0.82 -80/60/50
ObjectTemplate.addSkeletonIK Bip01_L_Hand -0.26/-0.1/-0.82 -80/-60/50
ObjectTemplate.addTemplate WillyColumn
ObjectTemplate.addTemplate WillyHorn

ObjectTemplate.create SimpleObject WillyWheel
ObjectTemplate.geometry Willy_Wheel_M1
ObjectTemplate.create SimpleObject WillyColumn
ObjectTemplate.geometry Willy_Column_M1
ObjectTemplate.create SimpleObject WillyHorn
ObjectTemplate.geometry Willy_Horn_M1

GeometryTemplate.create StandardMesh Willy_Hull_M1
GeometryTemplate.create StandardMesh Willy_Wheel_M1
GeometryTemplate.create StandardMesh Willy_Column_M1
GeometryTemplate.create StandardMesh Willy_Horn_M1
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "Willy_Hull_M1", "Willy_Wheel_M1",
                    "Willy_Column_M1", "Willy_Horn_M1")
        report = Report(root="Willy", configuration="complex", lod=0)

        root = assembler.build_node(builder, "Willy", report)
        self.assertIsNotNone(root)
        nodes = {node["name"]: node
                 for node in glb_document(builder.build([root], extras={}))["nodes"]}

        self.assertNotIn("skeletonIK", nodes["Willy"].get("extras", {}))
        self.assertEqual(
            [
                {"bone": "Bip01 R Hand", "position": [0.24, -0.1, -0.82],
                 "rotation": [-80.0, 60.0, 50.0],
                 "targetChild": 0, "targetNode": "WillyWheel"},
                {"bone": "Bip01 L Hand", "position": [-0.26, -0.1, -0.82],
                 "rotation": [-80.0, -60.0, 50.0],
                 "targetChild": 0, "targetNode": "WillyWheel"},
            ],
            nodes["WillySteeringDummy"]["extras"]["skeletonIK"],
        )

    def test_the_target_index_is_renumbered_past_an_unbuilt_child(self) -> None:
        # `targetChild` as parsed counts every `addTemplate`; the export drops
        # the children it does not build, so a raw index would land on the
        # wrong node. Here the declaration is against `Console` -- the second
        # `addTemplate` -- but the first names a template nothing declares, so
        # the built children are [Console] and the index has to become 0.
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Land/Test/Objects.con",
            """
ObjectTemplate.create PlayerControlObject Rig
ObjectTemplate.geometry Rig_Hull_M1
ObjectTemplate.addTemplate RigDummy

ObjectTemplate.create AnimatedBundle RigDummy
ObjectTemplate.addTemplate NoSuchTemplate
ObjectTemplate.addTemplate Console
ObjectTemplate.addSkeletonIK Bip01_R_Hand 1/2/3 0/0/0

ObjectTemplate.create SimpleObject Console
ObjectTemplate.geometry Rig_Console_M1

GeometryTemplate.create StandardMesh Rig_Hull_M1
GeometryTemplate.create StandardMesh Rig_Console_M1
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "Rig_Hull_M1", "Rig_Console_M1")
        report = Report(root="Rig", configuration="complex", lod=0)

        root = assembler.build_node(builder, "Rig", report)
        nodes = {node["name"]: node
                 for node in glb_document(builder.build([root], extras={}))["nodes"]}

        self.assertEqual(1, library.object("RigDummy").skeleton_ik_bones[0]["targetChild"])
        entry = nodes["RigDummy"]["extras"]["skeletonIK"][0]
        self.assertEqual(0, entry["targetChild"])
        self.assertEqual("Console", entry["targetNode"])

    def test_an_unreachable_target_falls_back_to_the_declaring_node(self) -> None:
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Land/Test/Objects.con",
            """
ObjectTemplate.create PlayerControlObject Rig
ObjectTemplate.geometry Rig_Hull_M1
ObjectTemplate.addTemplate RigDummy

ObjectTemplate.create AnimatedBundle RigDummy
ObjectTemplate.addTemplate NoSuchTemplate
ObjectTemplate.addSkeletonIK Bip01_R_Hand 1/2/3 0/0/0

GeometryTemplate.create StandardMesh Rig_Hull_M1
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "Rig_Hull_M1")
        report = Report(root="Rig", configuration="complex", lod=0)

        root = assembler.build_node(builder, "Rig", report)
        nodes = {node["name"]: node
                 for node in glb_document(builder.build([root], extras={}))["nodes"]}

        entry = nodes["RigDummy"]["extras"]["skeletonIK"][0]
        self.assertEqual(-1, entry["targetChild"])
        self.assertNotIn("targetNode", entry)
        self.assertTrue(any("not built" in line for line in report.skeleton_ik))

    def test_a_line_on_a_seat_pins_nothing(self) -> None:
        # EoD's USMortar: the stock Browning's two lines copied onto the
        # SeatObject. `addSkeletonIK` is AnimatedBundleTemplate's and a
        # SeatObject is a Bundle, so the engine keeps neither line and the
        # gunner's hands stay where `3PCrouchMortorUpper` puts them; exported,
        # they dragged both hands 0.68 m behind him.
        library = ObjectLibrary()
        library.add_con(
            "objects/Rig/Objects.con",
            """
ObjectTemplate.create PlayerControlObject Rig
ObjectTemplate.geometry Rig_Hull_M1
ObjectTemplate.addTemplate Rig_Seat
ObjectTemplate.addTemplate RigTiller
ObjectTemplate.addTemplate RigGun

ObjectTemplate.create SeatObject Rig_Seat
ObjectTemplate.addSkeletonIK Bip01_R_Hand 0.12/0.08/-0.68 -30/80/90

ObjectTemplate.create RotationalBundle RigTiller
ObjectTemplate.geometry Rig_Hull_M1
ObjectTemplate.addSkeletonIK Bip01_L_Hand 0/0/0 0/0/0

ObjectTemplate.create FireArms RigGun
ObjectTemplate.geometry Rig_Hull_M1
ObjectTemplate.addSkeletonIK Bip01_R_Hand 0.12/0.08/-0.68 -30/80/90

GeometryTemplate.create StandardMesh Rig_Hull_M1
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "Rig_Hull_M1")
        report = Report(root="Rig", configuration="complex", lod=0)

        root = assembler.build_node(builder, "Rig", report)
        nodes = {node["name"]: node
                 for node in glb_document(builder.build([root], extras={}))["nodes"]}

        self.assertNotIn("skeletonIK", nodes["Rig_Seat"]["extras"])
        self.assertNotIn("skeletonIK", nodes["RigTiller"].get("extras", {}))
        self.assertIn("skeletonIK", nodes["RigGun"]["extras"])
        self.assertTrue(any("Rig_Seat" in line and "does not read" in line
                            for line in report.skeleton_ik))


class CockpitExportTests(unittest.TestCase):
    def test_reaches_first_person_sees_through_lod_alternatives(self) -> None:
        library = cockpit_library()
        # The interior is the alternative no configuration selects, so a
        # predicate that consulted the selection would never find it.
        self.assertTrue(reaches_first_person(library, "Corsair"))
        self.assertTrue(reaches_first_person(library, "lodCorsairCockpit"))
        self.assertFalse(reaches_first_person(library, "CorsairRudder"))
        self.assertFalse(reaches_first_person(library, "CorsairCockpitExternal"))
        self.assertFalse(reaches_first_person(library, "NoSuchTemplate"))

    def test_ordinary_export_still_takes_the_hull_and_loads_no_1p_mesh(self) -> None:
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, cockpit_library())
        builder = gltf.GlbBuilder()
        report = Report(root="Corsair", configuration="complex", lod=0)

        assembler.build_node(builder, "Corsair", report)
        self.assertIn("lodCorsairCockpit -> CorsairCockpitExternal",
                      report.selected_lod_alternatives)
        self.assertIn("Corsair_Hull_M1", report.missing_meshes)
        self.assertNotIn("1P_Corsair", report.missing_meshes)
        self.assertEqual([], report.cockpit_swaps)

    def test_cockpit_export_takes_the_interior_and_prunes_everything_else(self) -> None:
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, cockpit_library(),
                              first_person=True, include_collision=False)
        builder = gltf.GlbBuilder()
        report = Report(root="Corsair", configuration="complex", lod=0,
                        first_person=True)
        stub_meshes(assembler, builder, "1P_Corsair", "Corsair_Hull_M1",
                    "Corsair_Rudder_M1")

        root = assembler.build_node(builder, "Corsair", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        self.assertIn("lodCorsairCockpit -> CorsairCockpitInternal",
                      report.selected_lod_alternatives)
        # Only the branch that reaches first-person geometry survives, so the
        # nodes the ordinary export already owns are not duplicated here.
        self.assertEqual(
            ["CorsairCockpitInternal", "lodCorsairCockpit", "CorsairComplex",
             "lodCorsair", "Corsair"],
            names,
        )
        # The chain above the interior keeps the placement it has in the
        # ordinary export, which is what lets a viewer graft by node name.
        complex_node = document["nodes"][names.index("CorsairComplex")]
        cockpit_node = document["nodes"][names.index("lodCorsairCockpit")]
        self.assertNotIn("translation", complex_node)
        self.assertEqual([0.0, 0.5, 0.0], cockpit_node["translation"])

    def test_cockpit_export_stamps_the_swap_and_its_declared_thresholds(self) -> None:
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, cockpit_library(),
                              first_person=True, include_collision=False)
        builder = gltf.GlbBuilder()
        report = Report(root="Corsair", configuration="complex", lod=0,
                        first_person=True)
        stub_meshes(assembler, builder, "1P_Corsair")

        root = assembler.build_node(builder, "Corsair", report)
        document = glb_document(builder.build([root], extras={}))
        swap = next(node["extras"]["lodAlternative"] for node in document["nodes"]
                    if node["name"] == "lodCorsairCockpit")

        self.assertEqual("CorsairCockpitInternal", swap["selected"])
        self.assertEqual(["CorsairCockpitExternal"], swap["replaces"])
        self.assertEqual("DistCompareSelector", swap["selectorKind"])
        self.assertEqual([20.0], swap["distances"])
        self.assertEqual([0.5], swap["comparisons"])
        self.assertEqual(
            ["lodCorsairCockpit: CorsairCockpitInternal replaces "
             "CorsairCockpitExternal"],
            report.cockpit_swaps,
        )
        # A LodObject whose selection is not first person carries no swap: the
        # configuration LodObject above it picks Complex for both exports.
        self.assertNotIn(
            "lodAlternative",
            next(node for node in document["nodes"]
                 if node["name"] == "lodCorsair").get("extras", {}),
        )

    def test_cockpit_export_finds_a_first_person_alternative_declared_first(self) -> None:
        # Every steering wheel and the B17's gun models pair their alternatives
        # the other way round under a `DistanceSelector`, because there the 1P
        # mesh is the near LOD. Selection must key on geometry, not on index.
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Sea/Elco80/Objects.con",
            """
ObjectTemplate.create LodObject lodPT_Steering
ObjectTemplate.addTemplate PT_HighRSteering
ObjectTemplate.addTemplate PT_LowSteering

ObjectTemplate.create SimpleObject PT_HighRSteering
ObjectTemplate.geometry 1P_PT_Str_M1

ObjectTemplate.create SimpleObject PT_LowSteering
ObjectTemplate.geometry PT_Steering_M1

GeometryTemplate.create StandardMesh 1P_PT_Str_M1
GeometryTemplate.create StandardMesh PT_Steering_M1
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, first_person=True,
                              include_collision=False)
        builder = gltf.GlbBuilder()
        report = Report(root="lodPT_Steering", configuration="complex", lod=0,
                        first_person=True)

        assembler.build_node(builder, "lodPT_Steering", report)
        self.assertEqual(["lodPT_Steering -> PT_HighRSteering"],
                         report.selected_lod_alternatives)
        self.assertIn("1P_PT_Str_M1", report.missing_meshes)
        self.assertNotIn("PT_Steering_M1", report.missing_meshes)

    def test_a_cockpit_interior_that_draws_nothing_still_swaps_out_the_exterior(self) -> None:
        """DC's M1A1 names a gunner interior whose mesh ships nowhere.

        `Geometries.con` creates `1p_M1A1_Gunner_m1` with its
        `GeometryTemplate.file` line commented out ("Todo, make M1A1
        Cockpit"). In the game the Inside view still selects that
        alternative, so first person hides `M1A1CockpitExternal` and draws
        nothing in its place. The cockpit export used to drop the wrapper for
        having neither a mesh nor a child, and wrote one bare root node: no
        swap, so the viewer kept drawing the turret face at the camera.
        """
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Land/M1A1/Objects.con",
            """
ObjectTemplate.create PlayerControlObject M1A1
ObjectTemplate.addTemplate M1A1GunBase

ObjectTemplate.create Bundle M1A1GunBase
ObjectTemplate.addTemplate lodM1A1Cockpit
ObjectTemplate.setPosition 0/1.2/0

ObjectTemplate.create LodObject lodM1A1Cockpit
ObjectTemplate.addTemplate M1A1CockpitExternal
ObjectTemplate.addTemplate M1A1CockpitInternal
ObjectTemplate.lodSelector M1A1cockpitSelector

ObjectTemplate.create SimpleObject M1A1CockpitExternal
ObjectTemplate.geometry M1A1_Canon1_M1

ObjectTemplate.create SimpleObject M1A1CockpitInternal
ObjectTemplate.geometry 1p_M1A1_Gunner_m1

LodSelectorTemplate.create DistCompareSelector M1A1cockpitSelector
LodSelectorTemplate.addLodDistance 1
LodSelectorTemplate.addLodComparison 0.5

GeometryTemplate.create StandardMesh 1p_M1A1_Gunner_m1
GeometryTemplate.create StandardMesh M1A1_Canon1_M1
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, first_person=True,
                              include_collision=False)
        builder = gltf.GlbBuilder()
        # The exterior's mesh is there; the interior's is not.
        stub_meshes(assembler, builder, "M1A1_Canon1_M1")
        report = Report(root="M1A1", configuration="complex", lod=0,
                        first_person=True)

        root = assembler.build_node(builder, "M1A1", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        self.assertEqual(["lodM1A1Cockpit", "M1A1GunBase", "M1A1"], names)
        wrapper = document["nodes"][names.index("lodM1A1Cockpit")]
        self.assertNotIn("mesh", wrapper)
        self.assertEqual([], wrapper.get("children", []))
        swap = wrapper["extras"]["lodAlternative"]
        self.assertEqual("M1A1CockpitInternal", swap["selected"])
        self.assertEqual(["M1A1CockpitExternal"], swap["replaces"])
        self.assertEqual([0.5], swap["comparisons"])
        # Placed where the ordinary export places it, so the graft lands.
        self.assertEqual([0.0, 1.2, 0.0], wrapper["translation"])
        self.assertIn("1p_M1A1_Gunner_m1", report.missing_meshes)
        self.assertEqual(
            ["lodM1A1Cockpit: M1A1CockpitInternal replaces M1A1CockpitExternal"],
            report.cockpit_swaps)
        self.assertEqual(0, report.parts)

    def test_a_cockpit_interior_with_no_geometry_template_still_swaps(self) -> None:
        # EoD's Chi-ha and PanzerIV name `1P_PanzerIV_Gunner_M1`, which no
        # `GeometryTemplate.create` declares. The engine's `setGeometry` finds
        # no template and leaves the alternative empty; the swap is the same.
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Land/Chi-ha/Objects.con",
            """
ObjectTemplate.create PlayerControlObject Chi-ha
ObjectTemplate.addTemplate lodChi-ha_Cockpit

ObjectTemplate.create LodObject lodChi-ha_Cockpit
ObjectTemplate.addTemplate Chi-ha_CockpitExternal
ObjectTemplate.addTemplate Chi-ha_CockpitInternal
ObjectTemplate.lodSelector Chi-haCockpitSelector

ObjectTemplate.create SimpleObject Chi-ha_CockpitExternal
ObjectTemplate.geometry Chi-ha_Canon1_M1

ObjectTemplate.create SimpleObject Chi-ha_CockpitInternal
ObjectTemplate.geometry 1P_PanzerIV_Gunner_M1

LodSelectorTemplate.create DistCompareSelector Chi-haCockpitSelector
LodSelectorTemplate.addLodDistance 1
LodSelectorTemplate.addLodComparison 0.5

GeometryTemplate.create StandardMesh Chi-ha_Canon1_M1
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, first_person=True,
                              include_collision=False)
        builder = gltf.GlbBuilder()
        report = Report(root="Chi-ha", configuration="complex", lod=0,
                        first_person=True)

        root = assembler.build_node(builder, "Chi-ha", report)
        document = glb_document(builder.build([root], extras={}))
        swap = next(node["extras"]["lodAlternative"] for node in document["nodes"]
                    if node["name"] == "lodChi-ha_Cockpit")
        self.assertEqual(["Chi-ha_CockpitExternal"], swap["replaces"])
        self.assertIn("1P_PanzerIV_Gunner_M1", report.missing_geometry_templates)

    GUNSIGHT_CON = """
ObjectTemplate.create PlayerControlObject AH64
ObjectTemplate.geometry AH64_Fus_M1
ObjectTemplate.addTemplate AH64NoseSensors

ObjectTemplate.create Bundle AH64NoseSensors
ObjectTemplate.addTemplate AC-130_Howitzer_Cockpit
ObjectTemplate.setPosition 0/0.3/1

ObjectTemplate.create LodObject AC-130_Howitzer_Cockpit
ObjectTemplate.addTemplate AC-130_Sight_Internal
ObjectTemplate.addTemplate AC-130_Sight_External
ObjectTemplate.lodSelector AC-130_Sight_Selector

ObjectTemplate.create SimpleObject AC-130_Sight_External
LodSelectorTemplate.create DistanceSelector AC-130_Sight_Selector
LodSelectorTemplate.addLodDistance 1

ObjectTemplate.create SimpleObject AC-130_Sight_Internal
ObjectTemplate.geometry AC-130_Sight

GeometryTemplate.create StandardMesh AH64_Fus_M1
GeometryTemplate.create StandardMesh AC-130_Sight
"""

    def gunsight_library(self) -> ObjectLibrary:
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Air/AH64/Objects.con", self.GUNSIGHT_CON)
        return library

    def test_a_one_metre_gunsight_is_not_drawn_in_the_world(self) -> None:
        """DC's AC-130 reticle pane shows only within 1 m of its LodObject.

        A `DistanceSelector` picks alternative 0 while the camera is inside
        its first distance (`DistLodSelector::getLodLevelRelative`), and no
        third-person camera gets within a metre of a helicopter's nose. The
        ordinary export used to take the near rung, as it does for a
        building, and the viewer drew a green pane in front of every AH-64.
        """
        library = self.gunsight_library()
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "AH64_Fus_M1", "AC-130_Sight")
        report = Report(root="AH64", configuration="complex", lod=0)

        root = assembler.build_node(builder, "AH64", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        self.assertEqual(["AC-130_Howitzer_Cockpit -> AC-130_Sight_External"],
                         report.selected_lod_alternatives)
        self.assertNotIn("AC-130_Sight_Internal", names)
        # The wrapper stays, empty, as the graft host.
        wrapper = document["nodes"][names.index("AC-130_Howitzer_Cockpit")]
        self.assertNotIn("mesh", wrapper)
        self.assertEqual([], wrapper.get("children", []))
        self.assertTrue(reaches_first_person(library, "AH64"))

    def test_the_cockpit_export_carries_the_gunsight_and_its_swap(self) -> None:
        library = self.gunsight_library()
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, first_person=True,
                              include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "AH64_Fus_M1", "AC-130_Sight")
        report = Report(root="AH64", configuration="complex", lod=0,
                        first_person=True)

        root = assembler.build_node(builder, "AH64", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        # The pane is loaded although its mesh is not called `1P_`: it is
        # first person by where it is drawn. The fuselage is not.
        self.assertEqual(["AC-130_Sight_Internal", "AC-130_Howitzer_Cockpit",
                          "AH64NoseSensors", "AH64"], names)
        self.assertIn("mesh", document["nodes"][names.index("AC-130_Sight_Internal")])
        self.assertNotIn("mesh", document["nodes"][names.index("AH64")])
        swap = document["nodes"][names.index("AC-130_Howitzer_Cockpit")][
            "extras"]["lodAlternative"]
        self.assertEqual("AC-130_Sight_Internal", swap["selected"])
        self.assertEqual(["AC-130_Sight_External"], swap["replaces"])
        self.assertEqual("DistanceSelector", swap["selectorKind"])
        self.assertEqual([1.0], swap["distances"])

    def test_a_building_ladder_still_draws_its_near_rung(self) -> None:
        # 70 m is a LOD ladder, not a seat: the near rung is the interior a
        # soldier walks into (`select_lod_alternative`), and stays.
        library = ObjectLibrary()
        library.add_con(
            "Objects/Buildings/Supplyde/Objects.con",
            """
ObjectTemplate.create LodObject lodSupplyde
ObjectTemplate.addTemplate SupplydeInterior
ObjectTemplate.addTemplate SupplydeExterior
ObjectTemplate.lodSelector SupplydeSelector

ObjectTemplate.create SimpleObject SupplydeInterior
ObjectTemplate.geometry Supplyde_M1
ObjectTemplate.create SimpleObject SupplydeExterior
ObjectTemplate.geometry Supplyde_M2

LodSelectorTemplate.create DistanceSelector SupplydeSelector
LodSelectorTemplate.addLodDistance 70

GeometryTemplate.create StandardMesh Supplyde_M1
GeometryTemplate.create StandardMesh Supplyde_M2
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "Supplyde_M1", "Supplyde_M2")
        report = Report(root="lodSupplyde", configuration="complex", lod=0)
        assembler.build_node(builder, "lodSupplyde", report)
        self.assertEqual(["lodSupplyde -> SupplydeInterior"],
                         report.selected_lod_alternatives)
        self.assertFalse(reaches_first_person(library, "lodSupplyde"))

    def test_a_cockpit_pair_with_no_third_person_mesh_keeps_its_wrapper(self) -> None:
        """The M3A1 and the Priest name both cockpit alternatives after `1P_*`.

        Vanilla's `M3A1CockpitExternal`/`M3A1CockpitInternal` and the Priest's
        pair both declare `ObjectTemplate.geometry 1P_M3A1_Driver_M1` — there
        is no third-person mesh on either side, so the fallback that swaps a
        picked 1P alternative for a drawable sibling finds nothing. The export
        used to let the wrapper vanish with its children, and the viewer's
        cockpit graft then had no host: the driver sat inside the closed hull
        with its back faces culled, seeing the world through the walls around
        a few inward-facing fragments.
        """
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Land/M3A1/Objects.con",
            """
ObjectTemplate.create PlayerControlObject M3A1
ObjectTemplate.geometry M3A1_Hull_M1
ObjectTemplate.addTemplate lodM3A1Cockpit

ObjectTemplate.create LodObject lodM3A1Cockpit
ObjectTemplate.addTemplate M3A1CockpitExternal
ObjectTemplate.addTemplate M3A1CockpitInternal
ObjectTemplate.lodSelector M3A1CockpitSelector

ObjectTemplate.create SimpleObject M3A1CockpitExternal
ObjectTemplate.geometry 1P_M3A1_Driver_M1

ObjectTemplate.create SimpleObject M3A1CockpitInternal
ObjectTemplate.geometry 1P_M3A1_Driver_M1

LodSelectorTemplate.create DistCompareSelector M3A1CockpitSelector
LodSelectorTemplate.addLodDistance 3
LodSelectorTemplate.addLodComparison 0.5

GeometryTemplate.create StandardMesh M3A1_Hull_M1
GeometryTemplate.create StandardMesh 1P_M3A1_Driver_M1
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "M3A1_Hull_M1")
        report = Report(root="M3A1", configuration="complex", lod=0)

        root = assembler.build_node(builder, "M3A1", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        self.assertIn("lodM3A1Cockpit", names)
        wrapper = document["nodes"][names.index("lodM3A1Cockpit")]
        # Nothing drawable inside: both alternatives are first person, and the
        # ordinary export refuses those. It is a graft host, not a visual part.
        self.assertNotIn("mesh", wrapper)
        self.assertEqual([], wrapper.get("children", []))
        # ...and the refusal is the skip, not a load that failed: the 1P mesh
        # belongs to the cockpit export alone.
        self.assertNotIn("1P_M3A1_Driver_M1", report.missing_meshes)
        # The selector still names its alternative (the external half, by the
        # DistCompare's exterior-first rule); the internal one is the sibling
        # left to the cockpit export.
        self.assertEqual(["lodM3A1Cockpit -> M3A1CockpitExternal"],
                         report.selected_lod_alternatives)
        self.assertEqual(["M3A1CockpitInternal"], report.skipped_lod_alternatives)

    def test_a_meshless_dummy_alternative_keeps_the_ship_cockpit_wrapper(self) -> None:
        """The naval guns pair `ShipCockpitDummy` (no geometry) with `1p_shipgun_m1`.

        Same landing as the M3A1 above by the opposite route: the selector
        picks the Dummy, the Dummy builds to nothing, and the wrapper used to
        be pruned for having neither a mesh nor a surviving child — taking the
        graft host for every destroyer and battleship gun with it.
        """
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Sea/Hatsuzuki/Objects.con",
            """
ObjectTemplate.create PlayerControlObject Hatsuzuki
ObjectTemplate.addTemplate lodShipCockpit

ObjectTemplate.create LodObject lodShipCockpit
ObjectTemplate.addTemplate ShipCockpitDummy
ObjectTemplate.addTemplate ShipCockpit
ObjectTemplate.lodSelector ShipCockpitLodSelector

ObjectTemplate.create SimpleObject ShipCockpitDummy

ObjectTemplate.create SimpleObject ShipCockpit
ObjectTemplate.geometry 1p_shipgun_m1

LodSelectorTemplate.create DistCompareSelector ShipCockpitLodSelector
LodSelectorTemplate.addLodDistance 200
LodSelectorTemplate.addLodComparison 0.5

GeometryTemplate.create StandardMesh 1p_shipgun_m1
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        report = Report(root="Hatsuzuki", configuration="complex", lod=0)

        root = assembler.build_node(builder, "Hatsuzuki", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        self.assertIn("lodShipCockpit", names)
        wrapper = document["nodes"][names.index("lodShipCockpit")]
        self.assertNotIn("mesh", wrapper)
        self.assertEqual([], wrapper.get("children", []))
        self.assertNotIn("1p_shipgun_m1", report.missing_meshes)

    # Desert Combat's jets: the interior is the alternative the Inside view
    # selects, and nothing in its name says so.
    F16_CON = """
ObjectTemplate.create PlayerControlObject F16
ObjectTemplate.addTemplate F16Body

ObjectTemplate.create Bundle F16Body
ObjectTemplate.addTemplate lodF16Cockpit
ObjectTemplate.setPosition 0/0.6/0
ObjectTemplate.addTemplate F16Seat

ObjectTemplate.create LodObject lodF16Cockpit
ObjectTemplate.addTemplate F16CockpitExternal
ObjectTemplate.addTemplate F16CockpitInternal
ObjectTemplate.lodSelector F16CockpitSelector

ObjectTemplate.create SimpleObject F16CockpitExternal
ObjectTemplate.geometry F16_Fus_M1

ObjectTemplate.create Bundle F16CockpitInternal
ObjectTemplate.geometry F16_1P
ObjectTemplate.addTemplate F16Stick

ObjectTemplate.create SimpleObject F16Stick
ObjectTemplate.geometry F16_Stick_M1

ObjectTemplate.create SimpleObject F16Seat
ObjectTemplate.geometry F16_Seat_M1

LodSelectorTemplate.create DistCompareSelector F16CockpitSelector
LodSelectorTemplate.addLodDistance 20
LodSelectorTemplate.addLodComparison 0.5

GeometryTemplate.create StandardMesh F16_Fus_M1
GeometryTemplate.create StandardMesh F16_1P
GeometryTemplate.create StandardMesh F16_Stick_M1
GeometryTemplate.create StandardMesh F16_Seat_M1
"""

    def f16_library(self) -> ObjectLibrary:
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Air/F16/Objects.con", self.F16_CON)
        return library

    def test_the_inside_view_alternative_is_first_person_whatever_its_name(self) -> None:
        library = self.f16_library()
        lod = library.object("lodF16Cockpit")
        self.assertEqual("F16CockpitInternal",
                         inside_view_alternative(library, lod).template)
        self.assertTrue(reaches_first_person(library, "F16"))
        self.assertFalse(reaches_first_person(library, "F16Seat"))

    def test_the_ordinary_export_draws_the_exterior_and_nothing_inside(self) -> None:
        library = self.f16_library()
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "F16_Fus_M1", "F16_1P", "F16_Stick_M1",
                    "F16_Seat_M1")
        report = Report(root="F16", configuration="complex", lod=0)

        root = assembler.build_node(builder, "F16", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        self.assertEqual(["lodF16Cockpit -> F16CockpitExternal"],
                         report.selected_lod_alternatives)
        self.assertIn("F16CockpitExternal", names)
        self.assertNotIn("F16CockpitInternal", names)
        self.assertNotIn("F16Stick", names)
        self.assertIn("F16Seat", names)

    def test_the_cockpit_export_takes_the_inside_view_alternative(self) -> None:
        library = self.f16_library()
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, first_person=True,
                              include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "F16_Fus_M1", "F16_1P", "F16_Stick_M1",
                    "F16_Seat_M1")
        report = Report(root="F16", configuration="complex", lod=0,
                        first_person=True)

        root = assembler.build_node(builder, "F16", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        # Everything under the inside alternative is drawn, its stick too,
        # although no mesh there is called `1P_`. The seat stays with the
        # ordinary export, which already draws it.
        self.assertEqual(["F16Stick", "F16CockpitInternal", "lodF16Cockpit",
                          "F16Body", "F16"], names)
        for name in ("F16Stick", "F16CockpitInternal"):
            self.assertIn("mesh", document["nodes"][names.index(name)])
        swap = document["nodes"][names.index("lodF16Cockpit")]["extras"][
            "lodAlternative"]
        self.assertEqual("F16CockpitInternal", swap["selected"])
        self.assertEqual(["F16CockpitExternal"], swap["replaces"])
        self.assertEqual("DistCompareSelector", swap["selectorKind"])
        self.assertEqual([0.5], swap["comparisons"])
        self.assertEqual([0.0, 0.6, 0.0],
                         document["nodes"][names.index("lodF16Cockpit")]["translation"])

    def test_an_inside_view_interior_whose_mesh_ships_nowhere_still_swaps(self) -> None:
        # DC's archives carry no `F16_1P.sm` (nor the A-10's, SU-25's, Mirage's
        # or AV-8's interiors). The engine builds the alternative with no
        # geometry (LOD-4), so first person hides the fuselage and draws
        # nothing in its place.
        library = self.f16_library()
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, first_person=True,
                              include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "F16_Fus_M1", "F16_Seat_M1")
        report = Report(root="F16", configuration="complex", lod=0,
                        first_person=True)
        # The stick is missing too, so nothing under the interior draws.
        library.geometries.pop("f16_stick_m1")

        root = assembler.build_node(builder, "F16", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        self.assertEqual(["lodF16Cockpit", "F16Body", "F16"], names)
        wrapper = document["nodes"][names.index("lodF16Cockpit")]
        self.assertEqual([], wrapper.get("children", []))
        self.assertEqual(["F16CockpitExternal"],
                         wrapper["extras"]["lodAlternative"]["replaces"])
        self.assertIn("F16_1P", report.missing_meshes)
        self.assertEqual(0, report.parts)

    def test_a_meshless_exterior_keeps_its_wrapper_as_the_graft_host(self) -> None:
        # DC's M2A3 and BMP-2 hang their interior beside an exterior with no
        # geometry: the hull outside is drawn by other parts, so the ordinary
        # export draws nothing here, but the graft needs the node to land on.
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Land/M2A3/Objects.con",
            """
ObjectTemplate.create PlayerControlObject M2A3
ObjectTemplate.geometry M2A3_Hull_M1
ObjectTemplate.addTemplate lodM2A3_Cockpit

ObjectTemplate.create LodObject lodM2A3_Cockpit
ObjectTemplate.addTemplate M2A3_CockpitExternal
ObjectTemplate.addTemplate M2A3_CockpitInternal
ObjectTemplate.lodSelector M2A3_CockpitSelector

ObjectTemplate.create SimpleObject M2A3_CockpitExternal

ObjectTemplate.create SimpleObject M2A3_CockpitInternal
ObjectTemplate.geometry M2A3_Interior

LodSelectorTemplate.create DistCompareSelector M2A3_CockpitSelector
LodSelectorTemplate.addLodComparison 0.5

GeometryTemplate.create StandardMesh M2A3_Hull_M1
GeometryTemplate.create StandardMesh M2A3_Interior
""",
        )
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "M2A3_Hull_M1", "M2A3_Interior")
        report = Report(root="M2A3", configuration="complex", lod=0)

        root = assembler.build_node(builder, "M2A3", report)
        document = glb_document(builder.build([root], extras={}))
        names = [node["name"] for node in document["nodes"]]

        self.assertEqual(["lodM2A3_Cockpit", "M2A3"], names)
        self.assertNotIn("mesh", document["nodes"][0])
        self.assertTrue(reaches_first_person(library, "M2A3"))

    def selector_library(self, kind: str, external: str, internal: str,
                         placement: str = "") -> ObjectLibrary:
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Land/Test/Objects.con",
            f"""
ObjectTemplate.create LodObject lodTestCockpit
ObjectTemplate.addTemplate {external}
ObjectTemplate.addTemplate {internal}
{placement}
ObjectTemplate.lodSelector TestCockpitSelector

ObjectTemplate.create SimpleObject TestHull
ObjectTemplate.geometry Test_Hull_M1
ObjectTemplate.create SimpleObject TestHullAgain
ObjectTemplate.geometry Test_Hull_M1
ObjectTemplate.create SimpleObject TestInterior
ObjectTemplate.geometry Test_Interior
ObjectTemplate.create SimpleObject TestEmpty
ObjectTemplate.create SimpleObject TestEmptyAgain

LodSelectorTemplate.create {kind} TestCockpitSelector
LodSelectorTemplate.addLodDistance 3
LodSelectorTemplate.addLodComparison 0.5
""",
        )
        return library

    def test_only_the_selector_the_inside_view_flips_makes_a_cockpit(self) -> None:
        for kind, expected in (("DistCompareSelector", "TestInterior"),
                               ("DistCompareSelector2", None),
                               ("CompareSelector", None)):
            library = self.selector_library(kind, "TestHull", "TestInterior")
            alternative = inside_view_alternative(
                library, library.object("lodTestCockpit"))
            self.assertEqual(expected, alternative and alternative.template, kind)

    def test_alternatives_that_draw_alike_are_no_swap(self) -> None:
        # DC's Humvee names its exterior twice, the UH-60 draws one fuselage
        # from two templates, and the M-109's two halves are both empty and
        # placed apart. Swapping any of them changes nothing on screen.
        for external, internal, placement in (
                ("TestHull", "TestHull", ""),
                ("TestHull", "TestHullAgain", ""),
                ("TestEmpty", "TestEmptyAgain", "ObjectTemplate.setPosition 0/0/0.2")):
            library = self.selector_library("DistCompareSelector", external,
                                            internal, placement)
            self.assertIsNone(inside_view_alternative(
                library, library.object("lodTestCockpit")), internal)
            self.assertFalse(reaches_first_person(library, "lodTestCockpit"))
        # The same fuselage placed elsewhere is not alike.
        library = self.selector_library("DistCompareSelector", "TestHull",
                                        "TestHullAgain",
                                        "ObjectTemplate.setPosition 0/0/0.2")
        self.assertIsNotNone(inside_view_alternative(
            library, library.object("lodTestCockpit")))

    def test_a_swap_names_the_random_geometry_node_it_replaces(self) -> None:
        # DC's Lada declares `LadaCockpitExternal` with `setRandomGeometries`,
        # so the ordinary export builds `LadaCockpitExternal1`. The viewer
        # hides `replaces` by node name, and the bare template name hid nothing.
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Land/Lada/Objects.con",
            """
ObjectTemplate.create PlayerControlObject Lada
ObjectTemplate.addTemplate lodLadaCockpit

ObjectTemplate.create LodObject lodLadaCockpit
ObjectTemplate.addTemplate LadaCockpitExternal
ObjectTemplate.setRandomGeometries 3
ObjectTemplate.addTemplate LadaCockpitInternal
ObjectTemplate.lodSelector LadaCockpitSelector

ObjectTemplate.create SimpleObject LadaCockpitExternal1
ObjectTemplate.geometry Lada_Hull1_M1

ObjectTemplate.create SimpleObject LadaCockpitInternal
ObjectTemplate.geometry Lada_1P

LodSelectorTemplate.create DistCompareSelector LadaCockpitSelector
LodSelectorTemplate.addLodDistance 3.05
LodSelectorTemplate.addLodComparison 0.5

GeometryTemplate.create StandardMesh Lada_Hull1_M1
GeometryTemplate.create StandardMesh Lada_1P
""",
        )
        pool = ArchivePool()
        ordinary = Assembler(pool, pool, pool, library, include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(ordinary, builder, "Lada_Hull1_M1", "Lada_1P")
        root = ordinary.build_node(builder, "Lada", Report(
            root="Lada", configuration="complex", lod=0))
        exterior = [node["name"] for node in
                    glb_document(builder.build([root], extras={}))["nodes"]]
        self.assertIn("LadaCockpitExternal1", exterior)

        cockpit = Assembler(pool, pool, pool, library, first_person=True,
                            include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(cockpit, builder, "Lada_Hull1_M1", "Lada_1P")
        root = cockpit.build_node(builder, "Lada", Report(
            root="Lada", configuration="complex", lod=0, first_person=True))
        swap = next(node["extras"]["lodAlternative"] for node in
                    glb_document(builder.build([root], extras={}))["nodes"]
                    if node["name"] == "lodLadaCockpit")
        self.assertEqual("LadaCockpitInternal", swap["selected"])
        self.assertEqual(["LadaCockpitExternal1"], swap["replaces"])

    LADA_PAINTS_CON = """
ObjectTemplate.create PlayerControlObject Lada
ObjectTemplate.addTemplate lodLadaCockpit

ObjectTemplate.create LodObject lodLadaCockpit
ObjectTemplate.addTemplate LadaCockpitExternal
ObjectTemplate.setRandomGeometries 3
ObjectTemplate.addTemplate LadaCockpitInternal
ObjectTemplate.lodSelector LadaCockpitSelector

ObjectTemplate.create SimpleObject LadaCockpitExternal1
ObjectTemplate.geometry Lada_Hull1_M1
ObjectTemplate.create SimpleObject LadaCockpitExternal2
ObjectTemplate.geometry Lada_Hull2_M1
ObjectTemplate.create SimpleObject LadaCockpitExternal3
ObjectTemplate.geometry Lada_Hull3_M1

ObjectTemplate.create SimpleObject LadaCockpitInternal
ObjectTemplate.geometry Lada_1P

LodSelectorTemplate.create DistCompareSelector LadaCockpitSelector
LodSelectorTemplate.addLodDistance 3.05
LodSelectorTemplate.addLodComparison 0.5

GeometryTemplate.create StandardMesh Lada_Hull1_M1
GeometryTemplate.create StandardMesh Lada_Hull2_M1
GeometryTemplate.create StandardMesh Lada_Hull3_M1
GeometryTemplate.create StandardMesh Lada_1P
"""

    def _lada_hulls(self, assembler: Assembler, library: ObjectLibrary, placements: int) -> list:
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "Lada_Hull1_M1", "Lada_Hull2_M1",
                    "Lada_Hull3_M1", "Lada_1P")
        roots = [assembler.build_node(builder, "Lada", Report(
            root="Lada", configuration="complex", lod=0)) for _ in range(placements)]
        document = glb_document(builder.build(roots, extras={}))
        hulls = []
        for root in roots:
            names = []
            stack = [root]
            while stack:
                index = stack.pop()
                node = document["nodes"][index]
                if node["name"].startswith("LadaCockpitExternal"):
                    names.append(node["name"])
                stack.extend(node.get("children", []))
            hulls.append(names)
        return hulls

    def test_a_level_bake_rolls_each_placements_paint(self) -> None:
        # KIT-1/KIT-2: `addBundleChilds` bumps one round-robin counter (it
        # starts at 1) for every `setRandomGeometries` child and builds
        # `<name><counter>`, so the first object rolls 2. A level bake sets the
        # counter and its four Ladas come green, beige, blue, green in
        # placement order; a model export keeps variant 1 (blue).
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Lada/Objects.con", self.LADA_PAINTS_CON)
        pool = ArchivePool()
        level = Assembler(pool, pool, pool, library, include_collision=False)
        level.random_counter = 1
        self.assertEqual(
            [["LadaCockpitExternal2"], ["LadaCockpitExternal3"],
             ["LadaCockpitExternal1"], ["LadaCockpitExternal2"]],
            self._lada_hulls(level, library, 4))
        model = Assembler(pool, pool, pool, library, include_collision=False)
        self.assertEqual([["LadaCockpitExternal1"], ["LadaCockpitExternal1"]],
                         self._lada_hulls(model, library, 2))

    HORSE_COATS_CON = """
ObjectTemplate.create PlayerControlObject Horse
ObjectTemplate.addTemplate horse_hullRandom
ObjectTemplate.setRandomGeometries 3
ObjectTemplate.addTemplate horse_legRandom
ObjectTemplate.setRandomGeometries 3

ObjectTemplate.create SimpleObject horse_hullRandom1
ObjectTemplate.geometry Body1
ObjectTemplate.create SimpleObject horse_hullRandom2
ObjectTemplate.geometry Body2
ObjectTemplate.create SimpleObject horse_hullRandom3
ObjectTemplate.geometry Body3
ObjectTemplate.create SimpleObject horse_legRandom1
ObjectTemplate.geometry Leg3
ObjectTemplate.create SimpleObject horse_legRandom2
ObjectTemplate.geometry Leg1
ObjectTemplate.create SimpleObject horse_legRandom3
ObjectTemplate.geometry Leg2

GeometryTemplate.create StandardMesh Body1
GeometryTemplate.create StandardMesh Body2
GeometryTemplate.create StandardMesh Body3
GeometryTemplate.create StandardMesh Leg1
GeometryTemplate.create StandardMesh Leg2
GeometryTemplate.create StandardMesh Leg3
"""

    def test_a_model_export_walks_its_random_children_from_one_start(self) -> None:
        # BF1918's horses: a body and its legs are each `setRandomGeometries`,
        # and the authors name the variants so the engine's one counter
        # (KIT-2), bumped once per random child in creation order, lands one
        # coat on all of them: here the body's variant k wears coat k and the
        # leg's variant k+1 does. A model export starts the walk at 0
        # (`extract_models.export_one`), so its first random child is
        # variant 1 and the next variant 2: one coat. Variant 1 throughout
        # (no counter) is a body of coat 1 on legs of coat 3.
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Horse/Objects.con", self.HORSE_COATS_CON)
        pool = ArchivePool()

        def parts(assembler):
            builder = gltf.GlbBuilder()
            stub_meshes(assembler, builder, "Body1", "Body2", "Body3", "Leg1", "Leg2", "Leg3")
            root = assembler.build_node(builder, "Horse", Report(
                root="Horse", configuration="complex", lod=0))
            document = glb_document(builder.build([root], extras={}))
            return sorted(node["name"] for node in document["nodes"]
                          if node["name"].startswith("horse_"))

        walked = Assembler(pool, pool, pool, library, include_collision=False)
        walked.random_counter = 0
        self.assertEqual(["horse_hullRandom1", "horse_legRandom2"], parts(walked))
        unrolled = Assembler(pool, pool, pool, library, include_collision=False)
        self.assertEqual(["horse_hullRandom1", "horse_legRandom1"], parts(unrolled))

    def test_export_one_starts_the_walk_per_model(self) -> None:
        # Every model glb is one object made: the counter starts fresh.
        import extract_models

        seen = []

        class Probe:
            def __init__(self, *args, **kwargs):
                self.random_counter = None
                self.engine_textures = False

            def export(self, name):
                seen.append(self.random_counter)
                raise RuntimeError("probe")

        original = extract_models.Assembler
        extract_models.Assembler = Probe
        try:
            with unittest.mock.patch("sys.stderr"):
                self.assertIsNone(extract_models.export_one(
                    "Horse", None, None, None, None, configuration="complex",
                    lod=0, max_texture=0, out=Path(".")))
        finally:
            extract_models.Assembler = original
        self.assertEqual([0], seen)

    def test_a_roll_onto_an_undeclared_paint_builds_no_hull(self) -> None:
        # KIT-3: a variant the data never declared is a template not found,
        # and the engine adds no child at all.
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Lada/Objects.con",
                        self.LADA_PAINTS_CON.replace(
                            "ObjectTemplate.create SimpleObject LadaCockpitExternal2\n"
                            "ObjectTemplate.geometry Lada_Hull2_M1\n", ""))
        pool = ArchivePool()
        level = Assembler(pool, pool, pool, library, include_collision=False)
        level.random_counter = 1
        self.assertEqual([[], ["LadaCockpitExternal3"]],
                         self._lada_hulls(level, library, 2))

    def test_the_cockpit_swap_names_every_paint(self) -> None:
        # The cockpit glb is one export, the hull it grafts onto any of three:
        # the swap lists every declared variant, and the viewer hides the one
        # it finds (`vehicle-base.js` `graftCockpit` drops the rest).
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Lada/Objects.con", self.LADA_PAINTS_CON)
        pool = ArchivePool()
        cockpit = Assembler(pool, pool, pool, library, first_person=True,
                            include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(cockpit, builder, "Lada_Hull1_M1", "Lada_Hull2_M1",
                    "Lada_Hull3_M1", "Lada_1P")
        root = cockpit.build_node(builder, "Lada", Report(
            root="Lada", configuration="complex", lod=0, first_person=True))
        swap = next(node["extras"]["lodAlternative"] for node in
                    glb_document(builder.build([root], extras={}))["nodes"]
                    if node["name"] == "lodLadaCockpit")
        self.assertEqual(["LadaCockpitExternal1", "LadaCockpitExternal2",
                          "LadaCockpitExternal3"], swap["replaces"])

    def test_a_first_person_name_keeps_deciding_where_there_is_one(self) -> None:
        # Vanilla's M3A1 names both alternatives `1P_M3A1_Driver_M1`; the
        # name rule takes the first, and its cockpit glb stays as it was.
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Air/Corsair/Objects.con", COCKPIT_CON)
        self.assertIsNone(inside_view_alternative(
            library, library.object("lodCorsairCockpit")))


class BrowseRigTests(unittest.TestCase):
    def test_helm_loses_steer_when_the_vehicle_has_no_visible_springs(self) -> None:
        helm = ObjectTemplate(name="PT_Steering", kind="RotationalBundle")
        helm.min_rotation = (0.0, 0.0, -60.0)
        helm.max_rotation = (0.0, 0.0, 60.0)
        helm.inputs = {"roll": "c_PIYaw"}
        # As the shipped `PT_Steering` (vanilla Elco80) declares it.
        helm.automatic_reset = True

        self.assertIsNone(browse_rig(helm, has_visible_springs=False))
        self.assertEqual(
            "c_PIYaw",
            browse_rig(helm, has_visible_springs=True)["axes"]["roll"]["input"],
        )

    def test_a_round_selector_keeps_its_key_without_springs(self) -> None:
        """FHSWEurope al_marj-1942: the Flak 18/36 has no wheels, and its
        `Flak18/36GunSelector` (a RotationalBundle that is not
        `setAutomaticReset`, so it holds, GUN-2) rolls APHE and AA on
        `c_PIThrottle`. The filter took it, and W/S did nothing."""
        selector = ObjectTemplate(name="Flak18/36GunSelector", kind="RotationalBundle")
        selector.min_rotation = (0.0, 0.0, -180.0)
        selector.max_rotation = (0.0, 0.0, 0.0)
        selector.max_speed = (0.0, 0.0, 900000.0)
        selector.acceleration = (0.0, 0.0, 90000000.0)
        selector.inputs = {"roll": "c_PIThrottle"}

        rig = browse_rig(selector, has_visible_springs=False)

        self.assertEqual("c_PIThrottle", rig["axes"]["roll"]["input"])
        self.assertEqual((-180.0, 0.0), (rig["axes"]["roll"]["min"], rig["axes"]["roll"]["max"]))
        self.assertFalse(rig["automaticReset"])

    def test_a_wheel_steering_bundle_keeps_its_yaw_without_visible_springs(self) -> None:
        """FHSWEurope's ski and `rower_pol` bicycle hide every Spring
        (`createInvisible 1`), and the filter took their front wheels'
        `c_PIYaw`: the drive found no steered wheel and full lock turned
        them 0 degrees (census_ground_drive, 2026-10-28)."""
        wheel = ObjectTemplate(name="skiFrontWheelR", kind="RotationalBundle")
        wheel.min_rotation = (-30.0, 0.0, 0.0)
        wheel.max_rotation = (30.0, 0.0, 0.0)
        wheel.max_speed = (200.0, 0.0, 0.0)
        wheel.acceleration = (200.0, 0.0, 0.0)
        wheel.inputs = {"yaw": "c_PIYaw"}
        wheel.automatic_reset = True

        self.assertIsNone(browse_rig(wheel, has_visible_springs=False))
        rig = browse_rig(wheel, has_visible_springs=False, steers_spring=True)
        self.assertEqual("c_PIYaw", rig["axes"]["yaw"]["input"])
        self.assertEqual((-30.0, 30.0), (rig["axes"]["yaw"]["min"], rig["axes"]["yaw"]["max"]))

    def test_a_thrust_rack_keeps_its_yaw_without_visible_springs(self) -> None:
        """GCMOD's `ImpGunship` yaws by rolling `GunShipEngineRack1`, which
        carries a plane Engine, on `c_PIYaw` over hidden roll wheels. The
        filter took the axis from the model glb and D did nothing on
        Corellia (2026-11-12)."""
        rack = ObjectTemplate(name="GunShipEngineRack1", kind="RotationalBundle")
        rack.min_rotation = (-20.0, -20.0, -20.0)
        rack.max_rotation = (20.0, 20.0, 20.0)
        rack.max_speed = (150.0, 150.0, -150.0)
        rack.acceleration = (150.0, 150.0, -150.0)
        rack.inputs = {"roll": "c_PIYaw", "pitch": "c_PIPitch"}
        rack.automatic_reset = True

        self.assertEqual(["pitch"], sorted(browse_rig(rack, has_visible_springs=False)["axes"]))
        rig = browse_rig(rack, has_visible_springs=False, carries_engine=True)
        self.assertEqual("c_PIYaw", rig["axes"]["roll"]["input"])

    def test_a_reset_lever_goes(self) -> None:
        lever = ObjectTemplate(name="Elco_ThrottleR", kind="RotationalBundle")
        lever.min_rotation = (0.0, -30.0, 0.0)
        lever.max_rotation = (0.0, 30.0, 0.0)
        lever.inputs = {"pitch": "c_PIThrottle"}
        lever.automatic_reset = True

        self.assertIsNone(browse_rig(lever, has_visible_springs=False))

    def test_a_free_held_axis_stays_without_springs(self) -> None:
        """BF1918's `Cavalry_K88` hides every Spring, and its galloping legs
        are free RotationalBundles on c_PIThrottle (`horse_leg_FL1_rot1`:
        no range, 900 deg/s, 1000 deg/s^2). A free axis that is not
        `setAutomaticReset` spins while held (GUN-2's wrap gate, GUN-25), so
        it is a held key axis like a ranged one, and the browse model keeps
        it; before, the horse stood still on its legs."""
        leg = ObjectTemplate(name="horse_leg_FL1_rot1", kind="rotationalbundle")
        leg.max_speed = (900.0, 0.0, 0.0)
        leg.acceleration = (1000.0, 0.0, 0.0)
        leg.inputs = {"yaw": "c_PIThrottle"}

        rig = browse_rig(leg, has_visible_springs=False)

        self.assertTrue(rig["axes"]["yaw"]["free"])
        self.assertEqual("c_PIThrottle", rig["axes"]["yaw"]["input"])

    def test_aircraft_engine_keeps_throttle_without_springs(self) -> None:
        engine = ObjectTemplate(name="StukaEngine", kind="Engine")
        engine.min_rotation = (0.0, 0.0, -3000.0)
        engine.max_rotation = (0.0, 0.0, 3000.0)
        engine.inputs = {"roll": "c_PIThrottle"}

        rig = browse_rig(engine, has_visible_springs=False)

        self.assertEqual("rate", rig["axes"]["roll"]["driver"])

    def test_a_ship_rudder_keeps_its_steer_axis(self) -> None:
        """A `Wing` on `c_PIYaw` is the whole steering model of a destroyer.

        Same shape as the helm above and the opposite answer, because the
        helm is a lever with nothing on the end of it and this is a force.
        """
        rudder = ObjectTemplate(name="Fletcher_rudder", kind="Wing")
        rudder.min_rotation = (0.0, -25.0, 0.0)
        rudder.max_rotation = (0.0, 25.0, 0.0)
        rudder.max_speed = (0.0, 15.0, 0.0)
        rudder.inputs = {"pitch": "c_PIYaw"}

        rig = browse_rig(rudder, has_visible_springs=False)

        self.assertEqual(-25.0, rig["axes"]["pitch"]["min"])
        self.assertEqual(25.0, rig["axes"]["pitch"]["max"])


class PhysicsExportTests(unittest.TestCase):
    """`extras.physics`, on the part that declared it.

    The .con below is a trimmed transcription of the shipped
    `Objects/Vehicles/Sea/fletcher/{Objects,Physics}.con` — a hull, an engine
    aft, a bow hull-wing against a stern rudder, and buoyancy points. Three of
    those four are meshless in the shipped data, which is the whole test: a
    `mesh_index is None and not child_indices` walk deletes a destroyer's
    entire physics and leaves a 10,000-triangle ornament.
    """

    SHIP_CON = """
ObjectTemplate.create PlayerControlObject Fletcher
ObjectTemplate.hasMobilePhysics 1
ObjectTemplate.mass 2500000
ObjectTemplate.drag 3
ObjectTemplate.setVehicleCategory VCSea
ObjectTemplate.setVehicleType VTDestroyer
ObjectTemplate.addTemplate FletcherHull
ObjectTemplate.addTemplate Fletcher_HullWing
ObjectTemplate.setPosition 0/-5/55
ObjectTemplate.addTemplate Fletcher_rudder
ObjectTemplate.setPosition 0/-5/-55
ObjectTemplate.addTemplate Fletcher_Engine
ObjectTemplate.setPosition 0/-4/-40
ObjectTemplate.addTemplate Fletcher_Floater
ObjectTemplate.setPosition -2/7.5/50
ObjectTemplate.addTemplate Fletcher_Floater
ObjectTemplate.setPosition 2/7.5/50
ObjectTemplate.addTemplate FletcherCamera

ObjectTemplate.create SimpleObject FletcherHull
ObjectTemplate.geometry Fletcher_Hull

ObjectTemplate.create Wing Fletcher_HullWing
ObjectTemplate.setMinRotation 0/-25/0
ObjectTemplate.setMaxRotation 0/25/0
ObjectTemplate.setMaxSpeed 0/15/0
ObjectTemplate.setAcceleration 0/-10/0
ObjectTemplate.setInputToPitch c_PIYaw
ObjectTemplate.setAutomaticReset 1
ObjectTemplate.setPositionOffset 0/0/0
ObjectTemplate.setWingLift 0
ObjectTemplate.setFlapLift 2

ObjectTemplate.create Wing Fletcher_rudder
ObjectTemplate.setMinRotation 0/-25/0
ObjectTemplate.setMaxRotation 0/25/0
ObjectTemplate.setMaxSpeed 0/15/0
ObjectTemplate.setAcceleration 0/10/0
ObjectTemplate.setInputToPitch c_PIYaw
ObjectTemplate.setAutomaticReset 1
ObjectTemplate.setPositionOffset 0/0/0
ObjectTemplate.setWingLift 0
ObjectTemplate.setFlapLift 2

ObjectTemplate.create Engine Fletcher_Engine
ObjectTemplate.setEngineType c_ETShip
ObjectTemplate.setTorque 2
ObjectTemplate.setDifferential 2
ObjectTemplate.setNoPropellerEffectAtSpeed 120

ObjectTemplate.create FloatingBundle Fletcher_Floater
ObjectTemplate.setHullHeight 20
ObjectTemplate.setFloatMaxLift 2
ObjectTemplate.setFloatMinLift 2

ObjectTemplate.create Camera FletcherCamera
ObjectTemplate.setPivotPosition 0/0.25/0.3

GeometryTemplate.create StandardMesh Fletcher_Hull
"""

    def _assemble(self, con_text: str, root: str, path: str, *, geometry: str):
        library = ObjectLibrary()
        library.add_con(path, con_text)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        mesh_index = builder.add_mesh(geometry, [gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])])
        assembler._geom_mesh[geometry.lower()] = (mesh_index, 1)
        assembler._geom_collisions[geometry.lower()] = []
        assembler._visible_springs = assembler._has_visible_spring(root)
        report = Report(root=root, configuration="complex", lod=0)
        node = assembler.build_node(builder, root, report)
        assert node is not None
        return glb_document(builder.build([node], extras=report.as_dict())), report

    def ship_document(self):
        return self._assemble(self.SHIP_CON, "Fletcher",
                              "Objects/Vehicles/Sea/fletcher/Objects.con",
                              geometry="Fletcher_Hull")[0]

    def ship(self):
        document, report = self._assemble(
            self.SHIP_CON, "Fletcher",
            "Objects/Vehicles/Sea/fletcher/Objects.con",
            geometry="Fletcher_Hull")
        return {node["name"]: node for node in document["nodes"]}, report

    def test_meshless_physics_parts_survive_with_their_own_placement(self) -> None:
        nodes, _ = self.ship()

        self.assertIn("Fletcher_rudder", nodes)
        self.assertIn("Fletcher_HullWing", nodes)
        self.assertIn("Fletcher_Engine", nodes)
        # Bow at Refractor +55, stern at -55, and the exporter negates Z.
        self.assertEqual([0.0, -5.0, -55.0], nodes["Fletcher_HullWing"]["translation"])
        self.assertEqual([0.0, -5.0, 55.0], nodes["Fletcher_rudder"]["translation"])

    def test_every_buoyancy_point_is_its_own_node(self) -> None:
        document = self.ship_document()
        floaters = [node for node in document["nodes"]
                    if node["name"] == "Fletcher_Floater"]

        # Two `addTemplate Fletcher_Floater` lines, two nodes carrying the
        # same numbers at different points on the hull. Collapsing them onto
        # one would sink the bow.
        self.assertEqual(2, len(floaters))
        self.assertEqual([[-2.0, 7.5, -50.0], [2.0, 7.5, -50.0]],
                         [node["translation"] for node in floaters])
        self.assertEqual(1, len({json.dumps(node["extras"]["physics"])
                                 for node in floaters}))

    def test_hull_carries_the_body_scalars_and_the_engine_its_own(self) -> None:
        nodes, _ = self.ship()

        self.assertEqual(
            {"mass": 2500000.0, "drag": 3.0,
             "vehicleCategory": "VCSea", "vehicleType": "VTDestroyer"},
            nodes["Fletcher"]["extras"]["physics"])
        self.assertEqual(
            {"engineType": "c_ETShip", "torque": 2.0, "differential": 2.0,
             "noPropellerEffectAtSpeed": 120.0},
            nodes["Fletcher_Engine"]["extras"]["physics"])
        self.assertEqual(
            {"hullHeight": 20.0, "floatMaxLift": 2.0, "floatMinLift": 2.0},
            nodes["Fletcher_Floater"]["extras"]["physics"])

    def test_a_root_without_mobile_physics_is_stamped_static(self) -> None:
        """PHY-17: DC's `Nimitz_Static*` write `hasMobilePhysics 0` on a
        root that carries a `c_ETShip`. The bit clear is a
        `StaticPhysicsNode`, which nothing moves, so the root says so; the
        word is stamped nowhere else -- not on a root that writes 1 and not
        on a nested seat. A gun with no Engine and no word is a root with the
        bit clear too, and is stamped (`test_a_stationary_gun_is_stamped_static`)."""
        static_con = self.SHIP_CON.replace(
            "ObjectTemplate.hasMobilePhysics 1", "ObjectTemplate.hasMobilePhysics 0")
        document, _ = self._assemble(
            static_con, "Fletcher", "Objects/Vehicles/Sea/fletcher/Objects.con",
            geometry="Fletcher_Hull")
        nodes = {node["name"]: node for node in document["nodes"]}
        self.assertIs(False, nodes["Fletcher"]["extras"]["physics"]["hasMobilePhysics"])
        self.assertNotIn("hasMobilePhysics", nodes["Fletcher_Engine"]["extras"]["physics"])

        mobile, _ = self.ship()
        self.assertNotIn("hasMobilePhysics", mobile["Fletcher"]["extras"]["physics"])

        # The same static hull nested under a mobile root is that root's
        # body: its own bit moves nothing, and it is not stamped.
        nested_con = static_con + """
ObjectTemplate.create PlayerControlObject Mothership
ObjectTemplate.hasMobilePhysics 1
ObjectTemplate.addTemplate Fletcher
"""
        nested, _ = self._assemble(
            nested_con, "Mothership", "Objects/Vehicles/Sea/fletcher/Objects.con",
            geometry="Fletcher_Hull")
        inner = next(node for node in nested["nodes"] if node["name"] == "Fletcher")
        self.assertNotIn("hasMobilePhysics", inner["extras"]["physics"])

        gun_con = """
ObjectTemplate.create PlayerControlObject AA_Gun
ObjectTemplate.setVehicleCategory VCLand
ObjectTemplate.addTemplate AA_GunBase
ObjectTemplate.create SimpleObject AA_GunBase
ObjectTemplate.geometry AA_Gun_Base
GeometryTemplate.create StandardMesh AA_Gun_Base
"""
        gun, _ = self._assemble(gun_con, "AA_Gun", "Objects/Vehicles/Land/AA_Gun/Objects.con",
                                geometry="AA_Gun_Base")
        root = next(node for node in gun["nodes"] if node["name"] == "AA_Gun")
        self.assertEqual({"vehicleCategory": "VCLand", "hasMobilePhysics": False},
                         root["extras"]["physics"])

    def test_a_stationary_gun_is_stamped_static(self) -> None:
        """PHY-17: a PlayerControlObject that never writes `hasMobilePhysics`
        is a `StaticPhysicsNode` as surely as one that writes 0, and the engine
        holds it where the level put it. FH's Nebelwerfer (mass 1000, wheels
        that are no Springs, its Engine commented out of the bundle) went
        unstamped, so the page parked it as a body, found its trail legs
        0.1 m into the ground and threw it 9 m into the air on Gold Beach.
        A root that writes 1 keeps no stamp; so does a part nested in a root."""
        con = """
ObjectTemplate.create PlayerControlObject Nebelwerfer
ObjectTemplate.mass 1000
ObjectTemplate.hasCollisionPhysics 1
ObjectTemplate.setVehicleCategory VCLand
ObjectTemplate.setVehicleType VTArtillery
ObjectTemplate.addTemplate NebelwerferBase
ObjectTemplate.create SimpleObject NebelwerferBase
ObjectTemplate.geometry Nebelwerfer_Base_M1
GeometryTemplate.create StandardMesh Nebelwerfer_Base_M1
ObjectTemplate.create PlayerControlObject Jeep
ObjectTemplate.hasMobilePhysics 1
ObjectTemplate.mass 1500
ObjectTemplate.addTemplate NebelwerferBase
"""
        gun, _ = self._assemble(con, "Nebelwerfer",
                                "Objects/Vehicles/Land/Nebelwerfer/Objects.con",
                                geometry="Nebelwerfer_Base_M1")
        root = next(n for n in gun["nodes"] if n["name"] == "Nebelwerfer")
        self.assertIs(False, root["extras"]["physics"]["hasMobilePhysics"])
        self.assertEqual(1000.0, root["extras"]["physics"]["mass"])
        part = next(n for n in gun["nodes"] if n["name"] == "NebelwerferBase")
        self.assertNotIn("hasMobilePhysics", (part.get("extras") or {}).get("physics") or {})
        jeep, _ = self._assemble(con, "Jeep",
                                 "Objects/Vehicles/Land/Nebelwerfer/Objects.con",
                                 geometry="Nebelwerfer_Base_M1")
        root = next(n for n in jeep["nodes"] if n["name"] == "Jeep")
        self.assertNotIn("hasMobilePhysics", root["extras"]["physics"])

    def test_a_root_that_declares_no_mobile_physics_is_stamped_static(self) -> None:
        """PHY-17 holds for every placed root, not only a hull with an Engine:
        DC No Fly Zone's objective control tower is a PlayerControlObject with
        armor, no Engine and `hasMobilePhysics 0`; a destructible static can be
        a plain Bundle. Both are stamped. An EffectBundle that writes the word
        (DC's `e_BBuster`) is not a placed object and is left alone."""
        con = """
ObjectTemplate.create PlayerControlObject air_control_tower_des
ObjectTemplate.hasMobilePhysics 0
ObjectTemplate.hasCollisionPhysics 1
ObjectTemplate.setVehicleCategory VCLand
ObjectTemplate.addTemplate TowerBody
ObjectTemplate.create Bundle Landslide
ObjectTemplate.setHasMobilePhysics 0
ObjectTemplate.addTemplate TowerBody
ObjectTemplate.create SimpleObject TowerBody
ObjectTemplate.geometry Tower_M1
GeometryTemplate.create StandardMesh Tower_M1
"""
        tower, _ = self._assemble(con, "air_control_tower_des",
                                  "bf1942/levels/DC_No_Fly_Zone_Day2/objects/x.con",
                                  geometry="Tower_M1")
        root = next(n for n in tower["nodes"] if n["name"] == "air_control_tower_des")
        self.assertEqual({"vehicleCategory": "VCLand", "hasMobilePhysics": False},
                         root["extras"]["physics"])
        bundle, _ = self._assemble(con, "Landslide",
                                   "bf1942/levels/DC_Medina_Ridge/objects/x.con",
                                   geometry="Tower_M1")
        root = next(n for n in bundle["nodes"] if n["name"] == "Landslide")
        self.assertEqual({"hasMobilePhysics": False}, root["extras"]["physics"])
        library = ObjectLibrary()
        library.add_con("Objects/Effects/e_BBuster/Objects.con", """
ObjectTemplate.create EffectBundle e_BBuster
ObjectTemplate.hasMobilePhysics 0
""")
        self.assertIsNone(library.object("e_BBuster").physics())

    def test_both_spellings_of_mobile_physics_are_read(self) -> None:
        library = ObjectLibrary()
        library.add_con("Objects/x.con", """
ObjectTemplate.create Projectile A
ObjectTemplate.setHasMobilePhysics 1
ObjectTemplate.create Projectile B
ObjectTemplate.hasMobilePhysics 1
ObjectTemplate.create PlayerControlObject C
ObjectTemplate.hasMobilePhysics 0
""")
        self.assertTrue(library.object("A").has_mobile_physics)
        self.assertTrue(library.object("B").has_mobile_physics)
        self.assertFalse(library.object("C").has_mobile_physics)

    def test_bow_and_stern_surfaces_deflect_opposite_ways(self) -> None:
        """`setAcceleration` -10 against +10 is what makes the hull carve.

        Both Wings carry the same lift coefficients and the same +/-25 degree
        range; the sign is the only thing that separates them, and it reaches
        the glb through the rig's `direction`.
        """
        nodes, _ = self.ship()

        bow = nodes["Fletcher_HullWing"]["extras"]
        stern = nodes["Fletcher_rudder"]["extras"]

        self.assertEqual(bow["physics"], stern["physics"])
        self.assertEqual(-1.0, bow["rig"]["axes"]["pitch"]["direction"])
        self.assertEqual(1.0, stern["rig"]["axes"]["pitch"]["direction"])
        self.assertEqual(15.0, stern["rig"]["axes"]["pitch"]["maxSpeed"])

    def test_the_servo_carries_how_fast_it_winds_up_not_only_which_way(self) -> None:
        """`setAcceleration`'s MAGNITUDE, which used to be thrown away.

        It is deg/s^2 and confirmed (flight-model.md 2a, vanilla magnitudes
        30-150): the servo's acceleration toward its commanded deflection, and
        the same number GUN-3 has a turret's velocity register accumulating.
        Emitting only the sign left `viewer/seats.js` guessing one shared
        wind-up time for every gun in the game, which is far too slow for a
        tank turret and about right for a coastal gun.
        """
        nodes, _ = self.ship()

        bow = nodes["Fletcher_HullWing"]["extras"]["rig"]["axes"]["pitch"]
        stern = nodes["Fletcher_rudder"]["extras"]["rig"]["axes"]["pitch"]
        # Magnitude only: the sign still lives in `direction`, and the two
        # surfaces differ there and agree here.
        self.assertEqual(10.0, bow["acceleration"])
        self.assertEqual(10.0, stern["acceleration"])
        self.assertEqual(-1.0, bow["direction"])

    def test_a_camera_pivot_is_physics_data_but_not_a_rig(self) -> None:
        """The exemption that lets a meshless Wing keep its servo is keyed on
        the class, so it does not hand a rig to the eight vanilla Cameras that
        declare a non-zero `setPivotPosition` and to none of the other 46."""
        nodes, _ = self.ship()

        camera = nodes["FletcherCamera"]["extras"]

        self.assertEqual({"pivotPosition": [0.0, 0.25, 0.3]}, camera["physics"])
        self.assertNotIn("rig", camera)

    def test_a_part_with_no_physics_gets_no_physics_key(self) -> None:
        nodes, _ = self.ship()

        self.assertNotIn("physics", nodes["FletcherHull"]["extras"])

    def test_the_report_names_every_part_that_carries_physics(self) -> None:
        _, report = self.ship()

        self.assertEqual(
            ["Fletcher_HullWing", "Fletcher_rudder", "Fletcher_Engine",
             "Fletcher_Floater", "Fletcher_Floater", "FletcherCamera",
             "Fletcher"],
            [line.split()[1] for line in report.physics_parts])
        self.assertEqual(report.physics_parts, report.as_dict()["physicsParts"])

    def test_a_tanks_dummy_wheels_stay_distinguishable_from_its_real_ones(self) -> None:
        """Twelve road wheels, four of them load-bearing.

        Objects/Vehicles/Land/Sherman/Physics.con. A suspension model that
        cannot tell `c_PGFEngineDummyGrip` with `setStrength 0` from
        `c_PGFEngineGrip` with `setStrength 18` puts a Sherman on twelve
        springs.
        """
        document, _ = self._assemble("""
ObjectTemplate.create PlayerControlObject Sherman
ObjectTemplate.mass 25000
ObjectTemplate.drag 2
ObjectTemplate.addTemplate ShermanEngine

ObjectTemplate.create Engine ShermanEngine
ObjectTemplate.setEngineType c_ETTank
ObjectTemplate.setTorque 4.0
ObjectTemplate.setNumberOfGears 5
ObjectTemplate.addTemplate ShermanWheelL3
ObjectTemplate.setPosition -1/0.12/1.2
ObjectTemplate.addTemplate ShermanWheelL3Dummy
ObjectTemplate.setPosition -1/0.12/2.05

ObjectTemplate.create Spring ShermanWheelL3
ObjectTemplate.geometry Sherman_whe3L_M1
ObjectTemplate.Grip c_PGFEngineGrip
ObjectTemplate.setStrength 18
ObjectTemplate.setDamping 4

ObjectTemplate.create Spring ShermanWheelL3Dummy
ObjectTemplate.geometry Sherman_whe3L_M1
ObjectTemplate.Grip c_PGFEngineDummyGrip
ObjectTemplate.setStrength 0
ObjectTemplate.setDamping 0

GeometryTemplate.create StandardMesh Sherman_whe3L_M1
""", "Sherman", "Objects/Vehicles/Land/Sherman/Physics.con",
            geometry="Sherman_whe3L_M1")
        nodes = {node["name"]: node for node in document["nodes"]}

        real = nodes["ShermanWheelL3"]["extras"]["physics"]
        dummy = nodes["ShermanWheelL3Dummy"]["extras"]["physics"]

        self.assertEqual(18.0, real["strength"])
        self.assertEqual(0.0, dummy["strength"])
        self.assertEqual(0x04, real["gripFlags"])
        self.assertEqual(0x24, dummy["gripFlags"])
        self.assertEqual(4.0, nodes["ShermanEngine"]["extras"]["physics"]["torque"])

    def test_a_drivetrain_of_only_hidden_wheels_is_kept_undrawn(self) -> None:
        """A drivetrain whose wheels are all `createInvisible 1` is built.

        This test said the opposite until 2026-10-07: a boat's land drivetrain
        is hidden wheels under an Engine that declares no physics of its own,
        and it was dropped. The engine still builds those wheels. `createInvisible`
        stops an object being drawn, and its PhysicsSpring and ResponsePhysics
        stand on the ground as any other's. So the Engine comes out with its
        wheel, which carries its physics and nothing drawn. The Elco80's own
        `PT_FrontWheel`/`PT_BackWheel` are this case. Its ship drive reads no
        Spring, and it floats and beaches as before.
        """
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Sea/Test/Objects.con", """
ObjectTemplate.create Engine LandEngine
ObjectTemplate.addTemplate HiddenWheel

ObjectTemplate.create Spring HiddenWheel
ObjectTemplate.geometry Willy_WheelR_M1
ObjectTemplate.createInvisible 1
ObjectTemplate.Grip c_PGFEngineGrip
ObjectTemplate.setStrength 25

GeometryTemplate.create StandardMesh Willy_WheelR_M1
""")
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        report = Report(root="LandEngine", configuration="complex", lod=0)
        builder = gltf.GlbBuilder()

        index = assembler.build_node(builder, "LandEngine", report)
        self.assertIsNotNone(index)
        wheels = [builder.node(i) for i in builder.node(index).children]
        self.assertEqual(["HiddenWheel"], [w.name for w in wheels])
        self.assertIsNone(wheels[0].mesh)
        self.assertEqual(0x04, wheels[0].extras["physics"]["gripFlags"])
        self.assertEqual(0, report.parts)


class SupplyDepotBakeTests(unittest.TestCase):
    """A SupplyDepot is meshless like an EntryPoint -- its placement is the
    datum a soldier or vehicle has to stand inside `radius` of."""

    # Objects/Buildings/Common/Ammobox/Objects.con, trimmed: a Bundle whose
    # own two `addTemplate`s are the soldier- and vehicle-facing depots this
    # one object provides, at their real (if inert) placed offsets.
    AMMOBOX_CON = """
ObjectTemplate.create Bundle Ammobox
ObjectTemplate.geometry Ammobox_m1
ObjectTemplate.addTemplate AmmoboxSupplyDepot
ObjectTemplate.setPosition 0/0/0.5
ObjectTemplate.addTemplate AmmoboxVehicleSupplyDepot
ObjectTemplate.setPosition 0/0/-1.2

ObjectTemplate.create SupplyDepot AmmoboxSupplyDepot
ObjectTemplate.radius 3
ObjectTemplate.team 0
ObjectTemplate.setHealth 0 0 0
ObjectTemplate.addAmmoType 1 -1 15 0
ObjectTemplate.workOnVehicles 0
ObjectTemplate.workOnSoldiers 1
ObjectTemplate.loadSoundScript ../../../Common/Sounds/SupplyDepot.ssc

ObjectTemplate.create SupplyDepot AmmoboxVehicleSupplyDepot
ObjectTemplate.radius 15
ObjectTemplate.team 0
ObjectTemplate.addVehicleType sherman -1 4 0
ObjectTemplate.workOnVehicles 1
ObjectTemplate.workOnSoldiers 0

GeometryTemplate.create StandardMesh Ammobox_m1
"""

    def _assemble(self, con_text: str, root: str, path: str, *, geometry: str):
        library = ObjectLibrary()
        library.add_con(path, con_text)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        mesh_index = builder.add_mesh(geometry, [gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])])
        assembler._geom_mesh[geometry.lower()] = (mesh_index, 1)
        assembler._geom_collisions[geometry.lower()] = []
        report = Report(root=root, configuration="complex", lod=0)
        node = assembler.build_node(builder, root, report)
        assert node is not None
        return glb_document(builder.build([node], extras=report.as_dict())), report

    def ammobox(self):
        document, report = self._assemble(
            self.AMMOBOX_CON, "Ammobox",
            "Objects/Buildings/Common/Ammobox/Objects.con", geometry="Ammobox_m1")
        return {node["name"]: node for node in document["nodes"]}, report

    def test_meshless_depots_survive_at_their_placed_offset(self) -> None:
        nodes, _ = self.ammobox()

        self.assertIn("AmmoboxSupplyDepot", nodes)
        self.assertIn("AmmoboxVehicleSupplyDepot", nodes)
        # Refractor 0/0/0.5 and 0/0/-1.2 -> glTF Z negated, same convention
        # `PhysicsExportTests` already relies on for Fletcher's bow/stern.
        self.assertEqual([0.0, 0.0, -0.5],
                         nodes["AmmoboxSupplyDepot"]["translation"])
        self.assertEqual([0.0, 0.0, 1.2],
                         nodes["AmmoboxVehicleSupplyDepot"]["translation"])

    def test_supply_extras_carry_the_raw_words(self) -> None:
        nodes, report = self.ammobox()

        soldier_depot = nodes["AmmoboxSupplyDepot"]["extras"]["supply"]
        self.assertEqual(3.0, soldier_depot["radius"])
        self.assertEqual(0, soldier_depot["team"])
        self.assertEqual([0.0, 0.0, 0.0], soldier_depot["health"])
        self.assertEqual([[1.0, -1.0, 15.0, 0.0]], soldier_depot["ammoTypes"])
        self.assertIs(True, soldier_depot["workOnSoldiers"])
        # `workOnVehicles 0` is kept, not pruned -- `False` is declared data,
        # same as `physics()`'s own `prune` keeping a Spring's `setStrength 0`.
        self.assertIs(False, soldier_depot["workOnVehicles"])
        self.assertEqual("../../../Common/Sounds/SupplyDepot.ssc",
                         soldier_depot["soundScript"])

        vehicle_depot = nodes["AmmoboxVehicleSupplyDepot"]["extras"]["supply"]
        self.assertEqual([["sherman", -1.0, 4.0, 0.0]],
                         vehicle_depot["vehicleTypes"])
        self.assertIs(True, vehicle_depot["workOnVehicles"])
        self.assertNotIn("ammoTypes", vehicle_depot)

        self.assertEqual(2, len(report.supply_depots))
        self.assertEqual(report.supply_depots, report.as_dict()["supplyDepots"])

    def test_a_supply_depot_alone_does_not_need_a_mesh_to_survive(self) -> None:
        # The depot itself carries no geometry anywhere in vanilla (a
        # mediclocker's `mediclockerRepairpoint` is a bare SupplyDepot, not a
        # Bundle); this proves the meshless-and-no-children path
        # (`is_supply_depot`) keeps it without leaning on a sibling mesh.
        library = ObjectLibrary()
        library.add_con("Objects/Buildings/Common/mediclocker/Objects.con", """
ObjectTemplate.create SupplyDepot mediclockerRepairpoint
ObjectTemplate.radius 2
ObjectTemplate.team 0
ObjectTemplate.workOnVehicles 0
ObjectTemplate.workOnSoldiers 1
ObjectTemplate.setHealth -1 4.0 0
""")
        pool = ArchivePool()
        builder = gltf.GlbBuilder()
        assembler = Assembler(pool, pool, pool, library)
        report = Report(root="mediclockerRepairpoint", configuration="complex", lod=0)

        node = assembler.build_node(builder, "mediclockerRepairpoint", report)

        self.assertIsNotNone(node)
        document = glb_document(builder.build([node], extras=report.as_dict()))
        supply = document["nodes"][0]["extras"]["supply"]
        self.assertEqual(2.0, supply["radius"])
        self.assertEqual([-1.0, 4.0, 0.0], supply["health"])
        self.assertIs(True, supply["workOnSoldiers"])


class VehicleHudBakeTests(unittest.TestCase):
    """`extras.hud`, on every `PlayerControlObject` node in the tree.

    Objects/Vehicles/Land/Sherman/Objects.con, trimmed: the tank body is one
    PlayerControlObject with its own HUD block, and its hull machine gun
    (`shermanBrowning_PCO1`) is a second, nested one with a different
    ammo bar (`ABAmmoBarHeatBar` against the turret's `ABAmmoBarReloadBar`)
    and no secondary weapon of its own.
    """

    SHERMAN_CON = """
ObjectTemplate.create PlayerControlObject Sherman
ObjectTemplate.hitpoints 100
ObjectTemplate.maxhitpoints 100
ObjectTemplate.addTemplate ShermanTower
ObjectTemplate.setVehicleIcon "Vehicle/Icon_sherman.tga"
ObjectTemplate.setPrimaryAmmoIcon "Ammo/Icon_cannon.tga"
ObjectTemplate.setPrimaryAmmoBar ABAmmoBarReloadBar
ObjectTemplate.setSecondaryAmmoIcon "Ammo/Icon_bullet.tga"
ObjectTemplate.setSecondaryAmmoBar ABAmmoBarHeatBar
ObjectTemplate.setCrossHairType CHTCrossHair

ObjectTemplate.create RotationalBundle ShermanTower
ObjectTemplate.addTemplate shermanBrowning_PCO1

ObjectTemplate.create PlayerControlObject shermanBrowning_PCO1
ObjectTemplate.hitpoints 100
ObjectTemplate.maxhitpoints 100
ObjectTemplate.addTemplate shermanEntry
ObjectTemplate.setVehicleIcon "Vehicle/Icon_sherman.tga"
ObjectTemplate.setPrimaryAmmoIcon "Ammo/Icon_bullet.tga"
ObjectTemplate.setPrimaryAmmoBar ABAmmoBarHeatBar
ObjectTemplate.setCrossHairType CHTIcon

ObjectTemplate.create EntryPoint shermanEntry
ObjectTemplate.setEntryRadius 1.5
"""

    def sherman(self):
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Sherman/Objects.con",
                        self.SHERMAN_CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        report = Report(root="Sherman", configuration="complex", lod=0)
        node = assembler.build_node(builder, "Sherman", report)
        assert node is not None
        document = glb_document(builder.build([node], extras=report.as_dict()))
        return {n["name"]: n for n in document["nodes"]}, report

    def test_every_playercontrolobject_gets_its_own_hud_block(self) -> None:
        nodes, report = self.sherman()

        turret_hud = nodes["Sherman"]["extras"]["hud"]
        self.assertEqual(100.0, turret_hud["hitpoints"])
        self.assertEqual(100.0, turret_hud["maxHitpoints"])
        self.assertEqual("Vehicle/Icon_sherman.tga", turret_hud["vehicleIcon"])
        self.assertEqual("Ammo/Icon_cannon.tga", turret_hud["primaryAmmoIcon"])
        self.assertEqual("ABAmmoBarReloadBar", turret_hud["primaryAmmoBar"])
        self.assertEqual("Ammo/Icon_bullet.tga", turret_hud["secondaryAmmoIcon"])
        self.assertEqual("ABAmmoBarHeatBar", turret_hud["secondaryAmmoBar"])

        gunner_hud = nodes["shermanBrowning_PCO1"]["extras"]["hud"]
        self.assertEqual("Ammo/Icon_bullet.tga", gunner_hud["primaryAmmoIcon"])
        self.assertEqual("ABAmmoBarHeatBar", gunner_hud["primaryAmmoBar"])
        self.assertNotIn("secondaryAmmoBar", gunner_hud)

        self.assertEqual(2, len(report.vehicle_hud))
        self.assertEqual(report.vehicle_hud, report.as_dict()["vehicleHud"])

    def test_each_pco_carries_its_own_crosshair_type(self) -> None:
        """`setCrossHairType` is a PlayerControlObject word: the two PCOs of
        one tank can and do answer differently, which is why it belongs in the
        per-PCO block and not on the vehicle root. Without it the viewer had
        nothing to read and drew no crosshair in any seat."""
        nodes, _ = self.sherman()
        self.assertEqual("CHTCrossHair", nodes["Sherman"]["extras"]["hud"]["crossHairType"])
        self.assertEqual("CHTIcon",
                         nodes["shermanBrowning_PCO1"]["extras"]["hud"]["crossHairType"])

    def test_a_pco_that_declares_no_crosshair_type_carries_none(self) -> None:
        """An absent word stays absent rather than becoming a default: the
        viewer draws nothing for a seat it cannot ask, which is what a
        passenger's `CHTNone` would have got anyway."""
        library = ObjectLibrary()
        library.add_con(
            "Objects/Vehicles/Land/Sherman/Objects.con",
            self.SHERMAN_CON.replace("ObjectTemplate.setCrossHairType CHTCrossHair\n", ""))
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        report = Report(root="Sherman", configuration="complex", lod=0)
        node = assembler.build_node(builder, "Sherman", report)
        document = glb_document(builder.build([node], extras=report.as_dict()))
        nodes = {n["name"]: n for n in document["nodes"]}
        self.assertNotIn("crossHairType", nodes["Sherman"]["extras"]["hud"])
        self.assertEqual("CHTIcon",
                         nodes["shermanBrowning_PCO1"]["extras"]["hud"]["crossHairType"])

    def test_a_rotationalbundle_carries_no_hud_block(self) -> None:
        nodes, _ = self.sherman()

        self.assertNotIn("hud", nodes["ShermanTower"]["extras"])


class AlphaBleedTests(unittest.TestCase):
    """Foliage RGB must survive filtering into its transparent texels."""

    def test_opaque_colour_dilates_into_transparent_texels(self) -> None:
        from bf42.assemble import Assembler

        # 3x1: one opaque green texel beside two transparent black ones.
        rgba = bytes([0, 200, 0, 255]) + bytes([0, 0, 0, 0]) * 2
        out = Assembler._bleed_alpha(3, 1, rgba, passes=2)

        self.assertEqual((0, 200, 0, 255), tuple(out[0:4]))
        # Neighbour takes the opaque colour; alpha is never touched.
        self.assertEqual((0, 200, 0, 0), tuple(out[4:8]))
        self.assertEqual(0, out[11])
        self.assertNotEqual((0, 0, 0), tuple(out[8:11]))

    def test_fully_opaque_image_is_returned_unchanged(self) -> None:
        from bf42.assemble import Assembler

        rgba = bytes([10, 20, 30, 255]) * 4
        self.assertIs(rgba, Assembler._bleed_alpha(2, 2, rgba))

    def test_fully_transparent_image_does_not_hang(self) -> None:
        from bf42.assemble import Assembler

        rgba = bytes([0, 0, 0, 0]) * 4
        self.assertEqual(bytes(rgba), Assembler._bleed_alpha(2, 2, rgba))

    def test_specular_alpha_skin_is_never_overwritten(self) -> None:
        """Opaque `_I` skins keep reflectivity in alpha (68-254 measured).

        Those texels are content, not cutout background: bleeding across them
        erased whole aircraft liveries (Wake's parked planes rendered as flat
        bled colour). Only near-zero alpha may be treated as cut away.
        """
        from bf42.assemble import Assembler

        # One fully opaque texel beside painted texels at semi alpha.
        rgba = bytes([255, 0, 0, 255]) + bytes([0, 0, 255, 119]) * 3
        out = Assembler._bleed_alpha(4, 1, rgba)

        self.assertEqual(bytes(rgba), bytes(out))


class EngineAlphaFloorTests(unittest.TestCase):
    """The engine alpha-tests every StandardMesh draw at alpha > 0.

    FH's `1p_n1k1_m1.rs` declares its reflector sight with no `transparent`
    and no `alphaTestRef`, on a DXT5 whose cut-away background carries red
    block colours. The render-state reset leaves ALPHAFUNC GREATER, ALPHAREF 0
    on, so retail drops those texels and shows only the reticle; the export
    kept them as an opaque red square.
    """

    @staticmethod
    def tga(*texels: tuple[int, int, int, int]) -> bytes:
        header = struct.pack("<BBBHHBHHHHBB", 0, 0, 2, 0, 0, 0, 0, 0, len(texels), 1, 32, 8 | 0x20)
        return header + b"".join(bytes((b, g, r, a)) for r, g, b, a in texels)

    class Textures:
        def __init__(self, files: dict[str, bytes]) -> None:
            self.files = files

        def resolve_ext(self, stem: str, exts: tuple[str, ...]) -> str | None:
            for ext in exts:
                if stem + ext in self.files:
                    return stem + ext
            return None

        def read(self, name: str) -> bytes:
            return self.files[name]

        def source_of(self, name: str) -> str:
            return "texture.rfa"

    def material(self, body: str, texels: list[tuple[int, int, int, int]]) -> dict:
        files = {"texture/sight.tga": self.tga(*texels)}
        assembler = Assembler(ArchivePool(), self.Textures(files), ArchivePool(), ObjectLibrary())
        shader = rs.parse(f'subshader "M" "StandardMesh/Default"\n{{\n{body}\ntexture "texture/sight";\n}}').popitem()[1]
        builder = gltf.GlbBuilder()
        report = Report(root="Test", configuration="complex", lod=0)
        index = assembler._material_index(builder, shader, "M", report)
        return builder._materials[index]

    RED_BACKGROUND = [(255, 0, 0, 0), (255, 255, 255, 255)]

    def test_opaque_material_with_alpha_zero_texels_is_cut_out(self) -> None:
        mat = self.material("lighting true;", self.RED_BACKGROUND)
        self.assertEqual("MASK", mat["alphaMode"])
        self.assertGreater(mat["alphaCutoff"], 0.0)
        self.assertLess(mat["alphaCutoff"], 1.0 / 255.0)

    def test_alpha_one_clears_the_floor(self) -> None:
        mat = self.material("lighting true;", [(255, 0, 0, 1), (255, 255, 255, 255)])
        self.assertNotIn("alphaMode", mat)

    def test_fully_opaque_texture_is_left_alone(self) -> None:
        mat = self.material("lighting true;", [(1, 2, 3, 255), (4, 5, 6, 255)])
        self.assertNotIn("alphaMode", mat)

    def test_declared_alpha_test_ref_still_wins(self) -> None:
        mat = self.material("alphaTestRef 0.7;", self.RED_BACKGROUND)
        self.assertEqual("MASK", mat["alphaMode"])
        self.assertAlmostEqual(0.7, mat["alphaCutoff"])

    def test_transparent_material_stays_blended(self) -> None:
        mat = self.material("transparent true;", self.RED_BACKGROUND)
        self.assertEqual("BLEND", mat["alphaMode"])
        self.assertNotIn("alphaCutoff", mat)


def pack_skn(vertices: list[tuple], bones: list[str]) -> bytes:
    out = bytearray()
    out += struct.pack("<II", 1, len(vertices))
    for rest, influences in vertices:
        out += struct.pack("<3f", *rest)
        out.append(len(influences))
        for bone, weight, offset in influences:
            out += struct.pack("<H", bone)
            out += struct.pack("<f", weight)
            out += struct.pack("<3f", *offset)
    out += struct.pack("<H", len(bones))
    for name in bones:
        raw = name.encode("latin-1") + b"\0"
        out += struct.pack("<H", len(raw))
        out += raw
    return bytes(out)


def apply_bind(rotation, translation, offset):
    return tuple(
        sum(rotation[i][j] * offset[j] for j in range(3)) + translation[i]
        for i in range(3)
    )


class SoldierPartAlignmentTests(unittest.TestCase):
    """Hands AND the head are plugged into the 3P body's bind pose.

    Every `ComplexHead` skin assumes `Bip01 Spine3` in the exporter's default
    standing pose, while the body skin binds the same bone a few cm forward
    and lower (measured on GermanSoldier: head assumes (0, -0.013, 1.504),
    body binds (0.003, 0.018, 1.451)). Emitting the head unaligned leaves it
    floating high and behind the neck stump — the alignment must map the
    head's Spine3-weighted collar verts exactly onto the body's bind.
    """

    IDENTITY = ((1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0))
    # 15 deg about X: the head skin's chest is straighter than the body's.
    _c, _s = 0.9659258263, 0.2588190451
    TILT = ((1.0, 0.0, 0.0), (0.0, _c, -_s), (0.0, _s, _c))
    HEAD_SPINE3 = (0.0, -0.0132, 1.5038)   # head skin's assumed bind
    BODY_SPINE3 = (0.0033, 0.0177, 1.4507)  # where the body actually binds it
    OFFSETS = [(0.0, 0.0, 0.0), (0.05, 0.0, 0.0), (0.0, 0.04, 0.0), (0.0, 0.0, 0.03)]

    def _skin(self, rotation, translation, bone, path):
        verts = [
            (apply_bind(rotation, translation, offset), [(0, 1.0, offset)])
            for offset in self.OFFSETS
        ]
        return skin.parse(pack_skn(verts, [bone]), path)

    def _assembler(self) -> Assembler:
        library = ObjectLibrary()
        library.add_con("Objects/Soldiers/Test/Objects.con", """
ObjectTemplate.create BFSoldier TestSoldier
ObjectTemplate.addTemplate TestComplexHead1
ObjectTemplate.addTemplate Test3PBody
ObjectTemplate.addTemplate TestRightHand

ObjectTemplate.create AnimatedBundle TestComplexHead1
ObjectTemplate.geometry Soldier/TestFace

ObjectTemplate.create AnimatedBundle Test3PBody
ObjectTemplate.geometry Soldier/TestBody

ObjectTemplate.create AnimatedBundle TestRightHand
ObjectTemplate.geometry Soldier/TestRightHand
""")
        library.add_con("Objects/Soldiers/Test/Geometries.con", """
GeometryTemplate.create AnimatedMesh Soldier/TestFace
GeometryTemplate.setSkin animations/TestFace.skn

GeometryTemplate.create AnimatedMesh Soldier/TestBody
GeometryTemplate.setSkin animations/TestBody.skn

GeometryTemplate.create AnimatedMesh Soldier/TestRightHand
GeometryTemplate.setSkin animations/TestRightHand.skn
""")
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        # The .skn archives are not on disk in a unit test; seed the cache the
        # same way `_read_skin` would fill it.
        assembler._skin_cache = {
            "animations/testface.skn": self._skin(
                self.IDENTITY, self.HEAD_SPINE3, "Bip01 Spine3", "face.skn"),
            "animations/testbody.skn": self._skin(
                self.TILT, self.BODY_SPINE3, "Bip01 Spine3", "body.skn"),
            "animations/testrighthand.skn": self._skin(
                self.IDENTITY, (-0.3147, 0.2447, 1.2255), "Bip01 R Forearm",
                "hand.skn"),
        }
        return assembler

    def test_head_collar_lands_exactly_on_the_bodys_spine3_bind(self) -> None:
        assembler = self._assembler()
        library = assembler.library
        body = assembler._soldier_body_skin(library.object("TestSoldier"))
        self.assertIsNotNone(body)

        aligned = assembler._part_alignment(library.object("TestComplexHead1"), body)

        self.assertIsNotNone(aligned)
        r_rel, t_rel, bone = aligned
        self.assertEqual("Bip01 Spine3", bone)
        # A collar vertex authored in the head's bind must land where the
        # body's bind puts the same bone-local point.
        for offset in self.OFFSETS:
            source = apply_bind(self.IDENTITY, self.HEAD_SPINE3, offset)
            expected = apply_bind(self.TILT, self.BODY_SPINE3, offset)
            mapped = apply_bind(r_rel, t_rel, source)
            for got, want in zip(mapped, expected):
                self.assertAlmostEqual(want, got, places=5)

    def test_the_body_itself_is_never_re_aligned(self) -> None:
        assembler = self._assembler()
        library = assembler.library
        body = assembler._soldier_body_skin(library.object("TestSoldier"))

        self.assertIsNone(assembler._part_alignment(library.object("Test3PBody"), body))

    def test_hands_still_align_through_the_forearm(self) -> None:
        assembler = self._assembler()
        library = assembler.library
        body = assembler._soldier_body_skin(library.object("TestSoldier"))
        # The body must expose the forearm too for the hand to have a shared
        # bone; rebuild it as a two-bone skin.
        forearm_bind = (self.TILT, (-0.3435, 0.1004, 1.3097))
        verts = [
            (apply_bind(self.TILT, self.BODY_SPINE3, offset), [(0, 1.0, offset)])
            for offset in self.OFFSETS
        ] + [
            (apply_bind(*forearm_bind, offset), [(1, 1.0, offset)])
            for offset in self.OFFSETS
        ]
        two_bone = skin.parse(
            pack_skn(verts, ["Bip01 Spine3", "Bip01 R Forearm"]), "body2.skn")
        assembler._skin_cache["animations/testbody.skn"] = two_bone
        body = assembler._soldier_body_skin(library.object("TestSoldier"))

        aligned = assembler._part_alignment(library.object("TestRightHand"), body)

        self.assertIsNotNone(aligned)
        self.assertEqual("Bip01 R Forearm", aligned[2])


class FireArmsBakeTests(unittest.TestCase):
    """Meshless plane guns must survive as muzzle nodes with firing extras."""

    GUNS_CON = """
ObjectTemplate.create Bundle PlaneComplex
ObjectTemplate.addTemplate PlaneBody
ObjectTemplate.addTemplate PlaneGuns
ObjectTemplate.setPosition 0/0/1

ObjectTemplate.create SimpleObject PlaneBody
ObjectTemplate.geometry Plane_hull

ObjectTemplate.create FireArms PlaneGuns
ObjectTemplate.visibleBarrelTemplate e_TestMuzz
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.setTracerTemplate Tracer_Projectile CRD_NONE/3/0/0
ObjectTemplate.magSize 900
ObjectTemplate.velocity 400
ObjectTemplate.roundOfFire 12
ObjectTemplate.addFireArmsPosition 2.6/0.21/1.8 -1.6/0/0
ObjectTemplate.addFireArmsPosition -2.6/0.21/1.8 1.6/0/0

ObjectTemplate.create Projectile Tracer_Projectile
ObjectTemplate.timeToLive CRD_NONE/3/0/0
ObjectTemplate.tracerScaler 50.0

ObjectTemplate.create EffectBundle e_TestMuzz
ObjectTemplate.addTemplate em_TestMuzz

ObjectTemplate.create Emitter em_TestMuzz
ObjectTemplate.template fx_TestMuzz
ObjectTemplate.timeToLive CRD_NONE/0.1/0/0

ObjectTemplate.create Particle fx_TestMuzz
ObjectTemplate.geometry Muzz_m1
ObjectTemplate.timeToLive CRD_NONE/0.07/0/0
ObjectTemplate.sizeOverTime 0/0.12|100/9.4

GeometryTemplate.create StandardMesh Plane_hull
GeometryTemplate.create StandardMesh Muzz_m1
"""

    def _assemble(self, con_text: str | None = None):
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Air/Plane/Weapons.con",
                        con_text or self.GUNS_CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        triangle = gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])
        for geometry_name in ("Plane_hull", "Muzz_m1"):
            mesh_index = builder.add_mesh(geometry_name, [triangle])
            assembler._geom_mesh[geometry_name.lower()] = (mesh_index, 1)
            assembler._geom_collisions[geometry_name.lower()] = []
        report = Report(root="PlaneComplex", configuration="complex", lod=0)
        node = assembler.build_node(builder, "PlaneComplex", report)
        assert node is not None
        return glb_document(builder.build([node], extras=report.as_dict())), report

    def test_meshless_guns_survive_with_muzzles_and_stats(self) -> None:
        document, report = self._assemble()
        nodes = {node["name"]: node for node in document["nodes"]}

        guns = nodes["PlaneGuns"]
        fire = guns["extras"]["fireArms"]
        self.assertEqual(12.0, fire["roundOfFire"])
        self.assertEqual(900, fire["magSize"])
        self.assertEqual(400.0, fire["velocity"])
        self.assertEqual(2, fire["muzzles"])
        # This `Tracer_Projectile` declares no `gravityModifier`, so it carries
        # the engine's 1.0 (IMP-7); retail's own declares 0.0.
        self.assertEqual(
            {"template": "Tracer_Projectile", "interval": 3,
             "timeToLive": 3.0, "scaler": 50.0, "gravity": 1.0},
            fire["tracer"])
        # The gun bundle's own placement (0/0/1 -> glTF z=-1) survives.
        self.assertEqual([0.0, 0.0, -1.0], guns["translation"])

        muzzle_names = [name for name in nodes if "muzzle" in name]
        self.assertEqual(2, len(muzzle_names))
        first = nodes["PlaneGuns muzzle 1"]
        self.assertEqual({"index": 0}, first["extras"]["muzzle"])
        # Refractor 2.6/0.21/1.8 -> glTF Z negated.
        self.assertEqual([2.6, 0.21, -1.8], first["translation"])

        # The flash chain resolved down to the Particle mesh emitter node.
        flash = nodes["em_TestMuzz"]
        self.assertEqual("mesh", flash["extras"]["effect"]["kind"])
        self.assertAlmostEqual(0.07, flash["extras"]["effect"]["timeToLive"])
        self.assertEqual([[0.0, 0.12], [100.0, 9.4]],
                         flash["extras"]["effect"]["sizeOverTime"])
        self.assertIn("mesh", flash)
        self.assertEqual(1, len(report.fire_arms))

    def test_meshless_projectile_types_as_bullet_without_a_baked_body(self) -> None:
        # PlaneProjectile resolves but has no geometry — invisible in game
        # bar the tracer rounds, so nothing gets baked to fly.
        document, _ = self._assemble(self.GUNS_CON + """
ObjectTemplate.create Projectile PlaneProjectile
ObjectTemplate.timeToLive CRD_NONE/3/0/0
ObjectTemplate.gravityModifier 0
""")
        nodes = {node["name"]: node for node in document["nodes"]}

        fire = nodes["PlaneGuns"]["extras"]["fireArms"]
        self.assertEqual(
            {"template": "PlaneProjectile", "kind": "bullet", "trail": None,
             "timeToLive": 3.0, "gravity": 0.0},
            fire["projectile"])
        # Not `fireOnce`: no key, and a held trigger keeps its rate.
        self.assertNotIn("fireOnce", fire)
        self.assertNotIn("PlaneGuns projectile", nodes)

    def test_a_horn_with_no_projectile_keeps_its_fire_extras(self) -> None:
        # Vanilla's `WillyHorn`, bf1918's `bicycle_bell`: a FireArms with its
        # `projectileTemplate` commented out still fires (its sound script's
        # Fire slot, SND-13), so it keeps a muzzle and its firing extras with
        # no projectile. A HandFireArms with none (the MedPack) is the
        # soldier's pack, dispatched by name (SUP-27), and stays out.
        document, report = self._assemble("""
ObjectTemplate.create Bundle Bike
ObjectTemplate.addTemplate bicycle_bell
ObjectTemplate.addTemplate MedPack

ObjectTemplate.create FireArms bicycle_bell
ObjectTemplate.loadSoundScript Sounds/bicycle_bell.ssc
ObjectTemplate.magSize -1
ObjectTemplate.numOfMag 1
ObjectTemplate.fireonce 1
ObjectTemplate.roundOfFire 10

ObjectTemplate.create HandFireArms MedPack
ObjectTemplate.magType 1
ObjectTemplate.magSize 1800
ObjectTemplate.roundOfFire 10
""".replace("Bike", "PlaneComplex"))
        nodes = {node["name"]: node for node in document["nodes"]}
        fire = nodes["bicycle_bell"]["extras"]["fireArms"]
        self.assertNotIn("projectile", fire)
        self.assertEqual(10.0, fire["roundOfFire"])
        self.assertEqual("c_PIFire", fire["input"])
        # One ring a press (GUN-22): `gun-cycle.js` latches a seat gun on it.
        self.assertIs(True, fire["fireOnce"])
        self.assertIn("bicycle_bell muzzle 1", nodes)
        self.assertIn("[vehicle] bicycle_bell: 1 muzzle(s), 10 rps", report.fire_arms)
        self.assertNotIn("fireArms", nodes.get("MedPack", {}).get("extras", {}))

    def test_magazine_and_heat_words_ride_on_the_firearms_extras(self) -> None:
        # Vanilla's Coaxial_Browning shape: a magazine and a heat mechanic
        # declared independently of each other on the same FireArms (a
        # single-shot gun like Defgun's has the magazine words and no heat).
        document, _ = self._assemble("""
ObjectTemplate.create Bundle PlaneComplex
ObjectTemplate.addTemplate PlaneBody
ObjectTemplate.addTemplate PlaneGuns

ObjectTemplate.create SimpleObject PlaneBody
ObjectTemplate.geometry Plane_hull

ObjectTemplate.create FireArms PlaneGuns
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.magSize 400
ObjectTemplate.numOfMag 1
ObjectTemplate.magType 0
ObjectTemplate.reloadtime 0.1
ObjectTemplate.roundOfFire 12
ObjectTemplate.autoReload 1
ObjectTemplate.heatAddWhenFire 0.05
ObjectTemplate.coolDownPerSec 0.3
ObjectTemplate.timeDelayOnOverHeat 2
ObjectTemplate.ammoType 10

GeometryTemplate.create StandardMesh Plane_hull
""")
        fire = next(node for node in document["nodes"]
                    if node["name"] == "PlaneGuns")["extras"]["fireArms"]

        self.assertEqual(400, fire["magSize"])
        self.assertEqual(1, fire["numOfMag"])
        self.assertEqual(0, fire["magType"])
        self.assertEqual(0.1, fire["reloadTime"])
        self.assertTrue(fire["autoReload"])
        self.assertEqual(0.05, fire["heatAddWhenFire"])
        self.assertEqual(0.3, fire["coolDownPerSec"])
        self.assertEqual(2.0, fire["timeDelayOnOverheat"])
        # The airfield depot's gun row (SUP-2, `FireArmsTemplate+0x238`).
        self.assertEqual(10, fire["ammoType"])

    def test_a_gun_carries_the_shove_it_gives_its_hull(self) -> None:
        # `fireingForce` (sic, ledger FA-1): `FireArms::Fire` posts
        # `-forward(gun) * fireingForce` at the gun's own position onto the
        # ROOT's physics node, which is what makes a Sherman lurch when its
        # cannon fires across the hull. The engine gates on `> 0`, so a gun
        # that declares 0 and one that declares nothing both carry no key —
        # the page cannot tell them apart and neither can the game.
        document, _ = self._assemble("""
ObjectTemplate.create Bundle PlaneComplex
ObjectTemplate.addTemplate PlaneBody
ObjectTemplate.addTemplate PlaneGuns
ObjectTemplate.addTemplate PlaneCannon
ObjectTemplate.addTemplate PlaneMortar

ObjectTemplate.create SimpleObject PlaneBody
ObjectTemplate.geometry Plane_hull

ObjectTemplate.create FireArms PlaneGuns
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.roundOfFire 0.4
ObjectTemplate.fireingForce 110

ObjectTemplate.create FireArms PlaneCannon
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.roundOfFire 0.35

ObjectTemplate.create FireArms PlaneMortar
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.roundOfFire 0.35
ObjectTemplate.fireingForce 0

GeometryTemplate.create StandardMesh Plane_hull
""")
        nodes = {node["name"]: node for node in document["nodes"]}
        self.assertEqual(110.0, nodes["PlaneGuns"]["extras"]["fireArms"]["fireingForce"])
        self.assertNotIn("fireingForce", nodes["PlaneCannon"]["extras"]["fireArms"])
        self.assertNotIn("fireingForce", nodes["PlaneMortar"]["extras"]["fireArms"])

    def test_the_shove_answers_to_the_set_spelling_too(self) -> None:
        # `fireingForce` is a read-write console property (type 1 at
        # `0x087a34c4`, like `recoilSize`), so CON-15's strip branch resolves
        # `setFireingForce` onto it. No shipped mod writes that spelling; the
        # reader should still take it, as it does for every other property.
        document, _ = self._assemble("""
ObjectTemplate.create Bundle PlaneComplex
ObjectTemplate.addTemplate PlaneBody
ObjectTemplate.addTemplate PlaneGuns

ObjectTemplate.create SimpleObject PlaneBody
ObjectTemplate.geometry Plane_hull

ObjectTemplate.create FireArms PlaneGuns
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.roundOfFire 0.4
ObjectTemplate.setFireingForce 90

GeometryTemplate.create StandardMesh Plane_hull
""")
        nodes = {node["name"]: node for node in document["nodes"]}
        self.assertEqual(90.0, nodes["PlaneGuns"]["extras"]["fireArms"]["fireingForce"])

    def test_a_seat_gun_carries_its_deviation_floor_and_bloom(self) -> None:
        # Vanilla's Coaxial_browning: `setMinDev 0.75`, `setFireDev 1.9 0.26
        # 0.05`. The vehicle HUD feed hands the cross `minDev + fire` (XHIT-15);
        # a plain FireArms has no stance multiplier and no speed/turn/misc
        # channel, so a stray `setDevMod` stays behind. A gun with no words
        # (a tank's main gun) carries no block at all.
        document, _ = self._assemble("""
ObjectTemplate.create Bundle PlaneComplex
ObjectTemplate.addTemplate PlaneBody
ObjectTemplate.addTemplate PlaneGuns
ObjectTemplate.addTemplate PlaneCannon

ObjectTemplate.create SimpleObject PlaneBody
ObjectTemplate.geometry Plane_hull

ObjectTemplate.create FireArms PlaneGuns
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.roundOfFire 12
ObjectTemplate.setMinDev 0.75
ObjectTemplate.setFireDev 1.9 0.26 0.05
ObjectTemplate.setDevMod 1 0.5 0.25

ObjectTemplate.create FireArms PlaneCannon
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.roundOfFire 0.35

GeometryTemplate.create StandardMesh Plane_hull
""")
        nodes = {node["name"]: node for node in document["nodes"]}
        self.assertEqual({"min": 0.75, "fire": [1.9, 0.26, 0.05]},
                         nodes["PlaneGuns"]["extras"]["fireArms"]["deviation"])
        self.assertNotIn("deviation", nodes["PlaneCannon"]["extras"]["fireArms"])

        # A HandFireArms keeps its block in the document's `weapon` extras
        # (`weapon_stats`), not on its muzzle's FireArms extras.
        rifle, _ = self._assemble_root("PlaneRifle", """
ObjectTemplate.create HandFireArms PlaneRifle
ObjectTemplate.geometry Plane_hull
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.setMinDev 0.4
ObjectTemplate.setFireDev 1.5 0.2 0.04

GeometryTemplate.create StandardMesh Plane_hull
""")
        fire = next(node for node in rifle["nodes"]
                    if node["name"] == "PlaneRifle")["extras"]["fireArms"]
        self.assertNotIn("deviation", fire)

    def test_every_gun_says_whether_it_fires_from_the_camera(self) -> None:
        # XHIT-12: `fireInCameraDof 1` launches from the seat's camera. DC's
        # T-72 NSVT shape against its main gun, which declares nothing. Both
        # are written, false included, so the viewer's name table (the
        # fallback for a glb without the key) never answers for a new bake.
        document, _ = self._assemble("""
ObjectTemplate.create Bundle PlaneComplex
ObjectTemplate.addTemplate PlaneBody
ObjectTemplate.addTemplate PlaneGuns
ObjectTemplate.addTemplate PlaneCannon

ObjectTemplate.create SimpleObject PlaneBody
ObjectTemplate.geometry Plane_hull

ObjectTemplate.create FireArms PlaneGuns
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.fireInCameraDof 1

ObjectTemplate.create FireArms PlaneCannon
ObjectTemplate.projectileTemplate PlaneProjectile

GeometryTemplate.create StandardMesh Plane_hull
""")
        nodes = {node["name"]: node for node in document["nodes"]}
        self.assertIs(True, nodes["PlaneGuns"]["extras"]["fireArms"]["fireInCameraDof"])
        self.assertIs(False, nodes["PlaneCannon"]["extras"]["fireArms"]["fireInCameraDof"])

    def test_every_gun_says_whether_its_barrels_are_declared(self) -> None:
        # FA-5: a loaded dummy hangs at each `addFireArmsPosition`, or at the
        # FireArms' origin when there is none, never at the muzzle the
        # exporter falls back to at `projectilePosition`. The Elco80's
        # `FloatingMineLauncher` shape against a two-barrel torpedo rack.
        document, _ = self._assemble("""
ObjectTemplate.create Bundle PlaneComplex
ObjectTemplate.addTemplate PlaneBody
ObjectTemplate.addTemplate MineLauncher
ObjectTemplate.addTemplate TorpedoRack

ObjectTemplate.create SimpleObject PlaneBody
ObjectTemplate.geometry Plane_hull

ObjectTemplate.create FireArms MineLauncher
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.projectilePosition 0/0/2

ObjectTemplate.create FireArms TorpedoRack
ObjectTemplate.projectileTemplate PlaneProjectile
ObjectTemplate.projectilePosition 0/-1.5/3.55
ObjectTemplate.addFireArmsPosition -3/2.9/0.4 0/0/0
ObjectTemplate.addFireArmsPosition 3/2.9/0.4 0/0/0

GeometryTemplate.create StandardMesh Plane_hull
""")
        nodes = {node["name"]: node for node in document["nodes"]}
        self.assertIs(False, nodes["MineLauncher"]["extras"]["fireArms"]["barrelsDeclared"])
        self.assertIs(True, nodes["TorpedoRack"]["extras"]["fireArms"]["barrelsDeclared"])

    def _assemble_root(self, root: str, con_text: str):
        library = ObjectLibrary()
        library.add_con("Objects/Weapons/Handheld/Test/Objects.con", con_text)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        triangle = gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])
        mesh_index = builder.add_mesh("Plane_hull", [triangle])
        assembler._geom_mesh["plane_hull"] = (mesh_index, 1)
        assembler._geom_collisions["plane_hull"] = []
        report = Report(root=root, configuration="complex", lod=0)
        node = assembler.build_node(builder, root, report)
        assert node is not None
        return glb_document(builder.build([node], extras=report.as_dict())), report

    def test_unresolved_projectile_still_types_as_bullet(self) -> None:
        document, _ = self._assemble(self.GUNS_CON)
        fire = next(node for node in document["nodes"]
                    if node["name"] == "PlaneGuns")["extras"]["fireArms"]
        self.assertEqual(
            {"template": "PlaneProjectile", "kind": "bullet", "trail": None},
            fire["projectile"])


class ProjectileBakeTests(unittest.TestCase):
    """Shells and rockets carry a typed spec and a baked hidden body."""

    ROCKET_CON = """
ObjectTemplate.create FireArms RocketRamp
ObjectTemplate.projectileTemplate TestRocket
ObjectTemplate.visibleDummyProjectileTemplate TestRocketDummy
ObjectTemplate.velocity 45
ObjectTemplate.roundOfFire 1
ObjectTemplate.addFireArmsPosition -1.15/-0.188/0 0/0/0

ObjectTemplate.create SimpleObject TestRocketDummy
ObjectTemplate.geometry Rocket_m1

ObjectTemplate.create Projectile TestRocket
ObjectTemplate.geometry Rocket_m1
ObjectTemplate.timeToLive CRD_NONE/20/0/0
ObjectTemplate.startEffectTemplate e_TestFume
ObjectTemplate.addTemplate TestRocket_Engine

ObjectTemplate.create Engine TestRocket_Engine
ObjectTemplate.setEngineType c_ETRocket

ObjectTemplate.create EffectBundle e_TestFume
ObjectTemplate.addTemplate Em_TestFume_Smoke
ObjectTemplate.addTemplate Em_TestFume_Fire

ObjectTemplate.create Emitter Em_TestFume_Smoke
ObjectTemplate.template Fx_TestFume_Smoke
ObjectTemplate.timeToLive CRD_NONE/7/0/0

ObjectTemplate.create SpriteParticle Fx_TestFume_Smoke
ObjectTemplate.timeToLive CRD_NORMAL/1.5/1.53/0
ObjectTemplate.size CRD_NONE/1.2/0/0
ObjectTemplate.sizeOverTime 0/0.4|16/0.5|100/0.75
ObjectTemplate.texture e_muzs1_I

ObjectTemplate.create Emitter Em_TestFume_Fire
ObjectTemplate.template Fx_TestFume_Fire

ObjectTemplate.create SpriteParticle Fx_TestFume_Fire
ObjectTemplate.timeToLive CRD_NONE/0.2/0.2/0
ObjectTemplate.size CRD_NONE/0.8/0/0
ObjectTemplate.texture e_fire4

GeometryTemplate.create StandardMesh Rocket_m1
"""

    def _assemble(self, root: str):
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Test/Weapons.con", self.ROCKET_CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        triangle = gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])
        mesh_index = builder.add_mesh("Rocket_m1", [triangle])
        assembler._geom_mesh["rocket_m1"] = (mesh_index, 1)
        assembler._geom_collisions["rocket_m1"] = []
        report = Report(root=root, configuration="complex", lod=0)
        node = assembler.build_node(builder, root, report)
        assert node is not None
        return glb_document(builder.build([node], extras=report.as_dict())), report

    def test_the_damage_block_says_what_expiry_does(self) -> None:
        # PROX-7: `hasOnTimeEffect` decides whether `timeToLive` running out
        # bursts the round or recycles it, so it rides with the contact words.
        self.ROCKET_CON = ProjectileBakeTests.ROCKET_CON.replace(
            "ObjectTemplate.timeToLive CRD_NONE/20/0/0\n",
            "ObjectTemplate.timeToLive CRD_NONE/20/0/0\n"
            "ObjectTemplate.damageType 1\n"
            "ObjectTemplate.hasOnTimeEffect 0\n")
        document, _ = self._assemble("RocketRamp")
        projectile = {node["name"]: node for node in document["nodes"]}[
            "RocketRamp"]["extras"]["fireArms"]["projectile"]
        self.assertIs(False, projectile["damage"]["hasOnTimeEffect"])

    def test_rocket_projectile_is_typed_and_baked_under_the_gun(self) -> None:
        document, report = self._assemble("RocketRamp")
        nodes = {node["name"]: node for node in document["nodes"]}

        fire = nodes["RocketRamp"]["extras"]["fireArms"]
        self.assertEqual("TestRocket", fire["projectile"]["template"])
        self.assertEqual("rocket", fire["projectile"]["kind"])
        self.assertEqual(20.0, fire["projectile"]["timeToLive"])
        # The longest-lived sprite is the trail the eye follows — the smoke,
        # not the 0.2 s fire tongue.
        self.assertEqual(
            {"texture": "e_muzs1_I", "timeToLive": 1.5, "size": 1.2,
             "sizeOverTime": [[0.0, 0.4], [16.0, 0.5], [100.0, 0.75]]},
            fire["projectile"]["trail"])

        body = nodes["RocketRamp projectile"]
        self.assertEqual(
            {"template": "TestRocketDummy", "geometry": "Rocket_m1"},
            body["extras"]["projectileMesh"])
        self.assertIn("mesh", body)
        # Baked under the FireArms node, next to the muzzles.
        self.assertIn(
            document["nodes"].index(body),
            nodes["RocketRamp"]["children"])

    def test_shell_without_rocket_engine_types_as_shell(self) -> None:
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Test/Weapons.con", """
ObjectTemplate.create FireArms ShellGun
ObjectTemplate.projectileTemplate TestShell
ObjectTemplate.velocity 100

ObjectTemplate.create Projectile TestShell
ObjectTemplate.geometry Rocket_m1
ObjectTemplate.timeToLive CRD_NONE/10/0/0

GeometryTemplate.create StandardMesh Rocket_m1
""")
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        triangle = gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])
        assembler._geom_mesh["rocket_m1"] = (builder.add_mesh("Rocket_m1", [triangle]), 1)
        assembler._geom_collisions["rocket_m1"] = []
        report = Report(root="ShellGun", configuration="complex", lod=0)
        node = assembler.build_node(builder, "ShellGun", report)
        document = glb_document(builder.build([node], extras=report.as_dict()))
        nodes = {n["name"]: n for n in document["nodes"]}

        fire = nodes["ShellGun"]["extras"]["fireArms"]
        self.assertEqual("shell", fire["projectile"]["kind"])
        self.assertIsNone(fire["projectile"]["trail"])
        self.assertIn("ShellGun projectile", nodes)


class HandFireArmsBakeTests(unittest.TestCase):
    """A hand weapon is the FireArms contract held in a hand: same muzzle
    node and firing extras, plus the handling block on the report."""

    HANDGUN_CON = """
ObjectTemplate.create HandFireArms TestSmg
ObjectTemplate.geometry Smg_m1
ObjectTemplate.projectileTemplate TestSmgProjectile
ObjectTemplate.projectilePosition 0/0/0
ObjectTemplate.magSize 30
ObjectTemplate.numOfMag 5
ObjectTemplate.roundOfFire 10
ObjectTemplate.velocity 1000
ObjectTemplate.fireInCameraDof 1
ObjectTemplate.setCrossHairType CHTCrossHair
ObjectTemplate.setMinDev 0.4
ObjectTemplate.setFireDev 2 0.35 0.06
ObjectTemplate.setDevMod 1.2 1.05 0.9
ObjectTemplate.setSpeedDev 0.8 0.2 0.2 0.1

ObjectTemplate.create Projectile TestSmgProjectile
ObjectTemplate.geometry Bullet_m1
ObjectTemplate.timeToLive CRD_NONE/1/0/0
ObjectTemplate.gravityModifier 0
ObjectTemplate.invisible 1

GeometryTemplate.create StandardMesh Smg_m1
GeometryTemplate.create StandardMesh Bullet_m1
"""

    def _export(self):
        library = ObjectLibrary()
        library.add_con("Objects/HandWeapons/TestSmg/Objects.con",
                        self.HANDGUN_CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        triangle = gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])
        # export() drives its own builder, and the mesh cache holds
        # builder-specific indices — so seed lazily through a patched
        # _mesh_index rather than pre-populating against the wrong builder.
        def fake_mesh_index(builder, geometry, report):
            key = geometry.lower()
            if key not in assembler._geom_mesh:
                index = builder.add_mesh(geometry, [triangle])
                assembler._geom_mesh[key] = (index, 1)
                assembler._geom_collisions[key] = []
            return assembler._geom_mesh[key]

        assembler._mesh_index = fake_mesh_index
        data, report = assembler.export("TestSmg")
        return glb_document(data), report

    def test_hand_weapon_bakes_fire_extras_and_reports_handling(self) -> None:
        document, report = self._export()
        nodes = {node["name"]: node for node in document["nodes"]}

        fire = nodes["TestSmg"]["extras"]["fireArms"]
        self.assertEqual(10.0, fire["roundOfFire"])
        self.assertEqual(1000.0, fire["velocity"])
        self.assertEqual(1, fire["muzzles"])
        self.assertIn("TestSmg muzzle 1", nodes)

        # `invisible 1` on the bullet: geometry alone must not promote it to
        # a drawn shell, and no body is baked to fly.
        self.assertEqual("bullet", fire["projectile"]["kind"])
        self.assertEqual(0.0, fire["projectile"]["gravity"])
        self.assertNotIn("TestSmg projectile", nodes)

        weapon = report.weapon
        self.assertTrue(weapon["fireInCameraDof"])
        self.assertEqual("CHTCrossHair", weapon["crossHair"])
        self.assertEqual(0.4, weapon["deviation"]["min"])
        self.assertEqual([2.0, 0.35, 0.06], weapon["deviation"]["fire"])
        self.assertEqual([1.2, 1.05, 0.9], weapon["deviation"]["mod"])
        self.assertEqual([0.8, 0.2, 0.2, 0.1], weapon["deviation"]["speed"])
        self.assertEqual({"size": 30, "magazines": 5},
                         {k: weapon["magazine"][k] for k in ("size", "magazines")})
        # The handling block rides the glb too, on the document extras.
        self.assertEqual(weapon, document["extras"]["weapon"])


class RoundDepotBakeTests(unittest.TestCase):
    """FHX-21: a round's SupplyDepot children ride its projectile spec, so a
    viewer can stand the depot where the round lies (FHSW's
    `TankFireExtinguisher15_Alt`, from `Common_Extinguisher/Weapons.con`)."""

    CON = """
ObjectTemplate.create FireArms TestExtinguisher_Alt
ObjectTemplate.projectileTemplate TestExtinguisherProjectile
ObjectTemplate.projectilePosition 0/0/0
ObjectTemplate.magSize 1
ObjectTemplate.velocity 0
ObjectTemplate.setInputFire c_PIAltFire

ObjectTemplate.create Projectile TestExtinguisherProjectile
ObjectTemplate.geometry Satchel
ObjectTemplate.timeToLive CRD_NONE/7.5/0/0
ObjectTemplate.gravityModifier 0.5
ObjectTemplate.invisible 1
ObjectTemplate.dieAfterColl 0
ObjectTemplate.addTemplate TestRepairpoint

ObjectTemplate.create SupplyDepot TestRepairpoint
ObjectTemplate.radius 3
ObjectTemplate.team 0
ObjectTemplate.addVehicleType Centurion -1 1 0
ObjectTemplate.workOnVehicles 1
ObjectTemplate.workOnSoldiers 0

GeometryTemplate.create StandardMesh Satchel
"""

    def test_round_carries_its_depot(self) -> None:
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Common_Extinguisher/Weapons.con", self.CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        data, _report = assembler.export("TestExtinguisher_Alt")
        nodes = {node["name"]: node for node in glb_document(data)["nodes"]}
        projectile = nodes["TestExtinguisher_Alt"]["extras"]["fireArms"]["projectile"]
        self.assertEqual("bullet", projectile["kind"])
        self.assertEqual(7.5, projectile["timeToLive"])
        [depot] = projectile["depots"]
        self.assertEqual("TestRepairpoint", depot["template"])
        self.assertEqual(3.0, depot["radius"])
        self.assertEqual(0, depot["team"])
        self.assertTrue(depot["workOnVehicles"])
        self.assertFalse(depot["workOnSoldiers"])
        self.assertEqual([["Centurion", -1.0, 1.0, 0.0]], depot["vehicleTypes"])

    def test_round_without_a_depot_has_no_key(self) -> None:
        library = ObjectLibrary()
        library.add_con("Objects/Test/Weapons.con",
                        self.CON.replace("ObjectTemplate.addTemplate TestRepairpoint\n", ""))
        pool = ArchivePool()
        data, _report = Assembler(pool, pool, pool, library).export("TestExtinguisher_Alt")
        nodes = {node["name"]: node for node in glb_document(data)["nodes"]}
        self.assertNotIn("depots", nodes["TestExtinguisher_Alt"]["extras"]["fireArms"]["projectile"])


class RoundSpawnerBakeTests(unittest.TestCase):
    """A round's ObjectSpawner children ride its projectile spec, so a viewer
    can stand what the round places (FHSW's `Flak18/36mobile`, whose deploy
    seat throws `Flak18/36mobile_TransformSpawnerProjectile`, from
    `Vehicles/Land/!_PACK_RUS/Compressed.con`)."""

    CON = """
ObjectTemplate.create FireArms TestMobile_TransformSpawnerGunBarrel
ObjectTemplate.projectileTemplate TestMobile_TransformSpawnerProjectile
ObjectTemplate.projectilePosition 0/0/0
ObjectTemplate.magSize 1
ObjectTemplate.velocity 0
ObjectTemplate.setInputFire c_PIAltFire

ObjectTemplate.create Projectile TestMobile_TransformSpawnerProjectile
ObjectTemplate.geometry Box
ObjectTemplate.addTemplate TestMobile_TransformObjSpawner
ObjectTemplate.setPosition -0.305/-0.2/-0.746
ObjectTemplate.setRotation 90/0/0
ObjectTemplate.timeToLive CRD_NONE/5/0/0
ObjectTemplate.gravityModifier 3.0
ObjectTemplate.setHasMobilePhysics 1
ObjectTemplate.setHasPointPhysics 0
ObjectTemplate.invisible 1
ObjectTemplate.dieAfterColl 0

ObjectTemplate.create ObjectSpawner TestMobile_TransformObjSpawner
ObjectTemplate.setObjectTemplate 1 TestMobilestatic
ObjectTemplate.setObjectTemplate 2 TestMobilestatic
ObjectTemplate.holdObject 0
ObjectTemplate.SpawnDelayAtStart 1
ObjectTemplate.minSpawnDelay 4
ObjectTemplate.maxSpawnDelay 4
ObjectTemplate.TimeToLive 600
ObjectTemplate.Distance 500
ObjectTemplate.spawnOffset 0/1/2
ObjectTemplate.team 1
ObjectTemplate.MaxNrOfObjectSpawned 1
ObjectTemplate.NrOfObjectToSpawn 1
ObjectTemplate.damageWhenLost 0

ObjectTemplate.create PlayerControlObject TestMobilestatic
ObjectTemplate.setVehicleCategory VCLand
ObjectTemplate.geometry Box

GeometryTemplate.create StandardMesh Box
"""

    def export(self, con: str) -> dict:
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Test/Objects.con", con)
        pool = ArchivePool()
        data, _report = Assembler(pool, pool, pool, library).export(
            "TestMobile_TransformSpawnerGunBarrel")
        nodes = {node["name"]: node for node in glb_document(data)["nodes"]}
        return nodes["TestMobile_TransformSpawnerGunBarrel"]["extras"]["fireArms"]["projectile"]

    def test_round_carries_its_spawner_in_glb_axes(self) -> None:
        projectile = self.export(self.CON)
        [spawner] = projectile["spawners"]
        self.assertEqual("TestMobile_TransformObjSpawner", spawner["template"])
        # Z negated, as the writer negates every node translation.
        self.assertEqual([-0.305, -0.2, 0.746], spawner["translation"])
        self.assertEqual([0.0, 1.0, -2.0], spawner["spawnOffset"])
        self.assertEqual([round(q, 6) for q in gltf.quat_from_ypr(90, 0, 0)],
                         spawner["rotation"])
        self.assertEqual({"1": "TestMobilestatic", "2": "TestMobilestatic"},
                         spawner["templates"])
        self.assertEqual(1, spawner["team"])
        self.assertEqual(4.0, spawner["minSpawnDelay"])
        self.assertEqual(4.0, spawner["maxSpawnDelay"])
        self.assertIs(True, spawner["spawnDelayAtStart"])
        self.assertEqual(1, spawner["nrOfObjectToSpawn"])
        self.assertEqual(1, spawner["maxNrOfObjectSpawned"])
        self.assertIs(False, spawner["holdObject"])
        self.assertEqual(600.0, spawner["timeToLive"])
        self.assertEqual(500.0, spawner["distance"])
        self.assertEqual(0.0, spawner["damageWhenLost"])
        self.assertEqual({"TestMobilestatic": {"kind": "PlayerControlObject",
                                               "vehicleCategory": "VCLand"}},
                         spawner["objects"])

    def test_an_unsaid_word_carries_the_engine_default(self) -> None:
        # `ObjectSpawnerTemplate::ObjectSpawnerTemplate` 0x08314a70.
        con = "\n".join(line for line in self.CON.splitlines()
                        if not line.startswith(("ObjectTemplate.minSpawnDelay",
                                                "ObjectTemplate.maxSpawnDelay",
                                                "ObjectTemplate.NrOfObjectToSpawn",
                                                "ObjectTemplate.team ",
                                                "ObjectTemplate.setRotation",
                                                "ObjectTemplate.SpawnDelayAtStart")))
        [spawner] = self.export(con)["spawners"]
        self.assertEqual(30.0, spawner["minSpawnDelay"])
        self.assertEqual(60.0, spawner["maxSpawnDelay"])
        self.assertEqual(-1, spawner["nrOfObjectToSpawn"])
        self.assertEqual(0, spawner["team"])
        self.assertIs(False, spawner["spawnDelayAtStart"])
        self.assertNotIn("rotation", spawner)

    def test_round_without_a_spawner_has_no_key(self) -> None:
        con = self.CON.replace("ObjectTemplate.addTemplate TestMobile_TransformObjSpawner\n", "")
        self.assertNotIn("spawners", self.export(con))

    # FHSW's towed Flak killer (`Vehicles/Land/!_PACK_RUS/Compressed.con`):
    # the spawner's object is created invisible, its geometry withheld
    # (PHY-24), and its children are an Engine and a SupplyDepot, so nothing
    # of it draws and no tree has a glb for it.
    LOGIC_CON = CON.replace("""ObjectTemplate.create PlayerControlObject TestMobilestatic
ObjectTemplate.setVehicleCategory VCLand
ObjectTemplate.geometry Box
""", """ObjectTemplate.create PlayerControlObject TestMobilestatic
ObjectTemplate.setVehicleCategory VCLand
ObjectTemplate.geometry Box
ObjectTemplate.invisible 1
ObjectTemplate.hasArmor 1
ObjectTemplate.hitpoints 800
ObjectTemplate.maxHitpoints 800
ObjectTemplate.material 807
ObjectTemplate.timeToLiveAfterDeath 0
ObjectTemplate.addTemplate TestEngine
ObjectTemplate.addTemplate TestKillerDepot
ObjectTemplate.setPosition 0/0.5/1
ObjectTemplate.addTemplate TestPost

ObjectTemplate.create Engine TestEngine

ObjectTemplate.create SupplyDepot TestKillerDepot
ObjectTemplate.setRadius 10
ObjectTemplate.setHealth -1/-1000/0
ObjectTemplate.addVehicleType TestTowedDummy -1 10000 0
ObjectTemplate.setWorkOnSoldiers 0
ObjectTemplate.setWorkOnVehicles 1

ObjectTemplate.create SpawnPoint TestPost
""")

    def test_an_object_that_draws_nothing_rides_as_its_logic(self) -> None:
        [spawner] = self.export(self.LOGIC_CON)["spawners"]
        entry = spawner["objects"]["TestMobilestatic"]
        self.assertIs(False, entry["drawn"])
        logic = entry["logic"]
        self.assertEqual(800.0, logic["armor"]["hitpoints"])
        self.assertEqual(807, logic["armor"]["splashMaterial"])
        self.assertIs(True, logic["armor"]["hasArmor"])
        [depot] = logic["depots"]
        self.assertEqual("TestKillerDepot", depot["template"])
        self.assertEqual(10.0, depot["radius"])
        self.assertEqual([["TestTowedDummy", -1.0, 10000.0, 0.0]], depot["vehicleTypes"])
        self.assertEqual([0.0, 0.5, -1.0], depot["translation"])
        self.assertEqual(1, logic["spawnPoints"])

    def test_a_drawn_object_carries_no_logic(self) -> None:
        [spawner] = self.export(self.CON)["spawners"]
        self.assertNotIn("drawn", spawner["objects"]["TestMobilestatic"])
        self.assertNotIn("logic", spawner["objects"]["TestMobilestatic"])


class TracerBakeTests(unittest.TestCase):
    """A bullet's tracer is the only part of it the game draws, so its mesh
    is baked like a projectile body rather than left to the viewer to invent."""

    GUN_CON = """
ObjectTemplate.create FireArms WingGuns
ObjectTemplate.projectileTemplate TestBullet
ObjectTemplate.setTracerTemplate Tracer_Projectile CRD_NONE/3/0/0
ObjectTemplate.velocity 400
ObjectTemplate.roundOfFire 12
ObjectTemplate.addFireArmsPosition 2.229/-0.245/2.6 -1.1/0/0
ObjectTemplate.addFireArmsPosition -2.229/-0.245/2.6 1.1/0/0

ObjectTemplate.create Projectile TestBullet
ObjectTemplate.timeToLive CRD_NONE/1.5/0/0

ObjectTemplate.create Projectile Tracer_Projectile
ObjectTemplate.geometry TLight_m1
ObjectTemplate.timeToLive CRD_NONE/3/0/0
ObjectTemplate.tracerScaler 50.0

GeometryTemplate.create StandardMesh TLight_m1
"""

    def _assemble(self, con: str, root: str):
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Air/Test/Weapons.con", con)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        triangle = gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])
        assembler._geom_mesh["tlight_m1"] = (
            builder.add_mesh("TLight_m1", [triangle]), 1)
        assembler._geom_collisions["tlight_m1"] = []
        report = Report(root=root, configuration="complex", lod=0)
        node = assembler.build_node(builder, root, report)
        assert node is not None
        return glb_document(builder.build([node], extras=report.as_dict()))

    def test_tracer_mesh_is_baked_under_the_gun(self) -> None:
        document = self._assemble(self.GUN_CON, "WingGuns")
        nodes = {node["name"]: node for node in document["nodes"]}

        tracer = nodes["WingGuns"]["extras"]["fireArms"]["tracer"]
        self.assertEqual("Tracer_Projectile", tracer["template"])
        self.assertEqual(3, tracer["interval"])
        self.assertEqual(3.0, tracer["timeToLive"])
        self.assertEqual(50.0, tracer["scaler"])
        # The geometry name rides along so a stale GLB is distinguishable from
        # a gun whose tracer genuinely has no mesh.
        self.assertEqual("TLight_m1", tracer["geometry"])

        streak = nodes["WingGuns tracer"]
        self.assertEqual(
            {"template": "Tracer_Projectile", "geometry": "TLight_m1"},
            streak["extras"]["tracerMesh"])
        self.assertIn("mesh", streak)
        self.assertIn(document["nodes"].index(streak),
                      nodes["WingGuns"]["children"])

    def test_tracer_carries_its_own_gravity(self) -> None:
        # Retail's `Tracer_Projectile` flies flat (`gravityModifier 0.0`);
        # Desert Combat's heavy tracers declare 1 and drop away from rounds
        # that do not. The tracer is its own round, so its own word rides.
        for declared, expected in (("0.0", 0.0), ("1", 1.0), (None, 1.0)):
            con = self.GUN_CON
            if declared is not None:
                con = con.replace(
                    "ObjectTemplate.tracerScaler 50.0\n",
                    "ObjectTemplate.tracerScaler 50.0\n"
                    f"ObjectTemplate.gravityModifier {declared}\n")
            with self.subTest(declared=declared):
                document = self._assemble(con, "WingGuns")
                tracer = {node["name"]: node for node in document["nodes"]}[
                    "WingGuns"]["extras"]["fireArms"]["tracer"]
                self.assertEqual(expected, tracer["gravity"])

    def test_tracer_without_geometry_bakes_no_node(self) -> None:
        con = self.GUN_CON.replace("ObjectTemplate.geometry TLight_m1\n", "")
        document = self._assemble(con, "WingGuns")
        names = [node["name"] for node in document["nodes"]]
        tracer = {node["name"]: node
                  for node in document["nodes"]}["WingGuns"]["extras"]["fireArms"]["tracer"]
        self.assertNotIn("geometry", tracer)
        self.assertNotIn("WingGuns tracer", names)
        # The rest of the tracer metadata still ships.
        self.assertEqual(50.0, tracer["scaler"])


class EmitterMotionBakeTests(unittest.TestCase):
    """Emitter drift along the direction of fire rides the effect extras."""

    def test_speed_and_offset_in_dof_are_exported(self) -> None:
        library = ObjectLibrary()
        library.add_con("Objects/Effects/e_TestMuzz/Effects.con", """
ObjectTemplate.create EffectBundle e_TestMuzz
ObjectTemplate.addTemplate Em_TestSmoke

ObjectTemplate.create Emitter Em_TestSmoke
ObjectTemplate.template Fx_TestSmoke
ObjectTemplate.timeToLive CRD_NONE/0.1/0/0
ObjectTemplate.relativePositionInDof CRD_NONE/-0.4/0/0
ObjectTemplate.positionalSpeedInDof CRD_UNIFORM/-5/-10/0

ObjectTemplate.create SpriteParticle Fx_TestSmoke
ObjectTemplate.timeToLive CRD_NONE/0.5/0.5/0
ObjectTemplate.texture e_muz1_I
ObjectTemplate.destBlendMode BMOne
""")
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        report = Report(root="e_TestMuzz", configuration="complex", lod=0)
        # The sprite texture is not on disk in a unit test; seed the quad the
        # same way `_sprite_quad_mesh` would fill its cache.
        triangle = gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])
        assembler._sprite_mesh_cache["e_muz1_i"] = builder.add_mesh(
            "fx quad", [triangle])
        bundle = library.object("e_TestMuzz")

        emitters = assembler._effect_emitter_nodes(builder, bundle, report)

        self.assertEqual(1, len(emitters))
        document = glb_document(builder.build(emitters, extras=report.as_dict()))
        effect = document["nodes"][0]["extras"]["effect"]
        self.assertEqual(-0.4, effect["offsetInDof"])
        self.assertEqual(-5.0, effect["speedInDof"])


class EmitterViewBakeTests(unittest.TestCase):
    """`showInFirstPerson` / `showInThirdPerson` ride along as `effect.view`.

    This is `e_MuzzHeavy` in miniature — the bundle every vanilla aircraft gun
    names as its `visibleBarrelTemplate`. It carries two flashes, and which one
    the engine draws is the difference between a 0.4 m sprite at the pilot's
    eye and a 1.76 m mesh ramped to nine times its own length.
    """

    def _bake(self):
        library = ObjectLibrary()
        library.add_con("Objects/Effects/e_TestMuzz/Effects.con", """
ObjectTemplate.create EffectBundle e_TestMuzz
ObjectTemplate.addTemplate em_TestMuzz
ObjectTemplate.addTemplate em_1P_TestMuzz
ObjectTemplate.addTemplate em_TestBoth

ObjectTemplate.create Emitter em_TestMuzz
ObjectTemplate.template Fx_TestMuzz
ObjectTemplate.showInThirdPerson 1

ObjectTemplate.create Emitter em_1P_TestMuzz
ObjectTemplate.template Fx_1P_TestMuzz
ObjectTemplate.showInFirstPerson 1

ObjectTemplate.create Emitter em_TestBoth
ObjectTemplate.template Fx_TestBoth

ObjectTemplate.create SpriteParticle Fx_TestMuzz
ObjectTemplate.timeToLive CRD_NONE/0.07/0/0
ObjectTemplate.texture e_muz1_I
ObjectTemplate.destBlendMode BMOne

ObjectTemplate.create SpriteParticle Fx_1P_TestMuzz
ObjectTemplate.timeToLive CRD_NONE/0.05/0/0
ObjectTemplate.texture e_muz1_I
ObjectTemplate.destBlendMode BMOne

ObjectTemplate.create SpriteParticle Fx_TestBoth
ObjectTemplate.timeToLive CRD_NONE/0.05/0/0
ObjectTemplate.texture e_muz1_I
ObjectTemplate.destBlendMode BMOne
""")
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        report = Report(root="e_TestMuzz", configuration="complex", lod=0)
        triangle = gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])
        assembler._sprite_mesh_cache["e_muz1_i"] = builder.add_mesh(
            "fx quad", [triangle])
        bundle = library.object("e_TestMuzz")
        emitters = assembler._effect_emitter_nodes(builder, bundle, report)
        document = glb_document(builder.build(emitters, extras=report.as_dict()))
        return {node["name"]: node["extras"]["effect"]
                for node in document["nodes"] if "extras" in node}

    def test_first_person_emitters_are_kept_not_dropped(self) -> None:
        # They used to be skipped outright, which is right for a browse
        # thumbnail and wrong the moment a camera sits in a cockpit.
        self.assertIn("em_1P_TestMuzz", self._bake())

    def test_restricted_emitters_name_their_view(self) -> None:
        baked = self._bake()
        self.assertEqual("first", baked["em_1P_TestMuzz"]["view"])
        self.assertEqual("third", baked["em_TestMuzz"]["view"])

    def test_unrestricted_emitters_declare_no_view(self) -> None:
        # 341 of vanilla's 364 emitters declare neither flag and are drawn in
        # both views; so is every emitter in a glb baked before the flag was
        # exported, which is why absence has to mean "both".
        self.assertNotIn("view", self._bake()["em_TestBoth"])


class EffectBakeToggleTests(unittest.TestCase):
    """`include_effects=False` drops a weapon's baked flash, for exports —
    the soldier pose glb — with no fire simulation to hide it for."""

    GUN_CON = """
ObjectTemplate.create HandFireArms TestSmg
ObjectTemplate.geometry Smg_m1
ObjectTemplate.projectileTemplate TestSmgProjectile
ObjectTemplate.velocity 1000
ObjectTemplate.roundOfFire 10
ObjectTemplate.visibleBarrelTemplate e_TestMuzz

ObjectTemplate.create Projectile TestSmgProjectile
ObjectTemplate.invisible 1

ObjectTemplate.create EffectBundle e_TestMuzz
ObjectTemplate.addTemplate em_TestMuzz

ObjectTemplate.create Emitter em_TestMuzz
ObjectTemplate.template Fx_TestMuzz

ObjectTemplate.create SpriteParticle Fx_TestMuzz
ObjectTemplate.timeToLive CRD_NONE/0.07/0/0
ObjectTemplate.texture e_muz1_I
ObjectTemplate.destBlendMode BMOne

GeometryTemplate.create StandardMesh Smg_m1
"""

    def _build(self, **kwargs) -> dict:
        library = ObjectLibrary()
        library.add_con("Objects/HandWeapons/TestSmg/Objects.con", self.GUN_CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, **kwargs)
        builder = gltf.GlbBuilder()
        triangle = gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])
        assembler._geom_mesh["smg_m1"] = (
            builder.add_mesh("Smg_m1", [triangle]), 1)
        assembler._geom_collisions["smg_m1"] = []
        assembler._sprite_mesh_cache["e_muz1_i"] = builder.add_mesh(
            "fx quad", [triangle])
        report = Report(root="TestSmg", configuration="complex", lod=0)
        node = assembler.build_node(builder, "TestSmg", report)
        assert node is not None
        return glb_document(builder.build([node], extras=report.as_dict()))

    def test_effects_are_baked_by_default(self) -> None:
        names = [n["name"] for n in self._build()["nodes"]]
        self.assertIn("e_TestMuzz", names)
        self.assertIn("em_TestMuzz", names)

    def test_include_effects_false_drops_the_flash_but_keeps_the_gun(self) -> None:
        document = self._build(include_effects=False)
        names = [n["name"] for n in document["nodes"]]
        self.assertNotIn("e_TestMuzz", names)
        self.assertNotIn("em_TestMuzz", names)
        # The gun itself, its geometry and its firing stats are untouched —
        # only the flash geometry the pose viewer has no use for is gone.
        self.assertIn("TestSmg", names)
        self.assertIn("TestSmg muzzle 1", names)
        fire = {n["name"]: n for n in document["nodes"]}["TestSmg"]["extras"]["fireArms"]
        self.assertEqual(1, fire["muzzles"])

    def test_include_effects_false_drops_the_tracer_mesh_but_keeps_its_stats(self) -> None:
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Air/Test/Weapons.con",
                        TracerBakeTests.GUN_CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_effects=False)
        builder = gltf.GlbBuilder()
        triangle = gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])
        assembler._geom_mesh["tlight_m1"] = (
            builder.add_mesh("TLight_m1", [triangle]), 1)
        assembler._geom_collisions["tlight_m1"] = []
        report = Report(root="WingGuns", configuration="complex", lod=0)
        node = assembler.build_node(builder, "WingGuns", report)
        assert node is not None
        document = glb_document(builder.build([node], extras=report.as_dict()))

        names = [n["name"] for n in document["nodes"]]
        self.assertNotIn("WingGuns tracer", names)
        # The tracer's firing stats survive; only its mesh is gone.
        tracer = {n["name"]: n for n in document["nodes"]}[
            "WingGuns"]["extras"]["fireArms"]["tracer"]
        self.assertEqual(50.0, tracer["scaler"])
        self.assertNotIn("geometry", tracer)

    def test_include_effects_false_drops_the_projectile_body_but_keeps_its_spec(self) -> None:
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Test/Weapons.con",
                        ProjectileBakeTests.ROCKET_CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_effects=False)
        builder = gltf.GlbBuilder()
        triangle = gltf.Primitive(
            positions=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)],
            indices=[0, 1, 2])
        mesh_index = builder.add_mesh("Rocket_m1", [triangle])
        assembler._geom_mesh["rocket_m1"] = (mesh_index, 1)
        assembler._geom_collisions["rocket_m1"] = []
        report = Report(root="RocketRamp", configuration="complex", lod=0)
        node = assembler.build_node(builder, "RocketRamp", report)
        assert node is not None
        document = glb_document(builder.build([node], extras=report.as_dict()))

        names = [n["name"] for n in document["nodes"]]
        self.assertNotIn("RocketRamp projectile", names)
        # The projectile is still typed and its damage numbers still ride the
        # extras; only its drawn body is gone.
        projectile = {n["name"]: n for n in document["nodes"]}[
            "RocketRamp"]["extras"]["fireArms"]["projectile"]
        self.assertEqual("rocket", projectile["kind"])


class ForeignSkeletonPartTests(unittest.TestCase):
    """`is_foreign_skeleton_part`: the soldier's parachute, and not his face.

    The predicate exists because `CommonSoldierData.inc` gives every soldier an
    `addTemplate Parachute`, the parachute is skinned, and so anything walking a
    soldier's skinned children picked it up as a body part and baked 13.5 m of
    canopy onto his head. It only became visible once CON-1's include-dropping
    fix let that `.inc` reach the extractor.

    The two obvious rules are both wrong and both are asserted here, because
    both were shipped briefly and the second one exported a faceless soldier.
    """

    @staticmethod
    def _template(name: str, skeleton: str | None) -> ObjectTemplate:
        template = ObjectTemplate(name=name, kind="AnimatedBundle")
        template.skeleton = skeleton
        return template

    def setUp(self) -> None:
        self.soldier = self._template("BritishSoldier", "animations/UsSoldier.ske")
        self.soldier.kind = "BFSoldier"

    def test_the_parachute_is_foreign(self) -> None:
        parachute = self._template("Parachute", "animations/Parachute.ske")
        self.assertTrue(is_foreign_skeleton_part(parachute, self.soldier))

    def test_the_face_is_not_foreign_though_its_skeleton_differs(self) -> None:
        # The trap: the head re-declares a skeleton, and it is not the root's.
        # A "differs from the parent" rule drops it and the soldier loses his
        # face — which is exactly what happened.
        head = self._template("BritSoldierComplexHead1", "animations/UsFace.ske")
        self.assertNotEqual(head.skeleton, self.soldier.skeleton)
        self.assertFalse(is_foreign_skeleton_part(head, self.soldier))

    def test_a_part_with_no_skeleton_of_its_own_is_not_foreign(self) -> None:
        # Body and hands declare none at all and bind to the soldier's.
        body = self._template("BritSoldier3PBody", None)
        self.assertFalse(is_foreign_skeleton_part(body, self.soldier))

    def test_a_part_re_declaring_the_parents_own_skeleton_is_not_foreign(self) -> None:
        # An AnimatedBundle re-declares the skeleton it binds to, so matching the
        # parent exactly is normal and must not be treated as foreign.
        part = self._template("SomeBundle", "animations/UsSoldier.ske")
        self.assertFalse(is_foreign_skeleton_part(part, self.soldier))

    def test_case_is_not_significant(self) -> None:
        part = self._template("SomeBundle", "ANIMATIONS/UsSoldier.SKE")
        self.assertFalse(is_foreign_skeleton_part(part, self.soldier))
        face = self._template("Head", "animations/UsFACE.ske")
        self.assertFalse(is_foreign_skeleton_part(face, self.soldier))

    def test_a_parent_with_no_skeleton_still_rejects_a_foreign_child(self) -> None:
        rootless = self._template("Thing", None)
        parachute = self._template("Parachute", "animations/Parachute.ske")
        self.assertTrue(is_foreign_skeleton_part(parachute, rootless))


class HeldSpawnerBakeTests(unittest.TestCase):
    """Child `ObjectSpawner`s assemble as held vehicles, not as missing parts.

    The Enterprise deck below is trimmed from the shipped
    `Objects/Vehicles/Sea/Enterprise/Objects.con`: one deck spawner held at
    its placed offset, one davit spawner, and a meshless spawner the engine
    holds nothing on. Before this fix the walk looked the spawner template
    up as a part, found no geometry, and dropped it — the deck came out
    empty and `partTree` showed no spawner entries.
    """

    SHIP_CON = """
ObjectTemplate.create PlayerControlObject TestCarrier
ObjectTemplate.addTemplate TestCarrier_corsairSpawner
ObjectTemplate.setPosition -4.999/19.63/-110.999
ObjectTemplate.setRotation -3/-13/0
ObjectTemplate.addTemplate TestCarrier_lcvpSpawner
ObjectTemplate.setPosition -17.35/8.75/-69.748
ObjectTemplate.addTemplate EmptySpawner
ObjectTemplate.setPosition 1/2/3
ObjectTemplate.addTemplate MissingSpawner
ObjectTemplate.setPosition 4/5/6

ObjectTemplate.create ObjectSpawner TestCarrier_corsairSpawner
ObjectTemplate.setObjectTemplate 1 corsair
ObjectTemplate.setObjectTemplate 2 corsair
ObjectTemplate.TimeToLive 120
ObjectTemplate.Distance 200
ObjectTemplate.spawnOffset 0/0/0
ObjectTemplate.holdObject 1
ObjectTemplate.team 1

ObjectTemplate.create ObjectSpawner TestCarrier_lcvpSpawner
ObjectTemplate.setObjectTemplate 1 Lcvp
ObjectTemplate.setObjectTemplate 2 Lcvp
ObjectTemplate.TimeToLive 30
ObjectTemplate.Distance 20
ObjectTemplate.spawnOffset 0/0/0
ObjectTemplate.holdObject 1
ObjectTemplate.team 1
ObjectTemplate.MaxNrOfObjectSpawned 3
ObjectTemplate.damageWhenLost 10

ObjectTemplate.create ObjectSpawner EmptySpawner
ObjectTemplate.holdObject 1
ObjectTemplate.team 1

ObjectTemplate.create ObjectSpawner MissingSpawner
ObjectTemplate.setObjectTemplate 1 NoSuchVehicle
ObjectTemplate.setObjectTemplate 2 NoSuchVehicle
ObjectTemplate.holdObject 1
ObjectTemplate.team 1

ObjectTemplate.create PlayerControlObject corsair
ObjectTemplate.geometry Corsair_Hull_M1

ObjectTemplate.create PlayerControlObject Lcvp
ObjectTemplate.geometry Lcvp_Hull_M1

GeometryTemplate.create StandardMesh Corsair_Hull_M1
GeometryTemplate.create StandardMesh Lcvp_Hull_M1
"""

    def _assemble(self, con_text: str, root: str):
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Sea/Test/Objects.con", con_text)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "Corsair_Hull_M1", "Lcvp_Hull_M1")
        report = Report(root=root, configuration="complex", lod=0)
        node = assembler.build_node(builder, root, report)
        assert node is not None
        return glb_document(builder.build([node], extras=report.as_dict())), report

    def ship(self):
        document, report = self._assemble(self.SHIP_CON, "TestCarrier")
        return {node["name"]: node for node in document["nodes"]}, report

    def test_held_vehicles_assemble_at_the_spawners_placed_offset(self) -> None:
        nodes, _ = self.ship()

        self.assertIn("corsair", nodes)
        self.assertIn("Lcvp", nodes)
        # Refractor Z negates into glTF: -110.999 -> 110.999, -69.748 -> 69.748.
        self.assertEqual([-4.999, 19.63, 110.999], nodes["corsair"]["translation"])
        self.assertEqual([-17.35, 8.75, 69.748], nodes["Lcvp"]["translation"])

    def test_held_vehicles_carry_the_spawner_record(self) -> None:
        nodes, report = self.ship()

        deck = nodes["corsair"]["extras"]["heldSpawner"]
        self.assertEqual("TestCarrier_corsairSpawner", deck["spawner"])
        self.assertEqual("corsair", deck["vehicle"])
        self.assertEqual(1, deck["team"])
        self.assertIs(True, deck["holdObject"])
        self.assertEqual(120.0, deck["timeToLive"])
        self.assertEqual(200.0, deck["distance"])
        self.assertEqual([0.0, 0.0, 0.0], deck["spawnOffset"])

        davit = nodes["Lcvp"]["extras"]["heldSpawner"]
        self.assertEqual("TestCarrier_lcvpSpawner", davit["spawner"])
        self.assertEqual(3, davit["maxNrOfObjectSpawned"])
        self.assertEqual(10.0, davit["damageWhenLost"])
        self.assertEqual(30.0, davit["timeToLive"])
        self.assertEqual(20.0, davit["distance"])

        self.assertEqual(["TestCarrier_corsairSpawner -> corsair at -4.999/19.63/-110.999",
                          "TestCarrier_lcvpSpawner -> Lcvp at -17.35/8.75/-69.748"],
                         report.held_spawners)
        self.assertEqual(report.held_spawners, report.as_dict()["heldSpawners"])

    def test_held_vehicles_appear_in_the_part_tree_not_as_unresolved(self) -> None:
        _, report = self.ship()

        self.assertTrue(any("corsair [Corsair_Hull_M1]" in line
                            for line in report.part_tree))
        self.assertTrue(any("Lcvp [Lcvp_Hull_M1]" in line for line in report.part_tree))
        self.assertNotIn("TestCarrier_corsairSpawner", report.unresolved_templates)
        self.assertNotIn("corsair", report.unresolved_templates)

    def test_an_empty_spawner_and_an_unknown_hull_are_dropped_not_guessed(self) -> None:
        nodes, report = self.ship()

        self.assertNotIn("EmptySpawner", nodes)
        self.assertNotIn("MissingSpawner", nodes)
        self.assertNotIn("NoSuchVehicle", nodes)
        self.assertIn("EmptySpawner", report.unresolved_templates)
        self.assertIn("NoSuchVehicle", report.unresolved_templates)

    def test_the_spawner_itself_leaves_no_node_behind(self) -> None:
        nodes, _ = self.ship()

        self.assertNotIn("TestCarrier_corsairSpawner", nodes)
        self.assertNotIn("TestCarrier_lcvpSpawner", nodes)

    def test_a_cockpit_export_keeps_only_the_held_branch_that_reaches_first_person(self) -> None:
        # A held aircraft with no 1P geometry anywhere below it cannot be
        # entered from the cockpit export's point of view, so the reachability
        # guard prunes it exactly like any other non-1P branch.
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Sea/Test/Objects.con", self.SHIP_CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, first_person=True,
                              include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "Corsair_Hull_M1", "Lcvp_Hull_M1")
        report = Report(root="TestCarrier", configuration="complex", lod=0,
                        first_person=True)

        self.assertIsNone(assembler.build_node(builder, "TestCarrier", report))
        self.assertEqual([], report.held_spawners)


_STUB_SHADER = rs.Shader(
    name="Chain_Material",
    kind="shader",
    textures=["texture/test"],
)


class LodChainEmissionTests(unittest.TestCase):
    """Gap 11: a StandardMesh's internal LOD chain rides out per placement.

    The `.sm` ships every level; the exporter used to keep only the selected
    one. These pin what changed: rungs become sibling meshes named
    `<mesh>_lod<N>`, the placement's node carries them as children tagged
    `extras.lod = {geometry, level, distance}`, the distances come from the
    geometry's own `GeometryTemplate.setLodDistance` table (the census
    fallback curve when it declares none), and a geometry without a chain
    emits nothing. Only a level bake asks for the chain (`lod_chains`); every
    other export ships LOD 0 alone.
    """

    LIBRARY = """
ObjectTemplate.create StaticObject TestBuilding
ObjectTemplate.geometry Chain_m1

ObjectTemplate.create StaticObject TestPlain
ObjectTemplate.geometry Plain_m1

ObjectTemplate.create StaticObject TestBody
ObjectTemplate.geometry Body_m1

GeometryTemplate.create StandardMesh Chain_m1
GeometryTemplate.setLodDistance 0 0
GeometryTemplate.setLodDistance 1 10
GeometryTemplate.setLodDistance 2 50
GeometryTemplate.setLodDistance 3 150

GeometryTemplate.create StandardMesh Plain_m1

GeometryTemplate.create StandardMesh Body_m1
GeometryTemplate.setSkin animations/TestBody.skn
"""

    def assembler(self, *, lod_chains: bool = True,
                  ) -> tuple[Assembler, gltf.GlbBuilder]:
        library = ObjectLibrary()
        library.add_con("Objects/Buildings/Test/Objects.con", self.LIBRARY)
        pool = ArchivePool()
        # The `.sm` behind both geometries is supplied by patching the pool's
        # resolve/read pair rather than building an archive: `_mesh_index`
        # reads `standardMesh/<file>` through `resolve_ext`, and the mesh
        # content is what varies per test below.
        assembler = Assembler(pool, pool, pool, library, include_collision=False,
                              lod_chains=lod_chains)
        builder = gltf.GlbBuilder()
        return assembler, builder

    @staticmethod
    def build(assembler: Assembler, builder: gltf.GlbBuilder, template: str,
              levels: int, vertex_counts: list[int] | None = None,
              lightmapped: bool = False,
              ) -> tuple[int | None, Report]:
        # Every level at or above the client's 100-vertex cut unless a test
        # says otherwise, so the whole chain survives `retail_lod_chain`; the
        # payload is one triangle and the accessors zero-pad the rest.
        counts = vertex_counts or [RETAIL_LOD_MIN_VERTICES] * levels
        lods = [stdmesh.Lod([stdmesh.Material(
            name=f"Chain_Material{level}", primitive=stdmesh.PRIM_TRIANGLE_LIST,
            flags=stdmesh.VF_STANDARD, stride=32,
            vertex_count=counts[level], index_count=3, unknown=(0, 0, 0, 0),
            vertices=[0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0,
                      1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 1.0, 0.0,
                      0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0],
            indices=[0, 1, 2],
        )]) for level in range(levels)]
        mesh = stdmesh.StandardMesh(
            name="Chain_m1", version=10,
            bounds_min=(0.0, 0.0, 0.0), bounds_max=(1.0, 1.0, 1.0),
            collision_layers=[], lods=lods, lightmapped=lightmapped)
        # `resolve_ext` answers the archive lookup for both the `.sm` and its
        # `.rs`; the material shader is then a stub in the `.rs` namespace.
        with unittest.mock.patch.object(assembler.meshes, "resolve_ext",
                                        return_value="Chain_m1.sm"), \
             unittest.mock.patch.object(assembler.meshes, "read",
                                        return_value=b""), \
             unittest.mock.patch.object(stdmesh, "parse", return_value=mesh), \
             unittest.mock.patch("bf42.rs.parse", return_value={
                 f"Chain_Material{level}": _STUB_SHADER
                 for level in range(levels)
             }), \
             unittest.mock.patch.object(assembler, "_texture_index",
                                        return_value=None):
            report = Report(root="Test", configuration="complex", lod=0)
            node = assembler.build_node(builder, template, report)
        return node, report

    def test_rungs_ship_as_tagged_children_of_the_placement(self) -> None:
        assembler, builder = self.assembler()
        node, report = self.build(assembler, builder, "TestBuilding", levels=4)

        document = glb_document(builder.build([node], extras=report.as_dict()))
        # The rungs were added first, so the placement is the LAST node.
        placed = document["nodes"][node]
        self.assertEqual(3, len(placed["children"]))
        rungs = [document["nodes"][i] for i in placed["children"]]
        self.assertEqual(
            [("Chain_m1", 1, 10.0), ("Chain_m1", 2, 50.0), ("Chain_m1", 3, 150.0)],
            [(r["name"].rsplit("_lod", 1)[0], r["extras"]["lod"]["level"],
              r["extras"]["lod"]["distance"]) for r in rungs])
        # Level 0 stays the part's own mesh, under its plain name.
        self.assertEqual("Chain_m1", document["meshes"][placed["mesh"]]["name"])
        self.assertEqual(
            {"Chain_m1_lod1", "Chain_m1_lod2", "Chain_m1_lod3"},
            {document["meshes"][r["mesh"]]["name"] for r in rungs})

    def test_distances_come_from_the_geometry_template(self) -> None:
        assembler, builder = self.assembler()
        node, report = self.build(assembler, builder, "TestBuilding", levels=4)

        document = glb_document(builder.build([node], extras=report.as_dict()))
        distances = [document["nodes"][i]["extras"]["lod"]["distance"]
                     for i in document["nodes"][node]["children"]]
        self.assertEqual([10.0, 50.0, 150.0], distances)

    def test_no_declared_table_keeps_the_constructor_defaults(self) -> None:
        # `Plain_m1` declares no setLodDistance; a 2-level mesh on it swaps
        # where the template constructor put slot 1 — 150 m.
        assembler, builder = self.assembler()
        node, _ = self.build(assembler, builder, "TestPlain", levels=2)

        document = glb_document(builder.build([node]))
        child = document["nodes"][document["nodes"][node]["children"][0]]
        self.assertEqual(150.0, DEFAULT_LOD_DISTANCES[1])
        self.assertEqual(150.0, child["extras"]["lod"]["distance"])

    def test_a_level_ending_under_100_vertices_is_the_last_one_kept(self) -> None:
        # `readLods` keeps LOD 2 (its last material has 99 vertices) and
        # builds nothing after it; LOD 2 then takes the chain's final
        # distance, slot 4's constructor default, since the chain was cut.
        assembler, builder = self.assembler()
        node, report = self.build(assembler, builder, "TestBuilding", levels=5,
                                  vertex_counts=[120, 110, 99, 150, 150])

        document = glb_document(builder.build([node]))
        rungs = [document["nodes"][i]["extras"]["lod"]
                 for i in document["nodes"][node]["children"]]
        self.assertEqual([(1, 10.0), (2, 600.0)],
                         [(r["level"], r["distance"]) for r in rungs])
        self.assertEqual(3, report.mesh_lods["Chain_m1"]["retailKept"])

    def test_a_small_lod_0_keeps_no_chain_at_all(self) -> None:
        # The small stone bridge: LOD 0 ends on a 68-vertex material, so the
        # game draws LOD 0 at every distance and no rung is shipped.
        assembler, builder = self.assembler()
        node, report = self.build(assembler, builder, "TestBuilding", levels=6,
                                  vertex_counts=[68, 60, 60, 60, 55, 12])

        document = glb_document(builder.build([node]))
        self.assertEqual([], document["nodes"][node].get("children", []))
        self.assertEqual(1, report.mesh_lods["Chain_m1"]["retailKept"])

    def test_a_lightmapped_mesh_keeps_lod_0_alone(self) -> None:
        # `readLods` 0x005b5585: the `.sm`'s lightmap byte stops the chain
        # after LOD 0 (ledger LOD-6). FHSW's O_Hotel_m1 shipped two rungs
        # laid out for a texture its `.rs` never names, streaks from 50 m.
        assembler, builder = self.assembler()
        node, report = self.build(assembler, builder, "TestBuilding", levels=3,
                                  lightmapped=True)

        document = glb_document(builder.build([node]))
        self.assertEqual([], document["nodes"][node].get("children", []))
        self.assertEqual(1, report.mesh_lods["Chain_m1"]["retailKept"])

    def test_report_records_the_emitted_levels(self) -> None:
        assembler, builder = self.assembler()
        node, report = self.build(assembler, builder, "TestBuilding", levels=4)

        entry = report.mesh_lods["Chain_m1"]
        self.assertEqual(4, entry["available"])
        self.assertEqual([1, 2, 3], entry["emittedLevels"])
        self.assertEqual([1, 1, 1], entry["lodTriangles"])

    def test_a_single_level_mesh_emits_nothing(self) -> None:
        # The audit's "simple flat props" case: one LOD, no chain, no child
        # nodes, and the placement keeps today's shape exactly.
        assembler, builder = self.assembler()
        node, report = self.build(assembler, builder, "TestBuilding", levels=1)

        document = glb_document(builder.build([node]))
        self.assertEqual([], document["nodes"][node].get("children", []))
        self.assertNotIn("emittedLevels", report.mesh_lods["Chain_m1"])

    def test_a_model_export_ships_lod_0_alone(self) -> None:
        # Nothing that loads a model glb swaps rungs by distance: the browser,
        # its thumbnails, cockpit grafts, wrecks and soldiers draw every mesh
        # node, so a rung is a second copy of the part on top of LOD 0. The
        # default assembler (the model, kit, pose, viewmodel and effect
        # exporters) emits neither the rung nodes nor their meshes.
        self.assertFalse(Assembler(ArchivePool(), ArchivePool(), ArchivePool(),
                                   ObjectLibrary()).lod_chains)
        assembler, builder = self.assembler(lod_chains=False)
        node, report = self.build(assembler, builder, "TestBuilding", levels=4)

        document = glb_document(builder.build([node], extras=report.as_dict()))
        self.assertEqual([], document["nodes"][node].get("children", []))
        self.assertEqual(["Chain_m1"], [m["name"] for m in document["meshes"]])
        self.assertFalse(any("lod" in (n.get("extras") or {})
                             for n in document["nodes"]))
        # What the game keeps is still reported; nothing was emitted for it.
        self.assertEqual(4, report.mesh_lods["Chain_m1"]["retailKept"])
        self.assertNotIn("emittedLevels", report.mesh_lods["Chain_m1"])

    def test_a_part_skinned_by_its_geometry_gets_no_rungs(self) -> None:
        # A soldier's body and hands are skinned through the geometry's `.skn`,
        # not an object skeleton. A rung is a plain mesh, so it would stand in
        # the bind pose while the part it replaces animates.
        assembler, builder = self.assembler()
        node, _ = self.build(assembler, builder, "TestBody", levels=4)

        document = glb_document(builder.build([node]))
        placed = document["nodes"][node]
        self.assertEqual("animations/TestBody.skn", placed["extras"]["skin"])
        self.assertEqual([], placed.get("children", []))
        self.assertEqual(["Body_m1"], [m["name"] for m in document["meshes"]])


class LadderSpecTests(unittest.TestCase):
    """`ladder_spec_from_positions` — the mesh-bounds reading behind
    `extras.isLadder` (Gap 16).

    The `.con` carries no ladder words beyond the collision group, so the
    spec is read off the mesh itself: the longest bounding-box axis is the
    climb axis, the longest of the two remaining extents is the across-rungs
    width, and the shortest is the face — the ladder plane's normal, which is
    the direction the engine's -0.48 m standoff points in. Bottom and top are
    the box's centre lines at the axis extremes, in the node's own frame —
    glTF space, so Refractor's Z has been mirrored.
    """

    def ladder_positions(self, *, z_centre: float = 0.0) -> list[tuple]:
        # A 10 m vertical ladder: 0.6 m across the rungs, 0.1 m thick.
        return [
            (-0.3, 0.0, z_centre - 0.05), (0.3, 0.0, z_centre - 0.05),
            (-0.3, 10.0, z_centre + 0.05), (0.3, 10.0, z_centre + 0.05),
        ]

    def test_a_vertical_ladder_reads_axis_length_and_bottom(self) -> None:
        spec = ladder_spec_from_positions(self.ladder_positions())
        self.assertEqual([0.0, 1.0, 0.0], spec["axis"])
        self.assertEqual(10.0, spec["length"])
        self.assertEqual([0.0, 0.0, 0.0], spec["bottom"])
        self.assertEqual([0.0, 10.0, 0.0], spec["top"])

    def test_width_is_across_the_rungs_and_face_is_the_thin_axis(self) -> None:
        # Extents: x 0.6 (rungs), y 10 (up), z 0.1 (thickness). Width is the
        # longer of the two non-axis extents; face is the shorter, unit and
        # Z-mirrored (which leaves a z-axis unit vector pointing the other
        # way — the sign is arbitrary, the viewer orients it at grab time).
        spec = ladder_spec_from_positions(self.ladder_positions())
        self.assertEqual(0.6, spec["width"])
        self.assertEqual([0.0, 0.0, -1.0], spec["face"])

    def test_the_box_offsets_survive_the_z_mirror(self) -> None:
        # A ladder whose geometry is centred at Refractor z = 5 emits its
        # bottom and top at glTF z = -5 — the mirror the exporter applies to
        # every vertex, applied to the box too.
        spec = ladder_spec_from_positions(self.ladder_positions(z_centre=5.0))
        self.assertEqual([0.0, 0.0, -5.0], spec["bottom"])
        self.assertEqual([0.0, 10.0, -5.0], spec["top"])

    def test_empty_and_degenerate_clouds_read_none(self) -> None:
        self.assertIsNone(ladder_spec_from_positions([]))
        # Zero extent on every axis: a point, not a ladder. (A flat plate
        # still measures — the `.con` flag is what decides climbability;
        # this function only measures what the flag pointed at.)
        self.assertIsNone(ladder_spec_from_positions(
            [(0.0, 0.0, 0.0), (0.0, 0.0, 0.0)]))


class LadderBakeTests(unittest.TestCase):
    """`extras.isLadder` on the node the ladder is placed at (Gap 16).

    The vanilla shapes are the two the census counted: the direct placement
    (`Objects/MOVE_FILES/ladder_10m_m1/Objects.con`, placed straight into a
    level's StaticObjects.con) and the nested one (`guardtow_M1`'s child
    `Ladder_10m`, Objects/Buildings/Common/guardtow/Objects.con verbatim).
    The spec rides the ladder's own node in the ladder's own frame — a
    viewer resolves it to world space through that node's world matrix, and
    the tower's pose composes itself.
    """

    GUARDTOW_CON = """
ObjectTemplate.create Bundle guardtow_M1
ObjectTemplate.geometry guardtow_M1
ObjectTemplate.setHasCollisionPhysics 1
ObjectTemplate.setHasResponsePhysics 1
ObjectTemplate.addTemplate Ladder_10m
ObjectTemplate.setPosition 0/6/1.9
ObjectTemplate.setRotation 180/1/0
objectTemplate.aiTemplate guardtow_M1
objectTemplate.loadSoundScript Sounds/guardtow.ssc

ObjectTemplate.create SimpleObject Ladder_10m
ObjectTemplate.setHasCollisionPhysics 1
ObjectTemplate.setHasResponsePhysics 1
ObjectTemplate.addToCollisionGroup c_CGLadders
ObjectTemplate.addToCollisionGroup c_CGProjectiles
ObjectTemplate.geometry ladder_10m_m1

GeometryTemplate.create StandardMesh guardtow_M1
GeometryTemplate.create StandardMesh ladder_10m_m1
"""

    DIRECT_CON = """
ObjectTemplate.create SimpleObject ladder_10m_m1
ObjectTemplate.geometry ladder_10m_m1
ObjectTemplate.addToCollisionGroup c_CGLadders
ObjectTemplate.addToCollisionGroup c_CGProjectiles
ObjectTemplate.setHasCollisionPhysics 1

GeometryTemplate.create StandardMesh ladder_10m_m1
"""

    NON_LADDER_CON = """
ObjectTemplate.create SimpleObject plain_wall
ObjectTemplate.geometry plain_wall
ObjectTemplate.setHasCollisionPhysics 1

GeometryTemplate.create StandardMesh plain_wall
"""

    LADDER_SPEC = {
        "axis": [0.0, 1.0, 0.0], "length": 10.0,
        "bottom": [0.0, 0.0, 0.0], "top": [0.0, 10.0, 0.0],
        "width": 0.6, "face": [0.0, 0.0, -1.0],
    }

    def _assemble(self, con_text: str, root_template: str, *, seed_spec: bool = True):
        library = ObjectLibrary()
        library.add_con("Objects/Test/Objects.con", con_text)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_collision=False)
        builder = gltf.GlbBuilder()
        stub_meshes(assembler, builder, "guardtow_M1", "ladder_10m_m1", "plain_wall")
        if seed_spec:
            assembler._geom_ladder["ladder_10m_m1"] = dict(self.LADDER_SPEC)
        report = Report(root=root_template, configuration="complex", lod=0)
        node = assembler.build_node(builder, root_template, report)
        assert node is not None
        return glb_document(builder.build([node], extras=report.as_dict())), report

    @staticmethod
    def _ladder_nodes(document: dict) -> list[dict]:
        return [node for node in document["nodes"]
                if "isLadder" in node.get("extras", {})]

    def test_a_direct_placement_carries_the_spec(self) -> None:
        document, report = self._assemble(self.DIRECT_CON, "ladder_10m_m1")
        ladders = self._ladder_nodes(document)
        self.assertEqual(1, len(ladders))
        self.assertEqual(self.LADDER_SPEC, ladders[0]["extras"]["isLadder"])
        self.assertEqual(1, len(report.ladders))
        self.assertIn("ladder_10m_m1", report.ladders[0])

    def test_a_nested_ladder_rides_its_own_node_not_the_towers(self) -> None:
        document, report = self._assemble(self.GUARDTOW_CON, "guardtow_M1")
        ladders = self._ladder_nodes(document)
        self.assertEqual(1, len(ladders))
        self.assertEqual(self.LADDER_SPEC, ladders[0]["extras"]["isLadder"])
        self.assertEqual("Ladder_10m", ladders[0]["name"])
        # The tower itself: no isLadder — its mesh is not climbable.
        tower = next(node for node in document["nodes"]
                     if node["name"] == "guardtow_M1")
        self.assertNotIn("isLadder", tower.get("extras", {}))
        self.assertEqual(1, len(report.ladders))

    def test_a_non_ladder_carries_nothing(self) -> None:
        document, report = self._assemble(self.NON_LADDER_CON, "plain_wall")
        self.assertEqual([], self._ladder_nodes(document))
        self.assertEqual([], report.ladders)

    def test_an_unmeasurable_ladder_is_emitted_without_the_block(self) -> None:
        # A ladder geometry the archive cannot produce a spec for (here: no
        # cached reading, no mesh file behind it) exports silently clean —
        # no block, no report line, no crash.
        document, report = self._assemble(self.DIRECT_CON, "ladder_10m_m1", seed_spec=False)
        self.assertEqual([], self._ladder_nodes(document))
        self.assertEqual([], report.ladders)

    def test_the_spec_cache_is_consulted_once_per_geometry(self) -> None:
        # Fifty guard towers parse one `Ladder_10m.sm` — the per-geometry
        # cache the census relies on. A hit returns the cached dict, and the
        # archive is never asked.
        library = ObjectLibrary()
        library.add_con("Objects/Test/Objects.con", self.DIRECT_CON)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library, include_collision=False)
        seeded = dict(self.LADDER_SPEC)
        assembler._geom_ladder["ladder_10m_m1"] = seeded
        self.assertEqual(seeded, assembler._ladder_spec_for("ladder_10m_m1"))

    def test_a_missing_geometry_reads_none_and_caches_it(self) -> None:
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, ObjectLibrary(),
                              include_collision=False)
        self.assertIsNone(assembler._ladder_spec_for("not_a_geometry"))
        self.assertIsNone(assembler._geom_ladder["not_a_geometry"])


class GeometryScaleExportTests(unittest.TestCase):
    """SM-13: `GeometryTemplate.scale` reaches the drawn mesh and its
    collision, in the mesh's own axes, and nothing below the part."""

    LIBRARY = """
ObjectTemplate.create Bundle Hull
ObjectTemplate.geometry Hull_m1
ObjectTemplate.setHasCollisionPhysics 1
ObjectTemplate.addTemplate Mount
ObjectTemplate.setPosition 0/2/0

ObjectTemplate.create SimpleObject Mount
ObjectTemplate.geometry Plain_m1

GeometryTemplate.create StandardMesh Hull_m1
GeometryTemplate.file Shared_m1
GeometryTemplate.scale 2/1/0.5

GeometryTemplate.create StandardMesh Plain_m1
GeometryTemplate.file Shared_m1
"""

    @staticmethod
    def mesh() -> stdmesh.StandardMesh:
        # One triangle, normals along (1, 1, 0); a one-face collision layer.
        n = 2 ** -0.5
        material = stdmesh.Material(
            name="Shared_Material0", primitive=stdmesh.PRIM_TRIANGLE_LIST,
            flags=stdmesh.VF_STANDARD, stride=32, vertex_count=3, index_count=3,
            unknown=(0, 0, 0, 0),
            vertices=[0.0, 0.0, 0.0, n, n, 0.0, 0.0, 0.0,
                      1.0, 0.0, 0.0, n, n, 0.0, 1.0, 0.0,
                      0.0, 1.0, 2.0, n, n, 0.0, 0.0, 1.0],
            indices=[0, 1, 2])
        layer = stdmesh.CollisionLayer(
            unknown=(0, 5), vertices=[(0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.0, 1.0, 2.0)],
            vertex_unknown=[0.0] * 3, faces=[stdmesh.CollisionFace((0, 1, 2), 50, 0)])
        return stdmesh.StandardMesh(
            name="Shared_m1", version=10, bounds_min=(0.0, 0.0, 0.0),
            bounds_max=(1.0, 1.0, 2.0), collision_layers=[layer],
            lods=[stdmesh.Lod([material])])

    def build(self) -> dict:
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Test/Objects.con", self.LIBRARY)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        with unittest.mock.patch.object(assembler.meshes, "resolve_ext",
                                        return_value="Shared_m1.sm"), \
             unittest.mock.patch.object(assembler.meshes, "read", return_value=b""), \
             unittest.mock.patch.object(stdmesh, "parse", side_effect=lambda *a, **k: self.mesh()), \
             unittest.mock.patch("bf42.rs.parse", return_value={}), \
             unittest.mock.patch.object(assembler, "_texture_index", return_value=None):
            report = Report(root="Hull", configuration="complex", lod=0)
            node = assembler.build_node(builder, "Hull", report)
        return glb_document(builder.build([node]))

    @staticmethod
    def positions_extent(document: dict, mesh_index: int) -> tuple[list, list]:
        accessor = document["accessors"][
            document["meshes"][mesh_index]["primitives"][0]["attributes"]["POSITION"]]
        return accessor["min"], accessor["max"]

    def test_the_part_draws_and_collides_scaled_and_says_so(self) -> None:
        document = self.build()
        by_name = {n["name"]: n for n in document["nodes"]}
        hull = by_name["Hull"]
        # glTF mirrors Z, so the file's z 0..2 at x0.5 is -1..0.
        self.assertEqual(([0.0, 0.0, -1.0], [2.0, 1.0, 0.0]),
                         self.positions_extent(document, hull["mesh"]))
        self.assertEqual([2.0, 1.0, 0.5], hull["extras"]["geometryScale"])
        collision = by_name["Hull collision 0"]
        self.assertEqual(([0.0, 0.0, -1.0], [2.0, 1.0, 0.0]),
                         self.positions_extent(document, collision["mesh"]))
        self.assertEqual([2.0, 1.0, 0.5], collision["extras"]["geometryScale"])

    def test_the_child_part_and_its_shared_file_stay_unscaled(self) -> None:
        # The same `.sm` under an unscaled geometry draws at the file's size,
        # and the child keeps its own placement: the scale is the mesh's.
        document = self.build()
        mount = {n["name"]: n for n in document["nodes"]}["Mount"]
        self.assertEqual(([0.0, 0.0, -2.0], [1.0, 1.0, 0.0]),
                         self.positions_extent(document, mount["mesh"]))
        self.assertEqual([0.0, 2.0, 0.0], mount["translation"])
        self.assertNotIn("geometryScale", mount.get("extras", {}))

    def test_normals_take_the_inverse_scale(self) -> None:
        from bf42.assemble import scale_standard_mesh

        scaled = scale_standard_mesh(self.mesh(), (2.0, 1.0, 0.5))
        nx, ny, nz = scaled.lods[0].materials[0].normals()[0]
        self.assertAlmostEqual(0.5 / (1.25 ** 0.5), nx)
        self.assertAlmostEqual(1.0 / (1.25 ** 0.5), ny)
        self.assertAlmostEqual(0.0, nz)
        self.assertEqual((2.0, 0.0, 0.0), scaled.collision_layers[0].vertices[1])
        self.assertEqual((0.0, 1.0, 1.0), scaled.collision_layers[0].vertices[2])
        # The unscaled original is untouched.
        self.assertEqual((0.0, 1.0, 2.0), self.mesh().lods[0].materials[0].positions()[2])

    def test_the_ladder_measure_reads_the_file(self) -> None:
        # LADDER-3: the climb reads the instance's bounding box, which stays
        # the file's whatever the scale (SM-13). The file spans y 0..1 and z
        # 0..2, so the ladder is 2 m long though it is drawn 1 m.
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Test/Objects.con", self.LIBRARY)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        with unittest.mock.patch.object(assembler.meshes, "resolve_ext",
                                        return_value="Shared_m1.sm"), \
             unittest.mock.patch.object(assembler.meshes, "read", return_value=b""), \
             unittest.mock.patch.object(stdmesh, "parse", side_effect=lambda *a, **k: self.mesh()):
            spec = assembler._ladder_spec_for("Hull_m1")
        self.assertEqual(2.0, spec["length"])

    def test_only_a_standard_mesh_other_than_one_is_scaled(self) -> None:
        from bf42.assemble import geometry_scale
        from bf42.con import GeometryTemplate

        self.assertIsNone(geometry_scale(None))
        self.assertIsNone(geometry_scale(
            GeometryTemplate(name="A", kind="StandardMesh", scale=(1.0, 1.0, 1.0))))
        self.assertIsNone(geometry_scale(
            GeometryTemplate(name="T", kind="TreeMesh", scale=(2.0, 2.0, 2.0))))
        self.assertEqual((1.25, 1.25, 1.25), geometry_scale(
            GeometryTemplate(name="B", kind="StandardMesh", scale=(1.25, 1.25, 1.25))))


class ScaledRoundExportTests(unittest.TestCase):
    """A gun's drawn round and tracer are baked through the same scaled mesh
    path as any part (DC's `projectile_40mm` at 0.6 on the OSA, the AC-130's
    40 mm and the Mk19), so they say so too: the viewer measures a round's
    drag radius off this mesh, and the engine's own radius is the file's
    (SM-13)."""

    LIBRARY = """
ObjectTemplate.create FireArms Gun
ObjectTemplate.projectileTemplate Round
ObjectTemplate.setTracerTemplate Round
ObjectTemplate.addFireArmsPosition 0/0/1 0/0/0

ObjectTemplate.create Projectile Round
ObjectTemplate.geometry Round_m1

GeometryTemplate.create StandardMesh Round_m1
GeometryTemplate.file Shared_m1
GeometryTemplate.scale 0.5
"""

    def build(self) -> dict:
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Land/Test/Objects.con", self.LIBRARY)
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        with unittest.mock.patch.object(assembler.meshes, "resolve_ext",
                                        return_value="Shared_m1.sm"), \
             unittest.mock.patch.object(assembler.meshes, "read", return_value=b""), \
             unittest.mock.patch.object(stdmesh, "parse",
                                        side_effect=lambda *a, **k: GeometryScaleExportTests.mesh()), \
             unittest.mock.patch("bf42.rs.parse", return_value={}), \
             unittest.mock.patch.object(assembler, "_texture_index", return_value=None):
            report = Report(root="Gun", configuration="complex", lod=0)
            node = assembler.build_node(builder, "Gun", report)
        return glb_document(builder.build([node]))

    def test_the_round_and_its_tracer_draw_scaled_and_say_so(self) -> None:
        document = self.build()
        by_name = {n["name"]: n for n in document["nodes"]}
        for name in ("Gun projectile", "Gun tracer"):
            node = by_name[name]
            self.assertEqual(([0.0, 0.0, -1.0], [0.5, 0.5, 0.0]),
                             GeometryScaleExportTests.positions_extent(document, node["mesh"]),
                             name)
            self.assertEqual([0.5, 0.5, 0.5], node["extras"]["geometryScale"], name)


class CameraToggleMouseLookExportTests(unittest.TestCase):
    def test_every_camera_says_whether_it_needs_the_key(self) -> None:
        # CW13: the word per Camera, false included, so the viewer reads it
        # instead of guessing the root seat of an air hull.
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Air/Heli/Objects.con", """
ObjectTemplate.create PlayerControlObject Heli
ObjectTemplate.addTemplate HeliCamera
ObjectTemplate.addTemplate HeliCoPilot

ObjectTemplate.create Camera HeliCamera
ObjectTemplate.toggleMouseLook 1

ObjectTemplate.create PlayerControlObject HeliCoPilot
ObjectTemplate.addTemplate HeliCoPilotCamera
ObjectTemplate.addTemplate HeliRearCamera

ObjectTemplate.create Camera HeliCoPilotCamera
ObjectTemplate.toggleMouseLook 1

ObjectTemplate.create Camera HeliRearCamera
ObjectTemplate.setMaxRotation 70/5/0
""")
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        report = Report(root="Heli", configuration="complex", lod=0)
        node = assembler.build_node(builder, "Heli", report)
        document = glb_document(builder.build([node]))
        views = {n["name"]: n["extras"]["cameraView"] for n in document["nodes"]
                 if "cameraView" in (n.get("extras") or {})}
        self.assertEqual({"HeliCamera": True, "HeliCoPilotCamera": True,
                          "HeliRearCamera": False},
                         {name: view["toggleMouseLook"] for name, view in views.items()})

    def test_the_look_carries_each_axis_sign_and_limits(self) -> None:
        # The held look's sense is the camera's pitch gain times the invert
        # box (MLK-13), and the servo's gain is sign(acceleration) x maxSpeed
        # with maxSpeed signed (GUN-2, lnxded 0x081d7866). Vanilla's BF109
        # and Spitfire write opposite accelerations and opposite maxSpeeds, so
        # they look the same way: the export must keep maxSpeed's sign or a
        # consumer reading `direction` alone inverts the BF109. These are the
        # shipped numbers. A camera that binds no look axis has no `look`.
        library = ObjectLibrary()
        library.add_con("Objects/Vehicles/Air/Test/Objects.con", """
ObjectTemplate.create PlayerControlObject Plane
ObjectTemplate.addTemplate BF109Camera
ObjectTemplate.addTemplate SpitfireCamera
ObjectTemplate.addTemplate FixedCamera

ObjectTemplate.create Camera BF109Camera
ObjectTemplate.setMinRotation -65/-40/0
ObjectTemplate.setMaxRotation 65/5/0
ObjectTemplate.setMaxSpeed 90/-90/0
ObjectTemplate.setAcceleration 5000/5000/0
ObjectTemplate.setInputToYaw c_PIMouseLookX
ObjectTemplate.setInputToPitch c_PIMouseLookY
ObjectTemplate.toggleMouseLook 1

ObjectTemplate.create Camera SpitfireCamera
ObjectTemplate.setMinRotation -70/-60/0
ObjectTemplate.setMaxRotation 70/1/0
ObjectTemplate.setMaxSpeed 90/90/0
ObjectTemplate.setAcceleration 5000/-5000/0
ObjectTemplate.setInputToYaw c_PIMouseLookX
ObjectTemplate.setInputToPitch c_PIMouseLookY
ObjectTemplate.toggleMouseLook 1

ObjectTemplate.create Camera FixedCamera
""")
        pool = ArchivePool()
        assembler = Assembler(pool, pool, pool, library)
        builder = gltf.GlbBuilder()
        report = Report(root="Plane", configuration="complex", lod=0)
        node = assembler.build_node(builder, "Plane", report)
        document = glb_document(builder.build([node]))
        views = {n["name"]: n["extras"]["cameraView"] for n in document["nodes"]
                 if "cameraView" in (n.get("extras") or {})}
        bf109 = views["BF109Camera"]["look"]["axes"]["pitch"]
        self.assertEqual(("c_PIMouseLookY", -40.0, 5.0, 1.0, 5000.0, -90.0),
                         (bf109["input"], bf109["min"], bf109["max"],
                          bf109["direction"], bf109["acceleration"], bf109["maxSpeed"]))
        spitfire = views["SpitfireCamera"]["look"]["axes"]
        self.assertEqual((-1.0, 1.0), (spitfire["pitch"]["direction"],
                                       spitfire["yaw"]["direction"]))

        def gain(axis: dict) -> float:
            return axis["direction"] * math.copysign(1.0, axis["maxSpeed"])

        self.assertEqual((-1.0, -1.0), (gain(bf109), gain(spitfire["pitch"])))
        self.assertNotIn("look", views["FixedCamera"])
        self.assertTrue(all("rig" not in (n.get("extras") or {})
                            for n in document["nodes"] if n["name"].endswith("Camera")))


if __name__ == "__main__":
    unittest.main()
