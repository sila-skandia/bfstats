# Map dossier

Every BF1942 level ships the configuration the engine reads at load time inside its
`.rfa` archive, and it is plain text once the LZO segments are unpacked. It knows a
great deal the stats site did not: which two armies fight on a map, the tickets each
side starts with and how fast those bleed, which side the level designates the
attacker, where every flag sits, and what each side can put in the field.

None of that is in the live server feed. bflist reports team labels as `Axis` and
`Allied` and nothing more. So the dossier turns a map name into an actual briefing,
illustrated with the icons the game itself draws — national ensigns, kit bags, and a
vehicle icon per hull.

## Where things live

| | |
|---|---|
| Dossier extraction | [scripts/extract_map_dossiers.py](../../scripts/extract_map_dossiers.py) |
| Icon extraction | [scripts/extract_hud_assets.py](../../scripts/extract_hud_assets.py) |
| Dossiers on disk | `/mnt/data/assets/dossiers/<mod>/<map>.json` on the Hetzner PVC |
| Icons on disk | `/mnt/data/assets/hud/{vehicles,weapons}/<mod>/<key>.png` |
| In git | none, deliberately — `tournament-images/` is gitignored |
| Endpoint | `GET /stats/maps/{gameId}/{mapName}/dossier` |
| Resolver / service | [MapDossierResolver.cs](../../api/MapDossiers/MapDossierResolver.cs), [MapDossierService.cs](../../api/MapDossiers/MapDossierService.cs) |
| UI | [MmMapDossier.vue](../../ui/src/components/v4/MmMapDossier.vue), [MmMapDossierModal.vue](../../ui/src/components/v4/MmMapDossierModal.vue) |
| Tests | [tests/api/MapDossiers/](../../tests/api/MapDossiers/) |

Addressing matches the map images exactly — mod folder plus level folder, lowercased,
spaces folded to underscores — so the same `(gameId, mapName)` pair a server reports
addresses its picture and its dossier. See [bf1942-map-thumbnails](../bf1942-map-thumbnails/README.md).

## Where it surfaces

| Surface | How |
|---|---|
| Map drill-in (server details -> Maps -> a map) | inline, above the traffic stats |
| Landing page server table | click the map name in a row |
| Server details, "Now playing" | click the current map |

The two click targets open the same panel in a modal. `MmMapDossier` renders nothing at
all when a map has no briefing, which is what you want inline; the modal passes
`show-placeholders` so a reader who opened it deliberately gets a skeleton and then a
plain "no briefing for this map" rather than an empty dialog. It also passes
`hide-heading`, because the modal chrome already names what it is.

The landing page's map button stops click propagation — the row itself navigates to the
server, and the briefing must not trigger that too.

### Icon magnification

The game draws vehicle icons at 128x128 and the arsenal row shows them at about
fourteen pixels tall, so hovering a row promotes the *same file* out of flow at 112px —
no second request, no reflow, on an opaque plate anchored above the row so it never
covers the name it belongs to. Kit icons are 64px shown at 26 and scale on hover too.
Both are suppressed under `@media (hover: none)`, where an icon growing in place on tap
reads as broken layout rather than a preview. Nothing is available only on hover.

## What the level files give up

| Source file | What it yields |
|---|---|
| `Init.con`, with every level file it `run`s read where it runs it | `setTeamSkin` (the nationality), `setKit` (kit roles, one per slot, the last for a slot winning), `assaultTeam`, `setActiveCombatArea` (the rectangle the minimap art covers) |
| `Init/Terrain.con` | `worldSize`, the fallback framing for a level declaring no combat area |
| `Conquest.con` (the level's root script; `GameTypes/Conquest.con` only when it ships none) | starting tickets and the per-minute bleed, per team, at 16 players |
| `Conquest/ControlPoints.con` | each flag's name and world position |
| `Conquest/ControlPointTemplates.con` | who holds each flag at round start |
| `Conquest/ObjectSpawnTemplates.con` | what each spawner yields, per team |
| `Conquest/ObjectSpawns.con` | how many of each spawner the level places |
| `Objects*.rfa` layout, and the `PlayerControlObject`s each vehicle folder declares | whether a template is land, air, sea, an emplacement, or not materiel at all |

A level that ships no Conquest is read from the first mode it does ship
(`ObjectiveMode`, then `CTF`, `TDM`): the same files under that mode's folder, its root
script's tickets (Init.con's when the script sets none), and no bleed, since the panel
reads a bleed as "while outflagged".

Patch archives (`Wake_003.rfa`) override the base archive, so the extractor merges
them in filename order and lets the later file win — several maps had their tickets
retuned by a patch.

## Things that are not as simple as they look

