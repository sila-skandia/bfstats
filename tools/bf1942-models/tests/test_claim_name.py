"""A file written again under another spelling takes that spelling
(`bf42.portable.claim_name`).

On a case-insensitive disk a write keeps the file's first spelling, so the
manifest's name and the file's parted: FHSW's `isokaze` (the 24th CM pack's
Leyte_of_Kamikaze) was extracted over a hydrated `Isokaze.glb`, and the live
`Ho-Ri2`, `Blueranger` and `Kagero` rows named files the volume held only as
`Ho-ri2`, `BlueRanger` and `kagero` (2026-12-08). These run only where the
disk folds case; on a case-sensitive one the two spellings are two files and
nothing is renamed.
"""

# watches: nothing
# (its folder scans read temp, game-install or generated asset folders, not repo code; scripts/select_model_tests.py)

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from bf42 import glbgz, portable


def folds_case(directory: Path) -> bool:
    probe = directory / "Probe.case"
    probe.write_bytes(b"")
    try:
        return (directory / "probe.CASE").exists()
    finally:
        probe.unlink()


class ClaimNameTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_a_rewrite_takes_the_new_spelling_and_keeps_the_inode(self) -> None:
        if not folds_case(self.dir):
            self.skipTest("case-sensitive disk: the spellings are two files")
        old = self.dir / "Isokaze.glb"
        old.write_bytes(b"old")
        mirror = self.dir / "mirror.glb"
        os.link(old, mirror)
        target = portable.claim_name(self.dir / "isokaze.glb")
        target.write_bytes(b"new")
        self.assertEqual(["isokaze.glb", "mirror.glb"], sorted(os.listdir(self.dir)))
        self.assertEqual(b"new", mirror.read_bytes())

    def test_a_gz_written_beside_a_renamed_glb_is_renamed_too(self) -> None:
        if not folds_case(self.dir):
            self.skipTest("case-sensitive disk: the spellings are two files")
        (self.dir / "Kagero.glb.gz").write_bytes(b"stale")
        glb = self.dir / "kagero.glb"
        glb.write_bytes(b"glTF" + bytes(64))
        glbgz.ensure(glb)
        self.assertIn("kagero.glb.gz", os.listdir(self.dir))
        self.assertNotIn("Kagero.glb.gz", os.listdir(self.dir))

    def test_a_matching_or_absent_name_is_left_alone(self) -> None:
        same = self.dir / "Ho-Ri2.glb"
        same.write_bytes(b"x")
        self.assertEqual(same, portable.claim_name(same))
        self.assertEqual(["Ho-Ri2.glb"], os.listdir(self.dir))
        absent = portable.claim_name(self.dir / "Blueranger.glb")
        self.assertFalse(absent.exists())
        self.assertEqual(["Ho-Ri2.glb"], os.listdir(self.dir))


if __name__ == "__main__":
    unittest.main()
