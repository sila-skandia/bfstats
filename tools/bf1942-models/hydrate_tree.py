#!/usr/bin/env python3
"""Bring a thin local mod tree up to what the assets volume holds.

A checkout that never extracted a mod whole (this Mac's FHSW tree: 934 of
4,091 model glbs, 129 of 140 level scenes absent, `scene.json` and `load.webp`
symlinked into `serve_viewer.py`'s remote cache) cannot run the pipeline on it.
Several steps merge into whole-tree files from what is on disk:
`extract_loadouts.py --delta` into `loadouts.json`, `extract_viewmodel.py
--delta` and `extract_pose.py --delta` rebuild their indexes from the
directory, `extract_dogfight_arenas.py` and the level-skins pass read every
level's scene. A run over a thin tree writes manifests that name only the
levels it could see, and publishing them takes the rest off the live site.

This tool lists the volume (read-only, through the publisher's filebrowser
pod path) and downloads, from mesh.bfstats.io, every file the local tree
lacks. A symlink is replaced by a real file, because a step writing through it
would write into the remote cache. A local file whose size differs from the
volume's is left alone unless the volume's copy is newer and
`--take-newer` is given: a newer local file is another session's unpublished
work. Local-only files are never touched.

    python3 hydrate_tree.py --mod fhsw --dry-run
    python3 hydrate_tree.py --mod fhsw --take-newer -j 16

Downloads carry a cache-buster (the edge keeps a JSON for a day), are checked
against the listing's size, written atomically, and stamped with the volume's
mtime. Run it before `mod_pipeline.py` and while no extractor writes the tree.
"""

from __future__ import annotations

import argparse
import gzip
import importlib.util
import os
import secrets
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
VIEWER = HERE / "viewer"
BASE_URL = "https://mesh.bfstats.io"


