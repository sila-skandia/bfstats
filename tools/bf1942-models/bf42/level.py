"""Level archive contents that are not vehicles: terrain config, height, props.

A level `.rfa` is a complete scene description. `Init/Terrain.con` names the
heightmap, the world size in metres, the water plane and which Tx tiles paint
the ground. `StaticObjects.con` is the same `Object.create` language as a vehicle
template, but each record is an instance already placed in the world.
"""

from __future__ import annotations

import math
import posixpath
import re
import struct
import zlib
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from . import con as con_mod
from .rfa import RfaArchive, find_archives_dir, find_levels_dir

# A PatchTerrain patch is 64 heightmap samples on a side and carries one Tx
# tile: `PatchTerrain::init` (lnxded 0x083d5460, client 0x006819a0) cuts the
# heightmap into `dim / 64` patches per axis, each `worldSize / (dim / 64)`
# metres (`patch_grid`). That is 256 m on every vanilla level, whose heightmaps
# all sit at 4 m a sample, and is why PATCH_METERS stood in for the law until DC
# Medina Ridge put a 512-sample heightmap over 1024 m (128 m patches, 8x8
# tiles). Ledger TERR-1.
PATCH_SAMPLES = 64
PATCH_METERS = 256.0
# Heightmap samples are 8.8 fixed-point: 65535 corresponds to 256 * yScale metres.
HEIGHT_UNITS = 256.0


def _norm_path(name: str) -> str:
    return name.replace("\\", "/").lower()


@dataclass
class TerrainInfo:
    world_size: float = 1024.0
    y_scale: float = 0.6
    material_size: int | None = None
    water_level: float = 0.0
    sea_floor_level: float = 0.0
    tex_base: str = ""
    # `GeometryTemplate.file` and `.materialMap`: full archive paths, no
    # extension. A time-of-day variant (DC's `Bocage_Day2`) names its base
    # level's files here instead of shipping its own terrain.
    heightmap_file: str = ""
    material_map: str = ""
    tex_offset_x: int = 0
    tex_offset_y: int = 0
    detail_tex: str = ""
    # `GeometryTemplate.waveHeight` — the water plane's vertical swell
    # amplitude (a registered PatchTerrain property in the retail client;
    # nonzero only on Santo_Croce and Eagles_Nest, 0.0 everywhere else it is
    # authored). `waveScale` ships once but is absent from both binaries —
    # dead, not parsed (level-content.md Gap 17).
    wave_height: float | None = None
    # `GeometryTemplate.targetTriCount` — the client's terrain tessellation
    # budget, read at PatchTerrain init next to the create string (4000 on the
    # 1024 m levels, 5000 elsewhere). Recorded as metadata; the viewer keeps
    # its own full-resolution grid, which is more detailed than the budget in
    # the right direction.
    target_tri_count: int | None = None
    # `GeometryTemplate.lodDistance`: the range of the terrain's detail law
    # (ledger TERR-8). The client registers the word on the PatchTerrain
    # template (0x005d2d05, string 0x008f01e4) and its handler 0x005d2e40
    # writes template +0xf4, which the visible-cell walk squares at
    # 0x00683085. None where the level omits it: the constructor's 1050
    # (0x005b5d22) then stands. (Until 2026-11-13 this was held to be dead
    # in retail, level-content.md Gap 10: the string search had looked for
    # the wrong spelling.)
    lod_distance: float | None = None


@dataclass
class StaticInstance:
    template: str
    position: tuple[float, float, float]
    rotation: tuple[float, float, float]
    team: int | None = None
    # `Object.geometry.scale x/y/z` — a per-placement stretch of the shared
    # template. 8,596 of vanilla's 18,258 placed statics carry one; it is how
    # one birch mesh becomes a forest of different trees.
    scale: tuple[float, float, float] | None = None
    # `Object.geometry.color r/g/b` — per-placement vertex tint (5,123 vanilla
    # placements). Same dotted-command grammar as scale.
    color: tuple[float, float, float] | None = None
    # The level-relative file that created it, when a mode script's chain did
    # (`script_objects`); None for everything read from one known file.
    source: str | None = None
    # `Object.setOSId <n>` on an ObjectSpawner placement: the control point
    # whose `objectSpawnerId` is `n` owns it. `ObjectSpawner::setOSId`
    # (lnxded 0x083144a0) files the spawner under that id
    # (`BFSpawnPointManager::addObjectSpawner` 0x08167f50) when n > 0, and
    # `ControlPoint::CPEnable` 0x082840e0 / `CPDisable` 0x08284200 hand every
    # spawner filed under the point's `objectSpawnerId` (+0x210) the point's
    # team and switch it on / off. None when the placement sets none.
    os_id: int | None = None


@dataclass
class SpawnTemplate:
    name: str
    vehicles: dict[int, str] = field(default_factory=dict)
    # `ObjectTemplate.teamOnVehicle` — a **bool**, not a team index. It says
    # whether the spawner stamps its own team onto the vehicle it spawns, and
    # it has nothing to do with which hull comes out: `ObjectSpawner::
    # spawnObject` (lnxded `0x083140a0`) looks the template up with
    # `map<u32, IObjectTemplate*>::find(this->team)` — the *instance's* team,
    # set by `Object.setteam` — and only then, `if (template+0x185)`, calls
    # the spawned object's `setTeam`. The engine registers the property as
    # type `bool` (descriptor at `0x87a70c0`, type string `0x086b1e97`
    # "bool", written at `0x082a8946`) and `ObjectSpawnerTemplate::makeScript`
    # (`0x08314f70`) round-trips it as the literal line
    # `ObjectTemplate.teamOnVehicle 1` with no value appended, so the engine
    # itself can never write anything but 1. The shipped data agrees that it
    # is not a team: EoD writes `0` on 9,274 spawners and XPack2 writes `2`.
    # Reading it as an owner team put the Japanese hull on both of Midway's
    # fleets, and on nine other vanilla levels' ships besides.
    team_on_vehicle: bool = False
    # ObjectSpawner respawn window after the wreck is cleared. Some templates
    # use a single `SpawnDelay` instead of Min/Max (ships, MGs).
    min_spawn_delay: float | None = None
    max_spawn_delay: float | None = None
    spawn_delay: float | None = None
    spawn_delay_at_start: float | None = None
    time_to_live: float | None = None
    distance: float | None = None
    damage_when_lost: float | None = None

    def respawn_window(self) -> tuple[float, float] | None:
        """`(min, max)` seconds until a fresh vehicle replaces a lost one."""
        if self.min_spawn_delay is not None or self.max_spawn_delay is not None:
            lo = self.min_spawn_delay if self.min_spawn_delay is not None else (
                self.max_spawn_delay or 0.0)
            hi = self.max_spawn_delay if self.max_spawn_delay is not None else lo
            return (min(lo, hi), max(lo, hi))
        if self.spawn_delay is not None:
            return (self.spawn_delay, self.spawn_delay)
        return None


@dataclass
class ControlPointTemplate:
    """A `ControlPoint` block out of `<mode>/ControlPointTemplates.con`.

    The flag is not a special engine primitive: it is `geometry flagbase_m1`
    (the pole) plus `addTemplate AnimatedFlag` at `setPosition 0/8.2/0` (the
    cloth), both ordinary meshes the level names for itself. A control point
    that renders as a bare capture zone is one whose author removed those
    names — see `visible` for the four ways they did that.
    """

    name: str
    display_name: str = ""              # setControlPointName
    team: int = 0                       # starting owner, 0 = neutral
    # `ControlPointTemplate` ctor 0x082846d0 writes 10.0 to +0x1dc
    # (0x08284702, AI-115): a template that never says `radius` plays 10 m.
    radius: float = 10.0
    area_value: float = 0.0
    spawn_group_id: int | None = None   # joins a SpawnPoint template's setGroup
    second_spawn_group_id: int | None = None
    object_spawner_id: int | None = None
    unable_to_change_team: bool = False
    time_to_get_control: float | None = None
    # The rest of what `ControlPoint::handleFrameUpdate` 0x08283b00 and its
    # transitions read off the template, None where the level leaves the
    # `ControlPointTemplate` ctor's default (0x082846d0): the setters are
    # ConsoleClass636..640, 649, 650 (`executeObjectMethod` 0x083060d0
    # +0x1f8 lose time 5.0, 0x083064e0 +0x1fc, 0x083068f0 +0x1fd,
    # 0x08306d00 +0x1fe (default 1), 0x08307110 +0x1ff, 0x083093d0 +0x214,
    # 0x083097e0 +0x204 (default 1)).
    time_to_lose_control: float | None = None
    disable_if_enemy_inside_radius: bool | None = None
    disable_when_losing_control: bool | None = None
    lose_control_when_enemy_close: bool | None = None
    lose_control_when_not_close: bool | None = None
    min_nr_to_take_control: int | None = None
    only_takeable_by_team: int | None = None
    geometry: str | None = None         # the pole
    flag_child: str | None = None       # addTemplate, normally `AnimatedFlag`
    flag_offset: tuple[float, float, float] = (0.0, 0.0, 0.0)
    team_geometry: dict[int, str] = field(default_factory=dict)

    def flag_mesh(self, team: int | None = None) -> str | None:
        """Which cloth mesh this point flies, or None for pole-only.

        Neutral points declare team geometry for 1 and 2 only, so falling
        through to `AnimatedFlag`'s own placeholder would fly a Soviet flag on
        Midway. Render neutral as pole-only instead.
        """
        want = self.team if team is None else team
        return self.team_geometry.get(want)

    @property
    def visible(self) -> bool:
        """False when the level meant this point to be a zone with no object.

        Four mechanisms, each found in the wild and each failing differently if
        unhandled: the names commented out (vanilla Kasserine_Pass, all five),
        a blank argument (FH Pegasus), an unresolvable name (DC_Sea_Rigs writes
        `null`), and a real but empty mesh (Interstate 82's 53-byte
        `nothing.sm`). The first three are visible here; the fourth can only be
        caught after the mesh resolves, so the caller drops a node that
        assembles to zero primitives.
        """
        name = (self.geometry or "").strip().lower()
        return bool(name) and name not in ("null", "none")


@dataclass
class SoldierSpawnTemplate:
    """A `SpawnPoint` block: where a player materialises.

    Nothing renders one. Zero of the 41,086 `SpawnPoint` templates across the
    installed mods carry a `geometry`, so these exist only as map markers.
    """

    name: str
    spawn_id: int | None = None
    group: int | None = None
    # `setSpawnAsParaTroper 1` drops you out of an aeroplane instead of onto the
    # ground. Declared 489 times across vanilla's levels and live 43 of them —
    # Market Garden 36, Liberation of Caen 6, Coral Sea 1; every other
    # declaration is an explicit zero.
    paratrooper: bool = False
    # `setEnterOnSpawn 1` puts the spawner straight into a vehicle seat at the
    # point — a helm, a flak pit — rather than on the deck beside it. Those are
    # vehicle-entry points, not standing spawn points, and a deploy screen must
    # not list them. Remmed out on nearly every template (the fleet ships all
    # leave it off), so a bare soldier spawn is the norm.
    enter_on_spawn: bool = False
    # `setAIEnterOnSpawn 1`: the same for a bot, and for a bot only
    # (`BFSpawnPointTemplate+0x162`, ledger SPAWN-25). Live on every fleet
    # ship's deck points and on the airfield and radar-tower `AISpawn`
    # points, 146 templates across the three vanilla packs: a co-op bot is
    # spawned into the nearest free seat within 15 m, not onto the deck.
    ai_enter_on_spawn: bool = False


@dataclass
class SkyInfo:
    """The sky the engine actually draws: a StandardMesh box, not the env map.

    `Init/SkyAndSun.con` creates a `SkyBox` geometry template, points it at a
    `Sky_<level>_m1.sm` (six one-quad materials, one 512px texture per face) and
    calls `Sky.initSky`. `ENVMAP_G_.rcm` is something else entirely — it is the
    `ShaderManager.setTextureParam envmap` reflection source, six 128px faces.
    """

    mesh: str = ""                    # the `SkyBox` template's file at Sky.initSky (LOAD-33)
    rot_angle: float = 0.0            # Sky.setRotAngle, degrees about +Y
    height_offset: float = 0.0        # sky.changeOfsSkyHeight, metres
    # `Sky.addCloud` alone does NOT produce clouds: the layer draws the cloud
    # geometry template, and every vanilla SkyAndSun.con REMs that template
    # out (nor does any vanilla archive ship a cloud mesh — verified against
    # standardMesh.rfa and the real game, which shows only the clouds painted
    # into the Sky_*_m1 faces). Mods that want clouds (bf1918, FHSW, GCMOD,
    # bfheroes, ...) create an ACTIVE `GeometryTemplate.create StandardMesh
    # Cloud` + `GeometryTemplate.file <mesh>` and ship the mesh. So clouds are
    # real only when both `has_cloud` and `cloud_mesh` are set.
    has_cloud: bool = False           # Sky.addCloud
    cloud_mesh: str | None = None     # active (non-REM) cloud GeometryTemplate.file
    cloud_texture: str = "texture/cloud1"   # last-resort fallback only
    cloud_speed: tuple[float, float] = (0.0, 0.0)   # Cloud.setSpeed u v (two tokens)
    cloud_tex_scale: float = 8.0      # Cloud.setTexScale
    cloud_height: float = 3500.0      # Cloud.setHeight, sky-mesh units
    cloud_ofs_height: float = 0.0     # Sky.changeOfsCloudHeight
    cloud_dist: float = 0.0           # Sky.changeOfsCloudDist


@dataclass
class WaterInfo:
    """Every `water.*` console setting a level declares.

    The engine's water is not a colour: `WaterShader.rs` at the level root is an
    empty `"PatchTerrain/Water"` subshader, so the whole effect is driven by
    these settings — two scrolling colour layers, a scrolling normal map, a
    depth-based colour and alpha ramp, and a specular streak off the sun.
    """

    tex_layer1: str = ""
    tex_layer2: str = ""
    normal_map: str = ""
    scroll_dir1: tuple[float, float] = (1.0, 0.0)
    scroll_dir2: tuple[float, float] = (0.0, 1.0)
    scroll_dir_normal: tuple[float, float] = (1.0, 1.0)
    scroll1: float = 0.0
    scroll2: float = 0.0
    scroll_normal: float = 0.0
    tile1: float = 0.5
    tile2: float = 0.5
    tile_normal: float = 1.0
    specular: bool = False
    specular_color: tuple[float, float, float] = (1.0, 1.0, 1.0)
    streak_factor: float = 0.0
    light_direction: tuple[float, float, float] = (-0.3, 0.5, -0.65)
    color: tuple[float, float, float] | None = None
    deep_color: tuple[float, float, float] | None = None
    shallow_color: tuple[float, float, float] | None = None
    # The three depth words, at the water object's constructor values for a
    # level that omits one (client `0x00654ffe` +0x70 = 1.7, `0x00655005`
    # +0x74 = 0 from the `ebx` zeroed at `0x00654fa7`, `0x00655008` +0x78 =
    # 5.0; ledger WATER-5). Until 2026-11-13 these read 1.0, 0.0 and 10.0.
    shallow_alpha: float = 0.0        # water.waterShallowAlpha
    alpha_depth: float = 1.7          # water.waterAlphaDepth, metres to full alpha
    color_depth: float = 5.0          # water.waterColordepth, metres to deep colour
    # `water.envmapColor` — the tint of the reflected environment cube (a
    # registered property in the retail binaries, read from Init.con; eight
    # levels across the three packs set it, most visibly Raid_on_Agheila's
    # warm 0.5/0.4/0.3). El Alamein's `water.wateShallowAlpha` typo is
    # deliberately NOT rescued into a shallow-alpha here: the engine never
    # honoured it either (the string is absent from both binaries), so the
    # shipped default is the parity answer (level-content.md Gap 17).
    envmap_color: tuple[float, float, float] | None = None

    @property
    def declared(self) -> bool:
        return bool(self.tex_layer1 or self.color or self.shallow_color)


@dataclass
class LightingInfo:
    """`renderer.*` light colours a level sets in `Init.con`."""

    ambient_color: tuple[float, float, float] | None = None
    diffuse_color: tuple[float, float, float] | None = None
    global_ambient: tuple[float, float, float] | None = None
    specular_color: tuple[float, float, float] | None = None
    # `shadow.shadowColor`: a float for a line of one number, the four the
    # client reads for `r/g/b` (`con.shadow_color`).
    shadow_color: float | list[float] | None = None
    # `renderer.animatedMeshAmbientColor` / `renderer.animatedMeshDiffuseFactor`.
    # The client keeps them in two plain globals (a Vec3 at 0x009595ac, a float
    # at 0x009595a8) whose file-initial values are 0.3 / 0.3 / 0.3 and 1.0
    # (ledger DL-6). Only declared values are held here; the defaults are the
    # layer's. A level that writes the factor as a vec3 (Battle of Britain's
    # `0.42/0.48/0.38`) is read by the engine as its first component: the
    # setter loads one float (0x00439da0).
    animated_mesh_ambient: tuple[float, float, float] | None = None
    animated_mesh_diffuse_factor: float | None = None


@dataclass
class FlareElement:
    """One sprite of a `LensFlare` template — a flare or a corona.

    The verbs are `ObjectTemplate.set<Flare|Corona><Field> <value> <index>`:
    the index is always the LAST token, and the fields are the same set on
    both sides. Surveyed across every installed mod (`survey_flare.py`):
    319 levels in 11 mods declare flares, with one uniform vocabulary. The
    `*2` fields and `fadeAngleFactor` are rare — FHSW's `On_the_moon-1969`
    car headlights and bfheroes — but the client registers them
    (`setCoronaSize2`, `setCoronaColor2`, `setCoronaFadeAngleFactor` are in
    BF1942.exe's string table), so they are read rather than dropped.
    """

    texture: str = ""
    size: float | None = None
    size2: float | None = None
    scale: float | None = None
    rot: float | None = None
    color: tuple[float, float, float, float] | None = None
    color2: tuple[float, float, float, float] | None = None
    src_blend: str = ""
    dest_blend: str = ""
    dist_fade_scale: float | None = None
    fade_angle_factor: float | None = None


@dataclass
class LensFlare:
    """One `ObjectTemplate.create LensFlare <name>` and everything under it.

    Vanilla declares exactly one per level — `TSun`, in `Init/SkyAndSun.con`,
    with 5 flares and 2 coronas — and names the Object created from it `sun`,
    which `Sky.setSun sun` then points the sky at.
    """

    name: str = ""
    flare_count: int = 0            # setLensFlareCount
    back_flare_count: int = 0       # setBackFlareCount
    corona_count: int = 0           # setCoronaCount
    visibility_angle_deg: float | None = None   # setVisibilityAngleDeg
    flare_fade_all: float | None = None         # setFlareFadeAll
    corona_fade_all: float | None = None        # setCoronaFadeAll
    flares: dict[int, FlareElement] = field(default_factory=dict)
    coronas: dict[int, FlareElement] = field(default_factory=dict)

    def ordered(self, which: str) -> list[FlareElement]:
        """The declared sprites in index order. A file that sets an index it
        never declared a count for still gets its sprite: the count is the
        engine's array allocation, and the levels do sometimes disagree with
        themselves (bf1918 sets a texture on an index past its own count)."""
        table = self.flares if which == "flare" else self.coronas
        return [table[i] for i in sorted(table)]


@dataclass
class CombatArea:
    min_x: float
    min_z: float
    size_x: float
    size_z: float

    @property
    def max_x(self) -> float:
        return self.min_x + self.size_x

    @property
    def max_z(self) -> float:
        return self.min_z + self.size_z


@dataclass
class SoundEffect:
    """One `beginEffect`/`endEffect` modulator on a sample.

    A `.ssc` effect is a curve, not a filter: it maps a runtime control value
    onto a multiplicative factor for one destination. Every effect on the same
    destination multiplies, which is how the med engine layer gets its
    trapezoid (a rise ramp times a fall ramp) and how the distance fade stacks
    on top of the RPM crossfade.

    `Ramp p1 p2 p3 p4 [p5 p6]` is `p3` at or below `p1` and `p3 + p4` at or
    above `p2`, and `p4` is signed so a fade-out is just a negative delta.
    Between them p5 picks the curve and p6 its exponent: 0 linear, 1 quick,
    2 slow (BF1942.exe 0x00803aa0, ledger SSC-7; 573 six-param ramps in
    vanilla, mostly engine pitch curves). The params are carried whole and
    the viewer evaluates them (`viewer/ssc-curves.js` `rampAt`).
    `Linear p1 p2` is `p1 + p2 * x`, which with `controlSource Default` and
    `p2 = 0` is the "constant pitch offset" idiom.
    """

    destination: str                  # "volume" | "pitch"
    source: str                       # "distance" | "time" | "extern" | ...
    envelope: str                     # "ramp" | "linear"
    params: list[float] = field(default_factory=list)
    # The channel named by `controlSource Extern #map<Engine::Rpm>`, verbatim.
    # Only two maps exist in vanilla: Engine (Rpm, DiveAngle) and Effect
    # (Speed, Angle), both declared by a `#beginMap` block.
    extern: str = ""
    # Whether a `trigger Volume` line flagged this effect: the last Volume
    # effect declared above it (BF1942.exe 0x00801380 -> 0x008017e0, ledger
    # SND-37). A sample with a flagged effect waits, armed, until every
    # flagged effect reads above zero; at that update it plays if its whole
    # volume is above zero, and is spent either way. Vanilla's
    # `Projectile_High.ssc` flags `Time` on `bulletair1` and `Distance` on the
    # other six, so the order of the lines is the sound.
    trigger: bool = False


@dataclass
class SoundSample:
    """One `load` inside a patch — a voice, not an alternative.

    Every sample a patch loads plays *simultaneously*; they are layers. The one
    exception is `randomPlay 1`, which turns the patch's samples into a pick-one
    list (crackle loops, bomb-release clacks) when it follows the patch's LAST
    `load` (`SoundPatch.random_play`, ledger SND-15).
    """

    file: str
    loop: bool = False
    volume: float = 1.0
    min_distance: float = 1.0
    priority: int | None = None
    # "release" plays the sample when the patch is released (engine-stop
    # rattles, gear clunks); "volume" delays the start until the sample's
    # computed volume first goes non-zero, which is how distant explosion
    # layers are delayed by the speed of sound.
    trigger: str = ""
    stop: str = ""                    # "finishsample" | "immediate"
    stereo: bool = False
    doppler_off: bool = False
    # DICE's own anti-phasing trick: a per-play pitch jitter so two vehicles
    # running the identical loop beat instead of flanging.
    random_start_pitch: tuple[float, float] | None = None
    # Voice offset in the owning object's frame (Refractor: x right, y up,
    # z forward), e.g. the Corsair's two cockpit whine layers at +-.9/.3/-4.2.
    relative_position: tuple[float, float, float] | None = None
    effects: list[SoundEffect] = field(default_factory=list)
    # `randomPlay n` as the engine stores it: on the sample it follows, not on
    # the patch (`SoundPatch.random_play` says what the patch makes of it).
    random_play: int = 0


