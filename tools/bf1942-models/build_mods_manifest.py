#!/usr/bin/env python3
"""Write `viewer/models/mods.json` — the registry the three viewer pages switch on.

    python3 build_mods_manifest.py                 # scan ./viewer, write models/mods.json

Vanilla keeps the tree it has always had (`models/`, `maps/`, `models/poses/`)
because that tree is already published; a mod gets a sibling subtree under a
`mods/<id>/` folder in each of the two asset roots:

    viewer/models/mods.json        the registry, written by this script
    viewer/models/                 vanilla models.json, damage.json, *.glb
    viewer/models/thumbs/          vanilla browse thumbnails
    viewer/models/poses/           vanilla poses-matrix.json, *.pose.glb
    viewer/models/mods/eod/        EoD models.json, damage.json, *.glb
    viewer/models/mods/eod/thumbs/
    viewer/models/mods/eod/poses/  EoD poses-matrix.json, *.pose.glb
    viewer/maps/                   vanilla maps.json, <level>/scene.glb
    viewer/maps/_shared/sounds/    vanilla deduplicated samples (MP3)
    viewer/maps/mods/eod/          EoD maps.json, <level>/scene.glb
    viewer/maps/mods/eod/_shared/sounds/

Two properties fall out of that shape and both are the point:

* every extractor already takes `--out`, so a mod needs no new flag — it is
  `--mod EoD --out viewer/models/mods/eod`, and `models.json` / `maps.json` are
  written *inside* that directory by the same code that writes vanilla's;
* `viewer/models/mods/eod` and `viewer/maps/mods/eod` are each a self-contained
  subtree, so publishing a mod is the existing per-tree upload pointed one
  directory deeper. Nothing about vanilla moves.

One entry is not a tree: `community` is a view of vanilla's. A community map
(Strasbourg) is a vanilla level - it runs on the stock game, its archive goes
in vanilla's `levels/` and a bake writes it into `viewer/maps` like any other -
so it shares every vanilla asset. Its entry carries `tree: "bf1942"`, vanilla's
paths and a `levels` list: the rows of vanilla's `maps.json` that are not one
of the 23 the game ships (`RETAIL_LEVELS`). The menu lists filter on that list
(`viewer/mods.js` `menuLevels`), so a community map shows under Community Maps
and not in vanilla's Instant Battle. See `features/community-maps`.

This script only records what is on disk. A mod with no `maps.json` gets a zero
count for the Maps tab and the pages drop it from that tab's picker, which is
how production behaves before a mod's assets have been uploaded.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent

# Display names for the Refractor mods this pipeline can reach. A folder not
# listed here still works; it just shows under its own directory name.
MOD_NAMES = {
    "bf1942": ("Battlefield 1942", "BF1942"),
    "eod": ("Eve of Destruction", "EoD"),
    "desertcombat": ("Desert Combat", "DC"),
    "dc_final": ("Desert Combat Final", "DC Final"),
    "fh": ("Forgotten Hope", "FH"),
    "fhsw": ("Forgotten Hope: Secret Weapon", "FHSW"),
    # `game.SetCustomGameName FHSWEurope` in its own init.con.
    "fhsweurope": ("FHSWEurope", "FHSWEurope"),
    "gcmod": ("Galactic Conquest", "GC"),
    "bf1918": ("Battlefield 1918", "BF1918"),
    "interstate": ("Interstate '82", "I82"),
    "finnwars": ("FinnWars", "FinnWars"),
    "infantry": ("Infantry", "Infantry"),
    "xpack1": ("The Road to Rome", "RtR"),
    "xpack2": ("Secret Weapons of WWII", "SWoWWII"),
    "community": ("Community Maps", "Community"),
}

# (version, url, info) for the Custom Game dialog - see
# `extract_custom_game_layout.py`, which decodes the dialog's chrome but not
# this table. Each mod's own `init.con` sets these with
# `game.setCustomGameVersion` / `...Url` / `...Info` (case and the leading
# `set` both drift between mods); `...Info` is sometimes a literal string and
# sometimes a `lexiconAll.dat` key in that mod's own lexicon, resolved by
# hand here. Vanilla ships no `setCustomGameInfo` at all - the real game
# falls back to `menu/CustomGameMenu`'s own placeholder text, which is
# editor lorem ipsum DICE never replaced, so a real line is written for it
# here instead of reproducing that.
MOD_INFO = {
    "bf1942": ("1.61", "http://www.battlefield1942.com",
              "The original game: 23 maps across five theaters."),
    "eod": ("2.50", "http://www.eodmod.com",
            "Gooooooooooooood Morning Vietnaaaaaaaaaaaam !"),
    "desertcombat": ("0.7", "http://www.DesertCombat.com",
                     "Developed by Trauma Studios, Inc."),
    # DC Final's `game.setCustomGameUrl` is a sentence, not an address: the
    # dialog prints it as the game does, and VISIT WEB PAGE stays off for
    # it (`viewer/play/mod-picker.js` `webAddress`). Without it the line
    # fell back to the layout's own vanilla `battlefield1942.com`.
    "dc_final": ("0.8", "The final installment....",
                 "The final installment of Desert Combat."),
    "fh": ("0.7", "http://www.fhmod.org", None),
    # 0.81, the build the trees are extracted from (0.73 was copied from an
    # older install and outlived it): `tests/test_build_mods_manifest.py`
    # reads each installed mod's `init.con` and fails when a version here
    # no longer matches it.
    "fhsw": ("0.81", "https://wbmuse.blog89.fc2.com/", None),
    # 0.84 and the URL are FHSWEurope's own init.con (`game.setCustomGameVersion`,
    # `setCustomGameUrl`, `setCustomGameInfo "FHSWEurope"`). It ships a
    # serverInfo.dds of its own, but retail's Custom Game row draws FHSW's
    # (the blue H, no purple cross), so the picker's icon is
    # icons/mods/fhsweurope.png, a copy of FHSW's serverInfo.dds decode.
    "fhsweurope": ("0.84", "http://wbmuse.blog89.fc2.com/", "FHSWEurope"),
    "gcmod": ("8.5", "http://www.galacticconquest.rf.gd",
             "It is a period of civil war. The Galactic Empire faces a "
             "constant threat from Rebel forces, who wish to bring freedom "
             "to all those oppressed by the Empire."),
    "bf1918": ("3.4b", "https://www.moddb.com/mods/battlefield-1918", None),
    "interstate": ("1.8", "http://www.bf1982.com", "Shoot or Race"),
    # FinnWars' own init.con (`game.setCustomGameVersion 1.92d`, ...Url, ...Info).
    "finnwars": ("1.92d", "https://finnwarsmod.fi",
                 "Brings Winter War, Continuation War and the Lapland War to BF42"),
    # The two-map description in init.con predates the custom maps in 1.3.
    "infantry": ("1.3", "http://www.infantrymod.com",
                 "Infantry combat for 4-on-4 to 6-on-6 matches under ClanBase rules."),
    "xpack1": ("1.6", "http://www.battlefield1942.com", None),
    "xpack2": ("1.6", "http://www.battlefield1942.com", None),
    # Not a mod: maps the community made for the stock game, so the version
    # is vanilla's and the address is the stats site that hosts the viewer.
    "community": ("1.61", "https://bfstats.io",
                  "Maps made by the community for the original game."),
}

#: The levels vanilla's own `levels/` ships, lower-cased. Anything else baked
#: into vanilla's tree is a community map. Fixed: retail BF1942 is not patched
#: any more, and a 1.61 install has exactly these 23.
RETAIL_LEVELS = frozenset({
    "aberdeen", "battle_of_britain", "battle_of_the_bulge", "battleaxe",
    "berlin", "bocage", "coral_sea", "el_alamein", "gazala", "guadalcanal",
    "invasion_of_the_philippines", "iwo_jima", "kasserine_pass", "kharkov",
    "kursk", "liberation_of_caen", "market_garden", "midway", "omaha_beach",
    "stalingrad", "tobruk", "truk", "wake",
})

#: The view's id, and the tree it views.
COMMUNITY_ID = "community"


_VERSION_LINE = re.compile(r"^\s*game\.(?:set)?customGameVersion\s+(\S+)", re.I | re.M)


def installed_version(game_dir: Path, mod_id: str) -> str | None:
    """The version a mod's own `init.con` declares, or None when the mod is
    not installed under `game_dir` (or says nothing).

    The word is `game.setCustomGameVersion` in most mods and
    `game.customGameVersion` in XPack2, in any letter case; the folder's
    case drifts too (`DC_Final`, `bf1918`).
    """
    mods = Path(game_dir) / "Mods"
    if not mods.is_dir():
        return None
    for folder in mods.iterdir():
        if folder.name.lower() != mod_id.lower() or not folder.is_dir():
            continue
        for init in folder.iterdir():
            if init.name.lower() == "init.con":
                found = _VERSION_LINE.search(init.read_text(errors="replace"))
                return found.group(1).strip('"') if found else None
    return None


def _count(path: Path, key: str | None = None) -> int:
    """Entries in a manifest file, or 0 if it is absent or unreadable."""
    if not path.is_file():
        return 0
    try:
        data = json.loads(path.read_text())
    except (json.JSONDecodeError, OSError):
        return 0
    if key is not None:
        data = data.get(key, [])
    return len(data) if isinstance(data, (list, dict)) else 0


def describe(mod_id: str, models_dir: Path, maps_dir: Path, viewer: Path | None = None) -> dict:
    name, short = MOD_NAMES.get(mod_id, (mod_id, mod_id))
    poses_dir = models_dir / "poses"
    entry = {
        "id": mod_id,
        "name": name,
        "short": short,
        "paths": {
            "models": models_dir.as_posix(),
            "maps": maps_dir.as_posix(),
            "poses": poses_dir.as_posix(),
        },
    }
    version, url, info = MOD_INFO.get(mod_id, (None, None, None))
    if version:
        entry["version"] = version
    if url:
        entry["url"] = url
    if info:
        entry["info"] = info
    if viewer is not None:
        mod_icon = models_dir / "icon.png"
        static_icon = Path("icons") / "mods" / f"{mod_id}.png"
        if (viewer / mod_icon).is_file():
            entry["icon"] = mod_icon.as_posix()
        elif (viewer / static_icon).is_file():
            entry["icon"] = static_icon.as_posix()
    return entry


def _level_names(maps_json: Path) -> list[str]:
    """The `name` of every row in a `maps.json`, or [] when it is unreadable."""
    try:
        rows = json.loads(maps_json.read_text())
    except (OSError, json.JSONDecodeError):
        return []
    return [str(r["name"]) for r in rows if isinstance(r, dict) and r.get("name")]


def community_levels(viewer: Path) -> list[str]:
    """Vanilla's baked levels that the retail game does not ship, by name."""
    names = _level_names(viewer / "maps" / "maps.json")
    return sorted((n for n in names if n.lower() not in RETAIL_LEVELS), key=str.lower)