def _publisher():
    spec = importlib.util.spec_from_file_location("publish_mesh_delta",
                                                  REPO / "scripts" / "publish-mesh-delta.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def tree_paths(mod: str, trees: list[str]) -> list[str]:
    """`models/mods/<id>` and `maps/mods/<id>`; vanilla is the tree roots."""
    if mod in ("bf1942", "vanilla"):
        return list(trees)
    return [f"{t}/mods/{mod}" for t in trees]


def listing(volume, tree: str) -> dict[str, tuple[int, int]]:
    """`rel -> (size, mtime)` of every file under the volume's tree, count-checked."""
    dest = f"/mnt/assets/mesh/{tree}"
    tmp = f"/tmp/hydrate-{tree.replace('/', '-')}-{os.getpid()}-{secrets.token_hex(4)}.txt"
    counted = volume.run("sh", "-c", f"cd '{dest}' && find . -type f -exec stat -c '%s %Y %n' {{}} + > {tmp}; "
                                     f"wc -l < {tmp}", text=True).stdout.strip()
    gz = f"{tmp}.gz"
    size = int(volume.run("sh", "-c", f"gzip -c {tmp} > {gz}; rm -f {tmp}; wc -c < {gz}",
                          text=True).stdout.strip() or 0)
    raw = bytearray()
    while len(raw) < size:
        want = min(4 << 20, size - len(raw))
        part = volume.run("sh", "-c", f"tail -c +{len(raw) + 1} {gz} | head -c {want}").stdout
        if not part:
            break
        raw.extend(part)
    volume.run("sh", "-c", f"rm -f {gz}")
    lines = gzip.decompress(bytes(raw)).decode("utf-8", "replace").splitlines() if raw else []
    if not counted or str(len(lines)) != counted:
        sys.exit(f"{tree}: listing arrived short ({len(lines)} of {counted or '?'} lines); try again")
    out: dict[str, tuple[int, int]] = {}
    for line in lines:
        size_s, mtime_s, name = line.split(" ", 2)
        out[name[2:] if name.startswith("./") else name] = (int(size_s), int(mtime_s))
    return out


def case_pairs(names) -> set[str]:
    """The names that share their lower-cased spelling with another name.

    The retail engine resolves files and templates case-blind (ledger LOAD-1),
    so a Linux extraction can write one asset under two spellings
    (`PassengerInKubelWagen`, `PassengerInKubelwagen`). On macOS's default
    APFS they are one file: whichever was written last."""
    seen: dict[str, list[str]] = {}
    for n in names:
        seen.setdefault(n.lower(), []).append(n)
    return {n for group in seen.values() if len(group) > 1 for n in group}


SAME_SIZE_REFETCH_MAX = 64 << 20   # a same-size file newer on the volume is re-read up to this size


def plan(tree: str, remote: dict[str, tuple[int, int]], take_newer: bool,
         keep: frozenset[str] = frozenset()) -> dict[str, list]:
    """Sort each volume file into fetch / unlink-and-fetch / differs / same.

    Size alone misses a manifest rewritten at the same length (FHSW's
    `models.json`: 391 shas moved, not one byte of length), so a same-size
    file the volume holds newer counts as newer when it is small enough to
    re-read. `keep` names `<tree>/<rel>` paths left as they are."""
    root = VIEWER / tree
    out: dict[str, list] = {"missing": [], "symlink": [], "newer_volume": [],
                            "newer_local": [], "same": [], "kept": [], "case_pair": []}
    folded = case_pairs(remote)
    for rel, (size, mtime) in remote.items():
        p = root / rel
        if f"{tree}/{rel}" in keep:
            out["kept"].append(rel)
        elif rel in folded and p.exists() and not p.is_symlink():
            # The volume (Linux) holds this name and another differing only in
            # case; a case-insensitive disk holds one file for both, so the
            # pair is never "same" and must not be fetched round in a circle.
            out["case_pair"].append(rel)
        elif p.is_symlink():
            out["symlink"].append(rel)
        elif not p.exists():
            out["missing"].append(rel)
        else:
            st = p.stat()
            newer = mtime > st.st_mtime + 2
            if st.st_size == size and not (newer and size <= SAME_SIZE_REFETCH_MAX):
                out["same"].append(rel)
            elif newer:
                out["newer_volume"].append(rel)
            else:
                out["newer_local"].append(rel)
    out["fetch"] = out["missing"] + out["symlink"] + (out["newer_volume"] if take_newer else [])
    return out


def fetch(tree: str, rel: str, size: int, mtime: int, tries: int = 4) -> str | None:
    dest = VIEWER / tree / rel
    url = f"{BASE_URL}/{tree}/{urllib.request.quote(rel)}?hydrate={int(time.time())}"
    err = ""
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "bf42-hydrate/1"})
            with urllib.request.urlopen(req, timeout=120) as r:
                data = r.read()
            if len(data) != size:
                err = f"got {len(data)} bytes, listing says {size}"
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_name(f".{dest.name}.hydrate-{os.getpid()}")
            tmp.write_bytes(data)
            os.utime(tmp, (mtime, mtime))
            os.replace(tmp, dest)   # replaces a symlink itself, never its target
            return None
        except Exception as exc:  # noqa: BLE001 (network: retry, then report)
            err = str(exc)
            time.sleep(1.5 * (attempt + 1))
    return f"{tree}/{rel}: {err}"


def glb_image_uris(path: Path) -> list[str]:
    """The external image URIs in a glb's JSON chunk (none for embedded images)."""
    import json
    import struct
    try:
        with open(path, "rb") as f:
            head = f.read(20)
            if len(head) < 20 or head[:4] != b"glTF":
                return []
            n = struct.unpack_from("<I", head, 12)[0]
            doc = json.loads(f.read(n))
    except (OSError, ValueError):
        return []
    return [i["uri"] for i in doc.get("images", []) if "uri" in i and not i["uri"].startswith("data:")]


def missing_textures(trees: list[str]) -> list[str]:
    """Store paths (`textures/ab/<sha>.webp`) the trees' glbs name and the local store lacks.

    `optimise_mesh.py` refuses a glb whose URIs resolve to nothing, so a glb
    fetched without its textures stops the pipeline's `optimise` step."""
    store = (VIEWER / "textures").resolve()
    want: set[str] = set()
    for tree in trees:
        for glb in (VIEWER / tree).rglob("*.glb"):
            for uri in glb_image_uris(glb):
                target = (glb.parent / uri).resolve()
                if store in target.parents and not target.is_file():
                    want.add("textures/" + target.relative_to(store).as_posix())
    return sorted(want)