@dataclass
class SoundPatch:
    """One event slot on the owning object, holding every layer it plays.

    The scalar fields below are the single-voice view the map-ambience path has
    always used; they mirror `samples[0]`, which for every ambient and area
    script in vanilla is the only sample there is.
    """

    level: str
    file: str
    loop: bool = False
    volume: float = 1.0
    min_distance: float = 1.0
    near_distance: float | None = None
    far_distance: float | None = None
    ramp_start_val: float | None = None
    ramp_delta_val: float | None = None
    samples: list[SoundSample] = field(default_factory=list)
    # Whether a trigger plays ONE of the patch's loads (`rand() % loads`,
    # silence included) instead of all of them. `randomPlay n` is stored on the
    # sample it follows (BF1942.exe command 18, 0x007fdb10 -> 0x007ffd00, the
    # sample description's +0x30), and building the patch hands each sample's
    # value to the patch in load order, taken only while it is below the
    # number of loads so far (0x00803064 -> 0x008020a0). So the last load
    # decides: `bomb.ssc` closes its two release clacks with `randomPlay 1`
    # and picks one, while the M1 Garand's Fire patch includes a shell-bounce
    # file ending in `randomPlay 1` and then loads four more layers, and plays
    # every one of them (ledger SND-15).
    random_play: bool = False


@dataclass
class AmbientSoundInfo:
    file: str
    volume: float = 1.0


@dataclass
class AreaSoundTemplate:
    name: str
    kind: str  # "areaobject" or "simpleobject"
    ssc_file: str = ""
    trigger_radius: float = 40.0
    line_points: list[tuple[float, float]] = field(default_factory=list)


@dataclass
class PlacedAreaSound:
    """One placed ambience emitter: an AreaObject outline or a point.

    `kind` is "area" for an AreaObject (a closed outline the engine measures
    in XZ and stops beyond `trigger_radius`; `AreaObject::handleFrameUpdate`,
    lnxded 0x08269f30) and "point" for everything else. `min_distance` is the
    layer's DirectSound minimum distance (ledger SND-6) and `distance_volume`
    the script's own `Volume <- Distance` ramp (`p1 p2 p3 p4`), or None when
    it has none. `loop` False marks a one-shot, which is an event and not a
    bed. See features/ambient-sound-parity/README.md.
    """

    name: str
    file: str
    volume: float = 1.0
    near_distance: float = 40.0
    far_distance: float = 80.0
    points: list[list[float]] = field(default_factory=list)
    kind: str = "point"
    min_distance: float = 1.0
    trigger_radius: float | None = None
    distance_volume: list[float] | None = None
    loop: bool = True
    # A one-shot patch's `randomPlay 1` samples, every one (`file` is the
    # first): each play picks one. Barbed wire's `e_Barbwire.ssc` loads
    # `barbwire1..3.wav`. None when the patch has one sample or is a loop.
    random_play: list[str] | None = None
    # The first sample's `randomStartPitch a / b`, or None.
    random_start_pitch: tuple[float, float] | None = None
    # The ObjectSpawner whose object carries this emitter (ledger SND-32), or
    # None for one on a static: the voice belongs to what the pad stands up,
    # and is that object's for as long as it exists.
    spawner: str | None = None
    # The layers the emitter's object stands in, when that is not every layer
    # (a static a mode script places, `union_mode_statics`); None = all.
    modes: list[str] | None = None
    # The patch (list of `load` samples) that declared this emitter, so the
    # sound layer can pick the sample the archives actually hold: a patch's
    # first `load` may be a wav the mod ships nowhere, with a later `load` of
    # the same script carrying the real sample (e.g. FHSW's
    # `Sounds/Birds_and_Trees.ssc` first loads `Bird_sings_1.wav`, in no
    # archive, then `Bird_sings_3.wav`, which resolves in `sound/44khz/`).
    # `extract_sounds` tries the samples in load order and drops the area only
    # if every sample misses. None for areas the level script declares but
    # never places (no script to read).
    patch: SoundPatch | None = None


def _resolve_area_sample(sample_file: str, files: LevelFiles) -> str:
    """The first sample of a `load` list the level's own archive holds, else the
    sample's file as authored.

    A level keeps its own copies of a sample under `Sounds/{rate}/` (plural),
    the mod chain's `Sound/` root being for chain-level audio. A script's
    first sample is often a placeholder that no archive ships, while a later
    sample of the same script resolves, so try the samples in load order and
    keep the first that the level's own `Sounds` dirs hold. Only the place
    that records a sample (extract_map `resolve_sound`) has any claim to the
    chain's `Sound/` root. `LevelFiles.find` is case-preserving, the archives'
    entries are stored lowercase; the on-disk names are used verbatim.
    """
    base = Path(sample_file.replace("\\", "/")).name
    if not base:
        return sample_file
    for rate in ("22khz", "44khz", "11khz"):
        for d in (f"Sounds/{rate}", "Sounds"):
            if files.find(f"{d}/{base}") is not None:
                return f"{d}/{base}"
    if files.find(f"Sound/{base}") is not None:
        return f"Sound/{base}"
    for rate in ("22khz", "44khz", "11khz"):
        if files.find(f"Sound/{rate}/{base}") is not None:
            return f"Sound/{rate}/{base}"
    return sample_file


@dataclass
class LevelSounds:
    ambient: AmbientSoundInfo | None = None
    areas: list[PlacedAreaSound] = field(default_factory=list)


@dataclass
class LevelInfo:
    name: str
    terrain: TerrainInfo
    combat: CombatArea | None = None
    fog_color: tuple[float, float, float] = (0.7, 0.7, 0.7)
    # None = no live `renderer.fogStart` / `fogEnd`. Nine vanilla levels write
    # the dead `fogLinearStart` / `fogLinearEnd` spellings (absent from
    # BF1942.exe); those must stay None so the exporter derives the range from
    # `Game.setViewDistance`. Live fogStart/fogEnd appear on 14 Init.con lines
    # (e.g. Omaha -50/290, Battle of Britain 100/500). Midway's only colour
    # line is dead `setFogColorVec` — keep the (0.7,0.7,0.7) default.
    fog_start: float | None = None
    fog_end: float | None = None
    # What the client's renderer holds after the level's scripts have run, in
    # the order they ran (ledger FOG-4): `engine_fog`. The two words above are
    # only what the script wrote.
    engine_view_distance: float = 500.0
    engine_fog_start: float = 75.0
    engine_fog_end: float = 500.0
    sun_direction: tuple[float, float, float] = (-0.4, 0.7, -0.4)
    water_color: tuple[float, float, float] = (0.4, 0.5, 0.55)
    camera: tuple[float, float, float] | None = None
    static_objects: list[StaticInstance] = field(default_factory=list)
    spawn_templates: dict[str, SpawnTemplate] = field(default_factory=dict)
    spawn_objects: list[StaticInstance] = field(default_factory=list)
    gameplay: "GameplayObjects" = field(default_factory=lambda: GameplayObjects())
    # Every gameplay layer the archive ships, keyed by mode directory, the
    # default (`gameplay.mode`) first. `gameplay`, `spawn_objects` and
    # `spawn_templates` above stay the default mode's view of the same data,
    # so every caller written before modes existed reads what it always did.
    modes: dict[str, "GameplayObjects"] = field(default_factory=dict)
    # `GameTypes/*.con` — the menu's game types and the layer each one loads.
    game_types: dict[str, "GameType"] = field(default_factory=dict)
    sky: SkyInfo = field(default_factory=SkyInfo)
    water: WaterInfo = field(default_factory=WaterInfo)
    lighting: LightingInfo = field(default_factory=LightingInfo)
    # `Game.setViewDistance` is the engine's real draw distance (declared by
    # every vanilla level, 90-800 m; the video-settings slider scales it).
    # `renderer.setViewdistance` is a raw renderer poke that exactly one
    # vanilla level carries (Tobruk, 700) and the game overrides it there —
    # the in-game far plane is Tobruk's `Game.setViewDistance 300`.
    view_distance: float | None = None      # renderer.setViewdistance
    game_view_distance: float | None = None  # Game.setViewDistance
    texture_alternative_path: str = ""      # textureManager.alternativePath
    # `ShaderManager.setTextureParam envmap <path>.rcm`: the cube the water
    # (and every `envmap true` material) reflects. The path is the level's
    # own file in all but name: M.I.A. names `M_I_A/Textures/ENVMAP_G_.rcm`
    # and that file lists Wake's six faces (`bf1942/levels/Wake/Textures/
    # env_Wake_0N.dds`), which the engine reads from Wake's archive because
    # every level archive of the chain is mounted (`extract_map.write_skybox`).
    envmap_rcm: str | None = None
    # The alternative paths declared before that line: the console converts
    # the `ITexture*` argument as the line runs (0x005a82c9 -> 0x005a42d0 ->
    # TextureManager::getTexture), so only those are walked for the `.rcm`.
    envmap_alternative_paths: list[str] = field(default_factory=list)
    # Every `textureManager.alternativePath`, in the order declared. The word
    # appends (BF1942.exe 0x5a66d0 -> TextureManager vt+0x78 0x643570 -> the
    # list insert at 0x6435d0) and a texture load probes the list front to
    # back, taking the first directory that holds the file (0x642459..0x642529).
    texture_alternative_paths: list[str] = field(default_factory=list)
    sounds: LevelSounds = field(default_factory=LevelSounds)
    # Every `ObjectTemplate.create LensFlare <name>` the level's con files
    # declare, by template name, plus the `Object.create`/`Object.name` pairs
    # that let `Sky.setSun <object>` be resolved back to one of them.
    lens_flares: dict[str, LensFlare] = field(default_factory=dict)
    flare_objects: dict[str, str] = field(default_factory=dict)  # object -> template
    sun_object: str = ""                    # Sky.setSun


@dataclass
class Heightmap:
    dim: int
    spacing: float
    y_scale: float
    samples: list[int]

    def height_at(self, ix: int, iz: int) -> float:
        ix = max(0, min(self.dim - 1, ix))
        iz = max(0, min(self.dim - 1, iz))
        raw = self.samples[iz * self.dim + ix]
        return raw / 65535.0 * (HEIGHT_UNITS * self.y_scale)

    def world_to_index(self, x: float, z: float) -> tuple[int, int]:
        return (
            int(round(x / self.spacing)),
            int(round(z / self.spacing)),
        )


class LevelFiles:
    """Merged view of a level's base archive plus numbered patches.

    Later archives win, which is how `Tobruk_003.rfa` overlays `Tobruk.rfa`.
    Lookups are case-insensitive and accept paths relative to the level folder.
    """

    def __init__(self, archives: list[RfaArchive], level_name: str,
                 underlay: list[RfaArchive] | None = None):
        self.archives = archives
        self.level_name = level_name
        self._index: dict[str, tuple[RfaArchive, str]] = {}
        # Another level's archives a variant borrows its terrain from
        # (`borrowed_levels`). Reachable by full path only, as the engine
        # reaches them: their `Init.con`, spawns and statics are that level's,
        # and must never answer for this one's relative lookups.
        for archive in underlay or []:
            for name in archive.entries:
                self._index[_norm_path(name)] = (archive, name)
        prefix_tail = f"/levels/{level_name.lower()}/"
        for archive in archives:
            for name in archive.entries:
                key = _norm_path(name)
                self._index[key] = (archive, name)
                cut = key.find(prefix_tail)
                if cut >= 0:
                    rel = key[cut + len(prefix_tail):]
                    self._index[rel] = (archive, name)

    def read(self, relative: str) -> bytes:
        hit = self._index.get(_norm_path(relative))
        if hit is None:
            raise KeyError(relative)
        archive, real = hit
        return archive.read(real)

    def find(self, relative: str) -> str | None:
        hit = self._index.get(_norm_path(relative))
        return hit[1] if hit else None

    def archive_of(self, relative: str) -> RfaArchive | None:
        """The archive that answers for `relative` (the nearest one that ships it)."""
        hit = self._index.get(_norm_path(relative))
        return hit[0] if hit else None

    def names(self) -> list[str]:
        return [real for _, real in self._index.values()]

    def under(self, directory: str) -> list[str]:
        """Relative paths of the files directly inside `directory`.

        Only the level-relative keys are considered — the index also holds
        each archive's own full path, and those start with the archive prefix
        (`bf1942/levels/<name>/`) so they never match a bare directory name.
        """
        prefix = _norm_path(directory).strip("/") + "/"
        out: list[str] = []
        for key in self._index:
            if not key.startswith(prefix):
                continue
            tail = key[len(prefix):]
            if tail and "/" not in tail:
                out.append(key)
        return sorted(out)

    def tiles(self) -> list[tuple[int, int, str]]:
        """`(col, row, archive_path)` for every `Textures/TxCCxRR` tile."""
        found: list[tuple[int, int, str]] = []
        for key, (_archive, real) in self._index.items():
            parts = key.replace("\\", "/").split("/")
            if "textures" not in parts:
                continue
            stem = parts[-1]
            if not stem.startswith("tx") or not stem.endswith(".dds") or "x" not in stem[2:]:
                continue
            body = stem[2:].removesuffix(".dds")
            col_s, _, row_s = body.partition("x")
            if not col_s.isdigit() or not row_s.isdigit():
                continue
            found.append((int(col_s), int(row_s), real))
        # The relative-path aliases duplicate each tile; unique on (col, row).
        by_cell: dict[tuple[int, int], str] = {}
        for col, row, real in found:
            by_cell[(col, row)] = real
        return [(c, r, p) for (c, r), p in sorted(by_cell.items())]


def _level_archives_in(levels_dir: Path, level: str) -> list[Path]:
    """`<level>.rfa` plus its numbered patches, base before patch."""
    wanted = level.lower()
    found: list[Path] = []
    for child in sorted(levels_dir.iterdir(), key=lambda p: p.name.lower()):
        if not child.is_file() or child.suffix.lower() != ".rfa":
            continue
        stem = child.stem
        if stem.lower() == wanted:
            found.append(child)
            continue
        if "_" not in stem:
            continue
        base, _, suffix = stem.rpartition("_")
        if base.lower() == wanted and suffix.isdigit():
            found.append(child)
    return found


def find_level_archives(game_dir: Path, mod: str, level: str, *,
                        chain: list[Path] | None = None) -> list[Path]:
    """Base level archive plus patches, in overlay order (later wins).

    Levels always live in `Archives/bf1942/levels/`, never in a folder named
    after the mod: both `Game.rfa` and every level archive hold paths that start
    `bf1942/`, and Refractor mounts an archive at its own path prefix. See
    `rfa.find_game_dir`.

    `chain` is the mod's inheritance chain nearest-first (what `mod_chain`
    returns). The parents are searched too and their archives placed *first*, so
    a mod map that only ships `Init.con` and `ObjectSpawnTemplates.con` still
    resolves `Terrain.con` and the heightmap out of the parent's copy of the
    same level — the underlay the engine gets for free from `addModPath`.
    """
    mods_dir = game_dir / "Mods"
    if not mods_dir.is_dir():
        return []
    by_lower = {d.name.lower(): d for d in mods_dir.iterdir() if d.is_dir()}
    if chain is None:
        mod_dir = by_lower.get(mod.lower())
        if mod_dir is None:
            return []
        chain = [mod_dir]

    found: list[Path] = []
    # Farthest ancestor first: LevelFiles lets later archives win, and the
    # nearest mod is the one whose files must win.
    for mod_dir in reversed(chain):
        archives = find_archives_dir(mod_dir)
        if archives is None:
            continue
        levels_dir = find_levels_dir(archives)
        if levels_dir is None:
            continue
        found.extend(_level_archives_in(levels_dir, level))
    return found


def load_level_files(paths: list[Path], level: str,
                     underlay: list[Path] | None = None) -> LevelFiles:
    return LevelFiles([RfaArchive(path) for path in paths], level,
                      [RfaArchive(path) for path in underlay or []])


def borrowed_levels(terrain: TerrainInfo, level: str) -> list[str]:
    """Other levels whose files `Terrain.con` names, in the order it names them.

    DC and DC Final ship time-of-day variants (`Bocage_Day2`, `Kharkov_Day2`)
    whose `Terrain.con` points the heightmap, material map, tiles and detail
    texture at `bf1942/levels/<base>/...` and ship none of those files: the
    engine loads them by full path from the base level's archive, found
    through the mod chain like any other file."""
    found: list[str] = []
    for path in (terrain.heightmap_file, terrain.material_map, terrain.tex_base,
                 terrain.detail_tex):
        parts = path.replace("\\", "/").split("/")
        lowered = [part.lower() for part in parts]
        if "levels" not in lowered:
            continue
        at = lowered.index("levels") + 1
        if (at < len(parts) and parts[at].lower() != level.lower()
                and parts[at].lower() not in {name.lower() for name in found}):
            found.append(parts[at])
    return found


def terrain_file(files: LevelFiles, named: str, fallback: str) -> str | None:
    """The archive path of a terrain file `Terrain.con` names (`named`, no
    extension), else the level's own `fallback`."""
    for candidate in ((named + fallback[fallback.rfind("."):]) if named else "", fallback):
        if candidate and files.find(candidate):
            return files.find(candidate)
    return None


# The client's fog range (ledger FOG-4). The renderer's setup object holds a
# view distance, a fog start and a fog end (500, 75 and 500 from its
# constructor, `0x00465b94`). Setting the view distance rewrites both fog
# words (`0x00462b30`): a quarter of it and all of it, each less 50 m when
# the quarter is over 50 m. `renderer.fogStart` and `renderer.fogEnd` are
# kept only when they are under the view distance (and the start under the
# end) at the moment they run (`0x0045f440`, `0x0045f530`), so a pair written
# before `Game.setViewDistance` is overwritten by it, and an end at or past
# the view distance is refused. The video options' view distance scales the
# level's and resets the pair the same way; these are the values at 100 %.
def engine_set_view_distance(info: "LevelInfo", distance: float) -> None:
    info.engine_view_distance = distance
    quarter = distance * 0.25
    if quarter > 50.0:
        info.engine_fog_start = quarter - 50.0
        info.engine_fog_end = distance - 50.0
    else:
        info.engine_fog_start = quarter
        info.engine_fog_end = distance


def engine_set_fog_start(info: "LevelInfo", start: float) -> None:
    if start < info.engine_view_distance and start < info.engine_fog_end:
        info.engine_fog_start = start


def engine_set_fog_end(info: "LevelInfo", end: float) -> None:
    if end < info.engine_view_distance:
        info.engine_fog_end = end


def parse_terrain_con(text: str) -> TerrainInfo:
    info = TerrainInfo()
    for ns, cmd, args in _commands(text):
        if ns != "geometrytemplate" or not args:
            continue
        # A quoted argument is the same argument: Battle of the Bulge, FH's
        # Battle of Foy and Kharkov Outskirts and FHSW's Way to Paris write
        # `texBaseName "bf1942\levels\..."` and `detailTexName "..."`, and
        # with the quotes kept the detail texture was never found.
        token = args.split()[0].strip('"')
        if not token:
            continue
        if cmd == "worldsize":
            info.world_size = float(token)
        elif cmd == "yscale":
            info.y_scale = float(token)
        elif cmd == "materialsize":
            info.material_size = int(float(token))
        elif cmd == "waterlevel":
            info.water_level = float(token)
        elif cmd == "seafloorlevel":
            info.sea_floor_level = float(token)
        elif cmd == "file":
            info.heightmap_file = token.replace("\\", "/")
        elif cmd == "materialmap":
            info.material_map = token.replace("\\", "/")
        elif cmd == "texbasename":
            info.tex_base = token.replace("\\", "/")
        elif cmd == "texoffsetx":
            info.tex_offset_x = int(float(token))
        elif cmd == "texoffsety":
            info.tex_offset_y = int(float(token))
        elif cmd == "detailtexname":
            info.detail_tex = token.replace("\\", "/")
        elif cmd == "waveheight":
            try:
                info.wave_height = float(token)
            except ValueError:
                pass
        elif cmd == "targettricount":
            try:
                info.target_tri_count = int(float(token))
            except ValueError:
                pass
        elif cmd == "loddistance":
            try:
                info.lod_distance = float(token)
            except ValueError:
                pass
    return info


def parse_static_objects(text: str, strict: bool = True) -> list[StaticInstance]:
    """Every `Object.create` and the position and rotation the script gives
    it. `strict` (the default) raises on a position or rotation command with
    no argument; `strict=False` skips that command and leaves the object at
    its creation default (the origin), which is where the engine leaves an
    object nothing positions (Guadalcanal's `Village_Chihatan_Spawner`).
    FHSWEurope's telemark-1943 has ten such `Object.absolutePosition` lines in
    its ObjectiveMode and SinglePlayer `ObjectSpawns.con`."""
    instances: list[StaticInstance] = []
    current: StaticInstance | None = None
    for ns, cmd, args in _commands(text):
        if ns != "object":
            continue
        if cmd == "create":
            name = args.split()[0] if args else ""
            current = StaticInstance(name, (0.0, 0.0, 0.0), (0.0, 0.0, 0.0))
            instances.append(current)
        elif current is None:
            continue
        elif cmd == "absoluteposition":
            # Read as the engine reads a Vec3 argument (CON-16/CON-18), so a
            # typo'd token still places the object: `831/048`, a stray
            # backtick, `56.1322.616.016`.
            # (No argument at all still raises, as it always has: the layer
            # is dropped by the caller, `tests/test_kit.py`.)
            if not args.split() and not strict:
                continue
            vec = con_mod.stream_vec3(args.split()[0])
            if vec is not None:
                current.position = vec
        elif cmd == "rotation":
            if not args.split() and not strict:
                continue
            vec = con_mod.stream_vec3(args.split()[0])
            if vec is not None:
                current.rotation = vec
        elif cmd == "geometry.scale":
            try:
                current.scale = con_mod.vec3(args.split()[0])
            except (ValueError, IndexError):
                continue
        elif cmd == "geometry.color":
            try:
                current.color = con_mod.vec3(args.split()[0])
            except (ValueError, IndexError):
                continue
        elif cmd == "setteam":
            try:
                current.team = int(float(args.split()[0]))
            except (ValueError, IndexError):
                continue
        elif cmd == "setosid":
            try:
                current.os_id = int(float(args.split()[0]))
            except (ValueError, IndexError):
                continue
    return instances