def describe_community(viewer: Path, levels: list[str]) -> dict:
    """The Community Maps view: vanilla's paths, its own icon and level list."""
    entry = describe(COMMUNITY_ID, Path("models"), Path("maps"), viewer)
    # describe() looks for `models/icon.png` first, which is vanilla's
    # folder; the view's icon is only ever the static one.
    static_icon = Path("icons") / "mods" / f"{COMMUNITY_ID}.png"
    entry.pop("icon", None)
    if (viewer / static_icon).is_file():
        entry["icon"] = static_icon.as_posix()
    entry["tree"] = "bf1942"
    entry["levels"] = levels
    return entry


def scan(viewer: Path) -> list[dict]:
    """Vanilla first, then every mod subtree under either asset root, then the
    Community Maps view when vanilla's tree holds a level retail does not."""
    entries: list[dict] = [describe("bf1942", Path("models"), Path("maps"), viewer)]

    ids: list[str] = []
    for root in (viewer / "models" / "mods", viewer / "maps" / "mods"):
        if not root.is_dir():
            continue
        for child in sorted(root.iterdir()):
            # `community` is a view of vanilla's tree, never a tree: a
            # `maps/mods/community/` folder (an on-demand fetch made one on
            # the Mac) must not add a second, empty `community` row, which
            # `mods.js` finds first by id.
            if child.is_dir() and child.name.lower() not in ids \
                    and child.name.lower() != COMMUNITY_ID:
                ids.append(child.name.lower())
    for mod_id in sorted(ids):
        entries.append(describe(
            mod_id,
            Path("models") / "mods" / mod_id,
            Path("maps") / "mods" / mod_id,
            viewer,
        ))

    for entry in entries:
        paths = entry["paths"]
        entry["counts"] = {
            "models": _count(viewer / paths["models"] / "models.json"),
            "maps": _count(viewer / paths["maps"] / "maps.json"),
            "poses": _count(viewer / paths["poses"] / "poses-matrix.json", "pairs"),
        }

    community = community_levels(viewer)
    if community:
        # Vanilla's Maps count is the levels its own list shows.
        entries[0]["counts"]["maps"] -= len(community)
        view = describe_community(viewer, community)
        # Maps only: its models and poses are vanilla's, and a second copy of
        # them in the Models and Poses pickers would be noise.
        view["counts"] = {"models": 0, "maps": len(community), "poses": 0}
        entries.append(view)
    return entries


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--viewer", type=Path, default=HERE / "viewer")
    args = ap.parse_args()

    viewer = args.viewer.expanduser()
    if not viewer.is_dir():
        sys.exit(f"viewer dir not found: {viewer}")

    mods = scan(viewer)
    # On the assets volume, not at the viewer root. The mesh image bakes in
    # everything under `viewer/` *except* `models/` and `maps/`, which the
    # Deployment replaces with PVC subPath mounts — so a file at the root can
    # only change on an image build, while the registry has to change when
    # assets are uploaded. `models/` is the mount both the Models and the Poses
    # tabs already read, so the registry rides along with the models upload.
    (viewer / "models").mkdir(parents=True, exist_ok=True)
    (viewer / "models" / "mods.json").write_text(
        json.dumps({"mods": mods}, indent=2) + "\n")
    for entry in mods:
        counts = entry["counts"]
        print(f"{entry['id']:14s} {counts['models']:5d} models "
              f"{counts['maps']:4d} maps {counts['poses']:5d} poses",
              file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