def fetch_texture(rel: str, tries: int = 4) -> str | None:
    dest = VIEWER / rel
    url = f"{BASE_URL}/{rel}"
    err = ""
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "bf42-hydrate/1"})
            with urllib.request.urlopen(req, timeout=120) as r:
                want = int(r.headers.get("Content-Length") or -1)
                data = r.read()
            if want >= 0 and len(data) != want:
                err = f"got {len(data)} of {want} bytes"
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_name(f".{dest.name}.hydrate-{os.getpid()}")
            tmp.write_bytes(data)
            os.replace(tmp, dest)
            return None
        except Exception as exc:  # noqa: BLE001
            err = str(exc)
            time.sleep(1.5 * (attempt + 1))
    return f"{rel}: {err}"


def store_named(model_tree: Path) -> dict[str, str]:
    """`per-tree path -> sha` for every glb a model tree's manifests record a blob for.

    The volume keeps most model, rig and pose glbs only as `glbs/<sha>.glb`
    (the per-tree copies were collected after `store_glbs.py`). A local tree
    must hold them under their own names all the same: `store_glbs.py` drops
    the sha of a row whose per-tree file is absent, and the viewmodel and
    kit-pose `--delta` passes keep only pairs whose glb is on disk."""
    import json
    out: dict[str, str] = {}
    try:
        rows = json.loads((model_tree / "models.json").read_text())
    except (OSError, ValueError):
        rows = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict):
            continue
        for key, sha_key in (("glb", "sha"), ("cockpit", "cockpitSha")):
            if isinstance(row.get(key), str) and row.get(sha_key):
                out[row[key]] = row[sha_key]
        for v in row.get("variants") or []:
            if isinstance(v, dict) and isinstance(v.get("glb"), str) and v.get("sha"):
                out[v["glb"]] = v["sha"]
    for sub, name in (("viewmodels", "index.json"), ("poses", "index.json")):
        try:
            doc = json.loads((model_tree / sub / name).read_text())
        except (OSError, ValueError):
            continue
        for rel, sha in ((doc.get("sha") or {}) if isinstance(doc, dict) else {}).items():
            out[f"{sub}/{rel}"] = sha
    return out