def _opt_int(tokens: list[str]) -> int | None:
    try:
        return int(float(tokens[0]))
    except (ValueError, IndexError):
        return None


def _opt_bool(tokens: list[str]) -> bool | None:
    """A console bool: `1` / `0`, or the words; None when there is none."""
    if not tokens:
        return None
    word = tokens[0].lower()
    if word in ("true", "false"):
        return word == "true"
    value = _opt_int(tokens)
    return None if value is None else bool(value)


def _opt_float(tokens: list[str]) -> float | None:
    try:
        return float(tokens[0])
    except (ValueError, IndexError):
        return None


def parse_control_point_templates(text: str) -> dict[str, ControlPointTemplate]:
    """`ControlPoint` name -> its flag geometry and capture parameters.

    Keyed lowercase: a level may `Object.create` a placement whose case differs
    from the `ObjectTemplate.create` that defined it (Berlin writes
    `create controlpoint`, Wake writes `create ControlPoint`).
    """
    out: dict[str, ControlPointTemplate] = {}
    current: ControlPointTemplate | None = None
    current_child: str | None = None
    for ns, cmd, args in _commands(text):
        if ns != "objecttemplate":
            continue
        tokens = args.split()
        if cmd == "create":
            current = None
            current_child = None
            if len(tokens) >= 2 and tokens[0].lower() == "controlpoint":
                current = ControlPointTemplate(name=tokens[1])
                out[tokens[1].lower()] = current
        elif current is None:
            continue
        elif cmd == "setcontrolpointname" and tokens:
            current.display_name = tokens[0]
        elif cmd == "team":
            current.team = _opt_int(tokens) or 0
        elif cmd == "radius":
            value = _opt_float(tokens)
            if value is not None:
                current.radius = value
        elif cmd == "areavalue":
            current.area_value = _opt_float(tokens) or 0.0
        elif cmd == "spawngroupid":
            current.spawn_group_id = _opt_int(tokens)
        elif cmd == "secondspawngroupid":
            current.second_spawn_group_id = _opt_int(tokens)
        elif cmd == "objectspawnerid":
            current.object_spawner_id = _opt_int(tokens)
        elif cmd == "timetogetcontrol":
            current.time_to_get_control = _opt_float(tokens)
        elif cmd == "unabletochangeteam":
            current.unable_to_change_team = bool(_opt_int(tokens))
        elif cmd == "timetolosecontrol":
            current.time_to_lose_control = _opt_float(tokens)
        elif cmd == "disableifenemyinsideradius":
            current.disable_if_enemy_inside_radius = _opt_bool(tokens)
        elif cmd == "disablewhenlosingcontrol":
            current.disable_when_losing_control = _opt_bool(tokens)
        elif cmd == "losecontrolwhenenemyclose":
            current.lose_control_when_enemy_close = _opt_bool(tokens)
        elif cmd == "losecontrolwhennotclose":
            current.lose_control_when_not_close = _opt_bool(tokens)
        elif cmd == "minnrtotakecontrol":
            current.min_nr_to_take_control = _opt_int(tokens)
        elif cmd == "onlytakeablebyteam":
            current.only_takeable_by_team = _opt_int(tokens)
        elif cmd == "geometry":
            # Kept even when it will not resolve: `visible` needs to tell a
            # level that wrote `null` from one that wrote nothing at all.
            current.geometry = tokens[0] if tokens else ""
        elif cmd == "addtemplate" and tokens:
            current_child = tokens[0]
            # The *first* child is the cloth. Vanilla control points have
            # exactly one, but a mod may hang extra parts on a flag and taking
            # the last would name one of those as the thing `setTeamGeometry`
            # retargets — and then detach it instead of the cloth.
            if current.flag_child is None:
                current.flag_child = current_child
        elif cmd == "setposition" and tokens and current_child:
            # Follows the `addTemplate` it positions, so it only describes the
            # cloth while that is still the child being built.
            if current_child == current.flag_child:
                try:
                    current.flag_offset = con_mod.vec3(tokens[0])
                except ValueError:
                    pass
        elif cmd == "setteamgeometry" and len(tokens) >= 2:
            try:
                current.team_geometry[int(tokens[0])] = tokens[1]
            except ValueError:
                pass
    return out


def parse_soldier_spawn_templates(text: str) -> dict[str, SoldierSpawnTemplate]:
    """`SpawnPoint` name -> its spawn id and the group binding it to a flag."""
    out: dict[str, SoldierSpawnTemplate] = {}
    current: SoldierSpawnTemplate | None = None
    for ns, cmd, args in _commands(text):
        if ns != "objecttemplate":
            continue
        tokens = args.split()
        if cmd == "create":
            current = None
            if len(tokens) >= 2 and tokens[0].lower() == "spawnpoint":
                current = SoldierSpawnTemplate(name=tokens[1])
                out[tokens[1].lower()] = current
        elif current is None:
            continue
        elif cmd == "setspawnid":
            current.spawn_id = _opt_int(tokens)
        elif cmd == "setgroup":
            current.group = _opt_int(tokens)
        elif cmd == "setspawnasparatroper":
            current.paratrooper = bool(tokens) and tokens[0].lower() not in ("0", "c_false")
        elif cmd == "setenteronspawn":
            current.enter_on_spawn = bool(tokens) and tokens[0].lower() not in ("0", "c_false")
        elif cmd == "setaienteronspawn":
            current.ai_enter_on_spawn = bool(tokens) and tokens[0].lower() not in ("0", "c_false")
    return out


@dataclass
class SpawnGroupSettings:
    """One `spawnPointManager.group N` block.

    `groupTeam` is the side the spawn screen lists the group under.
    `OnlyForAI` / `OnlyForHuman` are the engine's own audience filter on a
    group, and they are not decoration: Battle of Britain declares each of its
    four radar towers TWICE, once `OnlyForAI 1` and once `OnlyForHuman 1`, and
    the AI half is a single point at the building's own origin — inside it,
    under a 2.25 m ceiling. Handing that to a player is a spawn he cannot walk
    out of. Vanilla's other user is Coral Sea; mods use it freely.
    """
    group: int
    team: int | None = None
    only_for_ai: bool = False
    only_for_human: bool = False
    # `groupEnableToChangeTeam`: whether a control point claiming the group may
    # write its own team into it (BFSpawnGroup `+0x15`, ctor default on).
    enable_to_change_team: bool = True


def parse_spawn_point_groups(text: str) -> dict[int, SpawnGroupSettings]:
    """`spawnPointManagerSettings.con`, whole: every group it declares.

    `groupTeam T` is the group's side until a control point claiming it (by
    `spawnGroupId`) writes its own team over it, which it does at load and at
    every round start unless the group says `groupEnableToChangeTeam 0`
    (ledger SPAWNGRP-3; `GameplayObjects.team_of_group` applies the rule).
    `groupTeam 0` (CTF's shared groups) is no side and is not recorded.

    A block runs from its `group` line to the next one, so every word after
    `groupTeam` still belongs to it — an earlier reading closed the block on
    `groupTeam` and so could never have seen `OnlyForAI`, which in every
    vanilla file is the line after it.
    """
    groups: dict[int, SpawnGroupSettings] = {}
    current: SpawnGroupSettings | None = None
    for ns, cmd, args in _commands(text):
        if ns != "spawnpointmanager":
            continue
        tokens = args.split()
        if cmd == "group":
            number = _opt_int(tokens)
            if number is None:
                current = None
                continue
            current = groups.setdefault(number, SpawnGroupSettings(group=number))
        elif current is None:
            continue
        elif cmd == "groupteam":
            team = _opt_int(tokens)
            if team in (1, 2):
                current.team = team
        elif cmd == "onlyforai":
            current.only_for_ai = bool(tokens) and tokens[0] != "0"
        elif cmd == "onlyforhuman":
            current.only_for_human = bool(tokens) and tokens[0] != "0"
        elif cmd == "groupenabletochangeteam":
            current.enable_to_change_team = not (bool(tokens) and tokens[0] == "0")
    return groups


def parse_spawn_point_manager(text: str) -> dict[int, int]:
    """Just the sides, for the callers that only want `group -> team`."""
    return {number: settings.team
            for number, settings in parse_spawn_point_groups(text).items()
            if settings.team is not None}


def merge_spawn_groups(base: dict[int, SpawnGroupSettings],
                       over: dict[int, SpawnGroupSettings]) -> dict[int, SpawnGroupSettings]:
    """`base` with the groups `over` states laid on top, field by field.

    The engine keeps one group table and every `spawnPointManager.group N`
    block writes into it in the order the scripts run (SPAWNGRP-1), so a
    later block only changes the words it says: a `groupTeam` it omits leaves
    the earlier one, `OnlyForAI` / `OnlyForHuman` once set stay set, and
    `groupEnableToChangeTeam 0` from either side holds.
    """
    out = {number: SpawnGroupSettings(**vars(s)) for number, s in base.items()}
    for number, s in over.items():
        mine = out.get(number)
        if mine is None:
            out[number] = SpawnGroupSettings(**vars(s))
            continue
        if s.team is not None:
            mine.team = s.team
        mine.only_for_ai = mine.only_for_ai or s.only_for_ai
        mine.only_for_human = mine.only_for_human or s.only_for_human
        mine.enable_to_change_team = mine.enable_to_change_team and s.enable_to_change_team
    return out


def init_spawn_groups(scripts: list[str]) -> dict[int, SpawnGroupSettings]:
    """The groups a level's own scripts bind outside its mode layer.

    `scripts` is the text of every script the level's `Init.con` runs, in run
    order (`extract_map.level_run_order`), `Init.con` first. A level's object
    files bind the groups their `SpawnPoint` templates carry right where the
    template is declared: FH Omaha's `Objects/WestAllied/Objects.con` opens
    with `spawnPointManager.group 8` / `groupTeam 2` and its landing craft
    carry the Allies' first spawn. `Game::load` runs these (`Init.con`,
    0x0805b785) before the mode script (0x0805bd75), so the mode layer's
    `spawnPointManagerSettings.con` is the later writer and
    `merge_spawn_groups(init, layer)` is the order. Ledger FHR-2.
    """
    out: dict[int, SpawnGroupSettings] = {}
    for text in scripts:
        if "spawnpointmanager" not in text.lower():
            continue
        out = merge_spawn_groups(out, parse_spawn_point_groups(text))
    return out


# A level ships one directory per game mode it supports and the same flag can
# sit in a different place in each. Conquest is what the stats site cares about
# and what every stock level ships; the rest are a fallback so a Ctf-only or
# objective-only mod map still yields flags.
GAMEPLAY_MODES = ("Conquest", "ObjectiveMode", "Ctf", "Tdm", "CoOp", "SinglePlayer")


def find_gameplay_mode(files: LevelFiles) -> str | None:
    """The first mode directory carrying gameplay objects, Conquest first.

    Keying on `ControlPoints.con` alone would lose vanilla Coral_Sea, which
    ships no control points whatsoever — it is carrier versus carrier, decided
    on ship kills — but does ship 24 soldier spawns. Either file counts.
    """
    present = [mode for mode in GAMEPLAY_MODES
               if files.find(f"{mode}/ControlPoints.con")
               or files.find(f"{mode}/SoldierSpawns.con")]
    if not present:
        return None
    # A mod's level can replace its parent's level of the same name outright
    # and ship one layer of its own: FHSW's Midway-1942 is an 8192 m
    # ObjectiveMode map with the sea at 130 m, over Forgotten Hope's 4096 m
    # Conquest map with the sea at 30 m. The parent's `Conquest/` is still
    # mounted, and read as the default it puts every flag and carrier 100 m
    # under the mod's water. A layer whose own mod's `Terrain.con` gives
    # another world size than the terrain in force was made for another
    # map, and comes after every layer that was not. Mods that re-light a
    # parent's terrain and add a layer (Desert Combat's Kharkov, FH's Market
    # Garden) keep the world size, and the order they had.
    def world_size(text: str) -> str | None:
        hit = re.search(r"^\s*GeometryTemplate\.worldSize\s+(\S+)", text,
                        re.IGNORECASE | re.MULTILINE)
        return hit.group(1) if hit else None

    def layer_world(mode: str) -> str | None:
        archive = next((a for name in ("ControlPoints.con", "SoldierSpawns.con")
                        if (a := files.archive_of(f"{mode}/{name}")) is not None), None)
        if archive is None:
            return None
        mod = archive.path.parents[3]
        # <mod>/Archives/bf1942/levels/<level>.rfa, its numbered patches beside it
        for other in reversed(files.archives):
            if other.path.parents[3] != mod:
                continue
            real = next((n for n in other.entries
                         if _norm_path(n).endswith("/init/terrain.con")), None)
            if real:
                return world_size(other.read(real).decode("latin-1", "replace"))
        return None

    terrain = files.find("Init/Terrain.con")
    in_force = world_size(files.read(terrain).decode("latin-1", "replace")) if terrain else None
    if in_force is not None:
        # The game types the terrain's own mod declares are its level's,
        # whatever they borrow: FHSW's Coral Sea doubles the world and keeps
        # vanilla's `Conquest/SoldierSpawns.con` under its own
        # `GameTypes/Conquest.con`.
        terrain_mod = files.archive_of("Init/Terrain.con").path.parents[3]
        declared = {_norm_path(n).rsplit("/", 1)[-1][:-4]
                    for a in files.archives if a.path.parents[3] == terrain_mod
                    for n in a.entries if "/gametypes/" in _norm_path(n)}
        for mode in present:
            made_for = layer_world(mode)
            if made_for is None or made_for == in_force or mode.lower() in declared:
                return mode
    return present[0]


@dataclass
class GameplayObjects:
    """Everything a level's mode directory says about flags and spawns."""

    mode: str = ""
    control_points: list[StaticInstance] = field(default_factory=list)
    control_point_templates: dict[str, ControlPointTemplate] = field(default_factory=dict)
    # The archive paths `control_point_templates` was read from, in run
    # order: where the bake's object library finds this layer's flags
    # (`extract_map.flag_template_scripts`).
    control_point_template_files: list[str] = field(default_factory=list)
    # The flag templates a name collision unmade, to the kind of what the
    # load created under that name first (`extract_map.drop_shadowed_control_points`).
    shadowed_control_points: dict[str, str] = field(default_factory=dict)
    soldier_spawns: list[StaticInstance] = field(default_factory=list)
    soldier_spawn_templates: dict[str, SoldierSpawnTemplate] = field(default_factory=dict)
    # From `<mode>/spawnPointManagerSettings.con`: group -> side (1 or 2).
    spawn_group_teams: dict[int, int] = field(default_factory=dict)
    # The same file, whole — the side plus the `OnlyForAI` / `OnlyForHuman`
    # audience filter. Kept alongside rather than instead of the map above so
    # nothing that only wanted the side has to change.
    spawn_groups: dict[int, "SpawnGroupSettings"] = field(default_factory=dict)
    # `<mode>/ObjectSpawns.con` and its templates — the vehicle layer. Loaded
    # here so one call yields a whole mode; `extract_map` used to read these
    # two files itself for the single mode it knew about.
    object_spawns: list[StaticInstance] = field(default_factory=list)
    object_spawn_templates: dict[str, SpawnTemplate] = field(default_factory=dict)

    def template_for(self, inst: StaticInstance) -> ControlPointTemplate | None:
        return self.control_point_templates.get(inst.template.lower())

    def created_control_points(self) -> list[StaticInstance]:
        """The control-point placements the engine makes a point of, in file
        order: those whose template this layer defines.

        `Object.create` of a template no script declared makes nothing:
        `ObjectTemplateAdm::createObject` 0x084513e0 returns 0 for a null
        template (0x08451403; ledger SPAWNGRP-7). XPack1 Cassino's CTF layer
        places `openbase_lumbermill_Cpoint` and `openbasecammo` twice: its
        `ControlPoints.con` is vanilla Kursk's, at Kursk's coordinates, and
        only Kursk defines the two. EoD Stream places `us_base` in all four
        layers and defines `US__Base`. No such name, there or in any other
        installed level the exporter reads, is declared anywhere else a round
        could take it from (the game type's scripts, the level's other files,
        the mod chain's archives), so the layer's own templates are the test.
        """
        return [inst for inst in self.control_points
                if self.template_for(inst) is not None]

    def team_of_group(self, group: int | None) -> int | None:
        """Which side a spawn group lists under when a round starts.

        `groupTeam` is only the group's first value (`spawnPointManagerSettings`
        runs before `ControlPoints`). Each placed control point then writes
        its own start team into the group it claims, in `ControlPoint::init`
        and again in `reset` from `GameServer::restartMap`, unless the group
        says `groupEnableToChangeTeam 0` (ledger SPAWNGRP-3). A point on a side
        claims `spawnGroupId`, or with a `secondSpawnGroupId` the first for
        team 1 and the second for team 2; a neutral point writes 0 into both.
        So Wake's beach group 1, `groupTeam 1` under The_Beach at team 2,
        starts American. None is a group nothing binds (SPAWNGRP-2).
        """
        if group is None:
            return None
        settings = self.spawn_groups.get(group)
        if settings is None or settings.enable_to_change_team:
            claim = None
            for inst in self.control_points:
                tpl = self.template_for(inst)
                if tpl is None:
                    continue
                first, second = (None if g in (None, -1) else g
                                 for g in (tpl.spawn_group_id, tpl.second_spawn_group_id))
                team = tpl.team or 0
                if team == 0:
                    if group in (first, second):
                        claim = 0
                elif first is not None:
                    target = second if second is not None and team == 2 else (
                        first if second is None or team == 1 else None)
                    if target == group:
                        claim = team
            if claim is not None:
                return claim
        return self.spawn_group_teams.get(group)


# The seven files a gameplay layer is made of. `run` is per file, not per
# directory, so a game type is free to take four of them from one layer
# directory and three from another, or from a file that is not named
# canonically at all (FHSW Operation_Hailstone's `ObjectiveMode/*_8km`) —
# `LAYER_SOURCE_FILES` is the list `parse_game_type` records the run paths
# of, and `sources` below is how a composed layer is read.
LAYER_SOURCE_FILES = ("ControlPoints", "ControlPointTemplates",
                      "SoldierSpawns", "SoldierSpawnTemplates",
                      "spawnPointManagerSettings",
                      "ObjectSpawnTemplates", "ObjectSpawns")


def load_gameplay_objects(files: LevelFiles, mode: str | None = None,
                          sources: dict[str, str] | None = None,
                          strict: bool = True) -> GameplayObjects:
    """Read a level's control points and soldier spawns.

    Every file here is optional and levels really do omit them: vanilla
    Coral_sea ships neither `ControlPoints.con` nor `ControlPointTemplates.con`.
    A placement whose template the layer does not define is kept in
    `control_points` rather than raised as an error; the engine makes nothing
    of it, so `created_control_points` leaves it out.

    `sources` overrides the files read per ingredient, keyed by the lowercased
    canonical base name. Each value is the `run` paths as a game type's script
    wrote them, extension optional, in run order —
    `{"controlpoints": ["Conquest/ControlPoints"]}` on a game type that runs
    `SinglePlayer/*` for the spawns and `Conquest/ControlPoints` for the
    flags; `{"soldierspawns": ["ObjectiveMode/SoldierSpawns_8km"]}` on FHSW's
    Operation_Hailstone, whose canonical `SoldierSpawns.con` is a stale copy
    no script runs. Two paths of one ingredient are concatenated in run
    order, as the engine's `run` creates them (vanilla Battle_of_Britain's
    SinglePlayerAllied runs `SinglePlayer/ObjectSpawns` and then
    `SinglePlayer/ObjectSpawnsAllied`). An ingredient with an entry reads
    only its named files; omitted ingredients fall back to `mode`, which is
    what every caller that passes no `sources` gets for all seven.
    """
    mode = mode or find_gameplay_mode(files)
    out = GameplayObjects(mode=mode or "")
    if not mode and not sources:
        return out

    read_from: dict[str, list[str]] = {}

    def text(base: str) -> str:
        runs = (sources or {}).get(base.lower())
        hits = read_from.setdefault(base.lower(), [])
        if runs is not None:
            parts = []
            for rel in runs:
                hit = files.find(rel if rel.lower().endswith(".con")
                                 else f"{rel}.con")
                if hit:
                    hits.append(hit)
                    parts.append(files.read(hit).decode("latin-1", "replace"))
            return "\n".join(parts)
        if not mode:
            return ""
        hit = files.find(f"{mode}/{base}.con")
        if not hit:
            return ""
        hits.append(hit)
        return files.read(hit).decode("latin-1", "replace")

    out.control_points = parse_static_objects(text("ControlPoints"), strict)
    out.control_point_templates = parse_control_point_templates(
        text("ControlPointTemplates"))
    out.control_point_template_files = read_from["controlpointtemplates"]
    out.soldier_spawns = parse_static_objects(text("SoldierSpawns"), strict)
    out.soldier_spawn_templates = parse_soldier_spawn_templates(
        text("SoldierSpawnTemplates"))
    out.spawn_groups = parse_spawn_point_groups(
        text("spawnPointManagerSettings"))
    out.spawn_group_teams = {number: settings.team
                             for number, settings in out.spawn_groups.items()
                             if settings.team is not None}
    out.object_spawn_templates = parse_spawn_templates(
        text("ObjectSpawnTemplates"))
    out.object_spawns = parse_static_objects(text("ObjectSpawns"), strict)
    return out


# The files that make a directory a gameplay layer rather than art or AI data.
# `ObjectSpawns.con` counts here but deliberately not in `find_gameplay_mode`:
# a vehicles-only directory must not change which mode is the default.
_LAYER_FILES = ("ControlPoints.con", "SoldierSpawns.con", "ObjectSpawns.con")


def find_gameplay_modes(files: LevelFiles) -> list[str]:
    """Every gameplay layer the level ships, the default mode first.

    `find_gameplay_mode` answers "which one layer do we read"; this answers
    "which layers exist". The first element is exactly what
    `find_gameplay_mode` returns whenever that is not None, so switching a
    caller from one to the other cannot change the default.
    """
    out: list[str] = []
    default = find_gameplay_mode(files)
    if default:
        out.append(default)
    for mode in GAMEPLAY_MODES:
        if mode in out:
            continue
        if any(files.find(f"{mode}/{name}") for name in _LAYER_FILES):
            out.append(mode)
    return out


