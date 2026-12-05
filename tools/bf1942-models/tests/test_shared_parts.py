"""A vehicle sound table's repeated parts, written once: `shared_parts.py`,
the extractor's `dump_table` / `read_table`, and the page's
`unpackSharedTable` (vehicle-audio.js) under node.

features/replay-performance, "A phone's memory". The sentence these tests
defend:

    every part of the table that stands in two or more places is written
    once, and the table read back, by the tools or by the page, is the one
    the extractor built, each shared part one object wherever it stands;
    a table written before is read as it always was.
"""

# watches: nothing
# (its folder scan reads the generated maps trees, not repo code; scripts/select_model_tests.py)
from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(ROOT))

import shared_parts as sp  # noqa: E402

HARNESS = HERE / "shared_parts_harness.mjs"
MAPS = ROOT / "viewer" / "maps"


def layer(file: str, volume: float = 1.0) -> dict:
    return {"file": f"../_shared/sounds/{file}", "loop": False, "volume": volume, "minDistance": 30.0,
            "modulators": [{"dest": "volume", "source": "distance", "envelope": "ramp",
                            "params": [100.0, 170.0, 1.0, -1.0]}]}


MG = [layer("mg42.mp3"), layer("mg42_tail.mp3", 0.5)]
RELEASE = {"2": [layer("rifle-distance1.mp3")], "3": [layer("patronrelease.mp3", 0.6)]}


def table() -> dict:
    """Three tanks: two with the same MG and its release, one with its own;
    numbers 1, 1.0 and True where JSON tells them apart."""
    return {"mod": "fhsweurope", "vehicles": [
        {"template": "PanzerIV", "engine": "PanzerIV_Engine", "level": "high", "layers": [layer("pz4.mp3")],
         "weapons": [{"fireArms": "PanzerIV_MG", "layers": [dict(x) for x in MG], "release": json.loads(json.dumps(RELEASE))}]},
        {"template": "StuG", "engine": "StuG_Engine", "level": "high", "layers": [layer("stug.mp3")],
         "weapons": [{"fireArms": "StuG_MG", "layers": [dict(x) for x in MG], "release": json.loads(json.dumps(RELEASE))}]},
        {"template": "Sherman", "engine": None, "level": "high", "layers": [],
         "weapons": [{"fireArms": "Browning", "layers": [layer("30cal.mp3")],
                      "numbers": [{"a": 1, "b": 1.0, "c": True, "d": "a part long enough to share"},
                                  {"a": 1.0, "b": 1, "c": 1, "d": "a part long enough to share"}]}]},
    ]}


def refs(value) -> list[int]:
    return [int(m) for m in re.findall(r'\{"\$":(\d+)\}', json.dumps(value, separators=(",", ":")))]