def file_sha(path: Path) -> str:
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def restore_from_store(model_tree: Path, rel: str, sha: str, tries: int = 4) -> str | None:
    """Write `glbs/<sha>.glb` (checked against its sha) and its `.glb.gz` under the per-tree name."""
    import hashlib
    dest = model_tree / rel
    err = ""
    for attempt in range(tries):
        try:
            blobs = {}
            for ext in (".glb", ".glb.gz"):
                req = urllib.request.Request(f"{BASE_URL}/glbs/{sha}{ext}",
                                             headers={"User-Agent": "bf42-hydrate/1"})
                with urllib.request.urlopen(req, timeout=180) as r:
                    blobs[ext] = r.read()
            if hashlib.sha256(blobs[".glb"]).hexdigest() != sha:
                err = "blob does not hash to its name"
                continue
            if gzip.decompress(blobs[".glb.gz"]) != blobs[".glb"]:
                err = "the store's .glb.gz is not its .glb"
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            for ext, data in blobs.items():
                target = dest.with_name(dest.name[:-4] + ext)
                tmp = target.with_name(f".{target.name}.hydrate-{os.getpid()}")
                tmp.write_bytes(data)
                os.replace(tmp, target)
            return None
        except Exception as exc:  # noqa: BLE001
            err = str(exc)
            time.sleep(1.5 * (attempt + 1))
    return f"{model_tree.name}/{rel} ({sha[:12]}): {err}"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--mod", required=True, help="tree id (fhsw, fhsweurope, ...) or bf1942")
    ap.add_argument("--trees", nargs="+", default=["models", "maps"], choices=["models", "maps"])
    ap.add_argument("--take-newer", action="store_true",
                    help="also replace a local file whose size differs when the volume's copy is newer")
    ap.add_argument("--keep", nargs="*", default=[],
                    help="`<tree>/<rel>` paths to leave as they are (e.g. maps/mods/fhsw/maps.json)")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("-j", "--jobs", type=int, default=12)
    ap.add_argument("--context", default=os.environ.get("KUBE_CONTEXT", "hetzner"))
    ap.add_argument("--namespace", default="bf42-stats")
    args = ap.parse_args()
    sys.stdout.reconfigure(line_buffering=True)   # progress reaches a log as it happens

    volume = _publisher().Volume(args.context, args.namespace)
    failures: list[str] = []
    for tree in tree_paths(args.mod, args.trees):
        remote = listing(volume, tree)
        p = plan(tree, remote, args.take_newer, frozenset(args.keep))
        nbytes = sum(remote[r][0] for r in p["fetch"])
        print(f"{tree}: {len(remote)} files on the volume; {len(p['same'])} same, "
              f"{len(p['missing'])} missing, {len(p['symlink'])} symlinks, "
              f"{len(p['newer_volume'])} newer on the volume"
              f"{'' if args.take_newer else ' (kept: no --take-newer)'}, "
              f"{len(p['newer_local'])} newer here (kept), {len(p['kept'])} kept by --keep, "
              f"{len(p['case_pair'])} in case pairs (one file here for each); "
              f"fetch {len(p['fetch'])} files, {nbytes / 1e9:.2f} GB")
        for rel in p["newer_local"][:20]:
            print(f"  kept, newer here: {rel}")
        if args.dry_run or not p["fetch"]:
            continue
        done = 0
        t0 = time.time()
        with ThreadPoolExecutor(max_workers=args.jobs) as pool:
            futs = [pool.submit(fetch, tree, rel, *remote[rel]) for rel in p["fetch"]]
            for f in as_completed(futs):
                done += 1
                if (e := f.result()):
                    failures.append(e)
                if done % 2000 == 0 or done == len(futs):
                    print(f"  {done}/{len(futs)}  {time.time() - t0:.0f} s", flush=True)
    # The per-tree copies of store-held glbs, under the names the manifests give.
    if "models" in args.trees:
        model_tree = VIEWER / tree_paths(args.mod, ["models"])[0]
        named = store_named(model_tree)
        folded = case_pairs(named)
        absent = {rel: sha for rel, sha in named.items() if not (model_tree / rel).is_file()}
        stale = {rel: sha for rel, sha in named.items()
                 if rel not in absent and rel not in folded and file_sha(model_tree / rel) != sha}
        print(f"store: {len(named)} per-tree glbs the manifests name by sha; "
              f"{len(absent)} absent here and {len(stale)} not the manifest's bytes, "
              f"restored from glbs/; {len(folded)} share a name with another but for case "
              f"(one file here for each pair)")
        absent.update(stale)
        if absent and not args.dry_run:
            done, t0 = 0, time.time()
            with ThreadPoolExecutor(max_workers=args.jobs) as pool:
                futs = [pool.submit(restore_from_store, model_tree, rel, sha)
                        for rel, sha in absent.items()]
                for f in as_completed(futs):
                    done += 1
                    if (e := f.result()):
                        failures.append(e)
                    if done % 2000 == 0 or done == len(futs):
                        print(f"  {done}/{len(futs)}  {time.time() - t0:.0f} s", flush=True)
    # The shared texture store: what the trees' glbs (fetched or not) point at.
    tex = missing_textures(tree_paths(args.mod, args.trees))
    print(f"textures: {len(tex)} store files the trees' glbs name are missing here")
    if tex and not args.dry_run:
        with ThreadPoolExecutor(max_workers=args.jobs) as pool:
            for f in as_completed([pool.submit(fetch_texture, rel) for rel in tex]):
                if (e := f.result()):
                    failures.append(e)
    for e in failures[:30]:
        print(f"FAILED {e}", file=sys.stderr)
    if failures:
        print(f"{len(failures)} files failed; re-run to retry them", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