# `run <path>` is the engine's include. It carries no dot, so `_commands` —
# which only matches `Namespace.verb` lines — never sees it, and the layer a
# game type loads is invisible without this.
_RUN_LINE = re.compile(r"^\s*run\s+([^\s]+)", re.IGNORECASE)


@dataclass
class GameType:
    """One game type the menu offers (`GameTypes/<name>.con`), read from the
    script a round of it runs: the level's root `<name>.con` (`load_game_types`).

    `mode` is the layer *directory* the script runs, which is not always the
    file's own name — no vanilla level ships a `CoOp/` directory, because
    `CoOp` runs `SinglePlayer/*`. Measured across the 1,302
    level archives of the 18 installed mods: `CoOp` runs `singleplayer` on 796
    of the 871 levels that offer it, and never runs a `coop` directory
    anywhere.
    """

    name: str
    mode: str = ""
    tickets: "TicketInfo | None" = None
    runs: list[str] = field(default_factory=list)
    # The archive path this was read from: the level's root `<name>.con`, or
    # `GameTypes/<name>.con` for the few game types that ship no root script.
    source: str = ""
    # Which file(s) each of the seven layer ingredients is run from, keyed by
    # the lowercased canonical base name (`LAYER_SOURCE_FILES`); each value is
    # the `run` paths as the script wrote them, extension dropped, in run
    # order. `run` is per file, so this is the authority and `mode` is only
    # its majority answer. Usually one path per ingredient, but three shapes
    # diverge from the plain directory reading across the 18 installed mods:
    # 35 GameTypes scripts straddle two directories (every Road to Rome CoOp
    # takes its flags from `Conquest/` and everything else from
    # `SinglePlayer/`); a script may run a differently named copy and leave
    # the canonical file stale (FHSW Operation_Hailstone's ObjectiveMode runs
    # `ObjectiveMode/SoldierSpawns_8km` while `SoldierSpawns.con` beside it
    # still holds the pre-8km coordinates, 4096 m off); and 58 scripts run two
    # files of one ingredient, whose creates the engine concatenates (vanilla
    # Battle_of_Britain's SinglePlayerAllied runs `SinglePlayer/ObjectSpawns`
    # and then `SinglePlayer/ObjectSpawnsAllied`). `composed` says when any of
    # that has happened.
    files: dict[str, list[str]] = field(default_factory=dict)
    # Everything else a round of this game type creates on a host: every
    # `Object.create` in the script and in the files it runs, the seven layer
    # files apart (`script_objects`). Secret Weapons' Hellendoorn places its
    # four V2s this way (`run Conquest/AdditionalStaticObjects`), from every
    # script but ObjectiveMode's.
    objects: list[StaticInstance] = field(default_factory=list)
    # `ObjectTemplate.create <kind> <name>` anywhere in that chain, the layer
    # files included: name -> kind, both lower case. How a placement of a
    # template the level declares for itself (an objective's spawner, a
    # control point) is told from a static.
    declared: dict[str, str] = field(default_factory=dict)
    # ObjectiveMode's objectives, when the chain declares any
    # (`load_objective_setup`; ledger OBJ-1..OBJ-6). None for every other
    # game type.
    objectives: "ObjectiveSetup | None" = None

    @property
    def composed(self) -> bool:
        """True when this game type's layer is not one directory's plain
        canonical reading: its runs straddle two directories, name a
        differently named copy (`SoldierSpawns_8km`), or run two files of
        one ingredient."""
        dirs = set()
        for base, rels in self.files.items():
            if len(rels) > 1:
                return True
            for rel in rels:
                head, _, tail = rel.rpartition("/")
                dirs.add(head.lower())
                if tail.lower() != base:
                    return True
        return len(dirs) > 1


def parse_game_type(text: str, name: str = "") -> GameType:
    """The layer a game type's script loads, and the tickets it sets.

    The layer is taken from the `run <dir>/<file>` lines: the most-run
    directory wins, so a script that runs four `SinglePlayer/*` files and one
    `ai` is still a SinglePlayer layer. A script whose runs are all bare
    (`run ai`) or relative (`run ../shared`) yields an empty mode and the
    caller falls back to the file's own name.

    `mode` is a summary, though, and `files` is the truth: the engine's `run`
    is per file and a script may take its flags from one directory and its
    spawns from another, run a copy that is not named canonically at all
    (FHSW Operation_Hailstone's `ObjectiveMode/SoldierSpawns_8km`, beside a
    stale `SoldierSpawns.con` nothing runs), or run two files of one
    ingredient (vanilla Battle_of_Britain's SinglePlayerAllied runs
    `SinglePlayer/ObjectSpawns` and `SinglePlayer/ObjectSpawnsAllied`). A run
    file counts as a layer ingredient when its base name starts with the
    canonical one — across the installed mods the variants are exactly the
    `*_8km` trio and `ObjectSpawnsAllied`/`Axis`, and no canonical name
    prefixes another. `composed` is true exactly when the plain directory
    reading would differ, and
    `load_gameplay_objects(files, mode, sources=gt.files)` reads what the
    engine reads.

    Every `run` line counts, in both arms of an `if v_arg1 == host` block.
    That is the right reading for this viewer: it is the host arm the engine
    takes on a single-player or listen-server launch, and across the 18
    installed mods no script has a live `run` of a layer file in its `else`
    arm at all (the join arms are `rem`-ed out, which `strip_comments` has
    already removed by here).
    """
    body = con_mod.strip_comments(text)
    runs: list[str] = []
    for line in body.splitlines():
        match = _RUN_LINE.match(line)
        if match:
            runs.append(match.group(1).replace("\\", "/"))
    counts: dict[str, int] = {}
    sources: dict[str, list[str]] = {}
    wanted = tuple(name.lower() for name in LAYER_SOURCE_FILES)
    for rel in runs:
        head, sep, tail = rel.partition("/")
        if not sep or head in ("", ".", ".."):
            continue
        key = head.lower()
        counts[key] = counts.get(key, 0) + 1
        stem = rel[:-4] if rel.lower().endswith(".con") else rel
        base = stem.rsplit("/", 1)[-1].lower()
        canon = max((name for name in wanted if base.startswith(name)),
                    key=len, default=None)
        if canon is not None:
            sources.setdefault(canon, []).append(stem)
    mode = ""
    if counts:
        best = max(counts.values())
        # Ties resolve by GAMEPLAY_MODES order so the answer is deterministic
        # rather than dict-insertion order.
        ranked = sorted(
            (k for k, v in counts.items() if v == best),
            key=lambda k: _mode_rank(k))
        mode = _canonical_mode(ranked[0])
    tickets = parse_tickets(body)
    if tickets.team1 is None and tickets.team2 is None:
        tickets = None
    else:
        tickets.mode = name or mode
    return GameType(name=name, mode=mode, tickets=tickets, runs=runs,
                    files=sources)


def _mode_rank(lowered: str) -> int:
    for index, mode in enumerate(GAMEPLAY_MODES):
        if mode.lower() == lowered:
            return index
    return len(GAMEPLAY_MODES)


def _canonical_mode(lowered: str) -> str:
    """`singleplayer` -> `SinglePlayer`. An unknown directory keeps its case."""
    for mode in GAMEPLAY_MODES:
        if mode.lower() == lowered:
            return mode
    return lowered


def game_type_script(files: LevelFiles, name: str) -> str | None:
    """The script a round of game type `name` runs, as the archive path
    `files.read` takes.

    The dedicated server runs the level's ROOT `<name>.con`: `Setup::startHostGame`
    (0x080c4080) hands `setGameStartup` the bare `coop.con` / `conquest.con` /
    `ctf.con` / `tdm.con` / `ObjectiveMode.con`, and `Game::load` (0x0805b4b0)
    runs the level path `bf1942/levels/<level>/` plus that name. `GameTypes/`
    is only checked for existence when a map is queued (`Setup::setNextLevel`
    0x080bf160). Ledger TKT-3. The two copies disagree: Wake's root `Coop.con`
    sets 100 / 100 and `GameTypes/Coop.con` 140 / 100, and the parity lab
    server starts a Wake co-op round at the root's.

    A game type with no root script (17 across the installed mods, none in
    vanilla or the two packs) falls back to its `GameTypes/` copy, the only
    script the level has for it. None when the level ships neither.
    """
    return files.find(f"{name}.con") or files.find(f"GameTypes/{name}.con")


# What a host decides as it runs a script: which lines run at all
# (`if`/`elseIf`/`else`/`endIf`, `return`), and the includes. `handleCommand`
# 0x083de990 takes these keywords off the front of a line
# (subsystems/console.md §2).
_IF_LINE = re.compile(r"^\s*(if|elseif)\s+(.+?)\s*$", re.IGNORECASE)
_ELSE_LINE = re.compile(r"^\s*else\s*$", re.IGNORECASE)
_ENDIF_LINE = re.compile(r"^\s*endif\b", re.IGNORECASE)
_RETURN_LINE = re.compile(r"^\s*(return|exit|quit)\b", re.IGNORECASE)
_INCLUDE_LINE = re.compile(r"^\s*(?:run|include)\s+(\S+)(.*)$", re.IGNORECASE)
_TEMPLATE_LINE = re.compile(r"^\s*objecttemplate\.create\s+(\S+)\s+(\S+)",
                            re.IGNORECASE)
_TEMPLATE_WORD = re.compile(r"^\s*objecttemplate\.(\w+)", re.IGNORECASE)
_SCRIPT_ARG = re.compile(r"v_arg(\d+)", re.IGNORECASE)
# An include chain deeper than this is a cycle in authored data.
_SCRIPT_DEPTH = 12


# What a host's `game.gamemode -> v_x` / `game.gameplaymode -> v_x` store: a
# multiplayer Conquest server, the mode the viewer plays and the one
# `template_table.Console` assumes. BF1918 dispatches its statics on them
# (`if v_gm == GMSingle run SPStaticObjects.con ... else run MPStaticObjects.con`).
HOST_GAME_VARIABLES = {"game.gamemode": "GMMultiplayer", "game.gameplaymode": "GPM_CQ"}
_GAME_VARIABLE_LINE = re.compile(r"^\s*(game\.gamemode|game\.gameplaymode)\s*->\s*(v_\w+)",
                                 re.IGNORECASE)


def _script_value(token: str, args: list[str],
                  env: dict[str, str] | None = None) -> str | None:
    """A script token's value: `v_argN` is the Nth argument the file was run
    with ("" when there is none), a quoted word is the word, and any other
    `v_` variable is one this reader does not track (None)."""
    token = token.strip('"')
    if env and token.lower() in env:
        return env[token.lower()]
    match = _SCRIPT_ARG.fullmatch(token)
    if match:
        index = int(match.group(1)) - 1
        return args[index] if 0 <= index < len(args) else ""
    return None if token.lower().startswith("v_") else token


def _script_condition(expr: str, args: list[str],
                      env: dict[str, str] | None = None) -> bool:
    """One `if` test as a host decides it.

    Only the arguments are known: a mode script runs with `v_arg1 = host`
    (`Game::load` 0x0805b4b0, TKT-3), and passes it on with `run <file>
    v_arg1`. A test on anything else counts as passed, which keeps the arm
    written for the host; `if v_gameplaymode == gpm_cq` is the only such test
    in the 16 installs' mode scripts.
    """
    tokens = expr.split()
    if len(tokens) != 3 or tokens[1] not in ("==", "!="):
        return True
    left, right = _script_value(tokens[0], args, env), _script_value(tokens[2], args, env)
    if left is None or right is None:
        return True
    return (left.lower() == right.lower()) == (tokens[1] == "==")


def _host_lines(text: str, args: list[str]) -> list[str]:
    """The lines of a console script a host executes, in order.

    Comments are gone first (`strip_comments`), so a `rem`-ed `endIf` cannot
    unbalance anything. `return` ends the file.
    """
    out: list[str] = []
    # One frame per open `if`: whether the block around it runs, and whether
    # one of its arms has been taken.
    frames: list[list[bool]] = []
    active = True
    # Variables the script reads from the host (`game.gamemode -> v_gm`).
    env: dict[str, str] = {}
    for line in con_mod.strip_comments(text).splitlines():
        stored = _GAME_VARIABLE_LINE.match(line)
        if stored and active:
            env[stored.group(2).lower()] = HOST_GAME_VARIABLES[stored.group(1).lower()]
        match = _IF_LINE.match(line)
        if match:
            if match.group(1).lower() == "if":
                take = active and _script_condition(match.group(2), args, env)
                frames.append([active, take])
            elif frames:
                outer, taken = frames[-1]
                take = outer and not taken and _script_condition(match.group(2), args, env)
                frames[-1][1] = taken or take
            else:
                continue
            active = take
            continue
        if _ELSE_LINE.match(line):
            if frames:
                outer, taken = frames[-1]
                active = outer and not taken
                frames[-1][1] = True
            continue
        if _ENDIF_LINE.match(line):
            if frames:
                active = frames.pop()[0]
            continue
        if not active:
            continue
        if _RETURN_LINE.match(line):
            break
        out.append(line)
    return out


def _resolve_run(files: LevelFiles, current: str, target: str) -> str | None:
    """The archive path `run <target>` inside `current` opens, or None.

    Relative to the including file's own directory, `.con` added when the
    name has no extension: the scripts the engine runs are written that way
    (`Sounds/Environment.con` runs `Siren.con`, `Init/Terrain.con` runs
    `TerrainSP.con`). A mode script sits at the level root, so its
    `Conquest/AdditionalStaticObjects` reads the same either way. A path that
    only resolves from the level root is taken too, which is how the
    `GameTypes/` fallback scripts write theirs.
    """
    rel = target.strip('"').replace("\\", "/")
    if not rel:
        return None
    if "." not in rel.rsplit("/", 1)[-1]:
        rel += ".con"
    here = current.replace("\\", "/")
    candidates = [rel]
    if "/" in here:
        candidates.insert(0, f"{here.rsplit('/', 1)[0]}/{rel}")
    for candidate in candidates:
        hit = files.find(posixpath.normpath(candidate))
        if hit is not None:
            return hit
    return None


def _level_relative(files: LevelFiles, path: str) -> str:
    """`bf1942/Levels/Telemark/AdditionalStaticObjects.con` ->
    `AdditionalStaticObjects.con`; a path already relative is returned as is."""
    norm = path.replace("\\", "/")
    name = getattr(files, "level_name", "") or ""
    marker = f"/levels/{name.lower()}/"
    cut = norm.lower().find(marker) if name else -1
    return norm[cut + len(marker):] if cut >= 0 else norm


@dataclass
class ScriptObjects:
    """What a mode script's chain creates beyond the seven layer files."""

    objects: list[StaticInstance] = field(default_factory=list)
    declared: dict[str, str] = field(default_factory=dict)


def script_objects(files: LevelFiles, script: str,
                   args: list[str] | None = None) -> ScriptObjects:
    """Every object a mode script creates on a host, outside its layer files.

    The script is walked the way a host runs it: `v_arg1` is `host`, each
    `if` arm is decided (`_host_lines`), and every `run`/`include` is
    followed into the file it names (`_resolve_run`) with the arguments it
    passes. The seven layer files are what `load_gameplay_objects` reads, so
    their placements are left to it; their `ObjectTemplate.create` lines are
    still recorded, because a placement elsewhere can be of a template they
    declare.

    What is left is scenery as far as the chain is concerned. Across the 16
    installs it is Secret Weapons' `AdditionalStaticObjects` (Hellendoorn's
    V2s, Kbely's prototypes, Mimoyecques' V3 shafts, Telemark's turbines),
    whole vegetation and prop files (EoD's `vegetation`, bg42's hedges and
    trees, bf1918's per-mode `StaticObjects`), and alongside it each round's
    machinery that is not in a layer file: a CTF script's flag bases, an
    ObjectiveMode script's objective spawners. Telling the two apart needs
    the template's kind (`is_gameplay_kind`), which `declared` supplies for
    the templates the chain declares itself.
    """
    out = ScriptObjects()
    layer_files = {name.lower() for name in LAYER_SOURCE_FILES}

    def walk(path: str, argv: list[str], depth: int, layer: bool) -> None:
        text = files.read(path).decode("latin-1", "replace")
        pending: list[str] = []

        def flush() -> None:
            if pending and not layer:
                made = parse_static_objects("\n".join(pending))
                rel = _level_relative(files, path)
                for inst in made:
                    inst.source = rel
                out.objects.extend(made)
            pending.clear()

        for line in _host_lines(text, argv):
            declared = _TEMPLATE_LINE.match(line)
            if declared:
                out.declared[declared.group(2).lower()] = declared.group(1).lower()
            include = _INCLUDE_LINE.match(line)
            if include is None:
                pending.append(line)
                continue
            # Placements before the include are made before the included
            # file's own, as the host makes them.
            flush()
            if depth >= _SCRIPT_DEPTH:
                continue
            target = _resolve_run(files, path, include.group(1))
            if target is None:
                continue
            callee = [_script_value(token, argv) or ""
                      for token in include.group(2).split()]
            base = target.replace("\\", "/").rsplit("/", 1)[-1].lower()
            base = base[:-4] if base.endswith(".con") else base
            walk(target, callee, depth + 1, layer or base in layer_files)
        flush()

    walk(script, list(args) if args is not None else ["host"], 0, False)
    return out


def script_files(files: LevelFiles, script: str,
                 args: list[str] | None = None) -> list[tuple[str, list[str]]]:
    """The files a mode script's chain runs on a host, in run order, each
    with the lines it executes: `(archive path, lines)`, the script first.

    The same walk as `script_objects` (`v_arg1` is `host`, every `if` arm
    decided, every `run`/`include` followed with the arguments it passes),
    but the layer files are kept too and nothing is parsed: the caller reads
    the lines it needs. A file run twice appears twice, as the host runs it.
    """
    out: list[tuple[str, list[str]]] = []

    def walk(path: str, argv: list[str], depth: int) -> None:
        lines = _host_lines(files.read(path).decode("latin-1", "replace"), argv)
        mine: list[str] = []
        out.append((path, mine))
        for line in lines:
            include = _INCLUDE_LINE.match(line)
            if include is None:
                mine.append(line)
                continue
            if depth >= _SCRIPT_DEPTH:
                continue
            target = _resolve_run(files, path, include.group(1))
            if target is None:
                continue
            callee = [_script_value(token, argv) or ""
                      for token in include.group(2).split()]
            walk(target, callee, depth + 1)

    walk(script, list(args) if args is not None else ["host"], 0)
    return out


# --- ObjectiveMode's objectives (ledger OBJ-1..OBJ-6) --------------------------
#
# An ObjectiveMode round is won by an objective, not by tickets (ROUND-2). The
# level declares its objectives as object templates of three kinds and places
# an `ObjectSpawner` that spawns each one; `objectiveManager.*` names the side
# that defends, which root objective each side's tickets are scaled by, and
# who pays a ticket for a death. What the engine then does with them is
# `viewer/objectives.js`'s.

#: The objective kinds the 16 installs ship (vanilla Battle of Britain, DC
#: Final's copy of it and Secret Weapons' six), lower case. Each is its own
#: `ObjectTemplate.create` class (`ClassFactory<...ObjectiveTemplate>`).
OBJECTIVE_KINDS = ("destroytargetobjective", "andcompositeobjective",
                   "timerobjective")


@dataclass
class ObjectiveSpec:
    """One objective template. The defaults are `ObjectiveTemplate`'s ctor
    (0x08311580: `objectiveDelay` +0x138 0, `team` +0x13c 1) and
    `TimerObjectiveTemplate`'s (0x08326700: `timeLimit` +0x144 0)."""

    name: str
    kind: str
    team: int = 1
    delay: float = 0.0
    # DestroyTargetObjective: the object it watches, by `Object.setName`.
    target: str | None = None
    # `ObjectTemplate.objectiveName`: the HUD's name for it.
    objective_name: str | None = None
    # TimerObjective: seconds, before `game.objectiveAttackerTicketsMod`.
    time_limit: float = 0.0
    # ANDCompositeObjective: the objective spawners it waits on, by name.
    members: list[str] = field(default_factory=list)


@dataclass
class NamedPlacement:
    """An `Object.create` in the chain with the `Object.setName` it got."""

    template: str
    name: str | None
    position: tuple[float, float, float]
    rotation: tuple[float, float, float]
    team: int | None
    source: str


@dataclass
class ObjectiveSetup:
    """What an ObjectiveMode script's chain declares. `objectiveManager`'s
    defaults are its ctor's (0x08311a00): no defender (+0x24 0),
    `defenderLoseTicketsOnDeath` 0 (+0x28), `attackerLoseTicketsOnDeath` 1
    (+0x29)."""

    defender: int = 0
    defender_lose_tickets_on_death: bool = False
    attacker_lose_tickets_on_death: bool = True
    # `setRootObjectSpawner <team> <spawner>`: the objective each side's
    # tickets are scaled by the enemy's completion of (OBJ-5).
    roots: dict[int, str] = field(default_factory=dict)
    registered: list[str] = field(default_factory=list)
    objectives: dict[str, ObjectiveSpec] = field(default_factory=dict)
    spawner_templates: dict[str, SpawnTemplate] = field(default_factory=dict)
    # A spawner template's own `ObjectTemplate.setTeam`, lower-case name ->
    # team (`SpawnTemplate` keeps only what a vehicle pad needs).
    spawner_teams: dict[str, int] = field(default_factory=dict)
    placements: list[NamedPlacement] = field(default_factory=list)

    def spawner_team(self, placement: NamedPlacement) -> int | None:
        """The side a placed spawner spawns for: its own `Object.setTeam`,
        else its template's `ObjectTemplate.setTeam` (`spawn_vehicle`'s
        reading, SPAWN-2)."""
        if placement.team is not None:
            return placement.team
        return self.spawner_teams.get(placement.template.lower())

    def spawned(self, placement: NamedPlacement) -> str | None:
        """The template a placed spawner hands out on its side, or None."""
        spec = self.spawner_templates.get(placement.template.lower())
        if spec is None:
            return None
        team = self.spawner_team(placement)
        if team is not None and team in spec.vehicles:
            return spec.vehicles[team]
        return spec.vehicles.get(2) or spec.vehicles.get(1)

    def objective_spawners(self) -> list[tuple[NamedPlacement, ObjectiveSpec]]:
        """Every placed spawner that spawns an objective, with it."""
        out = []
        for placement in self.placements:
            made = self.spawned(placement)
            spec = self.objectives.get(made.lower()) if made else None
            if spec is not None and placement.name:
                out.append((placement, spec))
        return out

    def target_pads(self) -> list[NamedPlacement]:
        """The placed spawners a DestroyTargetObjective names: the pads that
        stand up the objects to destroy (`getTargetObject` 0x08285990 takes
        a spawner's last spawned object)."""
        targets = {spec.target.lower() for spec in self.objectives.values()
                   if spec.target}
        out = []
        for placement in self.placements:
            if not placement.name or placement.name.lower() not in targets:
                continue
            made = self.spawned(placement)
            if made and made.lower() not in self.objectives:
                out.append(placement)
        return out


