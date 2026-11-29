#!/usr/bin/env python3
"""Export the Capture the Flag props into a mod's models tree, from its own chain.

    python3 extract_ctf_props.py --mod dc_final
    python3 extract_ctf_props.py --all
    python3 extract_ctf_props.py --all --check      # list trees missing or stale, write nothing

The CTF page (`viewer/ctf-page.js` `modelCandidates`) stands a flag base on
`FlagPole` and dresses its flag in the `Animated<Nation>Flag` bundle its
geometry names, from the level's mod tree first and vanilla's second. Those
templates are not catalogue entries (`extract_all.select_templates` never
picks them), so a tree built by the recipe has none, and every CTF level of
the mod fell through to vanilla's.

That is not cosmetic. Every cloth samples one atlas, `texture/flags_o`, and a
mod repaints it: DesertCombat's has the Iraqi flag in the Soviet and German
slots and a modern US flag in the American one. DC Final's Al Nas declares
`SovietFlag` (`flagso_m1`) for the Iraqi side, so the replay flew the
hammer and sickle where the game flies the Iraqi flag (2026-11-29).

Why not `extract_models.py --out <the tree>`: it rewrites the tree's
`models.json` with only the templates of its own run. This exports into a
scratch folder and copies the glbs and their reports in, each through its own
inode (the hard-link mirrors see it), then moves their textures into the
shared store and writes the `.glb.gz` (`optimise_mesh.py`). `models.json` is
not touched: the props are fetched by name (`audit_mod.py` knows them).

The cloth comes out posed on the mod's own rig (`bf42/flagcloth.py`), so a
re-run also replaces a raw authoring sheet exported before 2026-10-10 (the
live desertcombat tree carried those until 2026-11-29).
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
VIEWER = HERE / "viewer"
sys.path.insert(0, str(HERE))

from extract_models import DEFAULT_GAME_DIR  # noqa: E402
from extract_viewmodel import CTF_FLAG_BUNDLES, CTF_FLAG_POLE  # noqa: E402

# Every prop the page can ask for. A chain that does not declare one (no
# `AnimatedItFlag` before Road to Rome) is skipped by the exporter, and the
# page then takes vanilla's, which is the only one there is.
PROPS: tuple[str, ...] = (CTF_FLAG_POLE, *dict.fromkeys(CTF_FLAG_BUNDLES.values()))
def tree_of(mod_id: str) -> Path:
    """The models tree a mod id names (`bf1942` is vanilla's own)."""
    return VIEWER / "models" if mod_id == "bf1942" else VIEWER / "models" / "mods" / mod_id


def missing(tree: Path) -> bool:
    """Whether a tree has no CTF props at all. Which bundles a chain declares
    is the chain's own business (bf1918 has no AnimatedSoFlag, GCMOD flies its
    own cloths on its own rig), so the pole, which every chain has, is the
    test."""
    return not (tree / f"{CTF_FLAG_POLE}.glb").exists()


def copy_in(src: Path, dst: Path) -> None:
    """Write `src`'s bytes into `dst` through its own inode when it exists.

    A link is refused: vanilla's tree in a checkout is a mirror whose glbs
    link into the remote cache (`bf42/remote_scene.py`), and writing through
    one rewrites the cached copy of the live file."""
    if dst.is_symlink():
        sys.exit(f"{dst} is a link ({dst.resolve()}): this tree is a mirror, not a build")
    if dst.exists():
        with open(dst, "r+b") as handle:
            handle.write(src.read_bytes())
            handle.truncate()
    else:
        shutil.copyfile(src, dst)


def export(mod_id: str, install: str, game_dir: Path) -> list[str]:
    """Export the props from `install`'s chain into `mod_id`'s tree."""
    tree = tree_of(mod_id)
    if not tree.is_dir():
        sys.exit(f"{tree}: no models tree for {mod_id}")
    with tempfile.TemporaryDirectory(prefix="ctf-props-") as scratch:
        out = Path(scratch)
        subprocess.run([sys.executable, str(HERE / "extract_models.py"), *PROPS,
                        "--game-dir", str(game_dir), "--mod", install,
                        "--out", str(out), "--no-optimise"])
        # Non-zero also means a bundle the chain never declares (bf1918 has
        # no AnimatedSoFlag); what it did write is kept, and the page takes
        # vanilla's for the rest. Nothing written at all is a failure.
        written = []
        for name in PROPS:
            glb = out / f"{name}.glb"
            if not glb.is_file():
                continue
            copy_in(glb, tree / glb.name)
            report = out / f"{name}.report.json"
            if report.is_file():
                copy_in(report, tree / report.name)
            written.append(tree / glb.name)
    if not written:
        sys.exit(f"{mod_id}: the exporter wrote no CTF props")
    if written:
        from optimise_mesh import mesh_root_of, run
        failures = run(written, mesh_root_of(tree), jobs=4)
        if failures:
            sys.exit(f"{mod_id}: {failures} props failed to optimise")
    return [p.name for p in written]


def main() -> int:
    from mod_pipeline import MODS, resolve_mod
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--mod", action="append", default=[],
                    help="tree id or install folder (repeatable); `bf1942` is vanilla")
    ap.add_argument("--all", action="store_true",
                    help="every registered mod with a models tree (not vanilla: a "
                         "checkout's vanilla tree is a mirror of the live one)")
    ap.add_argument("--check", action="store_true",
                    help="report trees with no CTF props; write nothing; exit 1 if any")
    ap.add_argument("--game-dir", type=Path, default=DEFAULT_GAME_DIR)
    args = ap.parse_args()

    targets: list[tuple[str, str]] = []
    if args.all:
        targets += [(c.id, c.install) for c in MODS.values() if tree_of(c.id).is_dir()]
    for arg in args.mod:
        if arg.lower() == "bf1942":
            targets.append(("bf1942", "bf1942"))
        else:
            cfg = resolve_mod(arg)
            targets.append((cfg.id, cfg.install))
    if not targets:
        ap.error("name a --mod or pass --all")

    bad = 0
    for mod_id, install in dict.fromkeys(targets):
        if args.check:
            lacks = missing(tree_of(mod_id))
            print(f"{mod_id}: {'no CTF props' if lacks else 'ok'}")
            bad += lacks
            continue
        names = export(mod_id, install, args.game_dir.expanduser())
        print(f"{mod_id}: {len(names)} props -> {tree_of(mod_id)}", file=sys.stderr)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