**The tickets come from the root `Conquest.con`, and they are a 16-player server's.**
The server runs the level's root `Conquest.con`. `GameTypes/Conquest.con` is only
checked for existence when a map is queued (ledger TKT-3 in
[the engine reference](../bf1942-engine-reference/ledger.md)). Across vanilla, Road to
Rome and Secret Weapons the two copies disagree on 8 levels' tickets and 13 levels'
bleed: Coral Sea's root script starts both sides at 100, its `GameTypes/` copy the US at
150. The extractor read the `GameTypes/` copy until 2026-09-27. The census is
`features/bf1942-engine-reference/surveys/mode_script_root_vs_gametypes.py`.

A round starts each side at count × max players / 16, times the server's ticket ratio,
and bleeds rate × max players / 16 a minute (TKT-1, TKT-4). So a 32-player server starts
Coral Sea at 200 / 200 and bleeds twice as fast, and a round takes as long to bleed out
on any size of server. The briefing hides the level's starting tickets and shows a live
server's own count where it has one. Its bleed rates are labelled as a 16-player server's.

**A minimap is hand-drawn art, and it frames the level's combat area, not its
world.** The transform is

```
Game.setActiveCombatArea minX minZ sizeX sizeZ   (Init.con; absent -> 0 0 worldSize worldSize)
x = (worldX - minX) / sizeX
y = 1 - (worldZ - minZ) / sizeZ
```

declared as origin plus **size**, not two corners — Berlin's `1536 1536 512 512` only
parses one way. This document used to say the transform was `x / worldSize` and
`1 - z / worldSize`, and that Berlin was an unexplained exception whose framing
"nothing in the level config distinguishes". Both were wrong: the world rule is the
special case where a level declares no combat area, which is most of them, and
Berlin's config states its framing outright. **142 of the 1018 installed levels
declare a sub-world combat area**, and every flag on those was misplaced — Berlin by
a factor of four on each axis, which is what scattered its flags into a corner of
unrelated ground.

`controlPointsPlottable` stays, and it earned its keep: it is what stopped the UI
drawing Berlin's flags wrong for as long as the transform was. It refuses a map whose
whole flag cluster is crushed against a frame edge, where a combat area never sits.

Across the current 1,260 maps with flags it now refuses **two**, both Interstate 82
race maps (`deathrace`, `tsunami`). Neither declares a combat area, and both genuinely
string three flags along a narrow band at one edge of a 2048 m world — the check is
reading them correctly. `controlPointsPlottable: false` tells the UI to list those
flags rather than plot them. Berlin now passes.

The projection is pinned by `scripts/tests/test_map_dossiers.py`, and the same
transform is derived at length — with the empirical check that settled it — in
[`features/bf1942-3d-models/minimap-and-fullmap.md`](../bf1942-3d-models/minimap-and-fullmap.md).

**A mod's level inherits files, not just levels.** Desert Combat ships its own Gazala
that redefines the vehicles and kits but contains no `ControlPoints.con` and no
`Terrain.con` — the engine falls through to the base game's for those. Reading a mod's
level in isolation therefore reports no flags and no world size for a large share of
mod maps. The extractor underlays each level with the same level from the mods it
inherits from, nearest parent first, which took maps-with-flags from roughly half the
mod catalogue to 834 of 864.

**Kits are not the stock five.** The base game has scout/assault/at/medic/engineer;
FHSW declares 571 distinct kits and Desert Combat fields snipers, heavy assault and
spec ops. Flattening a mod's kit list onto the stock five drops most of it — DC showed
two kits where it has six, and FH/FHSW came out empty on most maps. So the kit template
is kept whole, with a stock role derived only as a fallback for art.

**Spawners place scenery and scripting objects, not just vehicles.** FHSW alone
places thousands of invisible `killercage` boundary markers through the same mechanism
that spawns a Tiger. The engine's own classification settles it: anything under
`Objects/Vehicles/{Land,Air,Sea}` or `Objects/Stationary_Weapons` is materiel, anything
under `Objects/HandWeapons` is a kit drop, and the rest is dropped by the API when it
is both unclassified *and* has no icon. That takes an FHSW map from ~13,000 raw
spawner entries to ~5,300 real ones.

The counts shown are **spawn points, not vehicles alive at once** — a spawner refills
once its previous machine is lost.

**Which hull a spawner yields is its instance's team, not `teamOnVehicle`.** The
extractor read `ObjectTemplate.teamOnVehicle N` as "pinned to team N" until 2026-12-08,
the bug the viewer had fixed in [teamonvehicle-is-a-bool](../teamonvehicle-is-a-bool/README.md):
it is a bool. Vanilla Midway places one `carrierSpawner` per fleet with `Object.setteam
1` and `2`, and the dossier listed the Shokaku twice and no Enterprise. Coral Sea in the
24th CM festival pack gives every hull `teamOnVehicle 1`, US ones included, and its
dossier had no US fleet at all. A placement with a team and no flag yields only that
team's hull; one tied to a flag (`Object.setControlPointId`) yields either side's.