_OBJECTIVE_WORDS = ("targetname", "objectivename", "objectivedelay", "team",
                    "timelimit")


def _objective_word(cmd: str) -> str:
    """A property answers to its name and to `set<name>` (CON-15)."""
    if cmd.startswith("set") and cmd[3:] in _OBJECTIVE_WORDS:
        return cmd[3:]
    return cmd


def _layer_script(files: LevelFiles, mode: str | None,
                  game_types: "dict[str, GameType] | None" = None) -> str | None:
    """The script a round of the layer `mode` runs: the game type named like
    the layer when the level has it, else the first that loads the layer."""
    if not mode:
        return None
    if game_types is None:
        game_types = load_game_types(files)
    wanted = mode.lower()
    chosen = next((gt for name, gt in game_types.items() if name.lower() == wanted), None)
    if chosen is None:
        chosen = next((gt for gt in game_types.values()
                       if (gt.mode or "").lower() == wanted), None)
    if chosen is None:
        return None
    return chosen.source or game_type_script(files, chosen.name) or None


def mode_template_edits(files: LevelFiles, mode: str | None,
                        game_types: "dict[str, GameType] | None" = None,
                        ) -> list[tuple[str, str]]:
    """The object templates a layer's game type reopens and edits, as
    `(archive path, text)` for `ObjectLibrary.add_con`.

    A round's script runs after the level's `Init.con` and the mod's
    `objects/` (`Game::load`), so an `ObjectTemplate.active <name>` in it
    reopens a template they declared and the lines after it change that
    template for the round: FHSW's ObjectiveMode levels add the depot that
    keeps the round's kill object dead to each ship there
    (`Active Yamato1944` / `addTemplate Axis_AntiKiller` in Monster des
    Stahles' `ObjectiveMode/ObjectSpawnTemplates.con`), and its Conquest
    levels retune hulls and weapons. Only those blocks are returned, from an
    `active` to the next `create`: the templates a mode script declares are
    its spawners, spawn points, flags and objectives, which the layer's own
    readers take (`load_gameplay_objects`, `parse_objective_setup`), and,
    on Begleitgrenadier alone, vehicles and depots of its own
    (`mode_template_declarations`).

    The game type is the one named like the layer when the level has it,
    else the first that loads the layer. The script is walked as a host runs
    it (`script_files`). Empty when no game type loads the layer.
    """
    script = _layer_script(files, mode, game_types)
    if not script:
        return []
    out: list[tuple[str, str]] = []
    for path, lines in script_files(files, script):
        kept: list[str] = []
        open_ = False
        for line in lines:
            match = _TEMPLATE_WORD.match(line)
            if match is None:
                continue
            word = match.group(1).lower()
            if word in ("active", "activesafe"):
                open_ = True
            elif word == "create":
                open_ = False
            if open_:
                kept.append(line)
        if kept:
            out.append((path, "\n".join(kept)))
    return out


_TEMPLATE_REFS = re.compile(
    r"^\s*objecttemplate\.(?:addtemplate|setobjecttemplate\s+\d+)\s+(\S+)", re.IGNORECASE)


def mode_template_declarations(files: LevelFiles, mode: str | None,
                               game_types: "dict[str, GameType] | None" = None,
                               ) -> list[tuple[str, str]]:
    """The objects a layer's game type declares itself, beyond its round
    machinery, as `(archive path, text)` blocks for `ObjectLibrary.add_con`.

    A mode script's templates are its spawners, spawn points, flags and
    objectives, which the layer's own readers take (`mode_template_edits`).
    FHSW Begleitgrenadier (24th CM pack) also declares vehicles and depots
    there: invisible `PlayerControlObject` factories that carry the
    spawners of the Axis HQ's PanzerIIGs and of every tank the front brings
    up, and the `SupplyDepot`s that retire an old factory when its flag
    falls. The round's `ObjectSpawner`s lay them (`setObjectTemplate`), so
    no bake placed one and the level lost every vehicle they hold. The
    engine declares them like any other template once the script runs
    (`Game::load`, after `Init.con` and the mod's `objects/`; the first
    `create` owns a name, LOAD-1, which `add_con` keeps).

    Returned: every block whose kind is not round machinery
    (`is_gameplay_kind`), and, transitively, each template of the same
    script such a block carries (`addTemplate`) or lays
    (`setObjectTemplate`), the factories' own spawners among them. Across
    the 1,066 levels exported in every installed tree on 2026-12-08 no other
    level names such a template. In script order; empty when no game type
    loads the layer.
    """
    script = _layer_script(files, mode, game_types)
    if not script:
        return []
    blocks: list[tuple[str, str, str, list[str]]] = []
    current: list[str] | None = None
    for path, lines in script_files(files, script):
        for line in lines:
            match = _TEMPLATE_WORD.match(line)
            if match is None:
                continue
            word = match.group(1).lower()
            if word == "create":
                tokens = line.split()
                current = None
                if len(tokens) >= 3:
                    current = [line]
                    blocks.append((path, tokens[1], tokens[2], current))
            elif word in ("active", "activesafe"):
                current = None
            elif current is not None:
                current.append(line)
    first: dict[str, tuple[str, str, str, list[str]]] = {}
    for block in blocks:
        first.setdefault(block[2].lower(), block)
    wanted = {name for name, block in first.items() if not is_gameplay_kind(block[1])}
    todo = list(wanted)
    while todo:
        _path, _kind, _name, lines = first[todo.pop()]
        for line in lines:
            ref = _TEMPLATE_REFS.match(line)
            if ref is None:
                continue
            name = ref.group(1).lower()
            if name in first and name not in wanted:
                wanted.add(name)
                todo.append(name)
    out: list[tuple[str, str]] = []
    for path, _kind, name, lines in blocks:
        if name.lower() in wanted and first[name.lower()][3] is lines:
            out.append((path, "\n".join(lines)))
    return out


def parse_objective_setup(scripts: list[tuple[str, list[str]]]) -> ObjectiveSetup:
    """Read a chain's objectives out of `script_files`' lines.

    Objective templates, the spawner templates beside them, every named
    placement and the `objectiveManager` words. The spawner templates are
    read across the whole chain (`parse_spawn_templates` on its text), so a
    pad declared in `ObjectSpawnTemplates.con` still resolves.
    """
    out = ObjectiveSetup()
    current: ObjectiveSpec | None = None
    placement: NamedPlacement | None = None
    whole: list[str] = []
    for path, lines in scripts:
        whole.extend(lines)
        for ns, cmd, args in _commands("\n".join(lines)):
            tokens = args.split()
            if ns == "objecttemplate":
                if cmd == "create":
                    current = None
                    if len(tokens) >= 2 and tokens[0].lower() in OBJECTIVE_KINDS:
                        current = ObjectiveSpec(name=tokens[1], kind=tokens[0])
                        out.objectives[tokens[1].lower()] = current
                    continue
                if current is None:
                    continue
                word = _objective_word(cmd)
                try:
                    if word == "targetname" and tokens:
                        current.target = tokens[0]
                    elif word == "objectivename" and tokens:
                        current.objective_name = tokens[0]
                    elif word == "objectivedelay" and tokens:
                        current.delay = float(tokens[0])
                    elif word == "team" and tokens:
                        current.team = int(float(tokens[0]))
                    elif word == "timelimit" and tokens:
                        current.time_limit = float(tokens[0])
                    elif word == "addobjectivespawnertocomposite" and tokens:
                        current.members.append(tokens[0])
                except ValueError:
                    pass
            elif ns == "object":
                if cmd == "create" and tokens:
                    placement = NamedPlacement(template=tokens[0], name=None,
                                               position=(0.0, 0.0, 0.0),
                                               rotation=(0.0, 0.0, 0.0),
                                               team=None, source=path)
                    out.placements.append(placement)
                elif placement is None:
                    continue
                elif cmd == "setname" and tokens:
                    placement.name = tokens[0]
                elif cmd in ("absoluteposition", "rotation") and tokens:
                    # The engine reads the argument off a stream, float, any
                    # one character, float, any one character, float (CON-16;
                    # `Object.absolutePosition`'s console class does the same,
                    # CON-18), so a typo'd vector is still a place:
                    # XPack2 Essen's `544.879/33.0805/831/048`, Mimoyecques'
                    # `907.196/56.1322.616.016`, Battle of Britain's
                    # `1197.97/109.181/1315.69` + a backtick. Only a token
                    # that does not even start with a number keeps the last
                    # good one.
                    vec = con_mod.stream_vec3(tokens[0])
                    if vec is None:
                        continue
                    if cmd == "rotation":
                        placement.rotation = vec
                    else:
                        placement.position = vec
                elif cmd == "setteam" and tokens:
                    try:
                        placement.team = int(float(tokens[0]))
                    except ValueError:
                        pass
            elif ns == "objectivemanager":
                try:
                    if cmd == "setdefender" and tokens:
                        out.defender = int(float(tokens[0]))
                    elif cmd == "defenderloseticketsondeath" and tokens:
                        out.defender_lose_tickets_on_death = int(float(tokens[0])) != 0
                    elif cmd == "attackerloseticketsondeath" and tokens:
                        out.attacker_lose_tickets_on_death = int(float(tokens[0])) != 0
                    elif cmd == "setrootobjectspawner" and len(tokens) >= 2:
                        out.roots[int(float(tokens[0]))] = tokens[1]
                    elif cmd == "registerobjectspawner" and tokens:
                        out.registered.append(tokens[0])
                except ValueError:
                    pass
    out.spawner_templates = parse_spawn_templates("\n".join(whole))
    # A spawner template's own `ObjectTemplate.setTeam`: the side it spawns
    # for when its placement sets none.
    spawner = None
    for ns, cmd, args in _commands("\n".join(whole)):
        if ns != "objecttemplate":
            continue
        tokens = args.split()
        if cmd == "create":
            spawner = (tokens[1].lower() if len(tokens) >= 2
                       and tokens[0].lower() == "objectspawner" else None)
        elif spawner is not None and _objective_word(cmd) == "team" and tokens:
            try:
                out.spawner_teams[spawner] = int(float(tokens[0]))
            except ValueError:
                pass
    return out


def add_objective_targets(layer: GameplayObjects, setup: ObjectiveSetup) -> int:
    """Give the layer an ObjectiveMode game type loads the pads that stand
    up its objects to destroy, as vehicle pads: `ObjectiveSpawners.con` is
    not one of the seven layer files, so `load_gameplay_objects` never reads
    them, and without them a DestroyTargetObjective has nothing to watch.

    The pad's template is the chain's last definition of it (Battle of
    Britain's `ObjectiveSpawnerTemplates.con` redefines `britain_FactorySpawner`
    to make `Factory_Objective`, after `ObjectSpawnTemplates.con` made it a
    `Britain_Factory` pad). Returns how many pads were added.
    """
    added = 0
    have = {(inst.template.lower(), inst.position) for inst in layer.object_spawns}
    for placement in setup.target_pads():
        key = placement.template.lower()
        spec = setup.spawner_templates.get(key)
        if spec is None:
            continue
        layer.object_spawn_templates[key] = spec
        if (key, placement.position) in have:
            continue
        layer.object_spawns.append(StaticInstance(
            placement.template, placement.position, placement.rotation,
            team=setup.spawner_team(placement)))
        have.add((key, placement.position))
        added += 1
    return added


def load_objective_setup(files: LevelFiles, script: str) -> ObjectiveSetup | None:
    """The objectives a mode script's chain declares, or None when it
    declares none (every game type but ObjectiveMode)."""
    setup = parse_objective_setup(script_files(files, script))
    return setup if setup.objectives else None


# The kinds of object a mode script makes that are the round's machinery, not
# scenery. The layer files place the first three (`load_gameplay_objects`);
# a CTF flag base (`FlagBase`, which hangs its `flagTemplate` flag at
# `setFlagLocation`) with its `Flag`, and every objective
# (`DestroyTargetObjective`, `ANDCompositeObjective`, `TimerObjective`, ...)
# have no counterpart in the viewer. None is drawn as a static.
GAMEPLAY_KINDS = frozenset({"controlpoint", "spawnpoint", "objectspawner",
                            "flagbase", "flag"})


def is_gameplay_kind(kind: str | None) -> bool:
    """True for a template kind that is round machinery (`GAMEPLAY_KINDS`,
    or any `...Objective`); False for scenery and for an unknown kind."""
    if not kind:
        return False
    lowered = kind.lower()
    return lowered in GAMEPLAY_KINDS or lowered.endswith("objective")


def load_game_types(files: LevelFiles) -> dict[str, GameType]:
    """Every game type the level offers, keyed by its `GameTypes/` file's own
    name and read from the script a round of it runs (`game_type_script`).

    `GameTypes/` says which game types exist: it is the menu's list, and the
    server refuses to queue a mode whose `GameTypes/<mode>.con` is missing. The
    content is the root script's. Across vanilla and the two packs the two
    disagree on 22 game types' tickets, 25 bleed rates and 29 sets of layer
    files, all of Road to Rome's CoOp among them (the root takes the flags from
    `SinglePlayer/` and the vehicles from `Conquest/`, the reverse of
    `GameTypes/`). The census is
    `features/bf1942-engine-reference/surveys/mode_script_root_vs_gametypes.py`.

    A level with no `GameTypes/` directory yields an empty map; the caller
    then has only the layer directories to go on, which is what the extractor
    did before game types were read at all.
    """
    out: dict[str, GameType] = {}
    for rel in sorted(files.under("GameTypes")):
        if not rel.lower().endswith(".con"):
            continue
        stem = rel.rsplit("/", 1)[-1][:-4]
        name = _canonical_game_type(stem)
        hit = game_type_script(files, stem)
        if hit is None:
            continue
        gt = parse_game_type(files.read(hit).decode("latin-1", "replace"), name)
        gt.source = hit
        made = script_objects(files, hit)
        gt.objects, gt.declared = made.objects, made.declared
        if any(kind in OBJECTIVE_KINDS for kind in gt.declared.values()):
            gt.objectives = load_objective_setup(files, hit)
        if not gt.mode:
            # `GameTypes/Conquest.con` that only runs bare scripts still means
            # Conquest: the file name is the game type either way.
            gt.mode = _canonical_mode(name.lower())
        out[name] = gt
    return out


def compose_game_type_layers(files: LevelFiles, game_types: dict[str, GameType],
                             layers: dict[str, GameplayObjects], strict: bool = True) -> None:
    """Give every game type whose layer is not a plain directory reading its
    own layer, read from the files its script actually runs.

    The engine's `run` is per file. Road to Rome's `GameTypes/CoOp.con` runs
    `SinglePlayer/SoldierSpawns`, `SinglePlayer/ObjectSpawns` and
    `Conquest/ControlPoints`; Secret Weapons' Gothic Line runs
    `SinglePlayer/SoldierSpawns` and `Conquest/ObjectSpawns`. Neither is any
    one directory's layout, so neither can be named by a directory: the entry
    is keyed by the **game type's** own name (`CoOp`), and `gt.mode` is
    repointed at it so every consumer — the per-layer `gameTypes` list, the
    ticket lookup, the page's `?mode=CoOp` — resolves to what the engine runs.

    A game type named after a layer directory whose canonical files are not
    what its script runs lands on a key `layers` already holds: FHSW
    Operation_Hailstone's ObjectiveMode runs `ObjectiveMode/*_8km` and leaves
    stale pre-8km `SoldierSpawns.con` / `ObjectSpawns.con` /
    `ControlPoints.con` beside them, 4096 m off on z (FHX-32: every sampled
    soldier spawn of the bake stood in open sea). The directory reading is
    then a layer no round loads, so it is corrected **in place** — every
    holder of the object, `extract_map.load_level`'s default `info.gameplay`
    included, sees what the engine runs.

    35 of the 3,048 GameTypes scripts across the 18 installed mods straddle
    directories (6 Road to Rome, 8 Secret Weapons, 3 Forgotten Hope, 6 FHSW,
    12 bf1918), 58 run two files of one ingredient (the
    `ObjectSpawnsAllied`/`Axis` family, vanilla Battle_of_Britain's
    SinglePlayerAllied/Axis among them), and the `*_8km` levels (FHSW
    Operation_Hailstone, Air_Raid_Alert_-Kure-1945, Operation_Kikusui_day2
    and FHSWEurope's copies) run differently named ones; no vanilla level
    straddles, which is why a directory-keyed reading looked complete.
    Mutates `game_types` and `layers` in place.
    """
    for name, gt in game_types.items():
        if not gt.composed:
            continue
        composed = load_gameplay_objects(files, gt.mode, sources=gt.files, strict=strict)
        composed.mode = name
        existing = layers.get(name)
        if existing is not None:
            vars(existing).update(vars(composed))
        else:
            layers[name] = composed
        gt.mode = name


# The shipped spellings vary (`Coop.con`, `CoOp.con`, `coop.con`); the site
# needs one name per game type.
_GAME_TYPE_NAMES = ("Conquest", "CoOp", "Ctf", "Tdm", "ObjectiveMode",
                    "Search_And_Destroy", "SinglePlayer")


def _canonical_game_type(name: str) -> str:
    for known in _GAME_TYPE_NAMES:
        if known.lower() == name.lower():
            return known
    return name


def tickets_for_mode(game_types: dict[str, GameType],
                     mode: str) -> "TicketInfo | None":
    """The ticket counts the game type that loads `mode` declares.

    Needed because the script is not named after the layer: SinglePlayer's
    tickets are the CoOp game type's (`Coop.con`). Conquest first when two game
    types load the same layer, else the first in `GAMEPLAY_MODES` order.
    """
    if not mode:
        return None
    hits = [gt for gt in game_types.values()
            if gt.mode.lower() == mode.lower() and gt.tickets is not None]
    if not hits:
        return None
    hits.sort(key=lambda gt: _mode_rank(gt.name.lower()))
    return hits[0].tickets


@dataclass
class TicketInfo:
    """Starting tickets and per-minute ticket loss for a gameplay mode."""

    mode: str = ""
    team1: int | None = None
    team2: int | None = None
    loss_per_min_team1: int | None = None
    loss_per_min_team2: int | None = None
    # The script's own `game.maxNrOfPlayers`, which replaces the server's max
    # players before the round starts, and so the count the starting tickets
    # scale by (ledger TKT-2). Two shipped scripts set it, both after their
    # bleed lines: Kasserine Pass co-op (18) and EoD's cs_minimetzel co-op (32).
    max_players: int | None = None


def parse_tickets(text: str) -> TicketInfo:
    """Parse ticket counts from a game type's script.

    Returns starting tickets and ticket loss per minute for each team.
    The engine reads `Game.setNumberOfTickets <team> <count>` and
    `Game.setTicketLostPerMin <team> <rate>`. Team is typically 1 or 2.
    These are a 16-player server's numbers: a round scales both by its max
    players over 16 (`viewer/round-state.js`, ledger TKT-1, TKT-4).
    """
    out = TicketInfo()
    for ns, cmd, args in _commands(text):
        if ns != "game":
            continue
        tokens = args.split()
        if cmd == "setnumberoftickets" and len(tokens) >= 2:
            team_str, count_str = tokens[0], tokens[1]
            try:
                team = int(team_str)
                count = int(float(count_str))
                if team == 1:
                    out.team1 = count
                elif team == 2:
                    out.team2 = count
            except (ValueError, IndexError):
                pass
        elif cmd == "setticketlostpermin" and len(tokens) >= 2:
            team_str, rate_str = tokens[0], tokens[1]
            try:
                team = int(team_str)
                rate = int(float(rate_str))
                if team == 1:
                    out.loss_per_min_team1 = rate
                elif team == 2:
                    out.loss_per_min_team2 = rate
            except (ValueError, IndexError):
                pass
        elif cmd == "maxnrofplayers" and tokens:
            try:
                out.max_players = int(float(tokens[0]))
            except ValueError:
                pass
    return out


def load_tickets(files: LevelFiles, mode: str | None = None) -> TicketInfo | None:
    """Read ticket configuration from the script a round of `mode` runs: the
    level's root `<mode>.con`, else `GameTypes/<mode>.con` (`game_type_script`).

    Returns None if there is no script or it declares no tickets.
    Falls back through GAMEPLAY_MODES if no mode is specified.
    """
    modes_to_try = [mode] if mode else GAMEPLAY_MODES
    for try_mode in modes_to_try:
        if not try_mode:
            continue
        hit = game_type_script(files, try_mode)
        if not hit:
            continue
        try:
            text = files.read(hit).decode("latin-1", "replace")
            info = parse_tickets(text)
            if info.team1 is not None or info.team2 is not None:
                info.mode = try_mode
                return info
        except Exception:
            continue
    return None


#: `game.set<Side>Debriefing<Class><Result>` -> (side, key): the eight lines
#: the round's debriefing writes under its title, one per side and result
#: (`LevelManager::setAlliedDebriefingMajorVictory` 0x08459de0 ..
#: `setAxisDebriefingMinorDefeat` 0x08459ec0; ledger ROUND-8).
DEBRIEFING_VERBS = {
    f"set{side}debriefing{size}{result}": (side, f"{size}{result.title()}")
    for side in ("allied", "axis")
    for size in ("major", "minor")
    for result in ("victory", "defeat")
}
#: ObjectiveMode's own four (`game.setObjective<Side><Result>`,
#: `LevelManager::setObjectiveAlliedVictory` 0x08459fc0 ..
#: `setObjectiveAxisDefeat` 0x0845a020), which the client's ObjectiveMode
#: branch shows instead of the eight (ledger ROUND-8). Filed under the
#: pseudo-side `objective`: `alliedVictory` .. `axisDefeat`.
DEBRIEFING_VERBS.update({
    f"setobjective{side}{result}": ("objective", f"{side}{result.title()}")
    for side in ("allied", "axis")
    for result in ("victory", "defeat")
})

#: `game.set<Side><Field>`: the single-player screens' words for one side,
#: the campaign's story, the mission objectives, the hints and the Instant
#: Battle story (`Menu/Init.con` writes all four per side). Filed as
#: `campaign[side][field]`.
SIDE_BRIEFING_VERBS = {
    f"set{side}{field}": (side, field)
    for side in ("allied", "axis")
    for field in ("campaign", "objectives", "hints", "skirmish")
}


