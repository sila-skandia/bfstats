"""extract_ctf_props.py: what it exports and where it refuses to write."""

import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import extract_ctf_props as E  # noqa: E402
from extract_viewmodel import CTF_FLAG_BUNDLES  # noqa: E402


class Props(unittest.TestCase):
    def test_props_are_what_the_page_asks_for(self):
        # ctf-page.js FLAG_POLE and FLAG_BUNDLES, by way of extract_viewmodel.
        page = (Path(E.VIEWER) / "ctf-page.js").read_text()
        self.assertEqual("FlagPole", E.PROPS[0])
        for geometry, name in CTF_FLAG_BUNDLES.items():
            self.assertIn(name, E.PROPS)
            self.assertIn(f"{geometry}: '{name}'", page)

    def test_a_tree_without_the_pole_is_missing(self):
        with tempfile.TemporaryDirectory() as d:
            tree = Path(d)
            self.assertTrue(E.missing(tree))
            (tree / "FlagPole.glb").write_bytes(b"glTF")
            self.assertFalse(E.missing(tree))


class CopyIn(unittest.TestCase):
    def test_rewrites_through_the_inode(self):
        with tempfile.TemporaryDirectory() as d:
            src, dst, mirror = Path(d, "src"), Path(d, "dst"), Path(d, "mirror")
            src.write_bytes(b"new")
            dst.write_bytes(b"older bytes")
            os.link(dst, mirror)
            E.copy_in(src, dst)
            self.assertEqual(b"new", mirror.read_bytes())

    def test_refuses_a_link_into_the_remote_cache(self):
        with tempfile.TemporaryDirectory() as d:
            src, cached, dst = Path(d, "src"), Path(d, "cached"), Path(d, "dst")
            src.write_bytes(b"new")
            cached.write_bytes(b"live")
            dst.symlink_to(cached)
            with self.assertRaises(SystemExit):
                E.copy_in(src, dst)
            self.assertEqual(b"live", cached.read_bytes())


if __name__ == "__main__":
    unittest.main()