class PackTests(unittest.TestCase):
    def setUp(self) -> None:
        self.doc = table()
        self.packed = sp.pack_shared(self.doc)

    def test_it_reads_back_as_it_was_built(self) -> None:
        self.assertEqual(self.doc, sp.unpack_shared(self.packed))
        self.assertEqual(json.dumps(self.doc), json.dumps(sp.unpack_shared(json.loads(json.dumps(self.packed)))))

    def test_a_repeated_part_is_written_once(self) -> None:
        text = json.dumps(self.packed)
        self.assertEqual(1, text.count("mg42_tail.mp3"))
        self.assertEqual(1, text.count("patronrelease.mp3"))
        # The distance ramp every layer carries, once.
        self.assertEqual(1, text.count("170.0"))
        # Both MG guns' layer lists and releases are one entry each.
        first, second = (v["weapons"][0] for v in self.packed["vehicles"][:2])
        self.assertEqual(first["layers"], second["layers"])
        self.assertEqual(first["release"], second["release"])
        self.assertEqual(["$"], list(first["layers"]))

    def test_a_part_once_or_short_stays_where_it_stands(self) -> None:
        sherman = self.packed["vehicles"][2]
        self.assertEqual("Sherman", sherman["template"])
        self.assertEqual([], sherman["layers"])
        self.assertEqual("../_shared/sounds/30cal.mp3", sherman["weapons"][0]["layers"][0]["file"])
        # 1, 1.0 and True are three values: the two `numbers` rows differ.
        rows = sherman["weapons"][0]["numbers"]
        self.assertEqual([1, 1.0, True], [rows[0]["a"], rows[0]["b"], rows[0]["c"]])
        self.assertIs(type(rows[0]["b"]), float)
        self.assertIs(type(rows[0]["c"]), bool)
        self.assertNotEqual(json.dumps(rows[0]), json.dumps(rows[1]))
        # A short repeated part: none of the `params` lists are shared.
        for entry in self.packed["shared"]:
            self.assertGreaterEqual(len(json.dumps(sp.unpack_shared({"shared": self.packed["shared"],
                                                                      "x": entry})["x"],
                                                   separators=(",", ":"))), sp.SHARED_MIN_BYTES)

    def test_an_entry_refers_only_to_entries_before_it(self) -> None:
        for i, entry in enumerate(self.packed["shared"]):
            self.assertTrue(all(n < i for n in refs(entry)), (i, refs(entry)))
        self.assertTrue(all(n < len(self.packed["shared"]) for n in refs(self.packed["vehicles"])))

    def test_a_table_written_before_is_read_as_it_was(self) -> None:
        self.assertIs(self.doc, sp.unpack_shared(self.doc))
        self.assertEqual({"mod": "x", "vehicles": [], "shared": []}, sp.pack_shared({"mod": "x", "vehicles": []}))

    def test_the_extractor_writes_it_packed_and_reads_it_back(self) -> None:
        import extract_vehicle_sounds as evs
        text = evs.dump_table(self.doc)
        self.assertIn('"shared":', text)
        self.assertNotIn("\n ", text)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / evs.TABLE_NAME
            path.write_text(text)
            self.assertEqual(self.doc, evs.read_table(path))
            # A table written before it was packed, as it was.
            path.write_text(evs.dump(self.doc))
            self.assertEqual(self.doc, evs.read_table(path))


@unittest.skipIf(shutil.which("node") is None, "node is not installed")
class PageReaderTests(unittest.TestCase):
    def run_page(self, doc: dict) -> dict:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "vehicle-sounds.json"
            path.write_text(json.dumps(doc, separators=(",", ":")))
            proc = subprocess.run(["node", str(HARNESS), str(path)], capture_output=True, text=True, timeout=120)
        if proc.returncode != 0:
            raise AssertionError(proc.stderr)
        return json.loads(proc.stdout)

    def test_the_page_puts_back_what_the_extractor_built(self) -> None:
        out = self.run_page(sp.pack_shared(table()))
        self.assertEqual(table(), out["doc"])
        # Each shared part one object, wherever it stands.
        self.assertTrue(out["sameLayers"])
        self.assertTrue(out["sameRelease"])

    def test_the_page_reads_a_table_written_before_as_it_was(self) -> None:
        out = self.run_page(table())
        self.assertEqual(table(), out["doc"])
        self.assertFalse(out["sameLayers"])


class TreeTableTests(unittest.TestCase):
    """The tables in this machine's maps trees, whichever way they are
    written: each packs to what reads back as it."""

    def test_every_tree_table_round_trips(self) -> None:
        paths = sorted(MAPS.glob("_shared/vehicle-sounds.json")) + sorted(MAPS.glob("mods/*/_shared/vehicle-sounds.json"))
        paths = [p for p in paths if p.is_file()][:3]
        if not paths:
            self.skipTest("no maps tree here")
        for path in paths:
            with self.subTest(str(path.relative_to(MAPS))):
                doc = sp.read_packed(path)
                again = sp.unpack_shared(json.loads(json.dumps(sp.pack_shared(doc))))
                self.assertEqual(json.dumps(doc), json.dumps(again))


if __name__ == "__main__":
    unittest.main()
