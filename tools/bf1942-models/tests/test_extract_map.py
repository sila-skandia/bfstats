# Gap 12 exporter regression: the shared defaultTexture.dds fallback and the
# dry gate, exercised through `build_scene` on a real level (the counting rule
# lives in test_level.py; this file pins what the EXPORTER emits).
import json
import struct
import unittest
from pathlib import Path

import sys  # noqa: E402
from pathlib import Path  # noqa: E402

# The modules under test sit beside the tests folder: put it on the path here
# rather than rely on an earlier test in the run having done so.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from bf42.level import (LevelInfo, decode_heightmap, find_level_archives,
                        load_level_files, parse_init_con, parse_terrain_con)
from bf42.con import ObjectLibrary
from bf42.rfa import ArchivePool
from bf42.terrain import default_patches
import extract_map  # noqa: E402
from extract_map import build_scene, level_assembler


def _game_files(level: str):
    game_dir = Path.home() / "bf1942-game"
    if not (game_dir / "Mods" / "bf1942").is_dir():
        return None
    return load_level_files(
        find_level_archives(game_dir, "bf1942", level), level)


def _level_state(files, level: str):
    info = LevelInfo(
        name=level,
        terrain=parse_terrain_con(files.read("Init/Terrain.con").decode("latin-1")))
    parse_init_con(files.read("Init.con").decode("latin-1"), info)
    heightmap = decode_heightmap(
        files.read("Heightmap.raw"), info.terrain.world_size,
        info.terrain.y_scale)
    return info, heightmap


def _texture_pool(game_dir: Path) -> ArchivePool:
    pool = ArchivePool()
    for name in ("texture.rfa", "texture_001.rfa"):
        path = game_dir / "Mods" / "bf1942" / "Archives" / name
        if path.exists():
            pool.add(path)
    return pool


def _material_names(glb: bytes) -> set[str]:
    clen = struct.unpack("<I", glb[12:16])[0]
    document = json.loads(glb[20:20 + clen])
    return {material.get("name", "") for material in document.get("materials", [])}


class DefaultTextureFallbackTests(unittest.TestCase):
    """Berlin ships no terrainDefault.dds and has sea: with the texture pool
    the uncovered patches fill with the SHARED texture and the dry gate skips
    the wet ones; without a pool nothing fills (today's behaviour, pre-Gap-12)."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.files = _game_files("Berlin")
        if cls.files is None:
            raise unittest.SkipTest("no BF1942 install")
        cls.info, cls.heightmap = _level_state(cls.files, "Berlin")
        cls.game_dir = Path.home() / "bf1942-game"

    def _build(self, textures) -> tuple[bytes, dict]:
        return build_scene(
            self.files, self.info, self.heightmap, None,
            max_texture=512, include_objects=False, textures=textures)

    def test_pool_fallback_fills_dry_patches_only(self) -> None:
        glb, report = self._build(_texture_pool(self.game_dir))

        self.assertGreater(report["terrain"]["defaultTiles"], 0)
        self.assertIn("textureDefault", _material_names(glb))

        total = len(default_patches(
            self.info.terrain, [(c, r) for c, r, _ in self.files.tiles()]))
        # Berlin has sea floor: the gate must leave SOME patches unfilled.
        self.assertLess(report["terrain"]["defaultTiles"], total)
        self.assertGreater(total - report["terrain"]["defaultTiles"], 0)

    def test_no_pool_means_no_fill(self) -> None:
        glb, report = self._build(None)

        self.assertEqual(0, report["terrain"]["defaultTiles"])
        self.assertNotIn("textureDefault", _material_names(glb))


class LevelAssemblerTests(unittest.TestCase):
    """A level bake is the one export that ships each mesh's LOD chain: the
    level loader lifts the rungs onto a `THREE.LOD` (`liftLods`), and every
    other consumer of an export would draw them on top of LOD 0."""

    def test_a_level_bake_asks_for_the_lod_chains(self) -> None:
        pool = ArchivePool()
        assembler = level_assembler(pool, pool, pool, ObjectLibrary(),
                                    max_texture=512, include_collision=True,
                                    lightmaps={})
        self.assertTrue(assembler.lod_chains)
        self.assertTrue(assembler.include_collision)


class StaticSpawnerHeldTests(unittest.TestCase):
    """A bare `ObjectSpawner` placed as a static stands its object up at round
    start (FinnWars' boulders and anti-tank obstacles, 2026-11-29)."""

    CON = """
ObjectTemplate.create PlayerControlObject rock_PCO
ObjectTemplate.geometry rock
ObjectTemplate.create ObjectSpawner rock
ObjectTemplate.setObjectTemplate 1 rock_PCO
ObjectTemplate.setObjectTemplate 2 rock_PCO
ObjectTemplate.holdObject 1
ObjectTemplate.minSpawnDelay 600
ObjectTemplate.maxSpawnDelay 600
ObjectTemplate.create ObjectSpawner late_rock
ObjectTemplate.setObjectTemplate 2 rock_PCO
ObjectTemplate.SpawnDelayAtStart 1
ObjectTemplate.create ObjectSpawner rock_pad
ObjectTemplate.setObjectTemplate 1 rock
"""

    def library(self):
        lib = ObjectLibrary()
        lib.add_con("objects/rock/Objects.con", self.CON)
        return lib

    def test_a_static_spawner_places_its_held_object_with_its_window(self):
        held = extract_map.static_spawner_held(self.library(), "Rock")
        self.assertEqual(held, ("rock_PCO", {"name": "rock", "minSpawnDelay": 600.0,
                                             "maxSpawnDelay": 600.0}))

    def test_a_spawner_that_waits_at_start_places_nothing(self):
        self.assertIsNone(extract_map.static_spawner_held(self.library(), "late_rock"))

    def test_a_template_that_is_not_a_spawner_is_left_alone(self):
        self.assertIsNone(extract_map.static_spawner_held(self.library(), "rock_PCO"))
        self.assertIsNone(extract_map.static_spawner_held(self.library(), "nothing"))
        self.assertIsNone(extract_map.static_spawner_held(None, "rock"))

    def test_a_pad_that_holds_a_spawner_resolves_through_it(self):
        lib = self.library()
        inner = extract_map.static_spawner_held(lib, "rock_pad")
        self.assertEqual(inner[0], "rock")
        self.assertEqual(extract_map.static_spawner_held(lib, inner[0])[0], "rock_PCO")


if __name__ == "__main__":
    unittest.main()