@dataclass
class BriefingInfo:
    """The multiplayer trio of `Menu/Init.con` (`level-content.md` Gap 14),
    and the round's debriefing lines beside it.

    `objectives` and `map_type` hold the raw con values: a localisation key
    (`MULTIPLAYER_BRIEFING_WAKE`, `MULTIPLAYER_MAP_TYPE_ASSAULT_MAP`) or, on
    Kasserine_Pass and Truk, the literal English sentence. `map_id` is the
    quoted `game.setMapId` string. `debriefing` is `{side: {key: value}}`
    over `DEBRIEFING_VERBS` (`allied`/`axis`, `majorVictory` ..
    `minorDefeat`), the same raw values. Resolving the keys against the mod
    chain's merged lexicon is the caller's job (`resolve_briefing`), because
    the lexicon is a menu-side file and a test feeds these dataclasses
    directly.

    `campaign` is `{side: {field: value}}` over `SIDE_BRIEFING_VERBS`: what
    the single-player plates show for the side the player fights on
    (`campaign`, `objectives`, `hints`, `skirmish`), raw until resolved.
    """

    objectives: str | None = None
    map_type: str | None = None
    map_id: str | None = None
    debriefing: dict[str, dict[str, str]] = field(default_factory=dict)
    campaign: dict[str, dict[str, str]] = field(default_factory=dict)


def parse_briefing(text: str) -> BriefingInfo:
    """Read `game.setMultiplayerBriefingObjectives/MapType` and `setMapId`,
    and the eight `game.set<Side>Debriefing*` lines.

    The debriefing lines are what the end of a round shows under its title
    (`0x006aad90`, ledger ROUND-8). The file's single-player verbs
    (`setAlliedCampaign`, `setAxisObjectives`, `setAlliedHints`,
    `setAxisSkirmish`) are read too, into `campaign`: the campaign
    (`features/single-player-campaign`) shows them for the player's side.

    `game.setLocalized` is deliberately not consulted to decide key versus
    literal text: Kasserine_Pass and Truk ship `setLocalized 0` and quote
    their objectives sentence, but their `mapType` values are still bare
    lexicon keys, so what decides is the quoting itself (a quoted arg is the
    literal, a bare word is a key).
    """
    out = BriefingInfo()
    for ns, cmd, args in _commands(text):
        if ns != "game":
            continue
        arg = args.strip()
        if cmd == "setmultiplayerbriefingobjectives" and arg:
            out.objectives = arg
        elif cmd == "setmultiplayerbriefingmaptype" and arg:
            out.map_type = arg
        elif cmd == "setmapid" and arg:
            out.map_id = arg.strip('"')
        elif cmd in DEBRIEFING_VERBS and arg:
            side, key = DEBRIEFING_VERBS[cmd]
            out.debriefing.setdefault(side, {})[key] = arg
        elif cmd in SIDE_BRIEFING_VERBS and arg:
            side, key = SIDE_BRIEFING_VERBS[cmd]
            out.campaign.setdefault(side, {})[key] = arg
    return out


def _unquote(value: str | None) -> str | None:
    if value is None:
        return None
    value = value.strip()
    if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
        return value[1:-1]
    return value


def resolve_briefing(briefing: BriefingInfo,
                     lexicon: dict[str, str] | None) -> BriefingInfo:
    """Resolve the briefing's lexicon keys in place.

    A value that arrived quoted (Kasserine_Pass, Truk) is the text itself and
    is only unquoted. A bare word is a `menu.rfa`/`lexiconAll.dat` key and is
    looked up in `lexicon`; a key the lexicon does not answer stays the key so
    the gap is visible in the file rather than silently dropped.
    """
    resolved = BriefingInfo(
        objectives=_unquote(briefing.objectives),
        map_type=_unquote(briefing.map_type),
        map_id=briefing.map_id,
    )
    # A debriefing line resolves the way the map type does: a quoted value is
    # its own text, a bare word a lexicon key, an unknown key stays the key.
    for side, lines in briefing.debriefing.items():
        for key, raw in lines.items():
            text = _unquote(raw)
            if text == raw.strip() and lexicon and text in lexicon:
                text = lexicon[text]
            resolved.debriefing.setdefault(side, {})[key] = text
    # The single-player words resolve the same way, except that a bare key
    # the lexicon does not answer (or answers with the key itself) is dropped
    # rather than kept: vanilla names a `BRIEFING_<SIDE>_HINTS_<LEVEL>` key on
    # every level and its lexicon's record for each is the key, and a plate
    # that printed the key would be worse than no hint.
    for side, lines in briefing.campaign.items():
        for key, raw in lines.items():
            text = _unquote(raw)
            if text == raw.strip():
                word = text
                if not (lexicon and word in lexicon) or lexicon[word].strip() == word:
                    continue
                text = lexicon[word]
            text = text.strip()
            if text:
                resolved.campaign.setdefault(side, {})[key] = text
    if lexicon:
        if resolved.objectives and resolved.objectives not in lexicon:
            pass  # literal text (or an unresolved key): keep it
        elif resolved.objectives:
            resolved.objectives = lexicon[resolved.objectives]
        if resolved.map_type and resolved.map_type in lexicon:
            resolved.map_type = lexicon[resolved.map_type]
    return resolved


def load_briefing(files: LevelFiles,
                  lexicon: dict[str, str] | None) -> BriefingInfo | None:
    """Read `Menu/Init.con` and resolve it against the chain lexicon.

    Returns None when the level ships no Menu/Init.con and no lexicon record
    names it — every installed vanilla level ships the trio, but the lookup is
    level-relative and case-insensitive through `LevelFiles` either way.
    """
    hit = files.find("Menu/Init.con")
    if not hit:
        return None
    text = files.read(hit).decode("latin-1", "replace")
    briefing = parse_briefing(text)
    if briefing.objectives is None and briefing.map_type is None \
            and briefing.map_id is None and not briefing.debriefing \
            and not briefing.campaign:
        return None
    return resolve_briefing(briefing, lexicon)


def parse_spawn_templates(text: str) -> dict[str, SpawnTemplate]:
    """`ObjectSpawner` name -> the vehicle each team gets from it."""
    out: dict[str, SpawnTemplate] = {}
    current: SpawnTemplate | None = None
    for ns, cmd, args in _commands(text):
        if ns != "objecttemplate":
            continue
        tokens = args.split()
        if cmd == "create":
            current = None
            if len(tokens) >= 2 and tokens[0].lower() == "objectspawner":
                current = SpawnTemplate(name=tokens[1])
                out[tokens[1].lower()] = current
        elif cmd in ("active", "activesafe"):
            # `ObjectTemplate.active <name>` reopens that template, and the
            # lines after it are its own. One this text has not declared as a
            # spawner (the mod's `AirP51H_SP67Spawner`) is not read here, and
            # its lines must not land on the last spawner created: FHSW
            # Operation_Kikusui_day2's template-less `Lionspawner` took the
            # P51H the next `Active` block names and stood it in the sea
            # (FHX-31).
            current = out.get(tokens[-1].lower()) if tokens else None
        elif current is None:
            continue
        elif cmd == "setobjecttemplate" and len(tokens) >= 2:
            try:
                team = int(tokens[0])
            except ValueError:
                continue
            name = tokens[1]
            if team in (1, 2) and name.lower() not in ("none", "paratrooperspawnobject"):
                current.vehicles[team] = name
        elif cmd == "teamonvehicle" and tokens:
            try:
                flag = int(tokens[0])
            except ValueError:
                continue
            current.team_on_vehicle = flag != 0
        elif cmd == "minspawndelay" and tokens:
            try:
                current.min_spawn_delay = float(tokens[0])
            except ValueError:
                pass
        elif cmd == "maxspawndelay" and tokens:
            try:
                current.max_spawn_delay = float(tokens[0])
            except ValueError:
                pass
        elif cmd == "spawndelay" and tokens:
            try:
                current.spawn_delay = float(tokens[0])
            except ValueError:
                pass
        elif cmd == "spawndelayatstart" and tokens:
            try:
                current.spawn_delay_at_start = float(tokens[0])
            except ValueError:
                pass
        elif cmd == "timetolive" and tokens:
            try:
                current.time_to_live = float(tokens[0])
            except ValueError:
                pass
        elif cmd == "distance" and tokens:
            try:
                current.distance = float(tokens[0])
            except ValueError:
                pass
        elif cmd == "damagewhenlost" and tokens:
            try:
                current.damage_when_lost = float(tokens[0])
            except ValueError:
                pass
    return out


def spawn_vehicle(spawner: str, team: int | None,
                  templates: dict[str, SpawnTemplate]) -> str | None:
    spec = templates.get(spawner.lower())
    if spec is None:
        return None
    # `spec.team_on_vehicle` is deliberately not consulted: it is a bool about
    # stamping the team onto the spawned object, and the hull is chosen by the
    # instance's own `Object.setteam` alone. See `SpawnTemplate`.
    if team is not None and team in spec.vehicles:
        return spec.vehicles[team]
    return spec.vehicles.get(2) or spec.vehicles.get(1)


# Refractor +Z is glTF -Z after the exporter mirrors the world.
_RCM_TO_GLTF = {
    "positivex": "px",
    "negativex": "nx",
    "positivey": "py",
    "negativey": "ny",
    "positivez": "nz",
    "negativez": "pz",
}


def parse_cubemap_rcm(text: str) -> dict[str, str]:
    """glTF-axis cubemap faces (`px`/`nx`/...) from an `ENVMAP_*.rcm`."""
    faces: dict[str, str] = {}
    for line in text.splitlines():
        if "=" not in line:
            continue
        key, _, value = line.partition("=")
        face = _RCM_TO_GLTF.get(key.strip().lower())
        if face is None:
            continue
        path = value.strip().strip('"').replace("\\", "/")
        if path:
            faces[face] = path
    return faces


def _color3(token: str) -> tuple[float, float, float]:
    """`0.63/0.59/0.33` as a vec3; a bare `0.5` is grey (Wake's deepColor)."""
    try:
        return con_mod.vec3(token)
    except ValueError:
        v = float(token)
        return (v, v, v)


def _vec2(tokens: list[str]) -> tuple[float, float]:
    """`1/0` in one token, or `-0.03 0.015` in two (Cloud.setSpeed)."""
    if len(tokens) >= 2:
        return (float(tokens[0]), float(tokens[1]))
    a, _, b = tokens[0].partition("/")
    return (float(a), float(b or 0.0))


def _rgba255(token: str) -> tuple[float, float, float, float] | None:
    """`255/150/0/100` — the engine's 0..255 RGBA, normalised to 0..1. Alpha
    is genuinely used (vanilla's five sun flares run 50, 200, 155, 50, 100),
    so it is kept rather than folded into the colour."""
    parts = token.split("/")
    if len(parts) != 4:
        return None
    try:
        values = [float(p) for p in parts]
    except ValueError:
        return None
    return tuple(v / 255.0 for v in values)   # type: ignore[return-value]


# `ObjectTemplate.set<Flare|Corona><Field> <value> <index>`, the field names
# lower-cased. Everything past the prefix is one of these.
_FLARE_FIELDS = {
    "texture": "texture",
    "size": "size",
    "size2": "size2",
    "scale": "scale",
    "rot": "rot",
    "color": "color",
    "color2": "color2",
    "srcblend": "src_blend",
    "destblend": "dest_blend",
    "distfadescale": "dist_fade_scale",
    "fadeanglefactor": "fade_angle_factor",
}
_FLARE_FLOATS = {"size", "size2", "scale", "rot", "dist_fade_scale",
                 "fade_angle_factor"}


def _parse_flare_verb(flare: LensFlare, which: str, field_key: str,
                      tokens: list[str]) -> None:
    """One `set<Flare|Corona><Field>` line onto its indexed sprite."""
    attr = _FLARE_FIELDS.get(field_key)
    if attr is None or not tokens:
        return
    # The index is the last token; a line that omits it addresses sprite 0.
    index = 0
    value_tokens = tokens
    if len(tokens) >= 2:
        try:
            index = int(float(tokens[-1]))
            value_tokens = tokens[:-1]
        except ValueError:
            index = 0
    if index < 0:
        return
    table = flare.flares if which == "flare" else flare.coronas
    element = table.setdefault(index, FlareElement())
    raw = value_tokens[0] if value_tokens else ""
    if attr in _FLARE_FLOATS:
        try:
            setattr(element, attr, float(raw))
        except ValueError:
            return
    elif attr in ("color", "color2"):
        rgba = _rgba255(raw)
        if rgba is not None:
            setattr(element, attr, rgba)
    else:
        setattr(element, attr, raw)


_INIT_INCLUDE = re.compile(r"^[ \t]*include[ \t]+(.+?)[ \t]*$", re.IGNORECASE)


def read_init_script(files, relative: str, _depth: int = 0) -> str:
    """A level script's text with each bare `include <path>` spliced in place.

    `include` executes the named file inline, resolved beside the file the
    line is in (CON-14), so its lines run between the includer's line before
    and after it. Montblainville's `Init/SkyAndSun.con` ends with `include
    Lenz.con` (`Init/Lenz.con`). A target the level does not ship, a cycle or
    a nest past eight deep is left out, as a failed include runs nothing.
    """
    text = files.read(relative).decode("latin-1")
    if "include" not in text.lower() or _depth >= 8:
        return text
    folder = relative.replace("\\", "/").rsplit("/", 1)[0] if "/" in relative.replace("\\", "/") else ""
    out: list[str] = []
    for line in con_mod.strip_comments(text).splitlines():
        match = _INIT_INCLUDE.match(line)
        if not match:
            out.append(line)
            continue
        target = match.group(1).strip().strip('"').replace("\\", "/")
        resolved = posixpath.normpath(f"{folder}/{target}") if folder else target
        if resolved.lower() == relative.lower() or files.find(resolved) is None:
            continue
        out.append(read_init_script(files, resolved, _depth + 1))
    return "\n".join(out)


def parse_init_con(text: str, info: LevelInfo) -> None:
    # FH and FHSW test `v_is_coop` here (the NonPush texture path, kits with
    # parachutes): decide it as a Conquest host does (FHR-3).
    if "v_is_coop" in text.lower():
        text = con_mod.resolve_coop_conditionals(con_mod.strip_comments(text))
    # The sky box is the geometry template named `SkyBox`: `Sky.initSky`
    # (BF1942.exe 0x005be800) asks the geometry template manager for that
    # name and instances it, whatever was created last (LOAD-33). BF1918's
    # Ramskapelle creates its `Cloud` between `SkyBox` and `Sky.initSky`;
    # the old rule (the file loaded right before `initSky`) drew the cloud
    # sheet as the sky. A second `create` of a name configures nothing
    # (LOAD-1), so its `.file` is ignored. Comment lines are already
    # stripped, so the REM'd cloud geometry in vanilla SkyAndSun.con does
    # not count -- which is also what makes `cloud_mesh` a reliable
    # clouds-exist signal: only a mod that genuinely creates the cloud
    # template (bf1918, FHSW, ...) leaves an active `GeometryTemplate.create
    # ... Cloud` + `.file` pair.
    geometry_files: dict[str, str | None] = {}
    active_geometry: str | None = None
    # `ObjectTemplate.create LensFlare <name>` opens a block: every
    # `ObjectTemplate.*` line after it belongs to that template until the next
    # `create`. `Object.create <template>` / `Object.name <name>` then makes
    # the instance `Sky.setSun` points at.
    active_flare: LensFlare | None = None
    pending_object_template: str | None = None
    for ns, cmd, args in _commands(text):
        tokens = args.split()
        if ns == "objecttemplate":
            if cmd == "create":
                # Any other `create` closes the flare block, whatever it makes.
                # A second `create` of a name makes nothing and leaves no
                # template open (LOAD-1), so the lines after it configure
                # nothing: Montblainville's `include Lenz.con` re-creates
                # `TSun` after `SkyAndSun.con` has created it (and its
                # `Object.create TSun` already stands).
                active_flare = None
                if len(tokens) >= 2 and tokens[0].lower() == "lensflare" \
                        and tokens[1].lower() not in {k.lower() for k in info.lens_flares}:
                    active_flare = info.lens_flares[tokens[1]] = LensFlare(name=tokens[1])
                continue
            if active_flare is None:
                continue
            if cmd == "setlensflarecount" and tokens:
                active_flare.flare_count = int(float(tokens[0]))
            elif cmd == "setbackflarecount" and tokens:
                active_flare.back_flare_count = int(float(tokens[0]))
            elif cmd == "setcoronacount" and tokens:
                active_flare.corona_count = int(float(tokens[0]))
            elif cmd == "setvisibilityangledeg" and tokens:
                active_flare.visibility_angle_deg = float(tokens[0])
            elif cmd == "setflarefadeall" and tokens:
                active_flare.flare_fade_all = float(tokens[0])
            elif cmd == "setcoronafadeall" and tokens:
                active_flare.corona_fade_all = float(tokens[0])
            elif cmd.startswith("setflare"):
                _parse_flare_verb(active_flare, "flare", cmd[len("setflare"):], tokens)
            elif cmd.startswith("setcorona"):
                _parse_flare_verb(active_flare, "corona", cmd[len("setcorona"):], tokens)
            continue
        if ns == "object":
            if cmd == "create" and tokens:
                pending_object_template = tokens[0]
            elif cmd == "name" and tokens and pending_object_template:
                info.flare_objects[tokens[0]] = pending_object_template
                pending_object_template = None
            continue
        if ns == "geometrytemplate" and cmd == "create" and len(tokens) >= 2:
            name = tokens[1].lower()
            active_geometry = None if name in geometry_files else name
            if active_geometry is not None:
                geometry_files[active_geometry] = None
        elif ns == "geometrytemplate" and cmd == "file" and tokens:
            if active_geometry is not None:
                geometry_file = tokens[0].replace("\\", "/").rsplit("/", 1)[-1]
                geometry_files[active_geometry] = geometry_file
                if active_geometry == "cloud":
                    info.sky.cloud_mesh = geometry_file
        elif ns == "renderer":
            # Live console words only — confirmed against BF1942.exe string table
            # and Setup registrars (fogStart 0x008cf99c, fogEnd 0x008cfa0c,
            # fogColorVec 0x008cfa7c). `fogLinearStart` / `fogLinearEnd` /
            # `setFogColorVec` appear in level Init.con files but are absent
            # from the client and w32ded binaries; treating them as live fogged
            # Tobruk/Gazala/Stalingrad/Kasserine to authored dead values and
            # Midway to a colour the engine never applies.
            if cmd == "fogcolorvec" and tokens:
                try:
                    info.fog_color = con_mod.vec3(tokens[0])
                except ValueError:
                    pass
            elif cmd == "fogstart" and tokens:
                info.fog_start = float(tokens[0])
                engine_set_fog_start(info, info.fog_start)
            elif cmd == "fogend" and tokens:
                info.fog_end = float(tokens[0])
                engine_set_fog_end(info, info.fog_end)
            elif cmd == "setviewdistance" and tokens:
                info.view_distance = float(tokens[0])
            elif cmd == "ambientcolor" and tokens:
                info.lighting.ambient_color = _color3(tokens[0])
            elif cmd == "diffusecolor" and tokens:
                info.lighting.diffuse_color = _color3(tokens[0])
            elif cmd == "globalambientcolor" and tokens:
                info.lighting.global_ambient = _color3(tokens[0])
            elif cmd == "specularcolor" and tokens:
                info.lighting.specular_color = _color3(tokens[0])
            elif cmd == "animatedmeshambientcolor" and tokens:
                info.lighting.animated_mesh_ambient = _color3(tokens[0])
            elif cmd == "animatedmeshdiffusefactor" and tokens:
                try:
                    info.lighting.animated_mesh_diffuse_factor = float(
                        tokens[0].split("/")[0])
                except ValueError:
                    pass
        elif ns == "shadow" and cmd == "shadowcolor" and tokens:
            # One number, or `r/g/b` as Battle of Britain writes it: the
            # client's own stream read (`con.shadow_color`).
            color = con_mod.shadow_color(tokens[0])
            if color is not None:
                info.lighting.shadow_color = color
        elif ns == "shadermanager" and cmd == "settextureparam" and len(tokens) >= 2:
            if tokens[0].lower() == "envmap":
                info.envmap_rcm = tokens[1].replace("\\", "/").strip("/")
                info.envmap_alternative_paths = list(info.texture_alternative_paths)
        elif ns == "texturemanager" and cmd == "alternativepath" and tokens:
            info.texture_alternative_path = tokens[0].replace("\\", "/").strip("/")
            info.texture_alternative_paths.append(info.texture_alternative_path)
        elif ns == "sky":
            if cmd == "sunlightdirectionvec" and tokens:
                try:
                    info.sun_direction = con_mod.vec3(tokens[0])
                except ValueError:
                    pass
            elif cmd == "initsky":
                if geometry_files.get("skybox"):
                    info.sky.mesh = geometry_files["skybox"]
            elif cmd == "setrotangle" and tokens:
                info.sky.rot_angle = float(tokens[0])
            elif cmd == "changeofsskyheight" and tokens:
                info.sky.height_offset = float(tokens[0])
            elif cmd == "addcloud":
                info.sky.has_cloud = True
            elif cmd == "changeofscloudheight" and tokens:
                info.sky.cloud_ofs_height = float(tokens[0])
            elif cmd == "changeofsclouddist" and tokens:
                info.sky.cloud_dist = float(tokens[0])
            elif cmd == "setsun" and tokens:
                info.sun_object = tokens[0]
        elif ns == "cloud":
            if cmd == "setspeed" and tokens:
                try:
                    info.sky.cloud_speed = _vec2(tokens)
                except ValueError:
                    pass
            elif cmd == "settexscale" and tokens:
                info.sky.cloud_tex_scale = float(tokens[0])
            elif cmd == "setheight" and tokens:
                info.sky.cloud_height = float(tokens[0])
        elif ns == "game":
            if cmd == "setviewdistance" and tokens:
                try:
                    info.game_view_distance = float(tokens[0])
                except ValueError:
                    pass
                else:
                    engine_set_view_distance(info, info.game_view_distance)
            elif cmd == "setactivecombatarea" and len(tokens) >= 4:
                info.combat = CombatArea(
                    float(tokens[0]), float(tokens[1]),
                    float(tokens[2]), float(tokens[3]),
                )
            elif cmd == "setbeforespawncameraposition" and len(tokens) >= 2:
                try:
                    info.camera = con_mod.vec3(tokens[1])
                except (ValueError, IndexError):
                    pass
        elif ns == "water":
            _parse_water(info, cmd, tokens)