**A level is not only Conquest, and Init.con is not one file.** Until 2026-12-08 the
dossier read only `Conquest/` and only Init.con's own lines. A level that ships only an
ObjectiveMode (25 in FHSW, 15 in FHSW Europe) got no flags, vehicles or tickets, and
one whose skins this table did not know besides (Coral Sea, Scapa Flow, Operation A,
11 in all) got no dossier. Begleitgrenadier sets its armies in `Init/BegleitInfantry.con`,
which Init.con runs. `beginRem` .. `endRem` blocks were read as live script: vanilla
Aberdeen's three parked machine-gun spawners and Liberation of Caen's British kit set
counted. And kits were a list, so FH's Crete, which sets every slot in both arms of an
`if v_is_coop`, showed eight kits; a Conquest server runs the `else` arm's five.

**FHSW numbers its kits by slot.** `1Jap_IJNPilot` is a Japanese kit in slot 1, and the
nation is what follows the digit. The first slot's kit decides when its faction is
known (Cretan Village's British skin wears Australian kits); otherwise the first kit
whose own name leads with a nation does, with no digit stripped, so Targu Frumos'
Romanians (`1rom1`) are not made German by the `3German_` kits they borrow.

**A level declares hulls of its own, and some hulls are factories.** Until 2026-12-08 a
hull only the level's own scripts declare read as `unknown`, which the API drops: 413
rows in 152 dossiers, vanilla Coral Sea's Hiryu and Hornet, Battle of Britain's Ju 88,
Leyte of Kamikaze's four escort carriers, most of FHSW Europe's own ships, tanks and
planes. `level_vehicles` classifies them. A level's copy of a mod hull keeps the hull's
LOD selector (Begleitgrenadier's `BG_StuGSP65` over `lodStuG3GLateSkirt`) and takes its
category and icon; a hull of its own reads its `setVehicleCategory`, a `VCSea` hull being
a ship, a `VCAir` one a plane when its type flies and it moves, a `VCLand` one a vehicle
when its type is a tank's, a car's or a gun carriage's and it says `hasMobilePhysics 1`.
The census of every unknown row set those bounds: factories and control towers are
`VTArtillery` that cannot move, push cages `VTScoutCar` with no mobile word, doors
`VTDefGun`, radios `VTStationaryMG`. The level's own category word outranks the LOD
(FHSW Europe's moon UFO), and nothing named a dummy counts.

Begleitgrenadier's round script also declares invisible factories, `PlayerControlObject`s
whose child spawners stand each HQ's tanks and bring up the front's reinforcements (the
viewer's half is in [mod-extraction-pipeline](../mod-extraction-pipeline/README.md)'s
regression corpus). A spawner that lays one now counts the hulls its spawners hold, each
for its own `ObjectTemplate.team`: the level went from eight vehicles a side to the
PanzerIIGs, Hetzers, StuH 42s, Panther IIs, Jagdpanther IIs and Brummbär of the Axis and
the T-34s, T-34-85s, SU-85s, KV-3 and T-44 of the Soviets.

## Coverage

864 dossiers across 11 mods, extracted in about 15 seconds (~6MB). Broader than the
map images, which need art the dossier does not.

Vehicle icon coverage, after the non-materiel filter:

| Mod | Entries kept | Illustrated |
|---|---|---|
| bf1942, xpack1 | 400 | 100% |
| dc_final, desertcombat | 1,581 | ~85% |
| eod | 1,420 | ~85% |
| fhsw | 5,594 | 78% |
| fh, bf1918, gcmod, xpack2 | 4,210 | 58–74% |
| interstate | 95 | ~65% |

Mods name their icon files differently from their object templates, so the shortfall is
name matching rather than missing art. Note that on Linux, mods like `eod` and `interstate`
use lowercase `archives/` directories — case-insensitive directory resolution is required
so their `objects.rfa` and `menu.rfa` archives are properly discovered.

Kit art resolves two ways, in order. The primary pass parses `ObjectTemplate.setKitIcon`
and `ObjectTemplate.setType` from `objects.rfa` across each mod's inheritance chain,
extracting textures directly from `menu.rfa` into `hud/kits/<mod>/<template_name>.png`
(which powers GCMOD's `empiretrooper`, EoD's faction kits like `vcgrenadelauncher`, etc.).
The fallback pass files them by role and side (`assaultaxis`). Walking the search
path means DC Final, which ships no kit art at all, picks up Desert Combat's modern
kits rather than the base game's 1942 ones:

| Mod | Kits | Illustrated |
|---|---|---|
| bf1942, xpack1 | 275 | 100% |
| eod | 2,372 | >99% |
| xpack2 | 104 | 96% |
| gcmod | 272 | >95% |
| bf1918 | 1,300 | 82% |
| dc_final, desertcombat | 1,003 | 67% |
| interstate | 110 | 64% |
| fhsw, fh | 3,515 | ~53% |

A kit with no art and no stock role renders as its name — Desert Combat's "Spec Ops",
FHSW's "Kneemortar" — rather than borrowing an unrelated icon. Every consumer degrades to a name with no
picture, which is also what happens for the stock hulls the game never drew an icon for
(the Bf 110, the Mosquito).

## Regenerating

```bash
python3 scripts/extract_map_dossiers.py --force
```

```bash
python3 scripts/extract_hud_assets.py
```

Both write into `tournament-images/`, which is where `dotnet run` and
`scripts/verify.sh` point `ASSETS_STORAGE_PATH`. Uploading to Hetzner follows the same
`kubectl cp` / tar-pipe route as the map images — ask Claude for the
`bf1942-map-images` skill, which documents it.

`manifest.json` is merged into whatever `--out` already holds, and the live one lists
mods this install no longer has (`bfheroes`, `warfront`, both uninstalled 2026-09-25,
and still served). Regenerating into an empty tree and uploading its manifest would
drop them. Stage over a copy of the live tree instead and upload only what changed:

```bash
kubectl --context hetzner -n bf42-stats exec <pod> -c nginx -- tar cf - -C /mnt/data/assets/dossiers . | tar xf - -C <stage>
python3 scripts/extract_map_dossiers.py --force --mods bf1942 xpack1 xpack2 --out <stage>
```

The 2026-09-27 root-script republish did this: 15 of the three packs' 38 dossiers
changed, uploaded by tar pipe and checked by `sha256sum -c` in the pod; the manifest
was left alone, since only its `generated` stamp had moved. The other mods' live
dossiers are still the 2026-09-14 run's, read `GameTypes/` first, per the vanilla-only
extraction scope in `CLAUDE.md`. Re-reading them root first moves 161 dossiers across
12 mods and loses no number anywhere; 32 of bf1918's 130 go from no tickets or bleed at
all to both, because their `GameTypes/Conquest.con` is only `run ..\Conquest.con`.
The checklist for that run, six truncated FHSW and FHSW Europe archives on this PC
included, is [`bf1942-mod-extraction` §12](../../.agents/skills/bf1942-mod-extraction/SKILL.md),
and `features/bf1942-engine-reference/surveys/dossier_conquest_scripts.py` re-measures it.

The 2026-12-08 republish (the fixes above, with the 24th CM festival pack's eight FHSW
levels) went out from the Mac, whose installs differ from the ones the live tree was
built from: other FH, DC Final and FinnWars releases, and Cretan Village with no world
size. So it published only what the fixes move. It ran the old and the new extractor
over every installed mod. It kept the dossiers where the two agree, and took the new one
wherever the old one matched live. Where the old one did not (144 files) it merged field
by field: a field the fixes moved was taken only where live held the old value, and
nation and label were re-derived from live's own skin and kits. FinnWars' 48 drifted
arsenals kept live's counts and took the corrected categories. 988 dossiers and the
manifest went up, with 18 new: the pack's eight and ten the old reader dropped. BG42,
Pirates, Interstate, WarFront and BF Heroes are not installed on the Mac and kept their
2026-09 dossiers. The same day's second republish (level hulls and factories) moved only
arsenals: 152 dossiers, each the live copy with its unknown rows reclassified, 145 of
them taken whole because live still held the earlier code's output, after a check that
the volume held exactly that baseline.

## Notes for whoever picks this up next

- `BfFactionBadge`'s canonical flag alias (`flags/us.png` and friends) resolves to
  `baseflag_conp_*`, which is the game's *control-point marker* — six near-identical
  red discs whatever the nation. `flag-type="ensign"` was added for this feature and
  points at `icon_flag_*`, the 64px waving national flags, which is what you almost
  certainly want. The canonical alias was left alone because nothing else consumes it
  yet; it would be reasonable to repoint it.
- Kit icons are filed by *side* (`assault_axis.png`), not by nation, so pass
  `faction="axis"` / `"allies"` to `BfClassBadge` rather than a nation code.
- The drill-in gets its `gameId` threaded down from `ServerDetailsV4`, which already
  resolves the mod for the map preview. Callers that only know the game family fall
  back to it, which is the right mod for the roughly half of live servers running
  stock BF1942.