def _parse_water(info: LevelInfo, cmd: str, tokens: list[str]) -> None:
    if not tokens:
        if cmd == "specularenable":
            info.water.specular = True
        return
    w = info.water
    try:
        if cmd == "color":
            w.color = _color3(tokens[0])
            info.water_color = w.color        # kept for older scene.json readers
        elif cmd == "deepcolor":
            w.deep_color = _color3(tokens[0])
        elif cmd == "shallowcolor":
            w.shallow_color = _color3(tokens[0])
        elif cmd == "texlayer1":
            w.tex_layer1 = tokens[0].replace("\\", "/")
        elif cmd == "texlayer2":
            w.tex_layer2 = tokens[0].replace("\\", "/")
        elif cmd == "normalmap":
            w.normal_map = tokens[0].replace("\\", "/")
        elif cmd == "scrolldirection1":
            w.scroll_dir1 = _vec2(tokens)
        elif cmd == "scrolldirection2":
            w.scroll_dir2 = _vec2(tokens)
        elif cmd == "scrolldirectionnormalmap":
            w.scroll_dir_normal = _vec2(tokens)
        elif cmd == "scrolllayer1":
            w.scroll1 = float(tokens[0])
        elif cmd == "scrolllayer2":
            w.scroll2 = float(tokens[0])
        elif cmd == "scrollnormalmap":
            w.scroll_normal = float(tokens[0])
        elif cmd == "tilelayer1":
            w.tile1 = float(tokens[0])
        elif cmd == "tilelayer2":
            w.tile2 = float(tokens[0])
        elif cmd == "tilenormalmap":
            w.tile_normal = float(tokens[0])
        elif cmd == "specularenable":
            w.specular = tokens[0].strip() not in ("0", "false")
        elif cmd == "specularcolor":
            w.specular_color = _color3(tokens[0])
        elif cmd == "specularstreakfactor":
            w.streak_factor = float(tokens[0])
        elif cmd == "lightdirection":
            w.light_direction = con_mod.vec3(tokens[0])
        elif cmd == "watershallowalpha":
            w.shallow_alpha = float(tokens[0])
        elif cmd == "wateralphadepth":
            w.alpha_depth = float(tokens[0])
        elif cmd == "watercolordepth":
            w.color_depth = float(tokens[0])
        elif cmd == "envmapcolor":
            w.envmap_color = _color3(tokens[0])
        # `wateshallowalpha` (El Alamein's typo) falls through on purpose:
        # the engine's own property table has no such string, so retail
        # renders with the built-in default and parity keeps that.
    except ValueError:
        pass


@dataclass
class MaterialMap:
    """`Materialmap.raw` — one MaterialManager material id per heightmap sample.

    The file is exactly one byte per `Heightmap.raw` sample at the same `dim`,
    and the byte is the terrain material id the damage tables key off (the
    0..15 band of `materialManagerdefine.con`: 1 Water, 3 Juicy grass,
    10 Dry sand, 11 Wet sand, 12 Rock, 14 Dirt road, ...). Nothing decodes it
    — there is no palette in the way. `Textures/TerrainPalette.pal`, which
    sits beside it, is a 256-entry RIFF *colour* palette for the terrain art
    and has nothing to do with these ids.

    The proof is semantic: El Alamein is 59% id 10, which the define file
    labels literally "Dry sand (El Alamein)"; Wake is 95% id 11 "Wet sand";
    Bocage is 56% id 3 "Juicy grass". Each map is the surface it looks like.

    `ids` are the ids the server answers, not the file's bytes: the engine
    keeps four bits a sample (TERR-18). `PatchTerrain::init` packs each row
    pair by pair into one byte, `(row[2k] << 4) | (row[2k+1] & 0xf)`
    (lnxded 0x083d5e07..0x083d5e2c, a `dim * dim / 2` table at +0x140), and
    `getMaterial` 0x083d6800 answers the high nibble for an even column and
    the low for an odd one (0x083d68d5..0x083d68ec). So every sample reads
    as `byte & 0xf`: a stray 119 in a mod's map is material 7.
    """
    dim: int
    spacing: float
    ids: bytes

    def material_at(self, ix: int, iz: int) -> int:
        ix = max(0, min(self.dim - 1, ix))
        iz = max(0, min(self.dim - 1, iz))
        return self.ids[iz * self.dim + ix]

    def histogram(self) -> dict[int, int]:
        counts: dict[int, int] = {}
        for value in self.ids:
            counts[value] = counts.get(value, 0) + 1
        return dict(sorted(counts.items()))


# The bits of a `Materialmap.raw` byte the server keeps (TERR-18).
MATERIAL_ID_MASK = 0x0F


def decode_material_map(data: bytes, world_size: float) -> MaterialMap:
    """One byte per sample, square, same grid as the heightmap; each id is the
    byte's low nibble, the one the engine keeps (TERR-18)."""
    dim = int(math.isqrt(len(data)))
    if not data or dim * dim != len(data):
        raise ValueError(f"material map is not square ({len(data)} bytes)")
    return MaterialMap(dim=dim, spacing=world_size / dim,
                       ids=bytes(b & MATERIAL_ID_MASK for b in data))


def decode_heightmap(data: bytes, world_size: float, y_scale: float) -> Heightmap:
    if len(data) < 2 or len(data) % 2:
        raise ValueError(f"heightmap length {len(data)} is not a uint16 grid")
    samples_n = len(data) // 2
    dim = int(math.isqrt(samples_n))
    if dim * dim != samples_n:
        raise ValueError(f"heightmap is not square ({samples_n} samples)")
    samples = list(struct.unpack(f"<{samples_n}H", data))
    spacing = world_size / dim
    return Heightmap(dim=dim, spacing=spacing, y_scale=y_scale, samples=samples)


_LIGHTMAP_NAME = re.compile(
    r"(?P<stem>[^/\\]+)_(?P<x>-?\d+)-(?P<y>-?\d+)-(?P<z>-?\d+)\.(?:tga|dds)$",
    re.IGNORECASE,
)


def parse_object_lightmap_name(path: str) -> tuple[str, int, int, int] | None:
    """`barack_m1_1703-67-547.tga` -> mesh stem plus truncated world position."""
    leaf = path.replace("\\", "/").rsplit("/", 1)[-1]
    match = _LIGHTMAP_NAME.search(leaf)
    if match is None:
        return None
    return (
        match.group("stem").lower(),
        int(match.group("x")),
        int(match.group("y")),
        int(match.group("z")),
    )


def object_lightmap_key(mesh_file: str, position: tuple[float, float, float],
                        ) -> tuple[str, int, int, int]:
    stem = mesh_file.replace("\\", "/").rsplit("/", 1)[-1]
    if stem.lower().endswith(".sm"):
        stem = stem[:-3]
    x, y, z = position
    return stem.lower(), int(x), int(y), int(z)


def object_lightmap_palette(files: "LevelFiles") -> list[tuple[int, int, int]]:
    """The 256 colours the client puts a level's 8-bit object lightmaps
    through (ledger LM-5): `ObjectLightmaps/Palette.pal`, a RIFF PAL whose
    RGBX entries start at byte 0x18; else `Palette.act`, 768 bytes of RGB;
    else the client's own ramp, (0, i, i). The lightmap TGAs carry an identity
    grey map of their own, which the client never reads, so the palette is
    what gives every vanilla atlas its floor and its warm top end (Wake: index
    0 is (17, 17, 22), 76 is (84, 81, 76)).
    """
    found = files.find("ObjectLightmaps/Palette.pal")
    if found:
        raw = files.read(found)
        if len(raw) >= 0x18 + 256 * 4:
            return [tuple(raw[0x18 + i * 4:0x18 + i * 4 + 3]) for i in range(256)]
    found = files.find("ObjectLightmaps/Palette.act")
    if found:
        raw = files.read(found)
        if len(raw) >= 768:
            return [tuple(raw[i * 3:i * 3 + 3]) for i in range(256)]
    return [(0, i, i) for i in range(256)]


def index_object_lightmaps(files: "LevelFiles") -> dict[tuple[str, int, int, int], str]:
    """Archive path for each baked object lightmap, keyed by mesh and position."""
    out: dict[tuple[str, int, int, int], str] = {}
    for name in files.names():
        if "objectlightmap" not in name.lower():
            continue
        parsed = parse_object_lightmap_name(name)
        if parsed is not None:
            out[parsed] = name
    return out


def tile_world_origin(tex_offset_x: int, tex_offset_y: int,
                      col: int, row: int,
                      patch: float = PATCH_METERS) -> tuple[float, float]:
    """World-space southwest corner of `Tx{col}x{row}`.

    `texOffset` is the world patch index of Tx00x00 when the files are numbered
    from zero (Wake, Midway, Tobruk). When the offset is 0 the filename *is*
    the world patch (Berlin's Tx06x06). A negative offset means "unused patches
    on that axis" — Tobruk's `texOffsetY -10` with only rows 0-5 shipped — so
    it does not shift the origin. `patch` is the level's own (`patch_grid`);
    whether the engine draws the tile at all is `tile_in_window`.
    """
    origin_x = max(tex_offset_x, 0) * patch
    origin_z = max(tex_offset_y, 0) * patch
    return origin_x + col * patch, origin_z + row * patch


def patch_grid(world_size: float, heightmap_dim: int) -> tuple[int, float]:
    """`(patches per axis, metres per patch)` the engine cuts a terrain into.

    `PatchTerrain::init` (lnxded 0x083d5460; the client's twin 0x006819a0,
    `sar eax,6` at 0x00681a38) takes `dim >> 6` patches per axis, stores
    `dim >> log2(P)` = 64 samples per patch, and sizes a patch
    `getSizeX() / P` metres truncated (`fistp` under a chop control word),
    `getSizeX` being `worldSize` truncated the same way (0x083d5f80 returns
    `+0xb4`). Nothing in `Terrain.con` names the patch size: it follows
    from the heightmap's resolution alone. The 512-sample heightmaps on 2048 m
    vanilla levels and the 256-sample ones on 1024 m levels both make 256 m;
    Medina Ridge's 512 samples over 1024 m make 128 m, FHSW's Dover Strait's
    512 over 8192 m make 1024 m. Ledger TERR-1.
    """
    per_axis = max(1, int(heightmap_dim) // PATCH_SAMPLES)
    return per_axis, world_size / per_axis


def tile_in_window(tex_offset: int, index: int, per_axis: int) -> bool:
    """Whether the engine draws file tile `index` on one axis at all.

    The client walks world patches `c` in `0..P-1` and asks for file
    `c - texOffset` (or `c` itself when the offset is negative), but only while
    the file index is non-negative and `c < P - |texOffset|`; every other patch
    gets the default texture (0x00681f60..0x00682039; the limit is computed at
    0x00681e0b as `P - texOffset`, or `texOffset + P` when negative). So a
    positive offset insets the tiles from both sides, a negative one from the
    far side only, and a shipped file outside that window is never drawn:
    XPack2's Kbely_Airfield ships a ninth row and column (Tx08xNN) on its
    8-patch world, FHSW's Operation_Hailstone four rows past its window.
    The patch is compared with that limit unsigned (`jae` at 0x00681fbe and
    0x00681fc4), so a limit below zero bounds nothing: an offset under `-P`
    draws every file `0..P-1`. No installed level has `|texOffset| >= P`.
    Ledger TERR-2.
    """
    world = index + max(tex_offset, 0)
    limit = per_axis - abs(tex_offset)
    return index >= 0 and world < per_axis and (limit < 0 or world < limit)


# Like con.py's _COMMAND but the command part may itself be dotted:
# `Object.geometry.scale 1.2/1.4/1.2` is one command named `geometry.scale`,
# and the shared single-dot regex silently drops the whole line.
_DOTTED_COMMAND = re.compile(r"^(\w+)\.([\w.]+?)(?:[ \t]+(.*?))?[ \t]*$")


def _commands(text: str) -> list[tuple[str, str, str]]:
    text = con_mod.strip_comments(text)
    out: list[tuple[str, str, str]] = []
    for line in text.splitlines():
        match = _DOTTED_COMMAND.match(line.strip())
        if match:
            ns, cmd, args = match.group(1).lower(), match.group(2).lower(), match.group(3) or ""
            out.append((ns, cmd, args))
    return out


_SSC_EXTERN = re.compile(r"#map<([^>]+)>", re.IGNORECASE)

# An include chain four files deep is normal (CorsairEngine -> EngineHigh ->
# Dive -> EngineMap); anything past this is a cycle in authored data.
_SSC_MAX_INCLUDE_DEPTH = 12


def resolve_ssc_path(source: str, relative: str) -> str:
    """Resolve a `#include` against the archive path of the including file."""
    parts = source.replace("\\", "/").split("/")[:-1]
    for segment in relative.replace("\\", "/").split("/"):
        if segment in ("", "."):
            continue
        if segment == "..":
            if parts:
                parts.pop()
        else:
            parts.append(segment)
    return "/".join(parts)


def _ssc_lines(text: str, source: str,
               include: Callable[[str], str | None] | None,
               depth: int = 0, level: str = "high",
               skipping: list[bool] | None = None,
               want: str | None = None):
    """Flatten a script's lines, expanding `#include` where it appears.

    `#include` is textual for *patch* state — a file included between
    `newPatch` and the next `newPatch` contributes layers to that patch, which
    is exactly how the Corsair picks up `airplanedive.wav` from `Dive.ssc`.
    But `#templateLevel` is scoped to the file that declares it. The Thompson
    proves the difference: its `High.ssc` includes `MGdist.ssc`, which is a
    HIGH/MEDIUM/LOW dispatcher of its own and ends on LOW — read textually,
    the Fire Loop patch that follows the include would be filed under LOW and
    an SMG would have no fire sound at the quality the game actually plays.
    So an include starts at the including file's current tier, may switch
    tiers internally, and the includer's tier resumes when it returns —
    emitted here as a synthetic `#templateLevel` line so the parser needs no
    notion of file boundaries.

    And an `#include` that sits under a tier other than `want` is never
    opened (ledger SSC-6). The engine keeps one tier per open file
    (`BF1942.exe` deque 0x00a8fca8: an include pushes an empty tier,
    0x007fa3c4, end of file pops it, 0x007f9e7a) and drops a line whose file's
    tier is set and is not the wanted one *before* `#include` is looked at
    (0x007fa010 runs ahead of 0x007fa3f0 in 0x007fb0e0). Expanding it anyway
    is not harmless: `Browning.ssc` includes `Medium.ssc` under MEDIUM, whose
    own includes (`ShellBounce.ssc`, `MGdist.ssc`) open a HIGH section of
    their own, so at HIGH their 46 shell and distance samples, and their
    `randomPlay 1`, landed in the Fire Loop patch the HIGH file had left open.

    Skipped regions are dropped here too, because the engine drops them before
    it looks at any directive: `/*` and `beginSkip` are *one* mechanism, a
    single flag (`BF1942.exe` 0x007f9a80, flag `0x00a8fb30`, called first in
    the per-line pipeline at 0x007fb0e0). Read off that function, the rules
    are not C's:

    * A line **containing** `*/`, or equal to `endSkip`, clears the flag and is
      itself dropped — the close test runs first and unconditionally, so a
      `*/` with no opener is simply eaten (`KettenKradEngine.ssc` ships one).
    * A line containing `/*`, or equal to `beginSkip`, sets it and is dropped.
    * So the unit is the *line*, not the character span: `load x.wav /* note */`
      loses the `load` too, and a self-contained `/* one liner */` never opens
      a skip at all because the close test matched first.
    * There is no terminator requirement. 373 of the 849 scripts that use the
      markers never close them — `LynxHorn.ssc` is a horn followed by `/*` and
      a whole copy-pasted jeep engine — and the flag simply stays set. It is
      reset only when the top-level parse finishes (0x007fb040), which is why
      it is threaded through the include recursion rather than scoped per file.
    * Being first in the pipeline, it swallows `#include` and `#templateLevel`
      inside a skipped region as well.
    """
    if skipping is None:
        skipping = [False]
    for raw in text.splitlines():
        line = raw.strip()
        lowered = line.lower()
        if "*/" in line or lowered.startswith("endskip"):
            skipping[0] = False
            continue
        if skipping[0]:
            continue
        if "/*" in line or lowered.startswith("beginskip"):
            skipping[0] = True
            continue
        if lowered.startswith("#templatelevel"):
            parts = line.split()
            if len(parts) > 1:
                level = parts[1].lower()
        if lowered.startswith("#include"):
            tokens = line.split(None, 1)
            if include is None or len(tokens) < 2 or depth >= _SSC_MAX_INCLUDE_DEPTH:
                continue
            if want is not None and level != want:
                continue
            target = resolve_ssc_path(source, tokens[1].strip())
            nested = include(target)
            if nested is None:
                continue
            yield from _ssc_lines(nested, target, include, depth + 1, level,
                                  skipping, want)
            # An include that ran off the end still skipping leaves the flag
            # set, and the engine's tier is global, so nothing is restored.
            if not skipping[0]:
                yield f"#templateLevel {level}"
            continue
        yield line


def _ssc_floats(tokens: list[str]) -> list[float]:
    """Numbers out of a `a/b/c` or `a / b` tail, whatever the spacing."""
    out: list[float] = []
    for piece in " ".join(tokens).replace("/", " ").split():
        try:
            out.append(float(piece))
        except ValueError:
            pass
    return out


def _project_layer(patch: SoundPatch, sample: SoundSample) -> None:
    """Write `sample` into `patch`'s single-voice view (file, loop, volume,
    minimum distance and its first `Volume <- Distance` ramp)."""
    patch.file = sample.file
    patch.loop = sample.loop
    patch.volume = sample.volume
    patch.min_distance = sample.min_distance
    patch.near_distance = patch.far_distance = None
    patch.ramp_start_val = patch.ramp_delta_val = None
    for eff in sample.effects:
        if eff.source == "distance" and eff.destination == "volume" \
                and eff.envelope == "ramp":
            if len(eff.params) >= 2:
                patch.near_distance = eff.params[0]
                patch.far_distance = eff.params[1]
            if len(eff.params) >= 4:
                patch.ramp_start_val = eff.params[2]
                patch.ramp_delta_val = eff.params[3]
            break


def picked_voice(patch: SoundPatch, key: str) -> SoundPatch | None:
    """The one layer a looping `randomPlay` patch sounds for one emitter.

    A trigger of a `randomPlay` patch rolls `rand() % loads` over every load,
    `silence.wav` included (BF1942.exe 0x008030a0; a silence load counts,
    0x00802db0, and plays nothing), and a patch holding a loop is not
    triggered again while it sounds (0x008030a0's latch, 0x008024c0): so each
    emitter keeps the one pick it rolled when it started (ledger SND-15).
    DC Final's `birds_eu.ssc` is eight bird loops and nineteen silences: seven
    trees in ten are quiet and the rest carry one of eight birds, where every
    tree used to sing `Env_Birds5`. The roll here is a stable hash of `key`
    (the template and where it stands), so a re-bake picks the same tree for
    the same bird; the game's own roll is `rand()` at run time.

    Returns a one-layer view of the picked load, or None for a silence.
    """
    slot = zlib.crc32(key.encode("utf-8")) % len(patch.samples)
    sample = patch.samples[slot]
    if sample.file.replace("\\", "/").lower().endswith("silence.wav"):
        return None
    voice = SoundPatch(level=patch.level, file=sample.file, samples=[sample])
    _project_layer(voice, sample)
    return voice


def parse_ssc(text: str, *, level: str | None = None,
              include: Callable[[str], str | None] | None = None,
              source: str = "") -> list[SoundPatch]:
    """Parse a Refractor .ssc sound script into patches of layered samples.

    `level` filters to one `#templateLevel` tier (the Options -> Sound detail
    setting, *not* an RPM band — `CorsairEngine.ssc` is nothing but a dispatcher
    that includes EngineHigh/Medium/Low, and all three contain the same
    three-band RPM crossfade). Left `None`, every patch is kept and tagged with
    the tier it was declared under, which is what the map-ambience path wants.

    `include` is a reader that turns a resolved archive path into text; without
    it `#include` lines are dropped, which is the old behaviour.
    """
    patches: list[SoundPatch] = []
    current: SoundPatch | None = None
    sample: SoundSample | None = None
    current_level = "high"
    want = level.lower() if level else None
    in_effect = False
    in_map = False
    effect: SoundEffect | None = None

    def close_patch(patch: SoundPatch | None) -> None:
        """Project the first layer onto the patch's single-voice view."""
        if patch is None or not patch.samples:
            return
        flag = 0
        for loaded, smp in enumerate(patch.samples, start=1):
            if 0 <= smp.random_play < loaded:
                flag = smp.random_play
        patch.random_play = flag != 0
        _project_layer(patch, patch.samples[0])

    for line in _ssc_lines(text, source, include, want=want):
        if not line or line.startswith("rem") or line.startswith("//") \
                or line.startswith("***") or line.startswith(";"):
            continue
        lower = line.lower()

        # `#beginMap Engine / Rpm / DiveAngle / #endMap` declares the extern
        # channels the owning object feeds; the bare channel names inside are
        # not directives.
        if in_map:
            if lower.startswith("#endmap"):
                in_map = False
            continue
        if lower.startswith("#beginmap"):
            in_map = True
            continue
        if lower.startswith("#templatelevel"):
            parts = line.split()
            if len(parts) > 1:
                current_level = parts[1].lower()
            continue
        if lower.startswith("#"):
            continue
        if want is not None and current_level != want:
            continue

        if lower.startswith("newpatch"):
            close_patch(current)
            current = SoundPatch(level=current_level, file="", loop=False,
                                 volume=1.0, min_distance=1.0)
            patches.append(current)
            sample = None
            in_effect = False
            continue
        if lower.startswith("begineffect"):
            in_effect = True
            effect = SoundEffect(destination="", source="", envelope="")
            continue
        # `endeffec` (sic) ships in vanilla and the engine ignores the typo
        # rather than staying inside the effect; matching on the short prefix
        # costs nothing and keeps a mistyped block from swallowing the rest.
        if lower.startswith("endeffec"):
            if in_effect and effect is not None and sample is not None \
                    and effect.destination and effect.envelope:
                sample.effects.append(effect)
            in_effect = False
            effect = None
            continue

        parts = line.split()
        cmd = parts[0].lower()

        if in_effect:
            if effect is None:
                continue
            if cmd == "controlsource" and len(parts) > 1:
                effect.source = parts[1].lower()
                found = _SSC_EXTERN.search(line)
                if found:
                    effect.extern = found.group(1).strip()
            elif cmd == "controldestination" and len(parts) > 1:
                effect.destination = parts[1].lower()
            elif cmd == "envelope" and len(parts) > 1:
                effect.envelope = parts[1].lower()
            elif cmd.startswith("p") and len(parts) > 1:
                # `param`, plus the `pram` typo that ships in two vanilla files.
                try:
                    effect.params.append(float(parts[1]))
                except ValueError:
                    pass
            continue

        if cmd == "load" and len(parts) > 1:
            if current is None:
                current = SoundPatch(level=current_level, file="", loop=False,
                                     volume=1.0, min_distance=1.0)
                patches.append(current)
            sample = SoundSample(file=parts[1].replace("\\", "/"))
            current.samples.append(sample)
            continue
        if current is None:
            continue
        if sample is None:
            continue
        if cmd == "randomplay":
            # `atoi` of the next token, so a bare `randomPlay` is 0.
            found = re.match(r"[+-]?\d+", parts[1]) if len(parts) > 1 else None
            sample.random_play = int(found.group()) if found else 0
            continue
        if cmd == "loop":
            sample.loop = True
        elif cmd.startswith("volume"):
            # `volume.2` (sic) ships with no separating space.
            val = parts[1] if len(parts) > 1 else cmd.removeprefix("volume")
            try:
                sample.volume = float(val)
            except ValueError:
                pass
        elif cmd == "mindistance" and len(parts) > 1:
            try:
                sample.min_distance = float(parts[1])
            except ValueError:
                pass
        elif cmd == "priority" and len(parts) > 1:
            try:
                sample.priority = int(float(parts[1]))
            except ValueError:
                pass
        elif cmd == "trigger" and len(parts) > 1:
            sample.trigger = parts[1].lower()
            # `trigger Volume` flags the Volume effect declared last so far
            # (SND-37); `Default` and `Release` set the sample's kind only.
            if sample.trigger == "volume":
                for effect in reversed(sample.effects):
                    if effect.destination == "volume":
                        effect.trigger = True
                        break
        elif cmd == "stop" and len(parts) > 1:
            sample.stop = parts[1].lower()
        elif cmd == "stereo":
            sample.stereo = True
        elif cmd == "doppleroff":
            sample.doppler_off = True
        elif cmd == "randomstartpitch":
            values = _ssc_floats(parts[1:])
            if len(values) >= 2:
                sample.random_start_pitch = (values[0], values[1])
            elif values:
                sample.random_start_pitch = (values[0], values[0])
        elif cmd == "relativeposition":
            values = _ssc_floats(parts[1:])
            if len(values) >= 3:
                sample.relative_position = (values[0], values[1], values[2])

    close_patch(current)
    return patches


def parse_sound_scripts(text: str) -> dict[str, tuple[str, str]]:
    """Every `loadSoundScript` in one `.con`, keyed by the template it binds to.

    Returns `name.lower() -> (kind, script path)`, the path still relative to
    the folder the `.con` itself lives in — `Sounds/CorsairEngine.ssc` on the
    Corsair's Engine, `../Common/Sounds/HullLeft.ssc` on its outer wings.
    Sound is attached per *template*, not per vehicle: one `Physics.con`
    typically binds an engine script, two airframe-creak scripts and a landing
    gear script to four different children.
    """
    out: dict[str, tuple[str, str]] = {}
    name = ""
    kind = ""
    for ns, cmd, args in _commands(text):
        if ns != "objecttemplate":
            continue
        tokens = args.split()
        if cmd in ("create", "activesafe") and len(tokens) >= 2:
            kind, name = tokens[0].lower(), tokens[1]
        elif cmd == "loadsoundscript" and tokens and name:
            out.setdefault(name.lower(), (kind, tokens[0].replace("\\", "/")))
    return out


def _distance_volume(patch: SoundPatch) -> list[float] | None:
    """The first layer's `Volume <- Distance` ramp, every param it was given.

    A six-param ramp's p5 and p6 are its curve and exponent (ledger SSC-7,
    BF1942.exe 0x00803aa0), which `area-sound.js` evaluates through
    `ssc-curves.js`, so they are kept: four params are a linear ramp."""
    if not patch.samples:
        return None
    for eff in patch.samples[0].effects:
        if eff.destination == "volume" and eff.source == "distance" \
                and eff.envelope == "ramp" and len(eff.params) >= 4:
            return [float(v) for v in eff.params[:6]]
    return None


def parse_area_cons(text: str) -> list[AreaSoundTemplate]:
    """Every AreaObject or SimpleObject sound template in a Sounds/*.con file.

    A level's `Sounds/Crickets.con` declares `Crickets_1` .. `Crickets_9` one
    after another (Baytown), `Seagulls.con` two, Anzio's three; a reader that
    kept only the file's last `create` left the rest of them silent, because
    `StaticObjects.con` places each by name (`level-template-defined-not-baked`
    in `audit_mod.py`: 21 of Road to Rome's, 4 of Secret Weapons').
    """
    out: list[AreaSoundTemplate] = []
    tmpl: AreaSoundTemplate | None = None
    for ns, cmd, args in _commands(text):
        if ns != "objecttemplate":
            continue
        tokens = args.split()
        if cmd == "create" and len(tokens) >= 2:
            kind = tokens[0].lower()
            name = tokens[1]
            tmpl = AreaSoundTemplate(name=name, kind=kind)
            out.append(tmpl)
        elif tmpl is None:
            continue
        elif cmd == "loadsoundscript" and tokens:
            tmpl.ssc_file = tokens[0].replace("\\", "/")
        elif cmd == "triggerradius" and tokens:
            try:
                tmpl.trigger_radius = float(tokens[0])
            except ValueError:
                pass
        elif cmd == "addlinepoint" and tokens:
            coords = tokens[0].split("/")
            if len(coords) >= 2:
                try:
                    tmpl.line_points.append((float(coords[0]), float(coords[1])))
                except ValueError:
                    pass
    return out


def parse_area_con(text: str) -> AreaSoundTemplate | None:
    """The last sound template of a Sounds/*.con file (`parse_area_cons` has
    them all)."""
    found = parse_area_cons(text)
    return found[-1] if found else None


def _find_template_sound_script(template_name: str, library, objects,
                                shadowed=()) -> tuple[str, str] | None:
    """Find loadSoundScript in template tree (template itself or any child).

    Returns (source_con_path, script_path) if found, None otherwise.
    Walks the template tree breadth-first to find the first sound script.

    `shadowed` holds the lower-case names the level declares itself (its
    `Sounds/*.con`). Those are the level's objects, not the library's: the
    level's `Init.con` runs before the mod's `objects/` (LOAD-2) and the
    first `create` of a name owns it (LOAD-1), so the walk neither stops at
    one nor descends into the library's copy; `discover_level_sounds`'
    level-template pass emits them.
    """
    if library is None or objects is None:
        return None

    visited: set[str] = set()
    queue: list = [template_name]

    while queue:
        current = queue.pop(0)
        key = current.lower()
        if key in visited or key in shadowed:
            continue
        visited.add(key)

        tmpl = library.object(current)
        if tmpl is None:
            continue

        # Check if this template's source .con file has sound scripts
        if tmpl.source:
            con_hit = objects.find(tmpl.source)
            if con_hit:
                con_text = objects.read(con_hit).decode("latin-1", "replace")
                scripts = parse_sound_scripts(con_text)
                if key in scripts:
                    # A SupplyDepot's script is its *give* sound: the engine
                    # plays `Ammorefill.wav` while the depot is actually
                    # handing a soldier or a vehicle ammunition, and is silent
                    # otherwise. Shipped as building ambience it looped for
                    # ever beside all 621 vanilla ammo boxes and airfield
                    # depots. The viewer plays it from the depot's own give.
                    if scripts[key][0] == "supplydepot":
                        return None
                    return tmpl.source, scripts[key][1]

        # Add children to queue
        for child_ref in tmpl.children:
            if child_ref.template.lower() not in visited:
                queue.append(child_ref.template)

    return None


def _level_sound_children(template: str, library,
                          templates: dict[str, "AreaSoundTemplate"]
                          ) -> list[tuple[str, tuple[float, float, float]]]:
    """The level's own sound templates hanging off a placed template's tree.

    `(name, offset)` for each child the object library does not know but one
    of the level's `Sounds/*.con` declares. Telemark's turbines carry their
    hum this way: `Objects.rfa` adds `turbinesound` to the turbine by name,
    and only the level declares it (`Sounds/Environment.con` runs
    `turbinesound.con`), so neither the match on the placement's own template
    nor the library walk for building sounds sees it. `offset` is the child's
    `setPosition` summed down the tree in the root's own frame, each level
    turned by its parents' yaw (the rule `carried_spawners` places a held
    craft by). A static's emitter carries only the height, as a building's
    sound does; an emitter on a spawned object (`discover_level_sounds`'
    `spawned`) carries all three.

    A child the level declares is the level's even where the library has a
    template of that name too: the level's `Init.con` declares it first
    (LOAD-2) and the mod's later `create` makes nothing (LOAD-1). BF1918
    ships `objects/Ambiente/bird.con` and Battle of Leget its own
    `Sounds/birds.con`.
    """
    if library is None:
        return []
    out: list[tuple[str, tuple[float, float, float]]] = []
    seen: set[str] = set()
    queue: list[tuple[str, tuple[float, float, float], float]] = [
        (template, (0.0, 0.0, 0.0), 0.0)]
    while queue:
        name, (px, py, pz), yaw = queue.pop(0)
        if name.lower() in seen:
            continue
        seen.add(name.lower())
        tmpl = library.object(name)
        if tmpl is None:
            continue
        cos_y, sin_y = math.cos(math.radians(yaw)), math.sin(math.radians(yaw))
        for ref in tmpl.children:
            lx, ly, lz = ref.position
            below = (px + lx * cos_y + lz * sin_y, py + ly,
                     pz - lx * sin_y + lz * cos_y)
            if ref.template.lower() in templates:
                out.append((ref.template.lower(), below))
            else:
                queue.append((ref.template, below,
                              yaw + ((ref.rotation[0] if ref.rotation else 0.0) or 0.0)))
    return out


def discover_level_sounds(files: LevelFiles, static_objects: list[StaticInstance],
                         library=None, objects=None,
                         mode_statics=None, spawned=None) -> LevelSounds:
    """Extract ambient environment sound and placed area/coastline sounds.

    Args:
        files: Level archive files
        static_objects: Placed static instances from StaticObjects.con
        library: ObjectLibrary for template lookups (optional)
        objects: ArchivePool for reading .con/.ssc files (optional)
        mode_statics: `(inst, modes)` for the statics a mode script places
            (`extract_map.union_mode_statics`); each emitter they yield is
            tagged with those `modes`
        spawned: `(inst, modes, spawner)` for the objects the level's
            ObjectSpawners stand up (`extract_map.union_spawned_objects`):
            `inst` is the spawned template at its spawner's pose. Only the
            level's own sound templates on it are emitters (ledger SND-32);
            its engine, guns and parts are the vehicle rack's.

    When library and objects are provided, also harvests loadSoundScript from
    building statics (windmills, factories, guard towers, etc.).
    """
    sounds = LevelSounds()
    # Every placement an emitter can hang off, with the layers it stands in
    # (None = every layer). `StaticObjects.con` first, so its emitters keep
    # their order.
    placements = [(inst, None) for inst in static_objects]
    placements += [(inst, modes) for inst, modes in (mode_statics or ())]

    # 1. Global Ambient Sound from Sounds/Environment.con -> Environment.ssc.
    # Most levels use Sounds/, but some (e.g. Kasserine_Pass) ship a singular
    # Sound/ folder — check both for the con, the ssc, and the area scan below.
    env_ssc_name: str | None = None
    for env_con in ("Sounds/Environment.con", "Sound/Environment.con"):
        if not files.find(env_con):
            continue
        env_con_txt = files.read(env_con).decode("latin-1")
        for line in env_con_txt.splitlines():
            line = line.strip()
            if line.lower().startswith("environmentsound.load") and len(line.split()) > 1:
                env_ssc_name = line.split()[-1].replace("\\", "/").strip()
                break
        break
    if not env_ssc_name:
        env_ssc_name = "Environment.ssc"

    for candidate in [f"Sounds/{env_ssc_name}", f"Sound/{env_ssc_name}", env_ssc_name]:
        if files.find(candidate):
            ssc_txt = files.read(candidate).decode("latin-1")
            patches = parse_ssc(ssc_txt)
            for p in patches:
                if p.file and not p.file.lower().endswith("silence.wav"):
                    sounds.ambient = AmbientSoundInfo(file=p.file, volume=p.volume)
                    break
            if sounds.ambient is not None:
                break

    # 2. Area and point sound objects from Sounds/*.con
    templates: dict[str, AreaSoundTemplate] = {}
    for name in files.names():
        name_lower = name.lower().replace("\\", "/")
        if (
            ("sounds/" in name_lower or "sound/" in name_lower)
            and name_lower.endswith(".con")
            and not name_lower.endswith("environment.con")
        ):
            txt = files.read(name).decode("latin-1")
            for tmpl in parse_area_cons(txt):
                templates[tmpl.name.lower()] = tmpl

    # 3. Match templates with placements in static_objects: the placement's own
    # template, and any of the level's sound templates hanging off its tree.
    # A sound object is a SimpleObject like any other: every object's sound
    # patches start once, when it is created (ledger SND-19), whether a
    # static's tree made it or the tree of an object a pad stands up. Midway
    # in Forgotten Hope hangs its air-raid `Siren` under the hangar, which is
    # a PlayerControlObject an ObjectSpawner places, not a static (SND-32).
    emitters = [(inst, modes, None) for inst, modes in placements]
    emitters += [(inst, modes, spawner) for inst, modes, spawner in (spawned or ())]
    # One object, one voice: a pad that stands up a different template per
    # layer (Battle of Britain's factory, its objective twin, its bot twin)
    # carries the same siren on the same spot in each, so the layers join.
    placed_once: dict[tuple, PlacedAreaSound] = {}
    for inst, modes, spawner in emitters:
        matches: list[tuple[str, tuple[float, float, float]]] = []
        if inst.template.lower() in templates:
            matches.append((inst.template.lower(), (0.0, 0.0, 0.0)))
        matches += _level_sound_children(inst.template, library, templates)
        for key, (off_x, height, off_z) in matches:
            tmpl = templates[key]
            if not tmpl.ssc_file:
                continue

            ssc_candidate = tmpl.ssc_file
            ssc_hit = (
                files.find(f"Sounds/{ssc_candidate}")
                or files.find(f"Sound/{ssc_candidate}")
                or files.find(ssc_candidate)
            )
            if not ssc_hit:
                continue
            ssc_txt = files.read(ssc_hit).decode("latin-1")
            patches = parse_ssc(ssc_txt)
            patch = None
            for p in patches:
                if p.file and not p.file.lower().endswith("silence.wav"):
                    patch = p
                    break
            if patch is None:
                continue

            near_dist = patch.near_distance if patch.near_distance is not None else tmpl.trigger_radius
            far_dist = patch.far_distance if patch.far_distance is not None else max(near_dist * 2.0, tmpl.trigger_radius * 2.0)
            ox, oy, oz = inst.position
            oy += height
            if spawner is not None:
                # The spawned object stands at its spawner's pose, so the
                # child's offset turns with the spawner's yaw. A static's
                # emitter keeps to the height alone, as it always has.
                yaw = math.radians((inst.rotation[0] if inst.rotation else 0.0) or 0.0)
                ox += off_x * math.cos(yaw) + off_z * math.sin(yaw)
                oz += -off_x * math.sin(yaw) + off_z * math.cos(yaw)
                once = (key, round(ox, 3), round(oy, 3), round(oz, 3))
                earlier = placed_once.get(once)
                if earlier is not None:
                    if earlier.modes is None or not modes:
                        earlier.modes = None
                    else:
                        earlier.modes = earlier.modes + [
                            m for m in modes if m not in earlier.modes]
                    continue

            gltf_points: list[list[float]] = []
            is_area = tmpl.kind == "areaobject"
            if is_area:
                # `AreaObject::handleFrameUpdate` (lnxded 0x08269f30) adds each
                # line point straight to the object's x and z: the instance's
                # rotation is never applied, and the voice stands at the object's
                # own height. Fewer than three points and it does nothing at all.
                if len(tmpl.line_points) < 3:
                    continue
                for dx, dz in tmpl.line_points:
                    # glTF coordinate conversion: negate Z
                    gltf_points.append([round(ox + dx, 3), round(oy, 3), round(-(oz + dz), 3)])
            elif tmpl.line_points:
                # Line points on anything but an AreaObject have no reader in the
                # engine; the object is a point emitter at its own position.
                gltf_points.append([round(ox, 3), round(oy, 3), round(-oz, 3)])
            else:
                # Point emitter (like Siren)
                gltf_points.append([round(ox, 3), round(oy, 3), round(-oz, 3)])

            vol = patch.volume if patch.volume > 0 else (
                patch.ramp_start_val if patch.ramp_start_val is not None and patch.ramp_start_val > 0 else 0.6
            )
            placed = PlacedAreaSound(
                name=tmpl.name,
                # The level may ship its own copy of a sample under
                # `Sounds/{rate}/` (plural); the mod chain's `Sound/` root is
                # for chain-level audio. Prefer the first sample that the
                # level's own Sounds dirs hold — a script's first sample is
                # often a placeholder that no archive ships.
                file=_resolve_area_sample(patch.file, files),
                patch=patch,
                volume=vol,
                near_distance=near_dist,
                far_distance=far_dist,
                points=gltf_points,
                kind="area" if is_area else "point",
                min_distance=patch.min_distance,
                trigger_radius=tmpl.trigger_radius if is_area else None,
                distance_volume=_distance_volume(patch),
                loop=patch.loop,
                modes=list(modes) if modes else None,
                spawner=spawner,
            )
            sounds.areas.append(placed)
            if spawner is not None:
                placed_once[once] = placed

    # 4. Building sounds from static objects with loadSoundScript in their template tree
    if library is not None and objects is not None:
        # Cache the parsed patch per template to avoid re-parsing
        template_sounds: dict[str, SoundPatch | None] = {}

        for inst, modes in placements:
            template_key = inst.template.lower()
            # A template the level declares in its own `Sounds/*.con` is the
            # level's object, and step 3 has emitted it: one `Object.create`
            # is one object of one template. The mod library's template of
            # the same name never exists on this level, because the level's
            # `Init.con` declares first (LOAD-2) and the mod's later `create`
            # makes nothing (LOAD-1). BF1918's `objects/Ambiente/water1.con`
            # (a 25..550 m ramp) doubled every one of Battle of Leget's 48
            # `water1` (10..40 m) at the same point.
            if template_key in templates:
                continue

            # Check cache first
            if template_key not in template_sounds:
                # Find sound script in this template or its children
                script_info = _find_template_sound_script(
                    inst.template, library, objects, shadowed=templates)
                if script_info is None:
                    template_sounds[template_key] = None
                    continue

                source_con, script_path = script_info
                # Resolve script path relative to the .con file
                ssc_path = resolve_ssc_path(source_con, script_path)

                # Try to read the .ssc file from objects pool, then from the
                # level archive: a template the level declares in its own
                # root `objects.con` (DC Al Nas's `iraq_radio2`) names a
                # script beside it, `bf1942/levels/<level>/Sounds/Radio.ssc`,
                # which only the level archive holds.
                source = objects
                ssc_hit = objects.find(ssc_path)
                if ssc_hit is None and files.find(ssc_path) is not None:
                    source, ssc_hit = files, ssc_path
                if ssc_hit is None:
                    template_sounds[template_key] = None
                    continue

                try:
                    ssc_txt = source.read(ssc_hit).decode("latin-1", "replace")
                    patches = parse_ssc(ssc_txt)
                except Exception:
                    template_sounds[template_key] = None
                    continue

                # Find first non-silence patch: its first layer, or any of a
                # pick's (DC's birds lead with a bird, but a pick's silences
                # may come first).
                patch = None
                for p in patches:
                    sounding = [not smp.file.lower().endswith("silence.wav")
                                for smp in p.samples]
                    if sounding and (any(sounding) if p.random_play else sounding[0]):
                        patch = p
                        break
                template_sounds[template_key] = patch

            patch = template_sounds[template_key]
            if patch is None:
                continue

            ox, oy, oz = inst.position
            # A looping pick (`randomPlay 1` over loops, DC's tree birds):
            # this emitter's own roll, and nothing at all for a silence.
            if patch.random_play and len(patch.samples) > 1 and any(
                    smp.loop for smp in patch.samples):
                patch = picked_voice(
                    patch, f"{inst.template.lower()}|{ox:.2f}|{oy:.2f}|{oz:.2f}")
                if patch is None:
                    continue

            # Default sound parameters for building ambience
            # Most building sounds are continuous loops with modest range
            near_dist = patch.near_distance if patch.near_distance is not None else 10.0
            far_dist = patch.far_distance if patch.far_distance is not None else 40.0
            vol = patch.volume if patch.volume > 0 else (
                patch.ramp_start_val if patch.ramp_start_val is not None and patch.ramp_start_val > 0 else 0.5
            )

            first = patch.samples[0] if patch.samples else None
            offset = first.relative_position if first is not None else None
            # A one-shot's pick list (`randomPlay 1`): the event plays one
            # of them.
            pick = None
            if (patch.random_play and not patch.loop
                    and len(patch.samples) > 1):
                pick = [smp.file for smp in patch.samples if smp.file]
            pitch = first.random_start_pitch if first is not None else None
            sound_file, min_dist, ramp, loop = (
                patch.file, patch.min_distance, _distance_volume(patch), patch.loop)
            # Point emitter at the building's position. The client stands a
            # voice at its owner's transform times `relativePosition`
            # (0x00802620); only the height is carried here, which needs no
            # rotation convention (guardtow's wind is 15 m up the tower).
            if offset is not None:
                oy += offset[1]
            gltf_points = [[round(ox, 3), round(oy, 3), round(-oz, 3)]]

            sounds.areas.append(PlacedAreaSound(
                name=f"{inst.template}_static",
                file=sound_file,
                patch=patch,
                volume=vol,
                near_distance=near_dist,
                far_distance=far_dist,
                points=gltf_points,
                kind="point",
                min_distance=min_dist,
                distance_volume=ramp,
                loop=loop,
                random_play=pick,
                random_start_pitch=pitch,
                modes=modes,
            ))

    return sounds

