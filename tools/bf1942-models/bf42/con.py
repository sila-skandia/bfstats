"""Refractor `.con` object scripting — enough of it to rebuild a vehicle.

A `.sm` is one *part*: a hull, one road wheel, a turret. What makes those parts a
Sherman is `Objects/Vehicles/Land/Sherman/Objects.con`, a flat script of stateful
commands that the engine replays to build a template tree:

    ObjectTemplate.create Bundle ShermanComplex     -- start defining ShermanComplex
    ObjectTemplate.geometry Sherman_Hull_M1         -- ...its own mesh
    ObjectTemplate.addTemplate ShermanTower         -- ...a child instance
    ObjectTemplate.setPosition 0/-0.8/0             -- placing THAT CHILD, not the parent

The last line is the trap. `setPosition` and `setRotation` after an `addTemplate`
belong to the child instance just added; before any `addTemplate`, they belong to
the template itself. Miss that and every sub-part collapses onto the origin — which
looks exactly like "the turret is missing".

Templates are referenced across files (a tank's coaxial gun is a HandWeapon defined
somewhere under `Objects/HandWeapons/`), so the whole archive is parsed into one
namespace before anything is resolved.

`GeometryTemplate.create <kind> <name>` / `GeometryTemplate.file <meshfile>` in
`Geometries.con` is the second indirection: the name in `ObjectTemplate.geometry`
is a *geometry template*, and only that template knows which `.sm` file to load.
They usually match, but not always — Sherman's `Sherman_MGun_Mount_M1` loads
`Tank_MGun_Mount_M1.sm`.
"""

from __future__ import annotations

import bisect
import re
from dataclasses import dataclass, field

_REM_BLOCK = re.compile(r"^\s*beginrem\b.*?^\s*endrem\b", re.IGNORECASE | re.MULTILINE | re.DOTALL)
# Deliberately matched one line at a time. A multiline pattern here is a trap: the
# whitespace run after the command name will happily cross a newline and swallow the
# following line as this command's arguments, which silently drops every declaration
# that follows an argument-less command such as `renderer.endGlobalCluster`.
_EFFECT_KINDS = frozenset({"effectbundle", "emitter", "particle", "spriteparticle",
                           "spriteparticlenew"})
# EffectBundle properties that belong to the bundle even when written after
# `addTemplate` (which otherwise parks subsequent commands on the child).
# `timeToLive` / `setPosition` / `setRotation` after addTemplate stay child-
# scoped and are intentionally absent here.
_EFFECT_BUNDLE_SCOPED = frozenset({
    "saveinseparatefile", "loadsoundscript",
    "addworkonmaterial",
    "mindistanceunderwatersurface", "maxdistanceunderwatersurface",
    "loddistance", "setstartoneffects",
})
_COMMAND = re.compile(r"^(\w+)\.(\w+)(?:[ \t]+(.*?))?[ \t]*$")

# How the console finds a word (CON-15). `<Object>.<word>` is looked up
# case-blind as object + word; when that misses and the word starts with `get`
# or `set`, it is looked up once more without those three letters, and that
# second answer only counts if it is a property (`ConsoleObjects::
# getConsoleObject`, lnxded 0x08359b10, client 0x005ac750). So a property
# answers to its bare name and to `set<name>`: Desert Combat writes
# `ObjectTemplate.setGeometry` on 23 templates, vanilla writes the bare
# `hasCollisionPhysics` 1,923 times beside 867 `setHasCollisionPhysics`. A
# method (`setPosition`, `addTemplate`) is registered under its whole name and
# answers to nothing else.
#
# The branches below read each property under one spelling. These are the
# words they read that the console registers as a property of that object, in
# the spelling read, each checked against lnxded's own registrations
# (features/con-reader-spellings). Three are left out on purpose: `lodDistance`
# and `setLodDistance` are two different ObjectTemplate words, and so are
# `objectTemplate` and `setObjectTemplate`, and `type` is registered once per
# template class. A word missing here is still read under its own spelling.
_OBJECT_TEMPLATE_PROPERTIES = frozenset({
    # The after-death clock's words (HP-19; lnxded ConsoleClass111..114, 126,
    # 134 of Engine_WorldObjTemplBase, each a get/set property).
    "fadeattimetoliveafterdeath", "resetwhenremoved", "sinkintolandafterdeathspeed",
    "stayasdestroyed", "timetostartfadeafterdeath",
    "aitemplate", "allowreloadonemptycliponly", "altfireonce", "anglemod",
    "autoreload", "center1phands",
    "colorrgbaovertime", "cooldownpersec", "createinvisible", "criticaldamage",
    "cvmchase", "cvmexterntrace", "cvmflyby", "cvmfrontchase", "cvminside",
    "cvmtrace", "damagefromdeepwater", "damagefromwater", "damagetype", "damagewhenlost",
    "deepwaterdamagedelay", "deepwaterlevel",
    "destblendmode", "destroyonexit", "detonateonwatercollision",
    "dieaftercoll", "distance",
    "disttomindamage", "disttostartlosedamage", "drag", "endeffecttemplate",
    "exitspeedmod", "explodenearenemydistance", "firedelay", "fireincameradof",
    "fireingforce", "fireonce", "geometry", "gravitymodifier", "grip", "hasarmor",
    "hascollisioneffect", "hasmobilephysics", "hasrestrictedexit",
    "healdistance", "healfactor", "heataddwhenfire", "hideduringfiretime",
    "hitpoints", "holdobject", "hplostwhilecriticaldamage",
    "hplostwhiledamagefromdeepwater", "hplostwhiledamagefromwater",
    "hplostwhileupsidedown", "inertiamodifier",
    "invisible", "itemindex", "waterdamagedelay", "magsize", "magtype", "mass", "material",
    "material2", "maxdistanceunderwatersurface", "maxhitpoints",
    "maxnrofobjectspawned", "mindamage", "mindistanceunderwatersurface",
    "numofmag", "outsidehudoffset", "positionalspeedindof",
    "projectileposition", "projectiletemplate", "proximityfuseprimer", "radius",
    "recoilsize", "recoilspeed", "relativepositionindof", "reloadtime",
    "rememberexcessinput", "repairdistance", "repairfactor", "rotationalspeed",
    "roundoffire", "saveinseparatefile", "seatanimationlowerbody",
    "seatanimationupperbody", "seatflags", "selfhealfactor", "setacceleration",
    "setammobar", "setammobarfill", "setammobarposx", "setammobarposy",
    "setammobarsize", "setammobartextposx", "setammobartextposy",
    "setammoicon", "setasynchronyfire", "setattachtolistener",
    "setautomaticreset", "setbonename", "setcontinousrotationspeed",
    "setdamping", "setdifferential", "setenginetype", "setgearchangetime",
    "setgeardown", "setgeardownengineinput", "setgeardownheight", "setgearup",
    "setgearupengineinput", "setgearupheight", "sethascollisionphysics",
    "sethaspointphysics", "sethasturreticon", "sethealthbarfullicon",
    "sethealthbaricon", "setinputfire", "setinputtopitch", "setinputtoroll",
    "setinputtoyaw", "setkitteam", "setmaxrotation", "setmaxspeed",
    "setminrotation", "setnopropellereffectatspeed", "setnumberofgears",
    "setnumberofweaponicons", "setpivotposition", "setprimaryammoicon",
    "setscopeicon", "setsecondaryammoicon", "setsighticon", "setsnipersight",
    "setstrength", "setsubmarinehuddepthmodifier", "setsubmarinehuddirmodifier",
    "settorque", "setvehicleicon", "setvehicleiconpos", "setweaponlink",
    "showinfirstperson",
    "showinthirdperson", "size", "sizeovertime", "soldiercameraposition",
    "soldierzoomfov", "soldierzoomposition", "spawnoffset", "speedmod",
    "starteffecttemplate", "stopatendeffect", "team", "template", "texture",
    "timedelayonoverheat", "timetolive", "timetoliveafterdeath",
    "togglemouselook", "tracerscaler", "unzoombetweenfiretime", "usescope",
    "vehiclefov", "velocity", "visiblebarreltemplate",
    "visibledummyprojectiletemplate",
    "workonsoldiers", "workonvehicles", "ymodonexplosion", "zoomfov",
})
# `GeometryTemplate.lodDistance` is a terrain property, not `setLodDistance`.
_GEOMETRY_TEMPLATE_PROPERTIES = frozenset({"cullfactor", "file", "scale"})


def _set_twin(word: str) -> str:
    return word[3:] if word.startswith("set") else "set" + word


# The other spelling of each property, onto the one the branch reads.
_CONSOLE_SPELLINGS: dict[str, dict[str, str]] = {
    "objecttemplate": {_set_twin(w): w for w in _OBJECT_TEMPLATE_PROPERTIES},
    "geometrytemplate": {_set_twin(w): w for w in _GEOMETRY_TEMPLATE_PROPERTIES},
}


def console_word(namespace: str, command: str) -> str:
    """The spelling `add_con` reads for `<namespace>.<command>`, both lower case."""
    return _CONSOLE_SPELLINGS.get(namespace, {}).get(command, command)


# The Secret Weapons rocket and submarine words (`ObjectTemplate` fields
# under "Secret Weapons' rocket and submarine words"): word -> (field, type).
_SW_ROCKET_SUB_WORDS = {
    "vehiclecamerashake": ("vehicle_camera_shake", "token"),
    "disablespawnpointsonenter": ("disable_spawn_points_on_enter", "bool"),
    "subpos": ("sub_pos", "bool"),
    "destroyvehiclewhennoammo": ("destroy_vehicle_when_no_ammo", "bool"),
    "disablewhenfired": ("disable_when_fired", "bool"),
    "heatincrement": ("heat_increment", "float"),
    "coolingfactor": ("cooling_factor", "float"),
    # A property (CON-15): the packs write it `setHeatBarType`.
    "heatbartype": ("heat_bar_type", "token"),
    "setheatbartype": ("heat_bar_type", "token"),
    "inverseheatbar": ("inverse_heat_bar", "bool"),
    "usebuttonradius": ("use_button_radius", "float"),
    "lesseryawatspeed": ("lesser_yaw_at_speed", "float"),
    "leftanglemultiplier": ("left", "seat"),
    "rightanglemultiplier": ("right", "seat"),
    "headmaxanglemultiplier": ("headMax", "seat"),
    "upanglemultiplier": ("up", "seat"),
    "downanglemultiplier": ("down", "seat"),
}


def _read_sw_rocket_sub_word(obj, cmd: str, args: str) -> None:
    """One `_SW_ROCKET_SUB_WORDS` line onto `obj`; a value that does not
    parse leaves the field as it was."""
    name, kind = _SW_ROCKET_SUB_WORDS[cmd]
    tokens = args.split()
    if not tokens:
        return
    if kind == "token":
        setattr(obj, name, tokens[0].strip('"'))
        return
    if kind == "bool":
        if (value := truthy(args)) is not None:
            setattr(obj, name, value)
        return
    try:
        value = float(tokens[0])
    except ValueError:
        return
    if kind == "seat":
        obj.seat_angle_multipliers[name] = value
    else:
        setattr(obj, name, value)


def strip_comments(text: str) -> str:
    text = _REM_BLOCK.sub("", text)
    return "\n".join(
        line for line in text.splitlines()
        if not line.lstrip().lower().startswith("rem")
    )


_COOP_IF = re.compile(
    r"^\s*(if|elseif)\s+v_is_coop\s*(==|!=)\s*(true|false)\s*$", re.IGNORECASE)
_ANY_IF = re.compile(r"^\s*if\b", re.IGNORECASE)
_ANY_ELSEIF = re.compile(r"^\s*elseif\b", re.IGNORECASE)
_ELSE = re.compile(r"^\s*else\s*$", re.IGNORECASE)
_ENDIF = re.compile(r"^\s*endif\b", re.IGNORECASE)


def resolve_coop_conditionals(text: str, is_coop: bool = False) -> str:
    """The script with its `v_is_coop` tests decided, comments already gone.

    Forgotten Hope and FHSW ship `game/is_coop.con` (`v_is_coop` is True on a
    single-player game or a `GPM_COOP` round, False on a Conquest, CTF or TDM
    host) and their object scripts test it: the T34's rear passengers exist
    only `if v_is_coop == False`, a KingTiger bleeds while critically damaged
    only `if v_is_coop == True`, a Pak40 mount's speed differs. The library
    reads a script top to bottom without running it, so both arms of such a
    test used to apply and the later one won. This keeps only the arm a host
    of the given kind runs (the default is the dedicated Conquest server the
    viewer's rounds stand for, TKT-3). A test on any other variable is left as
    it was, both arms in, so nothing outside the `v_is_coop` family changes.
    Ledger FHR-3.
    """
    out: list[str] = []
    # One frame per open `if`: ("coop", outer_active, taken_so_far) for a
    # `v_is_coop` test, ("other",) for any other.
    frames: list[tuple] = []
    active = True
    value = "true" if is_coop else "false"
    for line in text.splitlines():
        m = _COOP_IF.match(line)
        if m:
            holds = (value == m.group(3).lower()) == (m.group(2) == "==")
            if m.group(1).lower() == "if":
                take = active and holds
                frames.append(("coop", active, take))
            elif frames and frames[-1][0] == "coop":
                _k, outer, taken = frames[-1]
                take = outer and not taken and holds
                frames[-1] = ("coop", outer, taken or take)
            else:
                take = active
            active = take
            continue
        if _ANY_IF.match(line):
            frames.append(("other",))
            if active:
                out.append(line)
            continue
        if _ANY_ELSEIF.match(line):
            # An `elseIf` of an "other" frame: untouched.
            if active:
                out.append(line)
            continue
        if _ELSE.match(line):
            if frames and frames[-1][0] == "coop":
                _k, outer, taken = frames[-1]
                active = outer and not taken
                frames[-1] = ("coop", outer, True)
            elif active:
                out.append(line)
            continue
        if _ENDIF.match(line):
            if frames:
                top = frames.pop()
                if top[0] == "coop":
                    active = top[1]
                    continue
            if active:
                out.append(line)
            continue
        if active:
            out.append(line)
    return "\n".join(out)


# `setInputTo*` takes either the symbolic constant or its raw enum id, and vanilla
# mixes the two. The numeric forms that actually occur are 4 and 5, always on the
# axis their symbolic twins use (`yaw 4` alongside 113 uses of `yaw c_PIMouseLookX`,
# `pitch 5` alongside 111 of `pitch c_PIMouseLookY`), which fixes the enum ordering.
# Whether a bound axis is a pose to hold or a rate to accumulate is decided by the
# declared span, not by the template kind. Across the 68 engine axes in vanilla the
# two populations do not overlap and there is nothing between them:
#
#   span 2250..15000   c_PIThrottle drivetrains, propellers, screws — accumulators
#                      (Willy roll +/-5000, every aircraft +/-3000..5000)
#   span 2             tracked and half-track hulls — a +/-1 degree body lean under
#                      steer and throttle (Sherman, Tiger, T34, PanzerIV, Hanomag...)
#
# Treating every Engine as a rate spins that 1 degree lean forever, and since a
# tank's tracks and road wheels are children of its Engine, the whole running gear
# orbits the hull.
#
# On an Engine, `position` means the servo holds an angle the gearbox reads, not a
# pose: no Engine axis ever poses its node (ledger PHY-15). Desert Combat fills the
# gap between the two vanilla populations -- its Humvee, Pickup and Lada declare
# their throttle over roll -100..100 -- and a viewer that posed that swung every
# wheel 100 degrees round the hull.
ACCUMULATOR_SPAN = 360.0

PLAYER_INPUTS = {
    "0": "c_PINone",
    "1": "c_PIYaw",
    "2": "c_PIPitch",
    "3": "c_PIRoll",
    "4": "c_PIMouseLookX",
    "5": "c_PIMouseLookY",
}

# A LandingGear is not player-bound: the engine drives it from altitude
# (`setGearDownHeight`) and throttle (`setGearUpEngineInput` /
# `setGearDownEngineInput`). The synthetic name below is not an engine
# constant — it exists so retraction rides the same rig schema as the
# input-driven axes, as a 0 (deployed) .. 1 (retracted) position.
GEAR_INPUT = "c_PILandingGear"

MODEL_CONFIGURATIONS = ("complex", "wreck")

# The template kinds that *are* a physics body — the ones whose declared
# motion is a force rather than a pose. A Camera's `setPivotPosition` is
# physics-adjacent data on a part the solver never touches, which is why it is
# not in here; a PlayerControlObject is the body those forces are applied to
# rather than one of the things applying them, and it always has children, so
# it never needs the exemptions this set grants.
PHYSICS_TEMPLATE_KINDS = frozenset({
    "engine", "spring", "wing", "floatingbundle", "landinggear",
})

# `ObjectTemplate.Grip` on a Spring. Not an enum — a bitfield, read out of
# `PhysicsGripFlags::operator<<` at 0x0054bb10 in the retail client and
# recorded under subsystem `physics` in
# `features/bf1942-engine-reference/symbols.json`. `c_PGFEngineDummyGrip` is
# 0x24 = EngineGrip | DummyGrip, which is why the "dummy" wheels a Sherman
# rides on read as engine-driven *and* cosmetic rather than as a fifth
# traction class; a consumer that string-compares the name instead of testing
# the bit gets that wrong. Vanilla uses four of the eight, the installed mods
# seven (no `c_PGFStaticFriction` anywhere).
PHYSICS_GRIP_FLAGS = {
    "c_pgfnogrip": 0x00,
    "c_pgfcontactgrip": 0x01,
    "c_pgfrollgrip": 0x02,
    "c_pgfenginegrip": 0x04,
    "c_pgfrollgripwhenoccupied": 0x08,
    "c_pgfdummygrip": 0x20,
    "c_pgfenginedummygrip": 0x24,
    "c_pgfstaticfriction": 0x80,
}


# Template kinds built on `RotationalBundleTemplate`'s ctor, and so carrying
# its `setMaxSpeed 1/1/1` and `setAcceleration 0.1/0.1/0.1` defaults (`rig`).
SERVO_TEMPLATE_KINDS = frozenset(
    ("rotationalbundle", "camera", "engine", "wing", "landinggear", "floatingbundle"))


def vec3(token: str) -> tuple[float, float, float]:
    parts = token.replace(",", "/").split("/")
    if len(parts) != 3:
        raise ValueError(f"not a vector: {token!r}")
    return tuple(float(p) for p in parts)


def vec3_lenient(token: str) -> tuple[float, float, float]:
    """A vector whose author trailed off — `15/0/` means 15/0/0.

    `setContinousRotationSpeed` triples in shipped data drop trailing
    components (vanilla's `RadarBun_tower_M1` says `15/0/`), which the engine
    reads as zero rather than as an error.
    """
    parts = (token.replace(",", "/").split("/") + ["0", "0", "0"])[:3]
    return tuple(float(p) if p.strip() else 0.0 for p in parts)


_STREAM_FLOAT = re.compile(r"\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)")


def stream_vec3(token: str) -> tuple[float, float, float] | None:
    """A Vec3 the way the console's `operator>>(istream&, Vec3&)` reads it.

    lnxded 0x080b7130 reads a float, one separator character, a float, one
    character, a float, and stores each component from the same local. A read
    that fails leaves that local alone, and so does every read after it, so a
    component the token does not spell repeats the last one it did:
    `GeometryTemplate.scale 1.25` is 1.25/1.25/1.25 and `0.3/1/1` is itself
    (CON-16). None when not even the first float reads, where the engine
    would store an uninitialised local.
    """
    values: list[float] = []
    pos, failed, last = 0, False, None
    for index in range(3):
        match = None if failed else _STREAM_FLOAT.match(token, pos)
        if match:
            last, pos = float(match.group(1)), match.end()
        else:
            failed = True
        if last is None:
            return None
        values.append(last)
        if index < 2:
            # `operator>>(char&)` skips whitespace and takes any one character.
            while not failed and pos < len(token) and token[pos].isspace():
                pos += 1
            if failed or pos >= len(token):
                failed = True
            else:
                pos += 1
    return values[0], values[1], values[2]


def crd(token: str) -> float | None:
    """The deterministic value of a CRD random-variable token.

    Scalar effect parameters are written as `CRD_<distribution>/<a>/<b>/<c>`
    (`timeToLive CRD_NONE/0.07/0/0`, `setTracerTemplate ... CRD_NONE/3/0/0`),
    where the first number is the mean / fixed value. Bare numbers also occur
    (`gravityModifier 0`), so both spellings are accepted.
    """
    parts = token.split("/")
    if parts and parts[0].upper().startswith("CRD"):
        parts = parts[1:]
    try:
        return float(parts[0])
    except (ValueError, IndexError):
        return None


def crd_range(token: str) -> tuple[float, float] | None:
    """Both ends of a CRD random range — `CRD_UNIFORM/-0.1/-0.3/0` -> (-0.1, -0.3).

    `crd` above keeps the first value, which is the right answer for the fixed
    quantities it was written for. Recoil is not fixed: the two numbers are the
    ends a uniform draw lands between, and a weapon whose kick is always 1.2
    reads very differently from one whose kick is anywhere in 0.4..0.6. The
    order is as authored and is not normalised — a left-right range written
    `-0.1/-0.3` kicks left every time, and sorting it would hide that.
    """
    parts = token.split("/")
    if parts and parts[0].upper().startswith("CRD"):
        parts = parts[1:]
    try:
        return (float(parts[0]), float(parts[1]))
    except (ValueError, IndexError):
        return None


_CRD_CODES = {"none": "n", "uniform": "u", "exponential": "e", "normal": "g"}


def crd4(token: str) -> list | None:
    """The whole CRD random variable — `CRD_UNIFORM/1/180/1` -> `["u", 1.0, 180.0, 1]`.

    The engine samples these (`Random::getContinuousRandom`, lnxded 0x081e28b0;
    the emitter's inline copy 0x081e2f10) as: NONE -> a; UNIFORM -> a + r(b - a)
    with r in (0, 1]; EXPONENTIAL -> -a ln r; NORMAL -> a + b N(0,1). The fourth
    field is a mirror flag: when set, the sample's sign is flipped with
    probability one half, which is how `positionalSpeedInRight CRD_UNIFORM/0/3/1`
    spreads a burst both ways. A bare number is a NONE. Codes: n/u/e/g.
    """
    parts = token.split("/")
    dist = "n"
    if parts and parts[0].upper().startswith("CRD"):
        dist = _CRD_CODES.get(parts[0][4:].lower(), "n")
        parts = parts[1:]
    try:
        a = float(parts[0]) if parts and parts[0].strip() else 0.0
        b = float(parts[1]) if len(parts) > 1 and parts[1].strip() else 0.0
        mirror = int(float(parts[2])) if len(parts) > 2 and parts[2].strip() else 0
    except ValueError:
        return None
    return [dist, a, b, 1 if mirror else 0]


def floats(text: str) -> tuple[float, ...] | None:
    """A whitespace-separated float list — `setSpeedDev 1.5 0.4 0.4 0.1`.

    The deviation commands are the only place in the format that spells a
    vector with spaces instead of slashes, and their lengths differ by command
    (three for `setFireDev`, four for `setSpeedDev`), so the count is kept as
    authored rather than padded to a fixed width.
    """
    try:
        values = tuple(float(token) for token in text.split())
    except ValueError:
        return None
    return values or None


_SHADOW_FLOAT = re.compile(r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?")


def shadow_color(token: str) -> float | list[float] | None:
    """`shadow.shadowColor`'s argument as the client's console reads it.

    The word is `fx::ShadowManager::setShadowColor(Vec4)` and its argument is
    read off a stream as four `float`, each followed by one separator
    character (client 0x0043b9a0). All four extractions land in the SAME
    local before it is copied out, and a failed extraction leaves it alone,
    so the components a line does not write repeat the last one it does:
    `0.55` is 0.55/0.55/0.55/0.55 and `0.36/0.36/0.38` leaves the alpha at
    0.38. The alpha is what the dynamic shadows are drawn with
    (`viewer/dynamic-shadows.js`).

    A line of one number comes back as that float, the form scene.json has
    always carried; a line with separators as the four floats. None when
    there is no number to read (the constructor's 1/1/1/1 stands).
    """
    rest = token.strip()
    out: list[float] = []
    last: float | None = None
    for _ in range(4):
        match = _SHADOW_FLOAT.match(rest) if rest else None
        if match is not None:
            last = float(match.group(0))
            rest = rest[match.end() + 1:]
        else:
            rest = ""
        if last is None:
            return None
        out.append(last)
    return out[0] if all(v == out[0] for v in out) else out


#: `setEngineType`'s words in the engine's own spelling. The con reader takes
#: an enum word in any case, and Jeep_Racing (a community map) writes
#: `c_ETcar`; every reader downstream compares the canonical spelling, so the
#: page took that jeep's driver seat for a gun and the car could not be
#: driven (2026-11-09). A word not listed is kept as authored.
ENGINE_TYPES = {name.lower(): name for name in (
    "c_ETPlane", "c_ETShip", "c_ETTank", "c_ETCar", "c_ETTorpedo", "c_ETRocket")}


#: `ToolTipType` by name, as `operator>>(istream&, ToolTipType&)` (lnxded
#: 0x0829be20) assigns them: each name's `movl $N, (%esi)` read in order. A
#: name it does not know is 0x2f. The client's
#: `ToolTipManager::getToolTipString` turns the same numbers into the
#: `TOOLTIP_*` lexicon keys (`TOOL_TIP_STRINGS`, in its switch's order).
TOOL_TIP_TYPES: dict[str, int] = {name: value for value, name in enumerate((
    "TTHeavyTank", "TTLightTank", "TTArtillery", "TTApc", "TTScoutCar",
    "TTFighter", "TTDiveBomber", "TTBomber", "TTAAGun", "TTStationaryMG",
    "TTDestroyer", "TTBattleship", "TTCarrier", "TTSubmarine", "TTLcvp",
    "TTDefGun", "TTBF110", "TTMosquito", "TTATGun", "TTArmoredCar",
    "TTSturmGeschutz", "TTM3GMC", "TTAW52", "TTHO229", "TTT95",
    "TTSturmTiger", "TTFlakPanzer", "TTT34Calliope", "TTGoblin",
    "TTCommandoRaft", "TTC47", "TTLVT4", "TTHD42", "TTR75", "TTSchwimmwagen",
    "TTNatter", "TTWasserfall", "TTRocketPack", "TTRadarTower", "TTPTBoat",
    "TTPTRaft", "TTHelicopter", "TTRocketPlatform", "TTKettenkrad",
    "TTMunitionsPanzer", "TTM4A1", "TTSasWilly",
))}
TOOL_TIP_UNKNOWN = 0x2F
TOOL_TIP_STRINGS: tuple[str, ...] = (
    "TOOLTIP_HEAVY_TANK", "TOOLTIP_LIGHT_TANK", "TOOLTIP_ARTILLERY", "TOOLTIP_APC",
    "TOOLTIP_SCOUTCAR", "TOOLTIP_FIGHTER", "TOOLTIP_DIVE_BOMBER", "TOOLTIP_BOMBER",
    "TOOLTIP_AAGUN", "TOOLTIP_STATMAG", "TOOLTIP_DESTROYER", "TOOLTIP_BATTLESHIP",
    "TOOLTIP_CARRIER", "TOOLTIP_SUBMARINE", "TOOLTIP_LCVP", "TOOLTIP_DEFGUN",
    "TOOLTIP_BF110", "TOOLTIP_MOSQUITO", "TOOLTIP_ANTI_TANK_GUN", "TOOLTIP_ARMORED_CAR",
    "TOOLTIP_STURMGESCHUTZ", "TOOLTIP_M3GMC", "TOOLTIP_AW52", "TOOLTIP_HO229",
    "TOOLTIP_T95", "TOOLTIP_STURMTIGER", "TOOLTIP_FLAKPANZER", "TOOLTIP_T34CALLIOPE",
    "TOOLTIP_GOBLIN", "TOOLTIP_COMMANDORAFT", "TOOLTIP_C47", "TOOLTIP_LVT4",
    "TOOLTIP_HD42", "TOOLTIP_R75", "TOOLTIP_SCHWIMMWAGEN", "TOOLTIP_NATTER",
    "TOOLTIP_WASSERFALL", "TOOLTIP_ROCKETPACK", "TOOLTIP_RADARTOWER", "TOOLTIP_PTBOAT",
    "TOOLTIP_PTRAFT", "TOOLTIP_HELICOPTER", "TOOLTIP_ROCKETPLATFORM",
    "TOOLTIP_KETTENKRAD", "TOOLTIP_MUNITIONSPANZER", "TOOLTIP_M4A1", "TOOLTIP_SASWILLY",
)


def tool_tip_type_id(name: str | None) -> int | None:
    """`setToolTipType`'s number for the name a template wrote, or None for a
    template that never wrote the word. An unknown name is the parser's 0x2f."""
    if not name:
        return None
    return TOOL_TIP_TYPES.get(name, TOOL_TIP_UNKNOWN)


def truthy(text: str) -> bool | None:
    """A boolean the data writes three ways: `1`, `0`, and `c_True`.

    Vanilla's Bar1918 writes `setHasRecoilForce 1.2`, which the engine reads as
    true like any other non-zero, so this compares against zero rather than
    against the literal `1`.
    """
    token = text.split()[0] if text.split() else ""
    if not token:
        return None
    if token.lower().startswith("c_"):
        return token.lower() == "c_true"
    try:
        return float(token) != 0.0
    except ValueError:
        return None


def engine_bool(text: str) -> bool | None:
    """A `bool` console argument as the engine reads it, or None when it fails.

    Every bool word parses its argument with `istream >> bool` (CON-17): the
    server's libstdc++ (`num_get::do_get(bool&)` lnxded 0x08679888) reads an
    integer and stores it only when it is 0 or 1, so `5` sets the stream's
    failbit and stores nothing. The setter then writes whatever the word's own
    static argument still holds from its last good read, which no single file
    can know. None stands for that: "unknowable here, the template default
    wins". A digit run that a non-digit ends (`1.2`) is read as its digits,
    which is why Bar1918's `setHasRecoilForce 1.2` is true.
    """
    match = re.match(r"\s*([+-]?)(\d+)", text)
    if match is None:
        return None
    value = int(match.group(2))
    if match.group(1) == "-" and value:
        return None
    return {0: False, 1: True}.get(value)


# An `...OverTime` point is read off a stream, not split: an integer index, one
# separator character, then the value(s). These are the two extractions the
# client's `operator>>(int&)` and `operator>>(float&)` (BFCPRT.dll, the game's
# own copy of msvcp70) accept, sign and exponent included.
_CURVE_INT = re.compile(r"[+-]?\d+")
_CURVE_FLOAT = re.compile(r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?")
# What a ramp holds at an index the script never authors. Every one of the
# thirteen curve words parses into a console-owned `OverTimeDistribution` whose
# default is 1.0 (`FUN_00509470(1.0)` in each setter, e.g. `sizeOverTime`'s
# 0x00523240; four of them for `colorRGBAOverTime`, 0x00525d70), and the setter
# copies that whole block, samples and default alike, over the template's own.
CURVE_DEFAULT = 1.0


class _CurveStream:
    """Just enough of an `istream` to read a ramp the way the engine does.

    Once an extraction fails the stream is bad and every later one fails too,
    `get()` included, which then answers end-of-file.
    """

    def __init__(self, text: str) -> None:
        self.text, self.at, self.good = text, 0, True

    def _read(self, pattern: re.Pattern) -> str | None:
        if not self.good:
            return None
        while self.at < len(self.text) and self.text[self.at].isspace():
            self.at += 1
        match = pattern.match(self.text, self.at)
        if not match:
            self.good = False
            return None
        self.at = match.end()
        return match.group(0)

    def int(self) -> int | None:
        text = self._read(_CURVE_INT)
        return None if text is None else int(text)

    def float(self) -> float | None:
        text = self._read(_CURVE_FLOAT)
        return None if text is None else float(text)

    def char(self) -> str | None:
        if not self.good:
            return None
        while self.at < len(self.text) and self.text[self.at].isspace():
            self.at += 1
        if self.at >= len(self.text):
            self.good = False
            return None
        self.at += 1
        return self.text[self.at - 1]

    def get(self) -> str | None:
        if not self.good or self.at >= len(self.text):
            self.good = False
            return None
        self.at += 1
        return self.text[self.at - 1]


def curve(token: str, channels: int = 1) -> list[list[float]] | None:
    """An over-time ramp as the engine reads it: `0/0.12|100/9.4` ->
    [[0, 0.12], [100, 9.4]].

    Time runs 0..100 (percent of the particle's timeToLive). Points carry one
    value, or four (RGBA, 0..255) for `colorRGBAOverTime` (`channels=4`).

    The client does not split the text. Its parsers (scalar `FUN_0051dab0`,
    colour `FUN_00525e20`; lnxded `ConsoleClass179::setArgFromString`
    0x08204150 and `ConsoleClass176` 0x08203680 read the same) loop

        index = int; sep = char; value(s) = float (sep float) x3
        v[index] = value; mark index; generateDistribution()
        while get() == '|'

    into a 101-slot `OverTimeDistribution`, so what comes back is what that
    loop leaves (ledger EMT-9):

    - an empty point (`40/...||100/...`, DC's `Fx_Browning_Destroy`) fails
      the `int` read, the stream goes bad and `get()` ends the loop: **the
      rest of the ramp is never read**. The failed pass still writes the
      point before it again with whatever the failed reads left. A scalar
      reads into the parser's own locals, so nothing changes. A colour
      reads through `FUN_0043b9a0`'s one stack temporary, which a failed
      read leaves holding the stream's own address, the argument pushed into
      that slot just before (0x00525e49); read as a float that is a
      denormal, so **all four channels of the point before become 0**.
      The same holds for a trailing `|`.
    - a point ends where its separators stop: `2,5` reads 2 and the next
      `get()` finds `,`; a colour point with extra values reads four and
      stops at the fifth `/`; `1.5/0.5` reads index 1 and value 5.
    - an index outside 0..100 writes outside the 101 slots (memory the
      viewer does not have); it is dropped here.
    - an index written twice keeps the last value, and points come out in
      index order whatever order they were authored in.
    - an index 0 the text never writes keeps `CURVE_DEFAULT`, and the ramp
      runs from it to the first authored point. After the last authored
      point the ramp holds flat (`generateDistribution` 0x081e7830 copies
      it to index 100).

    A text whose first point cannot be read at all (`1`, which ends before a
    value) leaves the engine writing a value it never read: that is None
    here, the same as no ramp.
    """
    stream = _CurveStream(token)
    points: dict[int, list[float]] = {}
    index: int | None = None
    values: list[float] | None = None
    while True:
        read = stream.int()
        if read is not None:
            index = read
        stream.char()
        if channels == 1:
            value = stream.float()
            if value is not None:
                values = [value]
        else:
            # The colour reader's temporary: the stream's address (0.0) until
            # a read lands in it, and the last value read after that.
            held = 0.0
            values = []
            for channel in range(channels):
                value = stream.float()
                if value is not None:
                    held = value
                values.append(held)
                if channel < channels - 1:
                    stream.char()
        if index is None or values is None:
            break
        if 0 <= index <= 100:
            points[index] = list(values)
        if stream.get() != "|":
            break
    if not points:
        return None
    ramp = [[float(at), *points[at]] for at in sorted(points)]
    if 0 not in points:
        ramp.insert(0, [0.0] + [CURVE_DEFAULT] * channels)
    return ramp



def canonical_class_word(word: str) -> str:
    """`ObjectTemplate.create <word>`'s class word in the class's own spelling
    when the word names a class whole, case blind: BF1918 writes `engine`,
    `wing`, `lodobject`, `playercontrolobject` (its Eindecker, Taube, SE5 and
    five more), which the engine reads case blind (LOAD-19), and every reader
    here and in the page compares the canonical spelling. A word that only
    starts a class name (`Simple`, `TimerObjective`) or names none is kept as
    written; `template_table.template_class` is the full prefix rule."""
    from .template_table import TEMPLATE_CLASSES
    lowered = word.lower()
    for _cid, name in TEMPLATE_CLASSES:
        if name.lower() == lowered:
            return name
    return word

@dataclass
class ChildRef:
    """One `addTemplate` — a named template placed at an offset in its parent."""
    template: str
    position: tuple[float, float, float] = (0.0, 0.0, 0.0)
    rotation: tuple[float, float, float] = (0.0, 0.0, 0.0)   # yaw / pitch / roll, degrees
    first_person_part: int | None = None
    random_geometries: int | None = None
    lod_value: float | None = None
    # `bindToSkeletonPart <bone>` instead of a `setPosition`. Hand weapons place
    # every sub-part this way: the trigger, magazine and loaded round carry no
    # offset at all because the `.ske` bone they name already holds it.
    skeleton_part: str | None = None
    # `useAsBone <v>` after an `addTemplate` on an AnimatedBundle: this child
    # is one bone of the bundle's skin (a track belt's bogie).
    # `AnimatedBundleTemplate::useAsBone` (lnxded `0x082685a0`) appends a
    # 32-byte BoneInfo {child index = getTemplateCount() - 1, -1, this Vec3,
    # 0/0/0}; `setBoneOriginOffset` (`0x08268680`) writes the last BoneInfo's
    # second Vec3. Bone k is the k-th child carrying the word. The two vectors
    # are read only by the editor's `buildSkin` (`0x082678f0`), which wrote
    # the shipped `.skn`; the runtime (`AnimatedBundle::updateAnimations`
    # `0x08266080`) reads the child index alone.
    use_as_bone: tuple[float, float, float] | None = None
    bone_origin_offset: tuple[float, float, float] | None = None


@dataclass
class LodSelector:
    """A `LodSelectorTemplate` block — the rule a LodObject picks alternatives by.

    Refractor names the rule rather than inlining it: the LodObject says
    `ObjectTemplate.lodSelector CorsairCockpitSelector` and a separate
    `LodSelectorTemplate.create <kind> <name>` block declares the thresholds.
    Two terms exist and a selector kind decides which of them it consults:

        LodSelectorTemplate.create DistCompareSelector CorsairCockpitSelector
        LodSelectorTemplate.addLodDistance 20        metres from the observer
        LodSelectorTemplate.addLodComparison 0.5     against a per-kind scalar

    What feeds the comparison scalar is engine-side and differs per selector
    kind — engine input for a propeller's `CompareSelector` (`addLodComparison
    0.07` swaps the static blade for the blurred disc), an in-cockpit flag for
    a cockpit's. We record the declared numbers and let the caller decide; the
    exporter uses only the *alternatives*, not the thresholds, and stamps the
    thresholds on the node so a viewer can reproduce the swap.
    """
    name: str
    kind: str
    distances: list[float] = field(default_factory=list)
    comparisons: list[float] = field(default_factory=list)
    # `LodSelectorTemplate.hasDestroyedLod 1`: the LAST alternative is the
    # object's destroyed state, not a rung of its LOD ladder. See
    # `destroyed_alternative`.
    has_destroyed_lod: bool = False

    @property
    def ranks_by_distance(self) -> bool:
        """Whether this selector orders its alternatives near-to-far.

        A plain `DistanceSelector` is a LOD ladder: alternative 0 is what the
        engine draws until the observer passes `addLodDistance[0]`, then
        alternative 1, and so on. The comparison-driven kinds
        (`DistCompareSelector`, `DistCompareSelector2`, `CompareSelector`) are
        not ladders — they swap on a state flag such as "the camera is in the
        cockpit" — so for those the order says nothing and only the
        conventional child *name* identifies the alternative.

        Measured across the 14 installed mods: of 1339 `DistanceSelector`
        LodObjects, 1063 name alternative 0 with a near token
        (Interior/Internal/High/Cockpit) and its last with a far one
        (Exterior/External/Low/Dummy), 268 are unnamed, and 8 run the other
        way. All 8 are vehicle cockpit or steering parts, where the
        first-person geometry guard picks the alternative regardless of order.
        """
        return self.kind.lower() == "distanceselector"

    @property
    def flips_in_inside_view(self) -> bool:
        """Whether the Inside view sets this selector's compare value.

        `Camera::setViewMode` (lnxded 0x081ac7c0) calls `lodObjectOn`
        (0x081adbb0) on mode 3, which writes 1.0 through
        `setLodSelectorCompareValue` only into a selector whose class is
        `DistCompareLodSelector` (CID 0x94b1, compared at 0x081adcca), the
        class `LodSelectorTemplate.create DistCompareSelector` makes.
        `DistCompareSelector2` is another class (CID 0x94b2) that it never
        writes, and every other kind is left alone too (ledger LOD-2).
        """
        return self.kind.lower() == "distcompareselector"

    def compared_alternative(self, value: float) -> int:
        """The alternative a `DistCompareSelector` picks for a compare value,
        with the camera inside its `addLodDistance`.

        `DistCompareLodSelector::getLodLevelRelative` (lnxded 0x08213e10):
        with exactly one comparison, equal to 0.5, it is 1 at a value of at
        least 0.5 and 0 below, and the distance is never read (0x08213f40..
        0x08213f64). Otherwise, within the distance, it is `lower_bound` of
        the value in the comparisons (0x08213f08); past it, alternative 0.
        """
        if self.comparisons == [0.5]:
            return 1 if value >= 0.5 else 0
        return bisect.bisect_left(self.comparisons, value)

    def as_dict(self) -> dict:
        return {"selector": self.name, "selectorKind": self.kind,
                "distances": list(self.distances),
                "comparisons": list(self.comparisons)}


# `addConstantHelper` gives the console these four names (lnxded 0x08299447,
# 0x08299476, 0x082994a5, 0x082994d0; ledger FF-2).
COLLISION_GROUPS = {"c_cglandscape": 1, "c_cgstaticobjects": 2,
                    "c_cgladders": 4, "c_cgprojectiles": 8}


def collision_group(word: str) -> int:
    """The bit `addToCollisionGroup <word>` ORs into the template's mask: a
    named constant or a plain number, 0 for anything else."""
    bit = COLLISION_GROUPS.get(word.lower())
    if bit is not None:
        return bit
    try:
        return int(word)
    except ValueError:
        return 0


def destroyed_alternative(children: list[ChildRef],
                          selector: "LodSelector | None") -> ChildRef | None:
    """The alternative that is this LodObject's WRECK, or None.

    `LodSelectorTemplate.hasDestroyedLod 1` says the last alternative is the
    destroyed state rather than another rung of the ladder, and it is declared
    exactly where you would expect: 34 selectors in vanilla, every aircraft,
    every tank and car, the Defgun, the breakable window, and Battle of
    Britain's factory. In all 34 the destroyed alternative is the last child,
    and in 33 of them it is also named `...Wreck` (the odd one out is
    `WindowWhole`/`WindowBroken`).

    This matters because the alternative is **not drawn** — `select_lod_alternative`
    picks the intact one — while its collision hull used to be grafted onto
    the intact object anyway, whenever the wreck happened to carry more
    collision triangles than the mesh being drawn. What that puts in the world
    is a building full of invisible rubble: Battle of Britain's factory drew
    its own 210-triangle hull AND `Britain_Factory_Wreck_m1`'s 244, so a
    player who walked in through the doorway he could see was standing inside
    a collapsed version of the same building with no way out. The published
    trees carried it on Mi8A, both Sampans, the AW52, the Goblin and the
    factory.

    The name is the fallback for a mod that skips the word, which costs
    nothing: a child named for a wreck is never the hull an intact object
    should be wearing.
    """
    if not children:
        return None
    if selector is not None and selector.has_destroyed_lod:
        return children[-1]
    last = children[-1]
    return last if lod_alternative_role(last.template) == "wreck" else None


def lod_alternative_role(template_name: str) -> str | None:
    """The semantic role encoded in a LodObject child's conventional name.

    Note that "interior" is a *role*, not a place: under a building's
    `DistanceSelector` it is the near rung of a LOD ladder, and the one that
    models the inside. See `select_lod_alternative`.
    """
    name = template_name.lower()
    # Buildings use Interior/Exterior; vehicles use Internal/External/Complex.
    # "interior" is checked before "complex" so a name cannot match both.
    if "interior" in name or "internal" in name:
        return "interior"
    if "wreck" in name:
        return "wreck"
    if "simple" in name:
        return "simple"
    if "complex" in name or "external" in name or "exterior" in name:
        return "complex"
    return None


def is_propeller_blur_pair(children: list["ChildRef"],
                           selector: "LodSelector | None" = None) -> bool:
    """Whether a LodObject's two alternatives are the engine's blade/blur swap.

    Every vanilla propeller aircraft (and the mods that keep the convention)
    names them literally `<X>PropellerStatic` / `<X>PropellerBlurred` under a
    `CompareSelector` bound to engine input (`addLodComparison 0.07` — see
    `LodSelector`). Unlike every other LodObject in this file, the two halves
    are not alternatives to pick between at export time: the engine swaps
    which one is visible every frame as the propeller spins up, so a viewer
    needs both meshes to reproduce it and toggles visibility itself at the
    declared threshold. `select_lod_alternative` would otherwise fall back to
    child order — neither name matches an `interior`/`wreck`/`simple`/`complex`
    role — and silently keep only whichever was declared first.

    **The names alone are not enough, and vanilla is the counter-example.**
    The bf109's *cockpit* LodObject calls its alternatives
    `bf109CockpitStatic` (the fuselage) and `bf109CockpitBlurred` (the 1P
    interior) where the other eleven aircraft say `...CockpitExternal` /
    `...CockpitInternal` — the same naming oddity `geometry_is_first_person`
    already records. Read by name it is a propeller, and the viewer then binds
    the pilot's own cockpit to the throttle.

    So the `selector` decides, which is how the engine told them apart: a
    propeller is a `CompareSelector` against engine input, a cockpit a
    `DistCompareSelector` against the in-cockpit scalar. Across the fourteen
    installed mods all 59 genuine pairs are `CompareSelector` and the bf109
    cockpit is the only `DistCompareSelector` wearing the convention. A
    selector that did not resolve says nothing either way and is left to the
    names, so an unreadable `LodSelectorTemplate` cannot cost a blurred disc.
    """
    return propeller_blur_halves(children, selector) is not None


def propeller_blur_halves(children: list["ChildRef"],
                          selector: "LodSelector | None" = None,
                          ) -> tuple["ChildRef", "ChildRef"] | None:
    """A blade/blur pair's `(static, blurred)` children, or None.

    The names are a convention the mods keep loosely. Desert Combat's MH-53
    writes `MH53MainRotorStatic` / `MH53MainRotorBlur` (the same in DC Final),
    so read as `...Blurred` only its two rotors were ordinary LodObjects, the
    export kept the blades alone and the helicopter flew with no rotor disc at
    any revs. FH and FHSW number the blades (`Ju52PropellerStatic1`) or name
    neither half (`Go-229IntakeFan` / `Go-229IntakeFanBlur`), and Interstate's
    jets swap `M20005PropellerStatic` for `M20005CPC`.

    What they all share is the selector. Every LodObject under a
    `CompareSelector` in the installed mods (vanilla, both expansions, DC, DC
    Final, FH, FHSW, EoD, bf1918, Interstate) has exactly two
    alternatives, hangs under an Engine, and lists the still half first. So a
    resolved `CompareSelector` over two children is the pair in child order,
    and the names decide only where no selector resolved.
    """
    if len(children) != 2:
        return None
    if selector is not None and selector.kind.lower() != "compareselector":
        return None
    static = next((child for child in children
                   if child.template.lower().endswith("static")), None)
    blurred = next((child for child in children
                    if child.template.lower().endswith(("blurred", "blur"))), None)
    if static is not None and blurred is not None and static is not blurred:
        return static, blurred
    if selector is not None:
        return children[0], children[1]
    return None


def split_geometry_qualifier(name: str) -> tuple[str | None, str]:
    """Split a `Type:Name` geometry reference into its parts.

    Refractor lets an ObjectTemplate qualify the geometry it names with the
    template type — the shell-casing emitter payloads write
    `ObjectTemplate.geometry StandardMesh:Shell792mmHI_m1`. The
    GeometryTemplate itself is always declared under the bare name, so the
    qualifier has to come off before any lookup.
    """
    kind, separator, bare = name.partition(":")
    return (kind, bare) if separator else (None, name)


def select_lod_alternative(children: list[ChildRef], configuration: str,
                           selector: LodSelector | None = None) -> ChildRef:
    """Choose one LodObject alternative without ever stacking its siblings.

    Two different questions wear the same `Interior`/`Exterior` vocabulary, and
    telling them apart needs the selector, not the name:

    * Under a **`DistanceSelector`** the alternatives are a LOD ladder and
      alternative 0 is the near one. A building declares
      `addLodDistance 70` over `SupplydeInterior` then `SupplydeExterior`:
      inside 70 m the engine draws `SupplydeInterior`, which is the mesh that
      models the inside of the building, and past 70 m it drops to
      `SupplydeExterior`, a hollow outer shell. Matching the name role
      "complex" here picks the *far* rung, so a level bake ships buildings
      with no interior — you walk through the doorway the collision hull
      allows and then see straight out through the back faces of the shell.
      Measured on vanilla: `citymesh2_m1` carries 1312 triangles of which 372
      sit more than 1.5 m inside the footprint; `citymesh2_m2` carries 635 and
      exactly **zero** inside it.
    * Under the comparison-driven kinds the alternatives are states, not
      rungs — a cockpit interior versus the hull that hides it — and there the
      name role is the only thing that identifies them.

    The near rung of a vehicle's `DistanceSelector` is a first-person part (a
    steering wheel, the B17's gun sights). Those are not filtered here: the
    caller's first-person geometry guard already refuses `1P_...` meshes, and
    it has to run anyway for the cockpit selectors.
    """
    if not children:
        raise ValueError("cannot select from an empty LodObject")
    if configuration not in MODEL_CONFIGURATIONS:
        raise ValueError(f"unknown model configuration: {configuration}")

    if selector is not None and selector.ranks_by_distance:
        return children[0]

    return next(
        (child for child in children if lod_alternative_role(child.template) == configuration),
        children[0],
    )


def instance_template_name(ref: ChildRef, lookup) -> str | None:
    """The template to instantiate for a child, or None if this instance is hidden.

    Soldiers declare first-person arms and a distant simple head as siblings of
    the third-person body. Those are alternatives, not extra parts — stacking
    them is the same class of bug as drawing Complex and Wreck together.
    `setRandomGeometries N` means the engine picks among `<name>1`..`<name>N`;
    the named template itself is often absent.
    """
    if ref.first_person_part not in (None, 0):
        return None
    if ref.lod_value is not None and ref.lod_value < 0:
        return None
    if lookup(ref.template) is not None:
        return ref.template
    if ref.random_geometries:
        return f"{ref.template}1"
    return ref.template


@dataclass
class ObjectTemplate:
    name: str
    kind: str
    geometry: str | None = None
    children: list[ChildRef] = field(default_factory=list)
    position: tuple[float, float, float] = (0.0, 0.0, 0.0)
    rotation: tuple[float, float, float] = (0.0, 0.0, 0.0)
    source: str = ""
    # `source` names no file of the archives: the template was read out of a
    # `!_PACK_*/Compressed.con` and `source` is the folder and file its
    # `rem folder =` / `rem sauce =` markers say it was packed from. A file of
    # that name may still exist beside the pack (the mod's older copy, which
    # loses to the pack by LOAD-1) and declare something else.
    packed: bool = False

    # `setTeamGeometry <team> <mesh>` — which mesh a ControlPoint's flag wears
    # for each side. Team colour in Refractor is a whole-mesh swap, never a
    # texture swap: all six vanilla flags bind the same `texture/flags_o` atlas
    # and differ only by the UV rect their `.sm` reads out of it. Without this
    # every flag falls back to `AnimatedFlag`'s own placeholder, which is the
    # Soviet flag — a Soviet flag on Midway.
    team_geometry: dict[int, str] = field(default_factory=dict)

    # Most vehicle movement in Refractor is not an animation file. A
    # RotationalBundle declares an axis, a range and a player input, and the engine
    # drives it every frame; `.baf` clips are for soldiers. See `rig` below.
    min_rotation: tuple[float, float, float] | None = None
    max_rotation: tuple[float, float, float] | None = None
    max_speed: tuple[float, float, float] | None = None
    # `setAcceleration y/p/r`. Its *sign* is the deflection direction, and on a
    # symmetric surface it is the only thing that carries it: a Corsair's two
    # ailerons declare identical ranges (`0/-30/0`..`0/30/0`), identical rates
    # (`0/120/0`) and the same `setInputToPitch c_PIRoll`, and differ only in
    # `setAcceleration` — `0/-120/0` left, `0/120/0` right. That lone sign is
    # what makes one go up while the other goes down. The elevators, which must
    # move together, both declare `0/-60/0`. Dropping this welds every aileron
    # pair into moving the same way.
    acceleration: tuple[float, float, float] | None = None
    inputs: dict[str, str] = field(default_factory=dict)   # yaw|pitch|roll -> input name
    # An EntryPoint's boarding reach in metres, and a SeatObject's display
    # flags. Both templates are meshless — their placement is the datum, so
    # without these the node says where but never how close or who is drawn.
    entry_radius: float | None = None
    seat_flags: list[str] = field(default_factory=list)
    # `seatAnimationUpperBody` / `seatAnimationLowerBody` on a SeatObject: the
    # animation state names the engine's `setUseSeat` (lnxded 0x08271950, the
    # BFSoldier call identified in SEAT-9) resolves for the occupant's upper
    # and lower body. Only passenger seats declare them — the driver's seat and
    # every manned-gun seat leave them empty and fall back to the soldier's own
    # template (numeric ids at +0x294/+0x298/+0x29c); an empty upper string
    # means "no upper-body override" rather than "no animation". The strings
    # name states in `animations/AnimationStates*.con` (e.g. `Ub_PassengerInWilly`,
    # `Lb_PassengerInHanomag`), so a pose extractor can retarget them straight
    # off the state machine without inventing a mapping.
    seat_animation_upper_body: str | None = None
    seat_animation_lower_body: str | None = None
    automatic_reset: bool = False
    skeleton: str | None = None
    # Which bone of that skeleton the object's own origin sits on. Weapon
    # skeletons are rooted at `Bip01 R Hand` — where the thing attaches to a
    # soldier, not where its geometry is centred — so bound parts are measured
    # against this bone rather than the root.
    skeleton_main: str | None = None
    # `addSkeletonIK <bone> <pos_xyz> <rot_xyz>`: pins a bone to a node's
    # world pose each frame (vehicle IK). Stores the declared bone name and
    # the raw position/rotation deltas so a viewer can re-parent the hand.
    skeleton_ik_bones: list[dict] = field(default_factory=list)
    # `setBoneName <bone>` — a KitPart's attachment point on the *wearer's*
    # skeleton. This is the whole of Refractor's kit-appearance channel: a
    # soldier's own template declares a body, a head and two hands and nothing
    # else, so every helmet, pack and hat in the game reaches him as a KitPart
    # bolted to one of three bones of `animations/UsSoldier.ske` — `A` (a child
    # of `Bip01 Head`, so headgear rides the animated head), `backpack` and
    # `HipPack`. Distinct from `skeleton_part` above, which is a weapon sub-part
    # naming a bone of *its own* skeleton.
    bone_name: str | None = None
    # `setType` / `setKitTeam` on a Kit. `setType` is the engine's own role
    # vocabulary — Assault, AT, Engineer, Medic, Scout — and it is stable across
    # every mod in the install, which the folder name is not, so it is the
    # better source for a kit's class.
    kit_type: str | None = None
    kit_team: int | None = None
    # `itemIndex` on a HandFireArms: the inventory slot the weapon occupies in
    # the soldier's hands — the number key that selects it. A kit's primary is
    # the one at 3; `kit.PRIMARY_ITEM_INDEX` has the census behind that.
    item_index: int | None = None
    invisible: bool = False
    animated_texture_speed: tuple[float, float] | None = None
    # Parts flagged `hasMobilePhysics 1` are separate physics bodies: an
    # Engine's accumulated spin never reaches them visually (a Corsair's
    # landing gear hangs off its Engine yet does not turn with the propeller).
    # Clear (the template constructor's default for every class but a
    # projectile's, or an explicit 0) is a
    # `StaticPhysicsNode`, and on a placed root that holds the whole object
    # still (PHY-17): `Assembler` stamps it on such a root as
    # `extras.physics.hasMobilePhysics = false`. `mobile_physics_declared`
    # says the `.con` wrote the word at all, either value.
    has_mobile_physics: bool = False
    mobile_physics_declared: bool = False
    # `setAttachToListener 1`: a bool at SimpleSoundTemplate +4 (lnxded
    # 0x081de9c0/0x081de9d0, ledger SND-1). Its sound is placed at the listener
    # while he sits Inside the PlayerControlObject this part belongs to: every
    # land vehicle's Engine carries it, no aircraft or ship Engine does.
    attach_to_listener: bool = False
    # `setHasCollisionPhysics 1` — template +0x70 bit1 → instance flag 0x200
    # (TM-5 / V-R1). TreeMesh hulls are exported only when this is set **and**
    # the `.tm` carries a SimpleCollisionMesh; HCP=0+SCM bushes stay
    # fly-through.
    has_collision_physics: bool = False
    # The `.con` wrote `setHasCollisionPhysics` at all, either value: a
    # Projectile's constructor sets the bit itself (`ProjectileTemplate()` ORs
    # 0x0f into +0x70, lnxded 0x0831faa9), so only a declared 0 clears it.
    collision_physics_declared: bool = False
    # `ObjectTemplate.addToCollisionGroup c_CGLadders` — the word that makes a
    # placed static a ladder instead of a fence (level-content.md Gap 16). The
    # engine's BFSoldier joins the group's collision set to climb:
    # `startClimbing` (0x08281b20) enters collision group 4 through
    # `getLadderClosestPosition` (0x08280b40, a fixed -0.48 m perpendicular
    # standoff), `handleClimbAction` (0x08281080) reads the throttle axis for
    # the state machine, and `stopClimbing` (0x08281ca0) leaves again.
    # Exactly 18 vanilla templates declare it (9 free-standing ladders and 9
    # ship-mounted nets/ladders), and it accumulates: a template may join
    # several groups, so a call naming any other group is read and dropped
    # while one naming the ladder group sets the flag for good.
    is_ladder: bool = False
    # Every group the template joined, as the engine keeps them: one mask,
    # each `addToCollisionGroup` ORed in (template +0x78, ledger FF-2;
    # `COLLISION_GROUPS` below). Two responses that share a bit are never
    # tested against each other, and one in `c_CGLandscape` is never dropped
    # on the terrain (`checkVsTerrain` 0x0825a960, collision-response.md
    # section 7). FHSW hangs three `BulletCatcher_new` Obstacles 19 to 24 m
    # under 253 of its land vehicles and 127 of its ships, in `c_CGLandscape`
    # and `c_CGStaticObjects`, so they sit inside the ground and touch
    # nothing but a round. Forgotten Hope's vehicles carry none.
    collision_groups: int = 0
    # `setContinousRotationSpeed y/p/r` — ambient deg/s the engine applies
    # unconditionally (windmill wings, radar dishes, the CH-47's parked rotor).
    continuous_rotation: tuple[float, float, float] | None = None
    has_armor: bool = False
    hitpoints: float | None = None
    max_hitpoints: float | None = None
    material: int | None = None
    critical_damage: float | None = None
    hp_lost_while_critical_damage: float | None = None
    # `addArmorEffect <hp> <effectTemplate> <x/y/z>` — the smoke, fire and
    # death tiers, in declaration order. 430 uses in vanilla, 2,271 templates
    # across the 14 installed mods. The first word is a plain HP threshold and
    # the effect is active while `hitPoints <= threshold`; a vehicle's fire
    # tier is authored at exactly its own `critical_damage` on 10 of 10 sampled
    # vanilla land and air vehicles, but that is a convention, not a rule the
    # engine enforces — boats carry no fire tier at all and run a sink sequence
    # instead. `0` and `-1` are the death and water-death tiers.
    #
    # The engine folds these into an `std::map<int, DamageEffects*>` on the
    # Armor and looks up the nearest threshold at or below `ceil(hitPoints)`
    # every simulation tick for as long as the object is alive (ledger ARM-1,
    # `subsystems/hitpoints-and-damage.md` §8). The vector is an object-space
    # attach offset.
    armor_effects: list[tuple[float, str, tuple[float, float, float]]] = field(
        default_factory=list)

    # -- SupplyDepot --------------------------------------------------------- #
    # Radius a soldier or vehicle has to be within to be worked on, which team
    # it services, and the ammo/vehicle types it restocks. Kept exactly as
    # authored -- `setHealth`/`addAmmoType`/`addVehicleType`'s argument
    # meanings beyond declaration order are not established by anything in
    # `features/bf1942-engine-reference/` yet (lnxded names
    # `SupplyDepotTemplate::setHealth(int, float, float)` /
    # `addAmmoType(int, int, float, float)` / `addVehicleType(std::string,
    # int, float, float)`, but the disassembly gives argument *types*, not
    # names). `radius` is a bare `ObjectTemplate.radius <n>` -- the same
    # spelling a Projectile's splash radius uses -- so it is routed by kind
    # rather than folded into that bucket below; every other SupplyDepot word
    # here is unique to it.
    supply_radius: float | None = None
    supply_team: int | None = None
    supply_set_health: tuple[float, float, float] | None = None
    supply_ammo_types: list[tuple[float, float, float, float]] = field(default_factory=list)
    supply_vehicle_types: list[tuple[str, float, float, float]] = field(default_factory=list)
    supply_work_on_soldiers: bool | None = None
    supply_work_on_vehicles: bool | None = None

    # -- ObjectSpawner (held child) ------------------------------------------ #
    # Deck aircraft and davit boats are not `addTemplate` PCO children. They
    # are child `ObjectSpawner`s with `holdObject 1` in the ship's
    # `Objects.con`: the engine spawns the vehicle and holds it at the
    # spawner's placed offset until it is entered, its TTL expires, or it
    # leaves `Distance`. `setObjectTemplate <team> <vehicle>` picks the hull
    # per team under the same rule as a level spawn (`level.spawn_vehicle`):
    # the spawner's own `team` picks, falling back to team 2 then team 1.
    # Every surveyed sea spawner declares the same hull for both teams.
    # `spawnOffset` is an additional offset the engine applies at spawn; the
    # extractor assembles the held vehicle at the spawner's own
    # `setPosition`/`setRotation` and keeps the offset on the record.
    # `TimeToLive` rides the generic `time_to_live` field every other kind
    # uses rather than a second copy of itself.
    spawner_vehicles: dict[int, str] = field(default_factory=dict)
    spawner_team: int | None = None
    spawner_hold_object: bool | None = None
    spawner_distance: float | None = None
    spawner_spawn_offset: tuple[float, float, float] | None = None
    spawner_max_nr: int | None = None
    spawner_damage_when_lost: float | None = None
    # The delay window `ObjectSpawner::calcSpawnDelay` 0x08314430 draws from
    # (template +0x14c / +0x150; `SpawnDelay` writes both), and the `radius`
    # (+0x16c, default 5) its last object must leave before the delay runs.
    spawner_min_spawn_delay: float | None = None
    spawner_max_spawn_delay: float | None = None
    spawner_radius: float | None = None
    # `SpawnDelayAtStart 1`: the spawner's first object waits a delay out
    # too. None when the template never writes the word.
    spawner_delay_at_start: bool | None = None
    # Every `setObjectTemplate <team> <name>` entry, team 0 included.
    # `spawner_vehicles` keeps sides 1 and 2 only (what a pad and a held
    # craft hand out); the engine's map takes any key and `spawnObject`
    # 0x083140a0 looks up the spawner's own team (+0x134), which a spawner
    # that never says `team` leaves at 0: FHSW's `TorpedoRedDummyPCO_Spawner`
    # spawns its `setObjectTemplate 0` entry.
    spawner_entries: dict[int, str] = field(default_factory=dict)
    # `nrOfObjectToSpawn` (+0x164, default -1: no limit): how many objects the
    # spawner ever places; `spawnObject` counts its copy (+0x148) down while
    # it is above 0, and `handleFrameUpdate` does nothing once it is 0.
    spawner_nr_to_spawn: int | None = None
    # `teamOnVehicle` (+0x185): the spawned PCO takes the spawner's team.
    spawner_team_on_vehicle: bool | None = None

    # -- Vehicle HUD ----------------------------------------------------------#
    # Declared on the vehicle's own `PlayerControlObject` root -- 13678 of
    # 13699 `setVehicleIcon` uses across the 14 installed mods' `Objects.rfa`
    # land on that kind, surveyed per enclosing template, not on a FireArms
    # child -- so these ride the same node as `hitpoints`/`max_hitpoints`
    # above, not `_fire_arms`'s extras. `setVehicleIcon` is the "vehicle icon
    # word" the briefing could not name; nothing in vanilla's own con scan
    # turned up a spelling for it. Primary/secondary ammo *bar* is an enum
    # name off a small HUD-side vocabulary (`ABAmmoBar`, `ABHeatBarOnly`,
    # `ABAmmoBarHeatBar`, `ABAmmoBarReloadBar`, ...), not a texture path;
    # kept as authored like `grip`/`vehicle_type` above.
    vehicle_icon: str | None = None
    # `setNumberOfWeaponIcons` (79 uses in vanilla): how many weapon panels the
    # seated HUD shows -- the Sherman's root declares 2 (cannon then coax), its
    # hull gunner 1, every stationary gun 1. `menu/InGame` keys which copy of
    # the ammo panel it paints on `Ammo/NumberOfWeaponIcons` being 1 or 2
    # (ledger VHUD, verify-r2.md R2-13), so a seat without it paints neither.
    vehicle_weapon_icons: int | None = None
    vehicle_primary_ammo_icon: str | None = None
    vehicle_primary_ammo_bar: str | None = None
    vehicle_secondary_ammo_icon: str | None = None
    vehicle_secondary_ammo_bar: str | None = None
    # `setHasTurretIcon <bool>` on the PlayerControlObject (VHUD-9). The HUD's
    # turret dial is gated on `(activeSeatCamera.viewMode == 3) &&
    # pcoTemplate->getHasTurretIcon()`, so the word is half of the trigger and
    # nothing in the extract carried it before. Always on the vehicle ROOT
    # PCO, never a seat, and exactly the turreted tanks: 10 sites on 7 distinct
    # vanilla templates (Sherman, Tiger, PanzerIV, T34, T34-85, M10, Chi-ha,
    # plus the per-level Kasserine copies), 4,158 declarations across the 18
    # installed mods. A casemate hull -- Wespe, StuG, Hetzer -- never declares
    # it, which is the whole point: those get no dial.
    has_turret_icon: bool | None = None
    # `setToolTipType <TT name>` on a PlayerControlObject writes
    # `PlayerControlObjectTemplate+0x1e4` (lnxded 0x0831b9e0) through
    # `operator>>(istream&, ToolTipType&)` (0x0829be20), whose names are
    # `TOOL_TIP_TYPES` below. The client shows that class's `TOOLTIP_*` help
    # for 15 s on entry (`menu::Vehicle::enableVehicleTooltip`), and the
    # server's `createObjectOnAllClients` (0x08133a10) exempts type 0x24, the
    # Wasserfall, from SPAWN-14's hold. Kept as the name the data wrote.
    tool_tip_type: str | None = None
    # The sonar scope (SONAR-1..SONAR-7, features/vehicle-radar). `sonarPos 1`
    # on a PlayerControlObject is the seat that sees the scope on its minimap
    # (`getSonarPos`, lnxded 0x0831bc40). The other three are a SonarObject's:
    # `detectionRadius` (template +0x150, 50.0 when unwritten), and two bools,
    # `scanForEnemySonars` (+0x154: this sonar listens for enemy ones) and
    # `enableRadarMode` (+0x155: sense what is above the carrier instead of
    # what is below it). Desert Combat hangs vanilla's `DestroyerSonar` on its
    # jets and a radar-mode SonarObject on its anti-air hulls.
    sonar_pos: bool | None = None
    # Artillery spotting (SPOT-6, SPOT-13, features/artillery-spotting).
    # `artPos 1` on a PlayerControlObject is the seat that may look through a
    # scout's marker (`getArtPos`, lnxded 0x08318c10, template +0x1f0). The
    # `DirBar*` words beside it scale the scout view's traverse and elevation
    # bars: every one the template wrote, by its lowercased word.
    art_pos: bool | None = None
    dir_bar: dict[str, float] | None = None
    detection_radius: float | None = None
    scan_for_enemy_sonars: bool | None = None
    enable_radar_mode: bool | None = None
    # `setVehicleIconPos <x>/<y>` on the PlayerControlObject (VHUD-11): where
    # this seat's occupancy dot sits inside the 128x128 vehicle-icon texture.
    # ONE token, two integers separated by a slash -- 18,349 of 18,352
    # declarations across the installed mods are spelled that way, 2 are
    # space-separated and 1 is empty, so both spellings are read and an empty
    # one is dropped. Declared once per PCO: the root AND every seat carry
    # their own (Sherman root 54/103, `shermanBrowning_PCO1` 32/61; Hanomag
    # root 39/75 plus five seat PCOs). Vanilla range X 12..99, Y 43..120,
    # which is what makes VHUD-7's `(192 + X, 452 + Y)` anchor land inside the
    # icon panel.
    vehicle_icon_pos: tuple[float, float] | None = None

    # -- Kit HUD --------------------------------------------------------------#
    # `setHealthBarIcon`/`setHealthBarFullIcon` are the segmented bar a
    # soldier wearing this kit draws bottom-left; `setKitIcon <n> <path>` is
    # the small class glyph at its foot (`<n>` kept as authored -- every
    # vanilla and mod use is one call per kit, and nothing in the data
    # establishes what the index selects between). `addWeaponIcon` is
    # repeatable, one icon per carried weapon in *slot* order -- the weapon
    # bar row the game paints while a weapon is being selected, which is not
    # the `addTemplate` declaration order (the vanilla US_Medic file declares
    # Thompson, Colt, Knife, MedPack, Grenade but its icons run knife, colt,
    # thompson, grenade, medpack; EoD's do the same). Distinct from a hand
    # weapon's own `setAmmoIcon` below (`hud_ammo_icon`): scanning every
    # installed mod's `Objects.rfa` for a command carrying a `Weapon/Icon_*`
    # picture turned up only this one word, and it lives on the Kit, never on
    # a HandFireArms -- see the module's HUD-word survey.
    kit_health_bar_icon: str | None = None
    kit_health_bar_full_icon: str | None = None
    kit_icon: tuple[int, str] | None = None
    # `setKitName <slot> "<LEXICON_KEY>"`: the kit's own display name, a
    # lexicon key (vanilla's kits spell RESPAWN_SCOUT / RESPAWN_ASSAULT /
    # RESPAWN_AT / RESPAWN_MEDIC / RESPAWN_ENGINEER; Eve of Destruction
    # spells RESPAWN_RIFLEMAN, RESPAWN_MACHINE_GUNNER, RESPAWN_ADVISOR,
    # RESPAWN_CHOPPERPILOT, and its own lexicon even re-points
    # RESPAWN_SCOUT at "Sniper"). The key is stored raw; the mod chain's
    # lexicon resolves it at extraction time (extract_loadouts.py), the
    # same code the SkirmishMenu titles run through.
    kit_name: tuple[int, str] | None = None
    # `setKitActiveName <slot> "<LEXICON_KEY>"`: the row's other label, the
    # one beside the live count (vanilla's RESPAWN_ACTIVE_SCOUT, "ACTIVE
    # SCOUTS"). `SpawnInterface::update` copies each row's kit name, active
    # name and icon into the menu's `Kit/Strings/KitName<n>`,
    # `Kit/Strings/ActiveKitName<n>` and the kit icon (ledger KIT-7). BF1918
    # writes only this one, with its class names (`RESPAWN_GER_SCOUT`,
    # "Scharfschütze"), so its rows carry no `setKitName` at all.
    kit_active_name: tuple[int, str] | None = None
    kit_weapon_icons: list[str] = field(default_factory=list)

    # -- Soldier constants ----------------------------------------------------#
    # `CommonSoldierData.inc`, reached through the bare `include <path>`
    # directive every nation's `Objects.con` uses -- see
    # `extract_models._inline_includes`, which splices it into the text
    # before this parser ever sees it. Identical across all five vanilla
    # soldiers (10.0 / 0.25 / 0.15 / 2.0 / 0.15); kept per-template rather
    # than hoisted to a constant since a mod's BFSoldier could vary it.
    heal_distance: float | None = None
    heal_factor: float | None = None
    self_heal_factor: float | None = None
    repair_distance: float | None = None
    repair_factor: float | None = None
    # The blast's push on the object's own Armor (ledger KNOCK-4, KNOCK-7):
    # `explosionForceMod` is `SimpleObjectTemplate+0xec` (ConsoleClass124,
    # lnxded 0x081c5fc0, any template; ctor default 1.0 at 0x081dc0ac) and
    # `explosionForceMax` `+0xf0` (ConsoleClass125, 0x081c63d0; default 300),
    # both handed to the Armor by `setArmorComponent` (0x081ddcf7,
    # 0x081ddd09). Vanilla's soldiers 75 / 600, Desert Combat's 150 / 600.
    explosion_force_mod: float | None = None
    explosion_force_max: float | None = None
    # The object's own blast when its Armor dies (gap audit entry 3):
    # `Armor::status` (lnxded 0x081739e0) sends the destruction message and,
    # when `explosionDamage` is above 0.001 (`0x86c0308`, 0x08173d6b), calls
    # `GameServer::handleExplosion` (game vt+0x38, 0x08173df0) at the object's
    # `getPos` with these four, the Armor's last hitter as the attacker and
    # team -1. The template words are ConsoleClass120..123 (lnxded
    # 0x081b6e63 / 0x081b6d92 / 0x081b6cc1 / 0x081b6bf0 name them):
    # `explosionRadius` float `+0xdc` (default 15.0, 0x081dbdf4),
    # `explosionDamage` float `+0xe0` (10.0, 0x081dbdfe), `explosionMaterial`
    # an `istream >> int` `+0xe4` (204, 0x081dbe08), `explosionForce` float
    # `+0xe8` (150.0, 0x081dbe12), each handed to the Armor by
    # `setArmorComponent` (0x081ddcba..0x081ddcf6). Distinct from a
    # projectile's `radius`, which is `explosion_radius` above.
    armor_explosion_radius: float | None = None
    armor_explosion_damage: float | None = None
    armor_explosion_material: int | None = None
    armor_explosion_force: float | None = None
    # `forceOnExplosion` is `ProjectileTemplate+0x1b0` (ConsoleClass398,
    # 0x082e1530; default 150). Its console object answers only while the
    # active template is a projectile (`getActiveTemplate(0x9495)`), so the
    # word on a HandFireArms -- vanilla's two grenades, the bazooka and the
    # panzerschreck write it there -- is refused, and is not stored.
    force_on_explosion: float | None = None
    # `ObjectTemplate.aiTemplate <name>`: the AI template this object is bound
    # to. For a hand weapon it names the `weaponTemplate.create` block in its
    # `Ai/Weapons.con` (`Colt` -> `ColtAI`), which is how the bot's fire
    # behaviour finds the weapon's deviation, ranges and strength table.
    ai_template: str | None = None

    # FireArms. Plane guns are meshless FireArms with one `addFireArmsPosition
    # <pos> <ypr>` per muzzle (the Spitfire's ±1.6° yaw is gun convergence);
    # tank guns are a FireArms *with* geometry (the barrel) whose flash is an
    # ordinary `addTemplate` child. `roundOfFire` is rounds per second.
    fire_arms_positions: list[tuple[tuple[float, float, float],
                                    tuple[float, float, float]]] = field(default_factory=list)
    projectile_template: str | None = None
    projectile_position: tuple[float, float, float] | None = None
    # The body the game draws in flight when it differs from the physics
    # projectile (`visibleDummyProjectileTemplate KatyushaRocketDummy`).
    visible_dummy_projectile_template: str | None = None
    visible_barrel_template: str | None = None
    tracer_template: str | None = None
    # Every Nth round carries the tracer (`setTracerTemplate X CRD_NONE/3/0/0`).
    tracer_interval: int | None = None
    input_fire: str | None = None
    recoil_size: float | None = None
    recoil_speed: float | None = None
    # `fireingForce` (sic, ledger FA-1): the shove a round gives the hull it is
    # bolted to. `FireArms::Fire` wakes the root's physics node and posts
    # `-forward(gun) * fireingForce` at the gun's own absolute position, once
    # per trigger pull however many barrels it fired. The Sherman's 110 is the
    # largest in vanilla; the two destroyers have theirs commented out.
    fireing_force: float | None = None
    round_of_fire: float | None = None
    mag_size: int | None = None
    velocity: float | None = None
    tracer_scaler: float | None = None
    time_to_live: float | None = None
    # A soldier's hit capsules, `setSkeletonCollisionBone <bone> <distSq>
    # <stretch> <material>` in declaration order (the engine tests them in
    # that order and takes the first hit; `viewer/skeleton-hit.js`).
    collision_bones: list[dict] = field(default_factory=list)
    # `timeToLiveAfterDeath`: how long a dead soldier's body stays, and how
    # long any destroyed object stays before the server removes it (HP-19,
    # `SimpleObjectTemplate+0xc4`, 10 where never written).
    time_to_live_after_death: float | None = None
    # The rest of that clock, on the same template (HP-19): whether the object
    # fades out over its last seconds (`fadeAtTimeToLiveAfterDeath`, +0xc8, on
    # by default) and from how long after its death (`timeToStartFadeAfterDeath`,
    # +0xcc, 8 by default); `resetWhenRemoved` (+0xd0), which at the end gives
    # it its hit points back where it stands instead of removing it; and
    # `stayAsDestroyed` (+0x107), which never removes it. None: never written.
    fade_at_time_to_live_after_death: bool | None = None
    time_to_start_fade_after_death: float | None = None
    reset_when_removed: bool | None = None
    stay_as_destroyed: bool | None = None
    # A projectile's looping in-flight effect (`startEffectTemplate
    # e_KatyushaFume` — the rocket's smoke trail).
    start_effect_template: str | None = None
    # `gravityModifier 0` on bullets, negative on rising smoke; scales the
    # engine's gravity on whatever this template spawns as.
    gravity_modifier: float | None = None
    # Damage falloff and detonation, all on the Projectile template. The
    # falloff is `Projectile::getDamage` (client 0x00542e80, lnxded
    # 0x0831f3c0): full damage out to `distToStartLoseDamage`, a straight line
    # down to `minDamage` (a fraction) at `distToMinDamage`, flat after that.
    # `radius` is the splash radius of `damageType 1` projectiles and
    # `material2` the material their splash attacks with.
    min_damage: float | None = None
    dist_to_start_lose_damage: float | None = None
    dist_to_min_damage: float | None = None
    explosion_radius: float | None = None
    material2: int | None = None
    # `damageType` selects which of the engine's TWO explosions a round gets
    # (HP-9d). `1` is the HE round that bursts on contact; `4` bursts only when
    # its fuse ends. Default 0 is direct-only. Engine template default for
    # `radius` is 10 when the `.con` omits it — see projectiles-and-impacts.md.
    damage_type: int | None = None
    # `hasCollisionEffect` is the impact-versus-fuse discriminator, NOT a
    # "can this round splash" flag (HP-9d, and the F1 report's reading of it as
    # a capability flag is refuted): the impact explosion needs
    # `damageType == 1 && hasCollisionEffect` (lnxded gates 0x08153e79 /
    # 0x08153ea9), while the end-of-life explosion
    # (`Projectile::startEndEffect` 0x0831f590, `== 1` at 0x0831f6bb and `== 4`
    # at 0x0831f6c0) tests `damageType` alone. Vanilla's three `damageType 1`
    # templates that omit the flag are exactly the fuse weapons —
    # `ExpPackProjectile`, `GrenadeAlliesProjectile`, `GrenadeAxisProjectile` —
    # so a parser that dropped this word would leave the viewer unable to tell
    # a tank shell from a grenade. Surveyed across the 18 installed mods'
    # `objects*.rfa`: 4,207 declarations, 3,557 of them `1`.
    has_collision_effect: bool | None = None
    # `dieAfterColl` is `ProjectileTemplate+0x1a7` (bool, ConsoleClass385,
    # accessor 0x082de400, instance 0x087a4fc0), and it is **read** — not, as
    # an earlier pass had it, a word whose consumer was unknown.
    # `Projectile::handleCollision` (0x0831ee80) recycles the round on contact
    # when EITHER `dieAfterColl` (test 0x0831ef4b) OR `hasCollisionEffect`
    # (test 0x0831ef54) is set: it calls `Projectile::resetProjectile`
    # (0x0831e720, called at 0x0831f00a), which sets the detonate latch
    # `Projectile+0x10d` and despawns **without** calling `startEndEffect`.
    #
    # That makes it the third word the viewer needs, and the one that keeps a
    # flak shell honest. Vanilla's three `damageType 4` flak rounds
    # (`AA_Allies_Projectile`, `Carrier_AA_Projectile`, `Flak38_Projectile`)
    # all set `hasCollisionEffect 1`, so they die the moment they touch
    # anything — silently, since `damageType 4` gets no impact explosion
    # either (gate 0x08153e79). Only a round with NEITHER word survives
    # contact to burst on its fuse, and in vanilla that is exactly the two
    # grenades, the explosives pack and the landmine, all four of which write
    # `dieAfterColl 0`.
    die_after_coll: bool | None = None
    # `hasOnTimeEffect` is `ProjectileTemplate+0x1a5`, 0 from the constructor
    # (lnxded 0x0831f9ec), and it decides what `timeToLive` running out does:
    # `Projectile::handleMessage` (0x0831e8f0) answers the expiry message 0x16
    # with `detonate` when it is set and `resetProjectile` (no effect, no
    # splash) when it is not (ledger PROX-7). Vanilla sets it on the grenades,
    # the pack, the landmine and the flak shells; Desert Combat writes 0 on
    # the Shilka's shell after taking its proximity fuse out.
    has_on_time_effect: bool | None = None
    # `noFFSound` is `ProjectileTemplate+0x14f` (ConsoleClass409, the write
    # at lnxded 0x082e39fe). `Projectile::handleCollision` calls
    # `BFSoldier::projectileHit(team)`, the struck soldier's friendly-fire
    # call-out, only while it is clear (0x0831efe6, FF-6). Vanilla sets it on
    # the grenades, the explosives pack, the landmine and the rifle grenade.
    no_ff_sound: bool | None = None
    # `useMMOnEndEffect` is `ProjectileTemplate+0x14e` (the write at lnxded
    # 0x082e35ee). `Projectile::startEndEffect` (0x0831f602) then asks the
    # MaterialManager for the end effect instead of `endEffectTemplate`: the
    # round's material against 1 (water) when its Armor's
    # `getCollisionWithWater` holds, else against the Armor's last hit
    # material. Vanilla sets it on the grenades, the pack and the rifle grenade.
    use_mm_on_end_effect: bool | None = None
    # `projectileType` is `ProjectileTemplate+0x1d4` (constructor -1) and
    # `addToProjectileList` its byte `+0x1d0`: a round with the byte set is
    # filed in the object manager's projectile map while it lives
    # (`Projectile::activate` 0x0831e2f3), and the client's
    # `MenuMapNode::onPaint` walks that map for rounds of type 1 on the local
    # player's side to light the HUD's `ShowMineIcon` (gap audit 2026-11-12,
    # entry 23). Vanilla writes both on `LandmineProjectile` alone.
    projectile_type: int | None = None
    add_to_projectile_list: bool | None = None
    # `setHasPointPhysics 0` puts a round on the `ResponsePhysics` path rather
    # than the point-mass one, i.e. a full rigid body with its `Wing` fins and
    # `FloatingBundle` floaters acting on it. Both grenades, the explosives
    # pack, the landmine, the three bombs and the aircraft torpedo declare it
    # (ledger BOMB-10); nothing in vanilla declares `1`.
    has_point_physics: bool | None = None
    # `DetonateOnWaterCollision` — the one word that defines an aircraft
    # torpedo's water entry (BOMB-11). `Projectile::handleCollision`
    # (lnxded 0x0831ee80) has exactly one `return 0` path, a water contact
    # without this flag (test at 0x0831f3ae, field `+0x1ac`), and that swallowed
    # contact is why a torpedo goes *into* the sea instead of bursting on it.
    # Only `AircraftTorpedo` declares it in vanilla, as `0`.
    detonate_on_water_collision: bool | None = None
    # `isSticky 1`: a round that strikes an object is made that object's child
    # where it touched and stays there, and its fuse runs on
    # (`Projectile::handleCollision` lnxded 0x0831ee80, `ProjectileTemplate
    # +0x1ab` tested at 0x0831ef16; the client's `+0x28f`). FHSW's
    # Haft-Hohlladung, sticky bomb, magnetic mines and sticky socks.
    is_sticky: bool | None = None
    # `stopAtEndEffect 1` with `dieAfterColl 0` is how the three bombs are
    # retired: the round survives its own collision and the end effect ends it.
    # Recorded for completeness; nothing branches on it yet.
    stop_at_end_effect: bool | None = None
    # `setAsynchronyFire 1` — a multi-barrel FireArms that fires ONE barrel per
    # pull, round-robin, and charges one round instead of one per barrel
    # (ledger BOMB-3, `FireArmsTemplate+0x338`). It is what makes the B17 lay a
    # stick of eight rather than salvo a pair, and vanilla declares it on
    # exactly seven templates.
    asynchrony_fire: bool | None = None
    # `blastAmmoCount 1` (`FireArmsTemplate+0x348`, a bool: BOMB-4/BOMB-13) —
    # a salvo (more than one barrel, no `asynchronyFire`) costs ONE round and
    # always fires every barrel. The shotguns' pellets and FHSW's canister
    # and shrapnel shells declare it. Desert Combat's `5` and `2` (A-10,
    # SU-25, Minigun, SA-342 rockets) fail the bool read and are None; every
    # one of them sits on a gun that fires no salvo, so nothing depends on
    # which way they fall.
    blast_ammo_count: bool | None = None
    # `YModOnExplosion` scales the Y term — and only the Y term — of the
    # distance an explosion measures to a victim's transform origin (HP-9,
    # lnxded 0x08156613). Engine default 1.0. 642 declarations across the
    # installed mods, 629 of them `2.0` and every one of those on a bomb:
    # halving a bomb's vertical reach is how the game keeps a 20 m airburst
    # from killing everything on the floor below it.
    y_mod_on_explosion: float | None = None
    # The proximity fuse (ledger PROX-1..PROX-6). `explodeNearEnemyDistance`
    # is `ProjectileTemplate+0x168` (ConsoleClass378, setter lnxded
    # 0x082dc5f0), default -1 = off (ctor 0x0831f8d0); `ProximityFusePrimer`
    # is `+0x1a0` (ConsoleClass414, setter 0x082e4a30), default -1, the age a
    # round must pass before the fuse is live. `Projectile::handleUpdate`
    # (0x0831e940) detonates the round, end-of-life blast and all, near a
    # moving vehicle. Vanilla declares it on the three flak shells (10 m),
    # the landmine (3), the depth charge (50) and three naval rounds.
    explode_near_enemy_distance: float | None = None
    proximity_fuse_primer: float | None = None
    # The whole `timeToLive` CRD (`crd4`), beside `time_to_live`'s first
    # value. `Projectile::activate` (0x0831e120) draws it per round through
    # `Random::getContinuousRandom`, so `CRD_UNIFORM/0.8/1.4/0` on the AA gun
    # bursts anywhere from 240 to 420 m out, not always at 240.
    time_to_live_crd: list | None = None
    end_effect_template: str | None = None
    # `setEngineType c_ETRocket` marks an Engine that accelerates its parent
    # after launch (the Katyusha rocket's motor), vs. propellers and wheels.
    engine_type: str | None = None

    # -- Physics ----------------------------------------------------------- #
    # Refractor 1 has no `PhysicsType` directive and no `c_PT*` constants —
    # those are Refractor 2. Here the physics class *is* the template type on
    # `ObjectTemplate.create`, so every field below is read only where its
    # class declares it and the class is already on the node as `templateKind`:
    #
    #   Engine           drivetrain / propeller / screw
    #   Spring           one sprung wheel
    #   Wing             one aerodynamic surface — also every ship's rudder
    #   FloatingBundle   one buoyancy point on a hull
    #   LandingGear      a retracting leg, driven by altitude and throttle
    #   PlayerControlObject   the body the other four push around
    #
    # Values are kept exactly as authored. The engine's own constants are not
    # folded in here even where they are known: gravity is -14.73 m/s², not
    # -9.81 (`BasicPhysicsSystem::BasicPhysicsSystem`, 0x00578f00), and a
    # spring's force law normalises by it —
    # `accel = -(strength * displacement * |g|/9.82 + damping * d/dt)`
    # (`PhysicsSpring::updatePhysics`, 0x0057f0d0) — so a wheel pushes about
    # 1.5x as hard as `setStrength` reads. Pre-multiplying that in would make
    # the exported number disagree with the `.con` file it came from; the
    # runtime applies the law. Both from `features/bf1942-engine-reference/`.
    #
    # Forces throughout are accelerations in m/s², not newtons: `setTorque 4`
    # is 4 m/s² regardless of the 25-tonne hull it drives.

    # Engine. `setTorque` is peak drive acceleration and `setDifferential` the
    # final-drive ratio; `setGearUp`/`setGearDown` are gearbox shift points as
    # a fraction of max revs and have nothing to do with landing gear, which
    # carries its own `setGearUpHeight` family below.
    torque: float | None = None
    differential: float | None = None
    number_of_gears: int | None = None
    gear_up: float | None = None
    gear_down: float | None = None
    gear_change_time: float | None = None
    # Forward speed in m/s at which propeller thrust reaches zero — rafts 15,
    # fighters 70, PT boats 150, the Katyusha's rocket 1000 (a rocket never
    # loses thrust with speed).
    no_propeller_effect_at_speed: float | None = None

    # Spring. `Grip` is a *bitfield*, not an enum
    # (`PhysicsGripFlags::operator<<`, 0x0054bb10), which is why
    # `c_PGFEngineDummyGrip` is 0x24 = Engine|Dummy rather than a fifth
    # traction class: a consumer has to bit-test it, so the numeric value
    # rides out alongside the name.
    grip: str | None = None
    strength: float | None = None
    damping: float | None = None

    # Wing. `setWingLift` is passive lift per angle of attack and
    # `setFlapLift` control lift per hinge deflection; a ship's rudder zeroes
    # the first and keeps the second. `setPositionOffset` moves the force
    # application point, `applyPoint = attachPosition + positionOffset`, in the
    # parent body frame. `setRegulateToLift` is the closed-loop target of the
    # paired amidships regulator surfaces — 4.91 m/s² in all 27 vanilla uses.
    wing_lift: float | None = None
    flap_lift: float | None = None
    pitch_offset: float | None = None
    position_offset: tuple[float, float, float] | None = None
    regulate_to_lift: float | None = None
    wing_to_regulator_ratio: float | None = None
    remember_excess_input: bool | None = None

    # FloatingBundle. One buoyancy point, placed by its `addTemplate` offset —
    # a Fletcher hangs eight of them along its hull, two at each end and two
    # a side amidships, which is what makes it sit level. Asymmetric min/max
    # lift is where a real buoyancy curve lives, and on the two submarines the
    # 0.8275/1.6275 spread *is* the dive.
    hull_height: float | None = None
    float_max_lift: float | None = None
    float_min_lift: float | None = None
    sinking_speed_mod: float | None = None
    drag_modifier: float | None = None

    # LandingGear retraction thresholds. `con.py` already synthesises the gear
    # *axes* from the rotation bounds (`_landing_gear_axes`); these are the
    # altitudes and throttle positions that decide when to drive them, which
    # animation does not need and automation cannot work without.
    gear_up_height: float | None = None
    gear_down_height: float | None = None
    gear_up_engine_input: float | None = None
    gear_down_engine_input: float | None = None

    # The body. `drag` is a velocity damping term, `inertiaModifier` a per-axis
    # (yaw/pitch/roll) multiplier on the engine-computed inertia tensor, and
    # `speedMod`/`angleMod` scale collision damage rather than motion.
    mass: float | None = None
    drag: float | None = None
    inertia_modifier: tuple[float, float, float] | None = None
    speed_mod: float | None = None
    angle_mod: float | None = None
    # `setVehicleCategory VCLand|VCSea|VCAir` and `setVehicleType VTSherman`-
    # style role. Both are as authored, including the nine `Sea` and one `Land`
    # that drop the `VC` prefix — normalising them would hide a data bug that a
    # consumer keyed on the exact string will hit.
    vehicle_category: str | None = None
    vehicle_type: str | None = None
    # Egress. `exitTimer` is negative on four vanilla templates and is kept
    # signed; `setSoldierExitLocation <pos> <ypr>` is where the occupant is put
    # down, in the vehicle's own frame.
    exit_timer: float | None = None
    has_restricted_exit: bool | None = None
    exit_speed_mod: float | None = None
    # `cameraDelayTime` / `cameraDelayDistance` (ObjectTemplate +0x250 /
    # +0x24c, ledger CAM-4): when the vehicle is destroyed with a player in
    # it, the server puts him out and holds his camera this far behind the
    # wreck, along its heading, for this long
    # (`GameServer::exitAndPlaceCameraIfApplicable` 0x081595b0). Vanilla's
    # one user is Secret Weapons' WasserfallRocket (5 s, 15 m).
    camera_delay_time: float | None = None
    camera_delay_distance: float | None = None
    # `destroyOnExit` (PlayerControlObjectTemplate +0x191, ledger SEAT-38):
    # `PlayerControlObject::exit` 0x08317d00 ends, when it is set, in
    # `GameServer::giveDamage(this, 1e10, -1, -1, -1, 0/0/0, -1, false, true)`,
    # so the PCO a gunner climbs out of dies as any destroyed hull does.
    # BF1918's deployed Stokes, Werfer16 and Hotchkiss; XPack2's Wasserfall.
    destroy_on_exit: bool | None = None
    # Secret Weapons' rocket and submarine words (retail-inverse-gap-audit
    # entries 51-53; addresses are lnxded's).
    # `vehicleCameraShake` (PlayerControlObjectTemplate +0x244, setter
    # 0x0831c010): a `CameraShakeTriggers` name. `Camera::getTransformation`
    # 0x081ac344 triggers it on the occupant every frame he looks through
    # this PCO's camera (CS-16). XPack2's WasserfallRocket: `CstMachinegun`.
    vehicle_camera_shake: str | None = None
    # `disableSpawnPointsOnEnter` (+0x240, ConsoleClass510 0x082f4920):
    # `PlayerControlObject::enter` 0x08317159 switches every SpawnPoint under
    # this PCO off, `exit` 0x08317edc and `exitPlayer` 0x08318482 back on
    # (SPAWN-39). Vanilla's Gato and Sub7C.
    disable_spawn_points_on_enter: bool | None = None
    # `subPos` (PlayerControlObjectTemplate::setSubPos 0x0831bbb0): the seat
    # whose occupant is shown the submarine HUD (SUB-6).
    sub_pos: bool | None = None
    # FireArms. `destroyVehicleWhenNoAmmo` (FireArmsTemplate +0x1ed):
    # `fireFinished` 0x0828853d gives the weapon's root PCO 1e10 damage once
    # its rounds (+0x298) are spent. `disableWhenFired` (+0x34a): the loaded
    # dummy round stays away from the shot until `ReloadFinished` 0x08289ed0
    # puts it back (FA-28).
    destroy_vehicle_when_no_ammo: bool | None = None
    disable_when_fired: bool | None = None
    # Engine heat (EngineTemplate +0x528 `heatIncrement`, ctor -1: no heat;
    # +0x52c `coolingFactor`, ctor 0; +0x530 `heatBarType`, ctor R; +0x534
    # `inverseHeatBar`). `Engine::handleUpdate` 0x0823e320 adds
    # `|revs| * heatIncrement - coolingFactor` a tick and stops the engine
    # for good at 1 (PHY-45). XPack2's Natter and WasserfallRocket.
    heat_increment: float | None = None
    cooling_factor: float | None = None
    heat_bar_type: str | None = None
    inverse_heat_bar: bool | None = None
    # SeatObject look multipliers (SeatObjectTemplate +0x164..+0x174; ctor
    # left, right and headMax 0.6, up and down 0.4), by their console word
    # without `AngleMultiplier`: {"up": 0.1, ...}. `BFSoldier::
    # handlePlayerInput` 0x08275306 scales the seated soldier's own aim
    # pitch limits by up / down (SEAT-43).
    seat_angle_multipliers: dict[str, float] = field(default_factory=dict)
    # `useButtonRadius` (ObjectSpawnerTemplate +0x170, ctor 0): above 0 the
    # spawner makes nothing until `GameServer::useObjectSpawner` 0x08158370
    # marks it, and nothing in lnxded calls that (SPAWN-40). Read, not
    # exported: the two templates that write it (`GatoDaiHatsuSpawner`,
    # `Sub7CDaiHatsuSpawner`) are added to nothing, their `addTemplate`
    # sitting between `beginrem` and `endrem`.
    use_button_radius: float | None = None
    # `lesserYawAtSpeed` (RotationalBundleTemplate +0x1ac, setter 0x081d9e90
    # keeps only a value above 0). Read, not exported: no archive of the ten
    # mods surveyed on 2026-11-13 writes it.
    lesser_yaw_at_speed: float | None = None
    # `dontClearTeamOnExit` (PlayerControlObjectTemplate +0x190, ledger
    # SEAT-27): `clearTeam` 0x0831a610 leaves the root's team as it is when
    # the last man gets out, so an empty hull stays its last crew's side and
    # the enemy cannot take it (SEAT-26). Vanilla's ships, BF1918's horses
    # and ships (41 templates).
    dont_clear_team_on_exit: bool | None = None
    # `vehicleFov` (PlayerControlObjectTemplate +0x248, ledger VIEW-16): the
    # render view's field of view, absolute, a whole vertical angle in
    # radians like `renderer.fieldOfView`, that `Camera::setVehicleFOV`
    # 0x081aadd0 puts on while a Camera under this PCO is the view. 0 (the
    # ctor's) leaves the render view's own 1 rad (GUN-6).
    vehicle_fov: float | None = None
    soldier_exit_location: tuple[tuple[float, float, float],
                                 tuple[float, float, float]] | None = None
    damage_from_water: bool | None = None
    hp_lost_while_damage_from_water: float | None = None
    hp_lost_while_upside_down: float | None = None
    # The water countdown's delay and the deep-water clock (ledger HP-5;
    # `Armor::update` lnxded 0x08172f40). None where the `.con` never writes
    # the word, which the viewer reads as the engine default: WaterDamageDelay
    # 0.0 (template +0xc0), damageFromDeepWater off (+0x11c),
    # hpLostWhileDamageFromDeepWater 1.0 (+0x118), deepWaterDamageDelay 1.0
    # (+0x124), deepWaterLevel 0.0 (+0x120) (`viewer/armor.js`). Vanilla and
    # both packs author none of them but the soldier's WaterDamageDelay;
    # BF1918 authors deep-water damage on 137 templates.
    water_damage_delay: float | None = None
    damage_from_deep_water: bool | None = None
    hp_lost_while_damage_from_deep_water: float | None = None
    deep_water_damage_delay: float | None = None
    deep_water_level: float | None = None
    # `submarineData <7 floats>`. The seven parameters are undocumented and
    # nothing in the shipped data or the survey fixes what any one of them
    # means, so they are passed through in order and unnamed. Only two
    # templates in vanilla declare it (Gato, Sub7C) and they differ in exactly
    # one position — the fifth, 19.5 against 12.5.
    submarine_data: tuple[float, ...] | None = None
    submarine_hud_depth_modifier: float | None = None
    submarine_hud_dir_modifier: float | None = None

    # `setPivotPosition y/p/r` — the rotation centre, declared on Cameras,
    # RotationalBundles and a handful of Wings and Engines. 22 of the 30
    # vanilla uses are `0/0/0`, i.e. inert.
    pivot_position: tuple[float, float, float] | None = None

    # -- HandFireArms handling -------------------------------------------- #
    # What separates one rifle from another once the mesh is on screen. A
    # vehicle gun is described by `roundOfFire` and `velocity` and little else;
    # an infantry weapon carries a magazine, a reload, an optic and two whole
    # families of accuracy modelling, and none of it was read until now — which
    # is why the armoury could say "mag 5" about both a K98 and a K98Sniper and
    # nothing about the scope that is the only difference between them.
    #
    # Spellings are the data's own, and they are not tidy: `reloadtime` is
    # lower-case in every vanilla file, `fireOnce` is written `1` on 16 weapons
    # and `c_True` on two, and `setHasRecoilForce` is `1.2` on the Bar1918 —
    # a typo the engine reads as true. All three are handled where they parse.
    num_of_mag: int | None = None
    # 0 = rounds, 1 = a heat bar (the medic pack's 1800), 2 = no meter at all
    # (binoculars). Without it `magSize 1800` reads as 1800 bullets.
    mag_type: int | None = None
    reload_time: float | None = None
    auto_reload: bool | None = None
    # `allowReloadOnEmptyClipOnly`: the M1 Garand's en-bloc clip. A reload
    # asked for while the loaded magazine holds a round is refused
    # (`FireArms::Reload`, ledger FA-6); only the dry magazine changes.
    reload_on_empty_only: bool | None = None
    # `ejectClipTime`: once the fire cycle of a magazine's last round is over
    # the weapon throws the clip (`FireArms::EjectClip`, the Garand's ping)
    # and nothing reloads for this long (ledger FA-7).
    eject_clip_time: float | None = None
    # `weaponLink <itemIndex>`: this weapon has no magazines of its own.
    # The console registers the property as `weaponLink` and answers to
    # `setWeaponLink` too (CON-15); FHSW writes the second, BF1918's rifles
    # the first (`console_word` files both under `setweaponlink`).
    # `FireArms::mags()` hands it those of the soldier's item at that index,
    # and the reload, fire and eject timers with them (FA-8): FHSW's bayonet
    # rifle in slot 1 and the plain rifle in slot 3 are one rifle's rounds.
    weapon_link: int | None = None
    # `ammoType`: the tag a supply depot's `addAmmoType` row id is matched
    # against, `FireArmsTemplate+0x238` (`ObjectTemplate.ammoType`,
    # ConsoleClass290 `executeObjectMethod` lnxded 0x082c98be; `makeScript`
    # writes it back at 0x0828f234). 0 from the constructor (0x0828d614).
    # `SupplyDepot::reloadAmmo` gives a gun only the row whose id equals
    # `FireArms::getAmmoType` (0x0828d4c0, compare at 0x08323995; SUP-2):
    # vanilla's guns write 1, grenades and explosives 2, launchers 3, an
    # aircraft's guns 10 or 8 and its bombs 9 or 7.
    ammo_type: int | None = None
    # `timeToNotAllowChange`: seconds after a round before another item may
    # be selected. Unwritten (-1 in the engine) the whole fire cycle holds
    # the weapon (`BFSoldier::isNotFireingOrHaveRecoil`, FA-9).
    time_to_not_allow_change: float | None = None
    # `changeWeaponWhenNoAmmo`: the soldier raises the best loaded item of
    # his kit once this one has nothing left (`BFSoldier::handlePlayerInput`
    # 0x08275c52 -> `selectBestLoadedWeapon` 0x08273a80, FA-10).
    # `cantSelectWhenNoAmmo`: the item cannot be raised while it has nothing
    # left (`HandFireArms::enable` 0x08293bd3, `HandFireArmsTemplate+0x360`).
    change_weapon_when_no_ammo: bool | None = None
    cant_select_when_no_ammo: bool | None = None
    # One shot per trigger pull — a bolt rifle, every pistol, the bazooka.
    fire_once: bool | None = None
    # `addRootSpeed` (`FireArmsTemplate+0x290`, 1 from both ctors): a round
    # leaves with its root's velocity and `-(2/30) x gravity` on y only while
    # it is 1 (`FireArms::fireBarrel` 0x0828b30d, ledger FA-23). Every vanilla
    # rifle, pistol and MG writes 0; grenades and launchers keep the default.
    add_root_speed: bool | None = None
    # Optics. `zoomFov` is the *weapon's* zoomed field of view as a fraction of
    # the unzoomed one, so smaller is more magnification: 0.4 for an iron-sight
    # No4 against 0.1 for the sniper. `useScope` swaps the view for the
    # full-screen `setScopeIcon` overlay, which is why the two snipers and the
    # binoculars are the only things in the game that draw one.
    zoom_fov: float | None = None
    soldier_zoom_fov: float | None = None
    use_scope: bool | None = None
    sniper_sight: bool | None = None
    scope_icon: str | None = None
    # `setSightIcon`, the picture drawn over the scope when `setSniperSight`
    # is 0 (SCOPE-2 `SightIcon`, SCOPE-3): the binoculars' range ring, and
    # Desert Combat's `scope_blank.tga` on every optic that draws its whole
    # reticle in the scope picture.
    sight_icon: str | None = None
    # Seconds of magnification lost after a shot — the sniper's 3 s of being
    # kicked out of the scope by his own bolt.
    unzoom_between_fire_time: float | None = None
    # Deviation: the cone the round can leave in, in degrees. `min_dev` is the
    # floor a standing, still, unfired shooter gets; the rest are multipliers
    # and per-state additions the engine sums. Kept as authored tuples rather
    # than reduced to a number, because their lengths differ (3 for fire/mod,
    # 4 for turn/speed) and the engine's exact combining rule is not modelled
    # here — publishing them is honest, inventing an "accuracy score" is not.
    min_dev: float | None = None
    min_deviation: float | None = None
    max_deviation: float | None = None
    fire_dev: tuple[float, ...] | None = None
    dev_mod: tuple[float, ...] | None = None
    turn_dev: tuple[float, ...] | None = None
    speed_dev: tuple[float, ...] | None = None
    misc_dev: tuple[float, ...] | None = None
    # Recoil, as a uniform random range: `CRD_UNIFORM/1.2/1.2/0` is the No4's
    # fixed 1.2, `CRD_UNIFORM/-0.1/-0.3/0` a left-right kick that is always
    # leftward. Both ends are kept — the spread between them is the weapon's
    # unpredictability, and collapsing it to the mean deletes exactly that.
    recoil_force_up: tuple[float, float] | None = None
    recoil_force_left_right: tuple[float, float] | None = None
    has_recoil_force: bool | None = None
    go_back_on_recoil: bool | None = None
    # `CHTIcon` / `CHTCrossHair` / `CHTNone` — a scoped weapon draws no
    # crosshair because the scope overlay is the sight.
    cross_hair_type: str | None = None
    hud_ammo_type: str | None = None
    # `fireInCameraDof 1` — the round leaves along the camera axis, not the
    # muzzle. 25 of 28 vanilla hand weapons declare it, so a first-person
    # shot is a camera ray and `projectilePosition 0/0/0` is only where the
    # flash draws. See first-person-soldier.md §2.7.
    fire_in_camera_dof: bool | None = None
    # The throw. Only the four hand weapons that let go of what they hold —
    # both grenades, the explosives pack and the landmine — declare these, and
    # they are what makes a throw read as a throw rather than a muzzle flash.
    #
    # `fireDelay` is the wind-up: seconds from the trigger to the round.
    # `FireArms::Fire` (lnxded 0x0828a090) arms a pending shot against this
    # countdown and `handleUpdate` (0x08288890) releases it at expiry. An
    # earlier reading of those two functions took it for a lockout AFTER the
    # shot; the data settles it the other way. The grenades declare 1.0 s, the
    # fire clip's fling runs 0.6..1.0 s of its 1.35 s, their `.ssc` gates the
    # throw's swoosh to 0.9 s after the trigger, and `hideDuringFireTime` 0.4
    # covers exactly what is left of the clip — and `roundOfFire 1` already
    # is the lockout, so a second one of the same length would say nothing.
    #
    # `hideDuringFireTime` is seconds the weapon's own visual is hidden,
    # starting at the shot: `Fire` hides it when it starts the countdown and
    # `handleUpdate` shows it again at expiry. That is the hand-off — the
    # grenade in the palm goes away exactly as the thrown one appears.
    fire_delay: float | None = None
    hide_during_fire_time: float | None = None
    # A projectile's own spin, authored per axis (`8/0/0` on both grenades and
    # on nothing else in vanilla) — the tumble of a thrown grenade.
    # `PointPhysicsNode::updatePhysics` (lnxded 0x082562c0) integrates one
    # scalar rate into one accumulated angle, so only the first component is
    # the engine's; the unit is UNVERIFIED (see the feature README).
    rotational_speed: tuple[float, ...] | None = None
    # The authored first-person placement, per weapon: where the weapon sits
    # against the soldier's eye at the hip and zoomed (Refractor metres,
    # x/y/z). The viewer guessed these before they were parsed — with them,
    # taste leaves the viewmodel. `altFireOnce 1` makes the right-mouse zoom
    # a press-toggle rather than a held state.
    soldier_camera_position: tuple[float, float, float] | None = None
    soldier_zoom_position: tuple[float, float, float] | None = None
    alt_fire_once: bool | None = None
    # Soldier-side first-person constants (`CommonSoldierData.inc`): where the
    # 1P arms rig sits relative to the camera (`center1pHands`, constant
    # -0.12/-1.56/0.1 in vanilla — FH nudges the x only) and the first-person
    # field of view (`set1pFov 0.47`, identical across all 18 installed mods).
    center_1p_hands: tuple[float, float, float] | None = None
    fov_1p: float | None = None
    # `loadSoundScript Sounds/<Name>.ssc` — the weapon's own sound script,
    # relative to the folder holding the `.con` that declared it. 27 of the
    # 28 vanilla hand weapons carry one (the binoculars are mute), and it is
    # the reference the sound extraction resolves; the script itself stays in
    # `Objects.rfa` and is never read here.
    sound_script: str | None = None

    # -- Hand-weapon HUD ------------------------------------------------------#
    # The ammo bar a HandFireArms paints bottom-right, distinct from
    # `hud_ammo_type` above (`setHudAmmoType`): `setAmmoBar`/`setAmmoBarFill`
    # are texture paths (`Ingame/Magbar_<type>_{empty,full}_32x64.tga`), not
    # the vehicle side's enum names. Position and text-position are two
    # separate directives per axis in the data, so they stay separate fields
    # rather than a synthesised vector. `setAmmoIcon` is the icon beside the
    # bar (`Ammo/Icon_*`) -- the kit's own `addWeaponIcon` spawn-screen row
    # above (`kit_weapon_icons`) is a different word entirely.
    hud_ammo_bar: str | None = None
    hud_ammo_bar_fill: str | None = None
    hud_ammo_bar_size: float | None = None
    hud_ammo_bar_pos_x: float | None = None
    hud_ammo_bar_pos_y: float | None = None
    hud_ammo_bar_text_pos_x: float | None = None
    hud_ammo_bar_text_pos_y: float | None = None
    hud_ammo_icon: str | None = None
    # Sustained-fire heat: `heatAddWhenFire` per round fired,
    # `coolDownPerSec` the drain rate once firing stops, `timeDelayOnOverheat`
    # the lockout once it maxes out (vanilla's `Coaxial_Browning` and `Mg42`
    # declare all three together; a survey for only "heat"/"reload"/"mag"/
    # "ammo" substrings misses `coolDownPerSec` entirely, which is how this
    # one very nearly stayed unparsed). Declared on both `FireArms`
    # (Browning, MG42 -- vanilla's `ABHeatBarOnly` gun mounts) and
    # `HandFireArms` (the M249 LMG in mods that carry one).
    heat_add_when_fire: float | None = None
    cool_down_per_sec: float | None = None
    time_delay_on_overheat: float | None = None
    # `velocityDependentOnHeat 1` (FireArmsTemplate+0x333, lnxded `makeScript`
    # 0x0828eb4b): the heat is a thrown weapon's charge, not an overheat. The
    # pull resets it, nothing overheats, and the round's velocity is scaled by
    # it (ledger GUN-14). Every grenade declares it beside its
    # `heatAddWhenFire 0.03`.
    velocity_dependent_on_heat: bool | None = None

    # Effect chain: EffectBundle -> Emitter (`ObjectTemplate.template` names
    # the payload) -> Particle (mesh) or SpriteParticle (textured quad).
    emitter_template: str | None = None
    sprite_texture: str | None = None
    sprite_size: float | None = None
    size_over_time: list[list[float]] | None = None
    color_over_time: list[list[float]] | None = None
    dest_blend_mode: str | None = None
    show_in_first_person: bool = False
    show_in_third_person: bool = False
    # CVM* booleans on a Camera template (camera-modes.md §2/§3): which of the
    # four views (C) the seat offers. Omission means on — a vehicle camera that
    # declares none gets the full cycle — so this is null when no flag was ever
    # written, and otherwise a dict of the ones that were, in declaration order.
    camera_view_modes: dict[str, bool] | None = None
    # `OutsideHudOffset` on a Camera template: where the aircraft's nose cam
    # stands, as an offset from the Camera in Refractor axes (+Z forward).
    # Declared on every aircraft camera and nothing else (viewer/seat-view.js
    # carries the survey); None when the template never wrote it.
    outside_hud_offset: tuple[float, float, float] | None = None
    # `toggleMouseLook` on a Camera template: the seat looks around only while
    # `c_PIMouseLook` is held. The constructor seeds it 0 (lnxded 0x081acc20),
    # so None (never written) reads as False.
    toggle_mouse_look: bool | None = None
    # Emitter motion: where particles spawn along the direction of fire
    # (`relativePositionInDof`) and how fast they drift along it
    # (`positionalSpeedInDof`, negative = receding behind the muzzle).
    relative_position_in_dof: float | None = None
    positional_speed_in_dof: float | None = None
    # Every property an EffectBundle, Emitter or particle template declares,
    # raw, keyed by lower-case command. The effect vocabulary is forty-odd
    # CRD-valued properties and the viewer's effect player wants all of them;
    # typing each one here would triple this class for one consumer. Read by
    # `bf42.effects`, which owns the vocabulary and the CRD semantics.
    effect_props: dict[str, str] = field(default_factory=dict)
    # `ObjectTemplate.addWorkOnMaterial <id>` on an EffectBundle — the effect
    # only plays when the struck / hosting surface is one of these material
    # ids. Accumulates; `e_wdustPanz` lists a dozen terrain materials.
    work_on_materials: list[int] = field(default_factory=list)

    # `ObjectTemplate.lodSelector <name>` — which `LodSelectorTemplate` block
    # decides between this LodObject's alternatives.
    lod_selector: str | None = None

    @property
    def is_lod_selector(self) -> bool:
        return self.kind.lower() == "lodobject"

    @property
    def is_spawner(self) -> bool:
        return self.kind.lower() == "objectspawner"

    def spawn_vehicle_name(self) -> str | None:
        """The hull this spawner holds, or None when it holds nothing.

        Same rule as a level spawn (`level.spawn_vehicle`): the spawner's
        own `team` picks between the `setObjectTemplate` declarations,
        falling back to team 2 then team 1. An empty vehicle map — a block
        with no `setObjectTemplate` lines — is a spawner that is genuinely
        empty, not one that defaults to something; it returns None rather
        than guessing.
        """
        if not self.is_spawner:
            return None
        if self.spawner_team is not None and self.spawner_team in self.spawner_vehicles:
            return self.spawner_vehicles[self.spawner_team]
        return self.spawner_vehicles.get(2) or self.spawner_vehicles.get(1)

    def spawner_record(self, spawner_name: str | None = None) -> dict | None:
        """This spawner's held-child record for a glb `extras.heldSpawner`.

        Emitted by `assemble.build_node` on the node built for the held
        vehicle. Every key is omitted when the data does not declare it, so
        an absent word stays absent rather than becoming a default.
        """
        if not self.is_spawner:
            return None
        return {key: value for key, value in {
            "spawner": spawner_name or self.name,
            "vehicle": self.spawn_vehicle_name(),
            "team": self.spawner_team,
            "holdObject": self.spawner_hold_object,
            "timeToLive": self.time_to_live,
            "distance": self.spawner_distance,
            "spawnOffset": (list(self.spawner_spawn_offset)
                            if self.spawner_spawn_offset else None),
            "maxNrOfObjectSpawned": self.spawner_max_nr,
            "damageWhenLost": self.spawner_damage_when_lost,
            "minSpawnDelay": self.spawner_min_spawn_delay,
            "maxSpawnDelay": self.spawner_max_spawn_delay,
            # Written only when set, so a spawner without it reads as before.
            "spawnDelayAtStart": True if self.spawner_delay_at_start else None,
            "radius": self.spawner_radius,
        }.items() if value is not None}

    def control_scope(self, inherited: str) -> str:
        if self.kind.lower() == "playercontrolobject":
            return self.name
        return inherited

    def rig(self) -> dict | None:
        """The declared, input-driven motion of this part, if it has any.

        Ranges are Yaw/Pitch/Roll triples in the same order as `setRotation`. Three
        things make this less obvious than it looks:

        * **The wrap rule is `minRotation == 0 && maxRotation == 0` (GUN-2)**, not a
          zero-width range. `calculateAndClipAngle`'s wrap gate (lnxded
          `0x081d7645` + `0x081d765b`) tests both components against literal zero;
          anything else clamps, `> max -> max` else `< min -> min`. Absent limits
          are still free, because the template default read at `0x081d90c0` is
          `(0,0,0)` -- so a tank turret that declares no `setMinRotation` wraps for
          the same reason a bundle that declares `0/0/0` does, not for a different
          one. What this is NOT is `lo == hi`: that read `min == max == 45` as
          free-spinning, and **151 input-bound axes across 13 installs** author a
          non-zero zero-width range -- vanilla's `Elco_ThrottleL` (pitch 60/60),
          FH/DC's `H6ControlStick` (8/8), FHSW's `Remote*EngineSounder` roll
          (5000/5000). The engine pins those at their value; the old rule spun them.
        * A component the `.con` leaves out is zero, not unlimited: a bundle that
          declares only `setMinRotation -70/0/0` has `maxRotation 0`, so its yaw
          clamps to [-70, 0]. That follows the same template default, and it is why
          this asks "are both zero" rather than "is either absent".
        * `setInputTo*` accepts the numeric id as readily as the symbolic name, and
          vanilla uses both — PanzerIV's MG mount says `setInputToPitch 5` where the
          Sherman's says `c_PIMouseLookY`.
        * `c_PINone` is a binding to nothing and must not produce an axis.
        * A LandingGear axis has no input at all; its retraction is synthesized
          under `GEAR_INPUT` (see `_landing_gear_axes`). Input-bound axes win
          over the synthesis on the same axis — DC Final's `AC-130_Gear_Front`
          steers its yaw from `c_PIYaw` like a nose wheel.
        """
        gear = self._landing_gear_axes() if self.kind.lower() == "landinggear" else {}
        if not self.inputs and not gear:
            return None
        # An omitted `setMaxSpeed` / `setAcceleration` is the template's own
        # 1.0 / 0.1 per component (`RotationalBundleTemplate` ctor, lnxded
        # 0x081d922b / 0x081d923c, GUN-2) for every kind built on that ctor:
        # `RotationalBundle` itself and the five whose ctors call it first and
        # store nothing over `+0x174..+0x188` -- `Camera` (0x081accc0),
        # `Engine`, `Wing`, `LandingGear` and `FloatingBundle` (the only
        # callers of `RotationalBundleTemplate::RotationalBundleTemplate()` in
        # lnxded). Until 2026-11-12 an omitted `setMaxSpeed` came out as 0,
        # which the viewer cannot tell from an authored 0, the one value
        # `handleUpdate` refuses to step (GUN-20). For these kinds the
        # acceleration is always emitted, a declared 0 included.
        servo_default = self.kind.lower() in SERVO_TEMPLATE_KINDS
        omitted_speed = (1.0, 1.0, 1.0) if servo_default else (0.0, 0.0, 0.0)
        omitted_accel = (0.1, 0.1, 0.1) if servo_default else (0.0, 0.0, 0.0)
        axes = {}
        for index, axis in enumerate(("yaw", "pitch", "roll")):
            raw = self.inputs.get(axis)
            if raw is None:
                continue
            name = PLAYER_INPUTS.get(raw, raw)
            if name.lower() in ("c_pinone", "none"):
                continue
            lo = self.min_rotation[index] if self.min_rotation else None
            hi = self.max_rotation[index] if self.max_rotation else None
            # GUN-2's wrap gate, with the template's own `(0,0,0)` default
            # standing in for an undeclared component -- see the docstring.
            free = (lo or 0.0) == 0.0 and (hi or 0.0) == 0.0
            span = None if free else abs((hi or 0.0) - (lo or 0.0))
            # Which way a positive input deflects this axis. See `acceleration`:
            # a mirrored pair declares one identical range and two opposite
            # accelerations, so without this both halves of an aileron pair
            # deflect the same way and the aircraft visibly cannot roll.
            accel = (self.acceleration or omitted_accel)[index]
            # `setContinousRotationSpeed <axis>`, deg/s, signed. GUN-2: the
            # servo adds this term UNCONDITIONALLY every tick in the
            # non-`automaticReset` path, alongside whatever the input asked
            # for -- `angle += speed*dt + continousRotationSpeed*dt` -- so an
            # axis that declares both turns while it is being aimed. Emitted
            # only for an input-bound axis: a bundle with no binding at all
            # (every vanilla windmill, watermill and radar dish) has no rig,
            # and `assemble.py` already bakes it an `ambient` glTF clip that
            # `map.html` plays. Carrying it in both places would turn those
            # twice. 127 input-bound axes across the installed mods declare a
            # non-zero one; none of them is in vanilla, and none is bound to
            # `c_PIMouseLookX/Y`, so nothing in the viewer's aim rig reads a
            # non-zero value today.
            cont = (self.continuous_rotation or (0.0, 0.0, 0.0))[index]
            axes[axis] = {
                "input": name,
                # Resolved, not raw: a component the `.con` omits is the
                # template's own 0 (GUN-2, defaults at `0x081d90c0`), and a
                # bound axis has to carry a number for the clip to compare
                # against. `None` stays reserved for "free, so no bound".
                "min": None if free else (lo if lo is not None else 0.0),
                "max": None if free else (hi if hi is not None else 0.0),
                "free": free,
                "driver": "rate" if span is not None and span > ACCUMULATOR_SPAN else "position",
                "maxSpeed": (self.max_speed or omitted_speed)[index],
                "direction": -1.0 if accel < 0 else 1.0,
                # The MAGNITUDE as well as the sign, which this emitted alone
                # until now. deg/s^2, the servo's acceleration toward its
                # commanded deflection (flight-model.md §2a, confirmed;
                # vanilla magnitudes 30-150), and the same number GUN-3 has
                # the turret's own velocity register accumulating. A rig that
                # only knows `maxSpeed` has to guess how long a gun takes to
                # reach it, and `viewer/seats.js` was guessing one shared
                # second for every gun in the game. Zero (or an absent
                # `setAcceleration`) stays absent rather than being emitted as
                # a 0 that reads as "never gets moving".
                **({"acceleration": abs(accel)} if accel or servo_default else {}),
                **({"continuousRotation": cont} if cont else {}),
            }
        for axis, spec in gear.items():
            axes.setdefault(axis, spec)
        if not axes:
            return None
        return {"axes": axes, "automaticReset": self.automatic_reset}

    def _landing_gear_axes(self) -> dict:
        """Retraction of a LandingGear, as `GEAR_INPUT`-driven position axes.

        `LandingGear::handleUpdate` (lnxded `0x08241470`) writes +1 into all
        three of its inputs with the gear up and -1 with it down, and the
        RotationalBundle servo (`calculateAndClipAngle` `0x081d7490`, GUN-2;
        of 622 LandingGear templates in seven installs only DC Final's
        `AC-130_Gear_Front`, which steers, is `automaticReset`) ramps the
        axis's speed toward
        `sign(setAcceleration) * input * setMaxSpeed`, `maxSpeed` signed (no
        `fabs`, `0x081d7866`), and clips the angle into its bounds. So the
        RETRACTED angle is the bound in the direction
        `sign(setAcceleration) * sign(setMaxSpeed)` and the DEPLOYED one is
        the other (the undeclared 0 the mesh was authored in, for most legs).
        The `RotationalBundleTemplate` defaults (`0x081d90c0`: maxSpeed 1.0,
        acceleration 0.1) stand in for an undeclared word; an axis whose
        maxSpeed or acceleration is 0 never moves.

        For a leg that is the bound farther from zero, the reading this used
        to make (the Spitfire's left `setMinRotation -20/0/-79` and right
        `setMaxRotation 20/0/79` both fold up into the wings; the Corsair's
        right leg pairs acceleration 75 with maxSpeed -30). Not for a door:
        Desert Combat's AV-8 wing doors (`setMaxRotation 0/0/90` with
        `setMaxSpeed 0/0/-90`, acceleration 90), F-14, F-15C, F-16 and MiG-29
        hatches and doors, the Mi-24's and the AC-130's stand at the far
        bound with the gear DOWN and close as it comes up: 56 of DC's 118
        moving gear axes, and vanilla's `Yak9HatchFR`, which the old reading
        had the wrong way round. `min`/`max` here are the deployed/retracted
        angles, not an ordered range.
        """
        axes = {}
        mn = self.min_rotation or (0.0, 0.0, 0.0)
        mx = self.max_rotation or (0.0, 0.0, 0.0)
        speeds = self.max_speed or (1.0, 1.0, 1.0)
        accelerations = self.acceleration or (0.1, 0.1, 0.1)
        for index, axis in enumerate(("yaw", "pitch", "roll")):
            lo, hi = mn[index], mx[index]
            if lo == hi:
                continue
            speed, accel = speeds[index], accelerations[index]
            if not speed or not accel:
                continue
            up = (accel > 0) == (speed > 0)
            deployed, retracted = (lo, hi) if up else (hi, lo)
            axes[axis] = {
                "input": GEAR_INPUT,
                "min": deployed,
                "max": retracted,
                "free": False,
                "driver": "position",
                "maxSpeed": speed,
            }
        return axes

    def physics(self) -> dict | None:
        """The motion parameters this template declares, or None.

        Flat, because the physics class is the template kind and a kind
        declares one vocabulary: an Engine never carries `setWingLift` and a
        Wing never carries `setTorque`. The kind is already on the node as
        `templateKind`, so it is not repeated here.

        Every key is omitted when the data does not declare it — an empty
        result is None rather than a dict of nulls, so "this part has no
        physics" and "this part has physics that happen to be zero" stay
        distinguishable. `setStrength 0` on a Sherman's dummy road wheels is
        the second kind and matters: it is how a cosmetic wheel is told apart
        from one of the four that carry the tank.

        Units are the `.con` file's own and nothing is rescaled — see the
        field block above for the gravity normalisation that is deliberately
        *not* applied here.

        The same goes for handedness. Vectors (`positionOffset`,
        `soldierExitLocation`, `pivotPosition`) stay in Refractor's
        left-handed frame — x right, y up, **z forward** — while the glTF node
        tree they ride on has had its Z negated by the exporter. That is the
        convention `rig` already uses for its yaw/pitch angles, and the
        viewer's existing `SIGN = {yaw: -1, pitch: -1, roll: 1}` is the same
        fix applied at the same boundary. A consumer that mixes an
        `extras.physics` vector with a node translation without negating Z
        will mount the Fletcher's rudder on its bow.
        """
        def prune(values: dict) -> dict:
            return {k: v for k, v in values.items() if v is not None}

        kind = self.kind.lower()
        if kind == "engine":
            return prune({
                "engineType": self.engine_type,
                "torque": self.torque,
                "differential": self.differential,
                "numberOfGears": self.number_of_gears,
                "gearUp": self.gear_up,
                "gearDown": self.gear_down,
                "gearChangeTime": self.gear_change_time,
                "noPropellerEffectAtSpeed": self.no_propeller_effect_at_speed,
                # Engine heat (PHY-45): the rocket motors' burn.
                "heatIncrement": (self.heat_increment
                                  if self.heat_increment and self.heat_increment > 0
                                  else None),
                "coolingFactor": self.cooling_factor or None,
                "heatBarType": self.heat_bar_type,
                "inverseHeatBar": True if self.inverse_heat_bar else None,
                # An Engine's own RotationalBundle limits and rates, carried
                # here as well as in `rig` because the drivetrain reads them
                # as NUMBERS, not as a pose. `Engine::handleUpdate`
                # (0x0823e120) builds the engine's throttle term `T1` as
                # `clippedRollAngle / maxRotation.z` and its steering term as
                # `clippedYawAngle / maxRotation.x`, so a mod that changes
                # either changes throttle response and steering gain. `rig`
                # cannot answer for that: it drops `min`/`max` to null on a
                # free axis, emits `acceleration` only when non-zero, and is
                # shaped for posing a mesh. Triples are Yaw/Pitch/Roll in the
                # `.con`'s own order (NOT positions -- nothing is negated).
                # Ledger TANK-12.
                "maxRotation": list(self.max_rotation) if self.max_rotation else None,
                "maxSpeed": list(self.max_speed) if self.max_speed else None,
                # The rate the `setAutomaticReset` law ramps the angle at,
                # deg/s (GUN-2). Every car/tank Engine in the 18 installs but
                # one (`Pirates/swivelCannonEngine`) sets `setAutomaticReset`,
                # and **475 of 1,421 of them author an acceleration that is
                # not their maxSpeed** -- DC Final's Humvee is `3000` against
                # a maxSpeed of `100` -- so the two are not interchangeable
                # even though all three vanilla drivetrains happen to author
                # them equal.
                "acceleration": list(self.acceleration) if self.acceleration else None,
                "pivotPosition": self._pivot(),
                # An Engine that binds no input at all has no `rig`, so the
                # span's FLOOR and the servo law ride here: `Engine::handleUpdate`
                # still runs `calculateAndClipAngle` on its roll axis (for
                # `maxSpeed.z != 0`), and with `minRotation == maxRotation`
                # that clip pins the angle, so `T1` is a constant and the
                # engine turns whenever it runs (Flettner_LeftRotor and
                # _RightRotor, `0/0/150` and `0/0/-150`: `T1` = 1, revs 1.2).
                # Without the floor a reader cannot tell a pinned span from
                # an open one. Ledger PHY-30.
                **({"minRotation": list(self.min_rotation) if self.min_rotation else None,
                    "automaticReset": True if self.automatic_reset else None}
                   if not self.inputs else {}),
            }) or None
        if kind == "spring":
            return prune({
                "grip": self.grip,
                # Omitted rather than guessed when the name is not one of the
                # eight the engine knows: a wrong bitmask reads as a real
                # traction class downstream, an absent one reads as unknown.
                "gripFlags": (PHYSICS_GRIP_FLAGS.get(self.grip.lower())
                              if self.grip else None),
                "strength": self.strength,
                "damping": self.damping,
            }) or None
        if kind == "wing":
            return prune({
                "wingLift": self.wing_lift,
                "flapLift": self.flap_lift,
                "pitchOffset": self.pitch_offset,
                "positionOffset": (list(self.position_offset)
                                   if self.position_offset else None),
                "regulateToLift": self.regulate_to_lift,
                "wingToRegulatorRatio": self.wing_to_regulator_ratio,
                "rememberExcessInput": self.remember_excess_input,
                "pivotPosition": self._pivot(),
                # A lift regulator binds no input, so `rig` carries nothing for
                # it, but its RotationalBundle servo is the regulator:
                # `PhysicsWing::updatePhysics` writes its command into the
                # Wing's own input slot and `Wing::handleUpdate` runs
                # `calculateAndClipAngle` on it (GUN-2) within these limits at
                # these rates (vanilla's: -2..2 at 30 deg/s, 120 deg/s^2; FH's
                # and FHSW's vary). Yaw/Pitch/Roll triples as the `.con` writes
                # them, emitted only where declared.
                **({"minRotation": list(self.min_rotation) if self.min_rotation else None,
                    "maxRotation": list(self.max_rotation) if self.max_rotation else None,
                    "maxSpeed": list(self.max_speed) if self.max_speed else None,
                    "acceleration": list(self.acceleration) if self.acceleration else None,
                    "automaticReset": True if self.automatic_reset else None}
                   if self.regulate_to_lift else {}),
            }) or None
        if kind == "floatingbundle":
            return prune({
                "hullHeight": self.hull_height,
                "floatMaxLift": self.float_max_lift,
                "floatMinLift": self.float_min_lift,
                "sinkingSpeedMod": self.sinking_speed_mod,
                "dragModifier": self.drag_modifier,
            }) or None
        if kind == "landinggear":
            return prune({
                "gearUpHeight": self.gear_up_height,
                "gearDownHeight": self.gear_down_height,
                "gearUpEngineInput": self.gear_up_engine_input,
                "gearDownEngineInput": self.gear_down_engine_input,
            }) or None

        body = prune({
            "mass": self.mass,
            "drag": self.drag,
            "inertiaModifier": (list(self.inertia_modifier)
                                if self.inertia_modifier else None),
            "speedMod": self.speed_mod,
            "angleMod": self.angle_mod,
            "vehicleCategory": self.vehicle_category,
            "vehicleType": self.vehicle_type,
            "exitTimer": self.exit_timer,
            "hasRestrictedExit": self.has_restricted_exit,
            "exitSpeedMod": self.exit_speed_mod,
            "cameraDelayTime": self.camera_delay_time,
            "cameraDelayDistance": self.camera_delay_distance,
            "destroyOnExit": True if self.destroy_on_exit else None,
            "vehicleCameraShake": self.vehicle_camera_shake,
            "disableSpawnPointsOnEnter": (True if self.disable_spawn_points_on_enter
                                          else None),
            # SUB-6. Said outright, false included, on a seat that authors
            # `submarineData`, so the page can tell "not the boat's HUD seat"
            # from a tree baked before the word was read.
            "subPos": (bool(self.sub_pos) if self.submarine_data
                       else True if self.sub_pos else None),
            "dontClearTeamOnExit": True if self.dont_clear_team_on_exit else None,
            "vehicleFov": (self.vehicle_fov
                           if self.vehicle_fov and self.vehicle_fov > 0 else None),
            "soldierExitLocation": (
                {"position": list(self.soldier_exit_location[0]),
                 "rotation": list(self.soldier_exit_location[1])}
                if self.soldier_exit_location else None),
            "damageFromWater": self.damage_from_water,
            "hpLostWhileDamageFromWater": self.hp_lost_while_damage_from_water,
            "hpLostWhileUpSideDown": self.hp_lost_while_upside_down,
            # Seven unnamed floats. See the field comment: the meanings are
            # not established, so they ship in declaration order under the
            # directive's own name and nothing more is claimed about them.
            "submarineData": (list(self.submarine_data)
                              if self.submarine_data else None),
            "submarineHudDepthModifier": self.submarine_hud_depth_modifier,
            "submarineHudDirModifier": self.submarine_hud_dir_modifier,
            "pivotPosition": self._pivot(),
        })
        return body or None

    def _pivot(self) -> list[float] | None:
        """`setPivotPosition`, dropped when it is the inert `0/0/0`."""
        if not self.pivot_position or not any(self.pivot_position):
            return None
        return list(self.pivot_position)

    def weapon_stats(self) -> dict | None:
        """How this weapon handles — magazine, optic, deviation, recoil.

        Grouped the way the `.con` groups it (vanilla brackets the deviation
        and recoil commands with `Rem *** Deviation Begin ***`), and every key
        is omitted when the data does not declare it, so an empty `zoom` block
        means "no optic" rather than "zoom of zero". A knife returns almost
        nothing and that is the honest answer for a knife.

        Nothing in the assembler branches on any of this: it is catalogue data
        that rides out in the report so the armoury can show a K98 and a
        K98Sniper side by side and name the difference.
        """
        def prune(values: dict) -> dict:
            return {k: v for k, v in values.items() if v is not None}

        magazine = prune({
            "size": self.mag_size,
            "magazines": self.num_of_mag,
            "type": self.mag_type,
            "reloadTime": self.reload_time,
            "autoReload": self.auto_reload,
            "reloadOnEmptyOnly": self.reload_on_empty_only,
            "ejectClipTime": self.eject_clip_time,
            "link": self.weapon_link,
            "timeToNotAllowChange": self.time_to_not_allow_change,
            "changeWeaponWhenNoAmmo": self.change_weapon_when_no_ammo,
            "cantSelectWhenNoAmmo": self.cant_select_when_no_ammo,
            # The depot row this item is rearmed from (SUP-2).
            "ammoType": self.ammo_type,
        })
        zoom = prune({
            "fov": self.zoom_fov,
            "soldierFov": self.soldier_zoom_fov,
            "scope": self.use_scope,
            "sniperSight": self.sniper_sight,
            "icon": self.scope_icon,
            "sightIcon": self.sight_icon,
            "unZoomBetweenFire": self.unzoom_between_fire_time,
            "toggle": self.alt_fire_once,
        })
        view = prune({
            "cameraPosition": (list(self.soldier_camera_position)
                               if self.soldier_camera_position else None),
            "zoomPosition": (list(self.soldier_zoom_position)
                             if self.soldier_zoom_position else None),
        })
        deviation = prune({
            "min": self.min_dev,
            "minDeviation": self.min_deviation,
            "maxDeviation": self.max_deviation,
            "fire": list(self.fire_dev) if self.fire_dev else None,
            "mod": list(self.dev_mod) if self.dev_mod else None,
            "turn": list(self.turn_dev) if self.turn_dev else None,
            "speed": list(self.speed_dev) if self.speed_dev else None,
            "misc": list(self.misc_dev) if self.misc_dev else None,
        })
        recoil = prune({
            "up": list(self.recoil_force_up) if self.recoil_force_up else None,
            "leftRight": (list(self.recoil_force_left_right)
                          if self.recoil_force_left_right else None),
            "hasForce": self.has_recoil_force,
            "goBack": self.go_back_on_recoil,
        })
        # The bottom-right ammo bar/icon a soldier holding this weapon draws.
        # `hudAmmo` below (`setHudAmmoType`) already had a top-level home
        # before this HUD round; the bar texture, its size/position and the
        # icon beside it are new and grouped the way `zoom`/`magazine` are.
        hud = prune({
            "ammoBar": self.hud_ammo_bar,
            "ammoBarFill": self.hud_ammo_bar_fill,
            "ammoBarSize": self.hud_ammo_bar_size,
            "posX": self.hud_ammo_bar_pos_x,
            "posY": self.hud_ammo_bar_pos_y,
            "textPosX": self.hud_ammo_bar_text_pos_x,
            "textPosY": self.hud_ammo_bar_text_pos_y,
            "icon": self.hud_ammo_icon,
        })
        # The throw, for the four hand weapons that let go of what they hold.
        # See the field comments for what each one actually gates.
        throw = prune({
            "fireDelay": self.fire_delay,
            "hideDuringFireTime": self.hide_during_fire_time,
            "rotationalSpeed": (list(self.rotational_speed)
                                if self.rotational_speed else None),
        })
        stats = prune({
            "roundOfFire": self.round_of_fire,
            "fireOnce": self.fire_once,
            "addRootSpeed": self.add_root_speed,
            "velocity": self.velocity,
            "projectile": self.projectile_template,
            "fireInCameraDof": self.fire_in_camera_dof,
            "throw": throw or None,
            "crossHair": self.cross_hair_type,
            "hudAmmo": self.hud_ammo_type,
            "soundScript": self.sound_script,
            "magazine": magazine or None,
            "zoom": zoom or None,
            "view": view or None,
            "deviation": deviation or None,
            "recoil": recoil or None,
            "hud": hud or None,
        })
        return stats or None


@dataclass
class AiWeaponTemplate:
    """AI weapon template from `<object>/Ai/Weapons.con`.

    These are the `weaponTemplate.create` blocks the AI uses when firing.
    The research document (§6.2, §6.3) established that vanilla leaves most
    at the constructor defaults (deviation 5.0, deviationCorrectionTime 10.0)
    and only tightens the scoped rifles.
    """
    name: str
    burst: int = 0
    deviation: float = 5.0
    deviation_correction_time: float = 10.0
    indirect: int = 0
    # `weaponTemplate.isThrown` (`WeaponTemplate::getIsThrown`): the weapon
    # `soldier_choseThrownWeapon` 0x085cf300 picks for a bot's throw. Vanilla
    # sets it on the two hand grenades only.
    is_thrown: bool = False
    min_range: float = 0.0
    max_range: float = 0.0
    weapon_activate: str | None = None
    weapon_fire: str | None = None
    strength: dict[str, float] = field(default_factory=dict)
    sound_sphere_radius: float | None = None
    healing: bool = False
    source: str = ""


@dataclass
class AiControlInfo:
    """AI control mapping from `<object>/Ai/Objects.con`.

    Maps AI intent names to PlayerInputMap channel names, with sensitivity
    and scale factors. The research document (§2.4) shows this is the bridge
    between "the bot wants to turn left" and "write −0.4 into channel 0".
    """
    drive_turn_control: str | None = None
    drive_throttle_control: str | None = None
    aim_horizontal_control: str | None = None
    aim_vertical_control: str | None = None
    look_horizontal_control: str | None = None
    look_vertical_control: str | None = None
    throttle_sensitivity: float | None = None
    yaw_sensitivity: float | None = None
    pitch_sensitivity: float | None = None
    roll_sensitivity: float | None = None
    look_vertical_sensitivity: float | None = None
    look_horizontal_sensitivity: float | None = None
    throttle_scale: float | None = None
    pitch_scale: float | None = None
    roll_scale: float | None = None
    yaw_scale: float | None = None
    camera_relative_min_rotation: tuple[float, float, float] | None = None
    camera_relative_max_rotation: tuple[float, float, float] | None = None


@dataclass
class GeometryTemplate:
    name: str
    kind: str            # StandardMesh / AnimatedMesh / TreeMesh / ...
    file: str | None = None
    skin: str | None = None
    source: str = ""
    # `GeometryTemplate.setLodDistance <lod> <metres>` in declaration order.
    # This is the per-geometry distance table for the `.sm` file's own 6-level
    # internal LOD chain (0.0 for LOD 0, rising to a final cull band), NOT the
    # vehicle-part LodSelector thresholds (`LodSelector.addLodDistance`), which
    # are a separate mechanism recorded on `LodSelector.distances`.
    lod_distances: list[float | None] = field(default_factory=list)
    # `GeometryTemplate.scale x/y/z` in the mesh's own axes, None when never
    # written. The engine scales the drawn mesh and the face side of its
    # collision by it, not its bounding box (CON-16, SM-13).
    scale: tuple[float, float, float] | None = None
    # `GeometryTemplate.cullFactor`, the mesh template's `+0x11c` (0.03 from
    # the constructor, client 0x005b5c5c), None when never written. It divides
    # a small mesh's size factor in `StandardMesh_selectLod` (0x005adfd0), so a
    # larger one culls the mesh nearer (`features/mesh-lod-chains`).
    cull_factor: float | None = None

    @property
    def mesh_file(self) -> str:
        return self.file or self.name


#: The engine's own soldier movement tables, which the `Soldier.*` console
#: commands overwrite (ledger PHY-6, PHY-40..PHY-43): `BFSoldierTemplate::
#: directionalSpeed` at 0x009581b4 (forward, not-forward by pose: stand,
#: crouch, prone), `strafeSpeed` at 0x009581cc, `walkSpeedFactor` at
#: 0x009581d8, and the lower-body bob's `cameraShakeFactor` global (CS-1,
#: `DAT_0099000c`, 0 until something writes it).
SOLDIER_GLOBAL_DEFAULTS = {
    "forwardSpeed": [[6.0, 4.0], [2.0, 2.0], [1.0, 1.0]],
    "strafeSpeed": [4.0, 2.0, 1.0],
    "walkSpeedFactor": 1.0 / 3.0,
    "cameraShakeFactor": 0.0,
}


def read_soldier_global(out: dict, cmd: str, args: str) -> None:
    """One `Soldier.<cmd> <args>` line into `out`: the words BF1942.exe's
    console executes as writes to its process-wide movement tables (ledger
    PHY-40..PHY-43; the tables in `SOLDIER_GLOBAL_DEFAULTS`):

        Soldier.setForwardSpeed <pose> <forward> <back>   (0x004f0f70)
        Soldier.setStrafeSpeed <pose> <speed>             (0x004f1187)
        Soldier.setWalkSpeedFactor <factor>               (0x004f1302)
        Soldier.cameraShakeFactor <factor>

    Only what the file writes lands in `out`; `resolved_soldier_globals`
    fills the rest from the defaults. `setMoveAccelerationDeacceleration`
    is not a command BF1942.exe registers and is left out (it does nothing,
    PHY-43). A pose outside 0..2 or a word that does not parse is skipped.
    """
    parts = args.split()

    def number(i: int) -> float | None:
        try:
            return float(parts[i])
        except (IndexError, ValueError):
            return None

    def pose() -> int | None:
        try:
            p = int(parts[0])
        except (IndexError, ValueError):
            return None
        return p if 0 <= p <= 2 else None

    if cmd == "setforwardspeed":
        p, fwd, back = pose(), number(1), number(2)
        if p is None or fwd is None or back is None:
            return
        out.setdefault("forwardSpeed", [None, None, None])[p] = [fwd, back]
    elif cmd == "setstrafespeed":
        p, speed = pose(), number(1)
        if p is None or speed is None:
            return
        out.setdefault("strafeSpeed", [None, None, None])[p] = speed
    elif cmd == "setwalkspeedfactor":
        if (v := number(0)) is not None:
            out["walkSpeedFactor"] = v
    elif cmd == "camerashakefactor":
        # The setter clamps to -1..1 (BF1942.exe 0x004f148e..0x004f14bd).
        if (v := number(0)) is not None:
            out["cameraShakeFactor"] = max(-1.0, min(1.0, v))


def resolved_soldier_globals(written: dict) -> dict | None:
    """`written` (`ObjectLibrary.soldier_globals`) laid over the engine's
    defaults, or None when the tree writes none of them (vanilla, whose page
    keeps its own tables)."""
    if not written:
        return None
    out = {
        "forwardSpeed": [list(pair) for pair in SOLDIER_GLOBAL_DEFAULTS["forwardSpeed"]],
        "strafeSpeed": list(SOLDIER_GLOBAL_DEFAULTS["strafeSpeed"]),
        "walkSpeedFactor": SOLDIER_GLOBAL_DEFAULTS["walkSpeedFactor"],
        "cameraShakeFactor": SOLDIER_GLOBAL_DEFAULTS["cameraShakeFactor"],
    }
    for key, value in written.items():
        if isinstance(value, list):
            for i, v in enumerate(value):
                if v is not None:
                    out[key][i] = list(v) if isinstance(v, list) else v
        else:
            out[key] = value
    return out


class ObjectLibrary:
    """Every template in an archive set, addressed case-insensitively."""

    def __init__(self) -> None:
        self.objects: dict[str, ObjectTemplate] = {}
        self.geometries: dict[str, GeometryTemplate] = {}
        self.selectors: dict[str, LodSelector] = {}
        # geometry template name -> the object folder it was declared in, so the
        # per-object `Art/*.rs` override can be found later.
        self.geometry_dir: dict[str, str] = {}
        # AI data: keyed by object name (the folder's last component, e.g. "Sherman").
        self.ai_weapons: dict[str, AiWeaponTemplate] = {}
        # Object folder name -> `aiTemplatePlugIn.coverValue`: how much hiding
        # behind the object helps (`AITemplateCover`, research README §4.4).
        # The TakeCover behaviour scores cover as `coverValue / distance`.
        self.ai_cover: dict[str, float] = {}
        # Object folder names whose AI template creates a `Physical` plug-in
        # (`aiTemplatePlugIn.create Physical <name>`): the AI object keeps the
        # first geometry's box and the static joins the neutral information
        # grid that `BBAvoid::calculateUrgency` 0x0855c650 predicts against.
        self.ai_physical: set[str] = set()
        self.ai_control: dict[str, AiControlInfo] = {}
        # The `Soldier.*` console globals (`read_soldier_global`): one
        # engine-wide table each, not a template's, so the last line read wins.
        self.soldier_globals: dict = {}

    def add_con(self, path: str, text: str) -> None:
        text = strip_comments(text)
        if "v_is_coop" in text.lower():
            text = resolve_coop_conditionals(text)
        folder = path.rsplit("/", 1)[0] if "/" in path else ""
        obj: ObjectTemplate | None = None
        geom: GeometryTemplate | None = None
        child: ChildRef | None = None
        selector: LodSelector | None = None
        ai_wep: AiWeaponTemplate | None = None
        ai_ctrl_obj: str | None = None  # current object name for Ai/Objects.con context

        for line in text.splitlines():
            match = _COMMAND.match(line.strip())
            if not match:
                continue
            ns, cmd, args = match.group(1).lower(), match.group(2).lower(), match.group(3) or ""
            cmd = console_word(ns, cmd)

            if ns == "objecttemplate":
                if cmd in ("active", "activesafe"):
                    # `ObjectTemplate.active <name>` reopens a template
                    # wherever it was declared, and the lines after it
                    # configure that one (`extract_map.TemplateIndex` reads it
                    # the same way). A name nothing has declared yet opens
                    # nothing. FHSW's ObjectiveMode levels hang the depot that
                    # holds the round open on each ship this way
                    # (`Active Yamato1944`, `addTemplate Axis_AntiKiller`).
                    parts = args.split()
                    obj = self.objects.get(parts[-1].lower()) if parts else None
                    geom, child = None, None
                    continue
                if (cmd != "create" and obj is not None
                        and obj.kind.lower() in _EFFECT_KINDS
                        and (child is None
                             or (obj.kind.lower() == "effectbundle"
                                 and cmd in _EFFECT_BUNDLE_SCOPED))):
                    # Raw capture for the effect player. Template scope only
                    # unless the command is one of the EffectBundle words that
                    # the data writes after `addTemplate` (materials filter,
                    # underwater band, lod). A `timeToLive` after addTemplate
                    # still belongs to the child instance and is skipped here.
                    if cmd == "addworkonmaterial":
                        try:
                            obj.work_on_materials.append(int(args.split()[0]))
                        except (ValueError, IndexError):
                            pass
                    else:
                        obj.effect_props[cmd] = args.strip()
                if cmd == "create":
                    parts = args.split()
                    if len(parts) < 2:
                        continue
                    obj = ObjectTemplate(name=parts[1], kind=canonical_class_word(parts[0]),
                                         source=path)
                    self.objects.setdefault(parts[1].lower(), obj)
                    geom, child = None, None
                elif obj is None:
                    continue
                elif cmd == "geometry":
                    obj.geometry = args.split()[0] if args else None
                elif cmd == "setteamgeometry":
                    # `setTeamGeometry <team> <mesh>`. Written after the
                    # `addTemplate AnimatedFlag` it retargets, but it belongs to
                    # the ControlPoint being defined, not to the child instance —
                    # so it reads onto `obj` the way `lodSelector` does.
                    parts = args.split()
                    if len(parts) >= 2:
                        try:
                            obj.team_geometry[int(parts[0])] = parts[1]
                        except ValueError:
                            pass
                elif cmd == "settype":
                    obj.kit_type = args.split()[0] if args else None
                elif cmd == "setkitteam":
                    try:
                        obj.kit_team = int(args.split()[0])
                    except (ValueError, IndexError):
                        pass
                elif cmd == "itemindex":
                    try:
                        obj.item_index = int(args.split()[0])
                    except (ValueError, IndexError):
                        pass
                elif cmd == "ammotype":
                    # An int read (`istream >> int`): its leading digits.
                    if match := re.match(r"\s*([+-]?\d+)", args):
                        obj.ammo_type = int(match.group(1))
                elif cmd in ("noffsound", "setnoffsound"):
                    if (value := engine_bool(args)) is not None:
                        obj.no_ff_sound = value
                elif cmd == "projectiletype":
                    # An int read (`istream >> int`): its leading digits.
                    if match := re.match(r"\s*([+-]?\d+)", args):
                        obj.projectile_type = int(match.group(1))
                elif cmd == "addtoprojectilelist":
                    if (value := engine_bool(args)) is not None:
                        obj.add_to_projectile_list = value
                elif cmd == "settooltiptype":
                    if tokens := args.split():
                        obj.tool_tip_type = tokens[0]
                elif cmd == "usemmonendeffect":
                    if (value := engine_bool(args)) is not None:
                        obj.use_mm_on_end_effect = value
                elif cmd == "setbonename":
                    # Always the template's own attachment, never a child's, and
                    # written before any `addTemplate` in every kit file in the
                    # install. GCMOD quotes a bone with a space in it
                    # (`"Bip01 R UpperArm"`), so take the quoted run when there
                    # is one rather than the first whitespace token.
                    text = args.strip()
                    if text.startswith('"'):
                        end = text.find('"', 1)
                        obj.bone_name = text[1:end] if end > 0 else text[1:]
                    else:
                        obj.bone_name = text.split()[0] if text else None
                elif cmd == "lodselector":
                    # Names the rule, never a child instance, so it is read onto
                    # the template even though it is written after the
                    # `addTemplate` lines it arbitrates between.
                    obj.lod_selector = args.split()[0] if args else None
                elif cmd == "addtemplate":
                    if args:
                        child = ChildRef(template=args.split()[0])
                        obj.children.append(child)
                elif cmd in ("setposition", "setrotation"):
                    # Both place the child the last `addTemplate` added, and
                    # nothing else. The console word hands
                    # `BundleTemplate::setPosition` / `setRotation` (lnxded
                    # 0x081a8fe0 / 0x081a9050) the index `addTemplate` stored in
                    # `BundleTemplate::mActiveMemberId` (0x081cc03b), and both
                    # return without writing when that index is past the
                    # template's children. On a template with no child yet the
                    # word is a no-op, not the template's own offset: DC Final's
                    # helmet (`SetPosition 0/-.1/0`) sits where vanilla's does,
                    # and its grenade (`0/0/5`) on the hip, not five metres off.
                    if child is None:
                        continue
                    try:
                        value = vec3(args.split()[0]) if args else (0.0, 0.0, 0.0)
                    except ValueError:
                        continue
                    if cmd == "setposition":
                        child.position = value
                    else:
                        child.rotation = value
                # The rig always belongs to the template being defined, never to a
                # child instance — it is behaviour, not placement.
                elif cmd in ("setminrotation", "setmaxrotation", "setmaxspeed",
                             "setacceleration"):
                    # Read as the console reads a Vec3 (CON-16): a component
                    # the text leaves out repeats the last one read, so
                    # bf1918's `autocarmg_TopMGYawer` `setMaxSpeed 40/0` is
                    # 40/0/0, not a parse error that dropped the word (and
                    # with it the gun's traverse) until 2026-11-12.
                    value = stream_vec3(args.split()[0]) if args else (0.0, 0.0, 0.0)
                    if value is None:
                        continue
                    setattr(obj, {"setminrotation": "min_rotation",
                                  "setmaxrotation": "max_rotation",
                                  "setmaxspeed": "max_speed",
                                  "setacceleration": "acceleration"}[cmd], value)
                elif cmd in ("setinputtoyaw", "setinputtopitch", "setinputtoroll"):
                    if args:
                        obj.inputs[cmd.removeprefix("setinputto")] = args.split()[0]
                elif cmd == "setentryradius":
                    # How close a soldier has to stand to board. Vanilla runs
                    # 1.1 m (a motorcycle) to 9 m (a battleship's deck).
                    try:
                        obj.entry_radius = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd == "seatflags":
                    # Whether the occupant is drawn, and how much of him:
                    # c_SeatIsOutside, c_SeatShow{Half,Full}BodySoldier,
                    # c_SeatShowStandingSoldier. Accumulates — a template may
                    # declare several.
                    if flag := args.split()[0] if args.split() else None:
                        obj.seat_flags.append(flag)
                elif cmd == "seatanimationupperbody":
                    # SEAT-9: the animation state name that drives the seated
                    # soldier's upper body (e.g. Ub_PassengerInWilly). Single
                    # string, last write wins — a template declares it once.
                    obj.seat_animation_upper_body = args.split()[0] if args.split() else None
                elif cmd == "seatanimationlowerbody":
                    # SEAT-9: the lower-body analogue (e.g. Lb_PassengerInHanomag).
                    obj.seat_animation_lower_body = args.split()[0] if args.split() else None
                elif cmd == "setautomaticreset":
                    obj.automatic_reset = args.strip().startswith("1")
                elif cmd == "createskeleton":
                    obj.skeleton = args.split()[0] if args else None
                elif cmd == "useskeletonpartasmain":
                    obj.skeleton_main = args.split()[0] if args else None
                elif cmd == "addskeletonik":
                    # addSkeletonIK <bone> <pos_x/pos_y/pos_z> <rot_x/rot_y/rot_z>
                    # Pins a skeleton bone to a vehicle node's world pose.
                    #
                    # `AnimatedBundleTemplate::addSkeletonIK` (lnxded
                    # `0x08266cb0`) builds an 88-byte `SkeletonIkInfo`:
                    #   +0x00 short  bone-name id (BoneManager::getBoneNameIndex)
                    #   +0x04 int    target child index
                    #   +0x08 int    cached bone index, -1 unresolved
                    #   +0x0c Vec3   position
                    #   +0x18 Mat4   rotation, baked by `setRotation`
                    # and three details of it matter to a reader:
                    #
                    # * The bone name has `_` replaced by a space in place
                    #   (`0x8266e43: mov BYTE PTR [edx],0x20`), so
                    #   `Bip01_R_Hand` is the bone `Bip01 R Hand`.
                    # * **The offsets are not in the declaring node's frame.**
                    #   `+0x04` is `BundleTemplate::getNoTemplates() - 1`
                    #   (`0x8266d98`, vptr+0x8c), i.e. the index of the child
                    #   added most recently *before this line* — so the Willys'
                    #   two entries, written after `addTemplate WillySteering`
                    #   on `WillySteeringDummy`, are relative to `WillySteering`,
                    #   the wheel that actually turns. A template that declares
                    #   IK before any child gets -1, meaning the declaring node
                    #   itself (`Attach_R_Hand` in `Vehicles/Common`, and
                    #   `updateIk`'s `js` at `0x82659f2`).
                    # * A second declaration for the same bone **replaces** the
                    #   first rather than appending (`0x8266d70` scans the vector
                    #   by name id and overwrites at `0x8266e1a`).
                    parts = args.split() if args else []
                    if len(parts) >= 3:
                        bone = parts[0].replace("_", " ").strip()
                        def _xyz(s: str) -> tuple[float, ...]:
                            return tuple(float(v) for v in s.split("/"))
                        try:
                            pos = _xyz(parts[1])
                            rot = _xyz(parts[2])
                        except (ValueError, IndexError):
                            continue
                        for existing in obj.skeleton_ik_bones:
                            if existing["bone"] != bone:
                                continue
                            # A repeat for a bone already declared overwrites
                            # the position and the rotation **and nothing
                            # else**: the branch at `0x8266e1a` writes
                            # `slot+0x0c` (Vec3) and `slot+0x18` (Mat4) and
                            # never reaches the `getNoTemplates()` call at
                            # `0x8266d98`, so `slot+0x04` keeps the target
                            # child the *first* declaration measured from.
                            # FHSW's `Hotchkiss` is the case that shows it:
                            # the same two lines appear before any child and
                            # again after two, and the engine keeps the first
                            # reading for both.
                            existing["position"] = pos
                            existing["rotation"] = rot
                            break
                        else:
                            obj.skeleton_ik_bones.append(
                                {"bone": bone, "position": pos,
                                 "rotation": rot,
                                 "targetChild": len(obj.children) - 1})
                elif cmd in ("createinvisible", "invisible"):
                    # `createInvisible` hides a placed object; `invisible 1` on
                    # a Projectile is the engine's own "never draw the body"
                    # (every hand-weapon bullet declares it — only the tracer
                    # is ever visible).
                    obj.invisible = args.strip().startswith("1")
                elif cmd == "hasmobilephysics":
                    # `console_word` brings DC's and DC Final's
                    # `setHasMobilePhysics` (their projectiles and deployables)
                    # here too (CON-15).
                    obj.has_mobile_physics = args.strip().startswith("1")
                    obj.mobile_physics_declared = True
                elif cmd == "setattachtolistener":
                    try:
                        obj.attach_to_listener = int(args.split()[0]) != 0
                    except (ValueError, IndexError):
                        pass
                elif cmd == "sethascollisionphysics":
                    # TM-5: bit1 of template +0x70; palms are 1, Afri_bush1 is 0
                    # even when the `.tm` still embeds an SCM.
                    obj.has_collision_physics = args.strip().startswith("1")
                    obj.collision_physics_declared = True
                elif cmd == "addtocollisiongroup":
                    # Gap 16: which collision group the placed object joins.
                    # `c_CGLadders` is the only group anything reads today —
                    # it is what makes a ladder climbable rather than a wall
                    # you are stopped by — so the flag is set for good when
                    # any declaration names it and a declaration naming any
                    # other group is read and dropped. Template-scoped, like
                    # `setTeamGeometry`: written into the template's own block
                    # in all 18 vanilla declarations.
                    tokens = args.split()
                    if tokens and tokens[0].lower() == "c_cgladders":
                        obj.is_ladder = True
                    if tokens:
                        obj.collision_groups |= collision_group(tokens[0])
                elif cmd == "setcontinousrotationspeed":
                    try:
                        obj.continuous_rotation = vec3_lenient(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd == "setanimatedtexturespeed":
                    try:
                        u, v = args.split()[0].replace(",", "/").split("/")[:2]
                        obj.animated_texture_speed = (float(u), float(v))
                    except (ValueError, IndexError):
                        continue
                elif cmd == "hasarmor":
                    obj.has_armor = args.strip().startswith("1")
                elif cmd == "addarmoreffect":
                    # `<hp> <effectTemplate> <x/y/z>`. Vanilla ships runs of
                    # two spaces between the fields (`-1 WaterWaterExplosion
                    # 0/0/0`), so split on whitespace rather than a single gap,
                    # and accept a `,`-separated vector the way the animated
                    # texture branch above does.
                    parts = args.split()
                    if len(parts) < 2:
                        continue
                    try:
                        threshold = float(parts[0])
                    except ValueError:
                        continue
                    offset = (0.0, 0.0, 0.0)
                    if len(parts) >= 3:
                        try:
                            x, y, z = (
                                float(v) for v in
                                parts[2].replace(",", "/").split("/")[:3])
                            offset = (x, y, z)
                        except (ValueError, IndexError):
                            offset = (0.0, 0.0, 0.0)
                    obj.armor_effects.append((threshold, parts[1], offset))
                elif cmd == "material":
                    try:
                        obj.material = int(float(args.split()[0]))
                    except (ValueError, IndexError):
                        continue
                elif cmd == "setskeletoncollisionbone":
                    parts = args.split()
                    try:
                        entry = {"bone": parts[0], "distSq": float(parts[1]),
                                 "stretch": float(parts[2]),
                                 "material": int(float(parts[3]))}
                    except (ValueError, IndexError):
                        continue
                    # A re-declared bone keeps its first place with the new
                    # numbers: the engine rewrites the bone's three fields and
                    # pushes its index again, and the walk meets the first.
                    for i, e in enumerate(obj.collision_bones):
                        if e["bone"].lower() == entry["bone"].lower():
                            obj.collision_bones[i] = entry
                            break
                    else:
                        obj.collision_bones.append(entry)
                elif cmd == "timetoliveafterdeath":
                    try:
                        obj.time_to_live_after_death = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd == "timetostartfadeafterdeath":
                    try:
                        obj.time_to_start_fade_after_death = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd in ("fadeattimetoliveafterdeath", "resetwhenremoved",
                             "stayasdestroyed"):
                    if (value := truthy(args)) is not None:
                        setattr(obj, {
                            "fadeattimetoliveafterdeath": "fade_at_time_to_live_after_death",
                            "resetwhenremoved": "reset_when_removed",
                            "stayasdestroyed": "stay_as_destroyed",
                        }[cmd], value)
                elif cmd == "sinkintolandafterdeathspeed":
                    # The server's setter keeps no speed at all: it writes the
                    # three after-death defaults back (`SimpleObjectTemplate::
                    # setSinkInToLandAfterDeathSpeed` lnxded 0x081ddfb0: +0xc4
                    # 10, +0xcc 8, +0xc8 1), so a time to live written before
                    # it is lost (HP-19). DC Final's camels and tossed turrets
                    # write it after one.
                    obj.time_to_live_after_death = 10.0
                    obj.time_to_start_fade_after_death = 8.0
                    obj.fade_at_time_to_live_after_death = True
                elif cmd in (
                    "hitpoints",
                    "maxhitpoints",
                    "criticaldamage",
                    "hplostwhilecriticaldamage",
                ):
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    setattr(obj, {
                        "hitpoints": "hitpoints",
                        "maxhitpoints": "max_hitpoints",
                        "criticaldamage": "critical_damage",
                        "hplostwhilecriticaldamage": "hp_lost_while_critical_damage",
                    }[cmd], value)
                # -- SupplyDepot. `radius` is spelled exactly like a
                # Projectile's splash radius (both a bare
                # `ObjectTemplate.radius <n>`), so it has to be routed by
                # kind ahead of the generic bucket below, which would
                # otherwise claim it for every kind including this one.
                elif cmd == "radius" and obj.kind.lower() == "supplydepot":
                    try:
                        obj.supply_radius = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd == "radius" and obj.kind.lower() == "objectspawner":
                    try:
                        obj.spawner_radius = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd == "team":
                    # `team` is spelled the same on a SupplyDepot and an
                    # ObjectSpawner, and means the owner's side on both --
                    # routed by kind so one does not claim the other's.
                    # Spawner survey: SupplyDepot 16 uses, ObjectSpawner 10,
                    # plus Flag/FlagBase which this parser has never read.
                    try:
                        team_value = int(float(args.split()[0]))
                    except (ValueError, IndexError):
                        continue
                    if obj.kind.lower() == "objectspawner":
                        obj.spawner_team = team_value
                    else:
                        obj.supply_team = team_value
                # -- ObjectSpawner. Every word here is ObjectSpawner-only in
                # the survey (`setObjectTemplate` 24/24, `holdObject` 10/10,
                # `spawnOffset` 12/12, `MaxNrOfObjectSpawned` 6/6,
                # `damageWhenLost` 8/8, `Distance` 12/12), so no kind gate is
                # needed the way `team` and `radius` need one. `TimeToLive`
                # rides the generic `time_to_live` bucket every other kind
                # uses, below.
                elif cmd == "setobjecttemplate":
                    tokens = args.split()
                    if len(tokens) >= 2:
                        try:
                            team = int(float(tokens[0]))
                        except ValueError:
                            continue
                        if team in (1, 2):
                            obj.spawner_vehicles[team] = tokens[1]
                        if team >= 0:
                            obj.spawner_entries[team] = tokens[1]
                elif cmd == "nrofobjecttospawn" and obj.kind.lower() == "objectspawner":
                    try:
                        obj.spawner_nr_to_spawn = int(float(args.split()[0]))
                    except (ValueError, IndexError):
                        continue
                elif cmd == "teamonvehicle" and obj.kind.lower() == "objectspawner":
                    if (value := truthy(args)) is not None:
                        obj.spawner_team_on_vehicle = value
                elif cmd == "holdobject":
                    if (value := truthy(args)) is not None:
                        obj.spawner_hold_object = value
                elif cmd == "distance":
                    try:
                        obj.spawner_distance = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd == "spawnoffset":
                    try:
                        obj.spawner_spawn_offset = vec3_lenient(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd == "maxnrofobjectspawned":
                    try:
                        obj.spawner_max_nr = int(float(args.split()[0]))
                    except (ValueError, IndexError):
                        continue
                elif cmd == "damagewhenlost":
                    try:
                        obj.spawner_damage_when_lost = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                # The delay words, in file order as the engine takes them:
                # `SpawnDelay` (ConsoleClass419 0x082e51b0) writes both ends
                # of the window, a later `minSpawnDelay` / `maxSpawnDelay`
                # one. All three are ObjectSpawner-only.
                elif cmd in ("spawndelay", "minspawndelay", "maxspawndelay"):
                    try:
                        delay = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    if cmd != "maxspawndelay":
                        obj.spawner_min_spawn_delay = delay
                    if cmd != "minspawndelay":
                        obj.spawner_max_spawn_delay = delay
                elif cmd == "spawndelayatstart" and obj.kind.lower() == "objectspawner":
                    if (value := truthy(args)) is not None:
                        obj.spawner_delay_at_start = value
                elif cmd == "sethealth":
                    if (values := floats(args)) is not None and len(values) >= 3:
                        obj.supply_set_health = (values[0], values[1], values[2])
                elif cmd == "addammotype":
                    if (values := floats(args)) is not None and len(values) >= 4:
                        obj.supply_ammo_types.append(
                            (values[0], values[1], values[2], values[3]))
                elif cmd == "addvehicletype":
                    tokens = args.split()
                    if len(tokens) >= 4:
                        try:
                            rest = tuple(float(t) for t in tokens[1:4])
                        except ValueError:
                            continue
                        obj.supply_vehicle_types.append((tokens[0], *rest))
                elif cmd in ("workonsoldiers", "workonvehicles"):
                    if (value := truthy(args)) is not None:
                        setattr(obj, {
                            "workonsoldiers": "supply_work_on_soldiers",
                            "workonvehicles": "supply_work_on_vehicles",
                        }[cmd], value)
                # -- Vehicle HUD, on the PlayerControlObject root.
                elif cmd == "setnumberofweaponicons":
                    try:
                        obj.vehicle_weapon_icons = int(float(args.split()[0]))
                    except (ValueError, IndexError):
                        pass
                elif cmd in ("setvehicleicon", "setprimaryammoicon", "setprimaryammobar",
                             "setsecondaryammoicon", "setsecondaryammobar"):
                    if token := args.strip().strip('"'):
                        setattr(obj, {
                            "setvehicleicon": "vehicle_icon",
                            "setprimaryammoicon": "vehicle_primary_ammo_icon",
                            "setprimaryammobar": "vehicle_primary_ammo_bar",
                            "setsecondaryammoicon": "vehicle_secondary_ammo_icon",
                            "setsecondaryammobar": "vehicle_secondary_ammo_bar",
                        }[cmd], token.split()[0])
                elif cmd == "sethasturreticon":
                    # VHUD-9's half of the turret dial's trigger. See the
                    # field comment; a plain bool on the vehicle root PCO.
                    if (value := truthy(args)) is not None:
                        obj.has_turret_icon = value
                elif cmd in ("sonarpos", "scanforenemysonars", "enableradarmode"):
                    # SONAR-1 / SONAR-2. `scanForEnemySonars` is written
                    # `c_True` in every file that has it.
                    if (value := truthy(args)) is not None:
                        setattr(obj, {
                            "sonarpos": "sonar_pos",
                            "scanforenemysonars": "scan_for_enemy_sonars",
                            "enableradarmode": "enable_radar_mode",
                        }[cmd], value)
                elif cmd == "artpos":
                    # SPOT-6: a plain bool on the seat's PCO.
                    if (value := truthy(args)) is not None:
                        obj.art_pos = value
                elif cmd.startswith("dirbar"):
                    # SPOT-13: DirBarXScale, DirBarYScaleMin / Max / Below /
                    # Above, DirBarRotate. One number each.
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        pass
                    else:
                        if obj.dir_bar is None:
                            obj.dir_bar = {}
                        obj.dir_bar[cmd] = value
                elif cmd == "detectionradius":
                    try:
                        obj.detection_radius = float(args.split()[0])
                    except (ValueError, IndexError):
                        pass
                elif cmd == "setvehicleiconpos":
                    # VHUD-11. One `x/y` token in all but three declarations
                    # across 18 installs; the space-separated pair is read the
                    # same way and an empty argument is dropped rather than
                    # becoming 0/0, which would stack every dot on one spot.
                    tokens = args.replace("/", " ").replace(",", " ").split()
                    if len(tokens) >= 2:
                        try:
                            obj.vehicle_icon_pos = (float(tokens[0]), float(tokens[1]))
                        except ValueError:
                            pass
                # -- Kit HUD.
                elif cmd in ("sethealthbaricon", "sethealthbarfullicon"):
                    if token := args.strip().strip('"'):
                        setattr(obj,
                                "kit_health_bar_icon" if cmd == "sethealthbaricon"
                                else "kit_health_bar_full_icon", token)
                elif cmd == "setkiticon":
                    tokens = args.split(None, 1)
                    if len(tokens) == 2:
                        try:
                            index = int(float(tokens[0]))
                        except ValueError:
                            continue
                        if icon := tokens[1].strip().strip('"'):
                            obj.kit_icon = (index, icon)
                elif cmd in ("setkitname", "setkitactivename"):
                    # Same shape as `setkiticon`: an authored index and a
                    # quoted lexicon key. The key is a lexicon word, not a
                    # display string, so it is kept raw (see `kit_name`,
                    # `kit_active_name`).
                    tokens = args.split(None, 1)
                    if len(tokens) == 2:
                        try:
                            index = int(float(tokens[0]))
                        except ValueError:
                            continue
                        if key := tokens[1].strip().strip('"'):
                            if cmd == "setkitname":
                                obj.kit_name = (index, key)
                            else:
                                obj.kit_active_name = (index, key)
                elif cmd == "addweaponicon":
                    if token := args.strip().strip('"'):
                        obj.kit_weapon_icons.append(token)
                elif cmd == "aitemplate":
                    if token := args.split()[0] if args.split() else "":
                        obj.ai_template = token
                # -- Soldier constants, off `CommonSoldierData.inc`.
                elif cmd in ("healdistance", "healfactor", "selfhealfactor",
                             "repairdistance", "repairfactor"):
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    setattr(obj, {
                        "healdistance": "heal_distance",
                        "healfactor": "heal_factor",
                        "selfhealfactor": "self_heal_factor",
                        "repairdistance": "repair_distance",
                        "repairfactor": "repair_factor",
                    }[cmd], value)
                # -- The object's own death blast (`armor_explosion_*`).
                elif cmd in ("explosionradius", "explosiondamage",
                             "explosionmaterial", "explosionforce"):
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    if cmd == "explosionmaterial":
                        # `istream >> int` (ConsoleClass122): `3.5` is 3.
                        obj.armor_explosion_material = int(value)
                    else:
                        setattr(obj, {
                            "explosionradius": "armor_explosion_radius",
                            "explosiondamage": "armor_explosion_damage",
                            "explosionforce": "armor_explosion_force",
                        }[cmd], value)
                # -- The blast's push (ledger KNOCK-4, KNOCK-7).
                elif cmd in ("explosionforcemod", "explosionforcemax",
                             "forceonexplosion"):
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    if cmd == "forceonexplosion":
                        # Refused unless the active template is a projectile
                        # (`getActiveTemplate(0x9495)`, 0x082e1530).
                        if obj.kind.lower() == "projectile":
                            obj.force_on_explosion = value
                    elif cmd == "explosionforcemod":
                        obj.explosion_force_mod = value
                    else:
                        obj.explosion_force_max = value
                # -- Physics. See the `physics()` field block: which of these
                # a template may legally declare is decided by its kind, so
                # they are read unconditionally and sorted out there.
                elif cmd in (
                    "settorque", "setdifferential", "setgearup", "setgeardown",
                    "setgearchangetime", "setnopropellereffectatspeed",
                    "setstrength", "setdamping",
                    "setwinglift", "setflaplift", "setpitchoffset",
                    "setregulatetolift", "setwingtoregulatorratio",
                    "sethullheight", "setfloatmaxlift", "setfloatminlift",
                    "setsinkingspeedmod", "setdragmodifier",
                    "setgearupheight", "setgeardownheight",
                    "setgearupengineinput", "setgeardownengineinput",
                    "mass", "drag", "speedmod", "anglemod",
                    "exittimer", "exitspeedmod",
                    "cameradelaytime", "cameradelaydistance", "vehiclefov",
                    "hplostwhiledamagefromwater", "hplostwhileupsidedown",
                    "waterdamagedelay", "hplostwhiledamagefromdeepwater",
                    "deepwaterdamagedelay", "deepwaterlevel",
                    "setsubmarinehuddepthmodifier", "setsubmarinehuddirmodifier",
                ):
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    setattr(obj, {
                        "settorque": "torque",
                        "setdifferential": "differential",
                        "setgearup": "gear_up",
                        "setgeardown": "gear_down",
                        "setgearchangetime": "gear_change_time",
                        "setnopropellereffectatspeed": "no_propeller_effect_at_speed",
                        "setstrength": "strength",
                        "setdamping": "damping",
                        "setwinglift": "wing_lift",
                        "setflaplift": "flap_lift",
                        "setpitchoffset": "pitch_offset",
                        "setregulatetolift": "regulate_to_lift",
                        "setwingtoregulatorratio": "wing_to_regulator_ratio",
                        "sethullheight": "hull_height",
                        "setfloatmaxlift": "float_max_lift",
                        "setfloatminlift": "float_min_lift",
                        "setsinkingspeedmod": "sinking_speed_mod",
                        "setdragmodifier": "drag_modifier",
                        "setgearupheight": "gear_up_height",
                        "setgeardownheight": "gear_down_height",
                        "setgearupengineinput": "gear_up_engine_input",
                        "setgeardownengineinput": "gear_down_engine_input",
                        "mass": "mass",
                        "drag": "drag",
                        "speedmod": "speed_mod",
                        "anglemod": "angle_mod",
                        "exittimer": "exit_timer",
                        "exitspeedmod": "exit_speed_mod",
                        "cameradelaytime": "camera_delay_time",
                        "cameradelaydistance": "camera_delay_distance",
                        "vehiclefov": "vehicle_fov",
                        "hplostwhiledamagefromwater": "hp_lost_while_damage_from_water",
                        "hplostwhileupsidedown": "hp_lost_while_upside_down",
                        "waterdamagedelay": "water_damage_delay",
                        "hplostwhiledamagefromdeepwater": "hp_lost_while_damage_from_deep_water",
                        "deepwaterdamagedelay": "deep_water_damage_delay",
                        "deepwaterlevel": "deep_water_level",
                        "setsubmarinehuddepthmodifier": "submarine_hud_depth_modifier",
                        "setsubmarinehuddirmodifier": "submarine_hud_dir_modifier",
                    }[cmd], value)
                elif cmd == "setnumberofgears":
                    try:
                        obj.number_of_gears = int(float(args.split()[0]))
                    except (ValueError, IndexError):
                        continue
                elif cmd in ("setpositionoffset", "inertiamodifier",
                             "setpivotposition", "soldiercameraposition",
                             "soldierzoomposition", "center1phands",
                             "rotationalspeed", "outsidehudoffset"):
                    try:
                        if cmd == "setpositionoffset":
                            # The engine stream-reads it (CON-16):
                            # `ObjectTemplate.setPositionOffset`'s console
                            # object (ConsoleClass106, vtable 0x0872c5e8)
                            # `setArgFromString` 0x0824b660 calls
                            # `operator>>(istream&, Vec3&)` at 0x0824b713.
                            # FHSW's Bf109-FFlaps4 writes `-0.5/0-0.42/0.569`,
                            # which is (-0.5, 0, 0.42) and not no offset.
                            value = stream_vec3(args.split()[0])
                            if value is None:
                                continue
                        else:
                            value = vec3_lenient(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    setattr(obj, {
                        "setpositionoffset": "position_offset",
                        "inertiamodifier": "inertia_modifier",
                        "setpivotposition": "pivot_position",
                        "soldiercameraposition": "soldier_camera_position",
                        "soldierzoomposition": "soldier_zoom_position",
                        "center1phands": "center_1p_hands",
                        "rotationalspeed": "rotational_speed",
                        "outsidehudoffset": "outside_hud_offset",
                    }[cmd], value)
                elif cmd in _SW_ROCKET_SUB_WORDS:
                    _read_sw_rocket_sub_word(obj, cmd, args)
                elif cmd in ("rememberexcessinput", "hasrestrictedexit",
                             "damagefromwater", "destroyonexit",
                             "dontclearteamonexit", "damagefromdeepwater"):
                    if (value := truthy(args)) is not None:
                        setattr(obj, {
                            "rememberexcessinput": "remember_excess_input",
                            "hasrestrictedexit": "has_restricted_exit",
                            "destroyonexit": "destroy_on_exit",
                            "dontclearteamonexit": "dont_clear_team_on_exit",
                            "damagefromwater": "damage_from_water",
                            "damagefromdeepwater": "damage_from_deep_water",
                        }[cmd], value)
                elif cmd in ("grip", "setvehiclecategory", "setvehicletype"):
                    # `Grip` is the one physics directive with no `set` prefix,
                    # and the two vehicle classifiers are bare enum names. All
                    # three are stored as authored — nine vanilla templates
                    # write `Sea` where every other one writes `VCSea`.
                    if token := args.strip():
                        setattr(obj, {
                            "grip": "grip",
                            "setvehiclecategory": "vehicle_category",
                            "setvehicletype": "vehicle_type",
                        }[cmd], token.split()[0])
                elif cmd == "submarinedata":
                    # Seven whitespace-separated floats whose meanings are not
                    # established. Kept as authored, in order, unnamed.
                    if (values := floats(args)) is not None:
                        obj.submarine_data = values
                elif cmd == "setsoldierexitlocation":
                    # `<position> <yaw/pitch/roll>`. All 751 uses across the
                    # installed mods write both; the missing-rotation fallback
                    # is the same defence `addFireArmsPosition` takes, not an
                    # observed spelling.
                    tokens = args.split()
                    if not tokens:
                        continue
                    try:
                        pos = vec3_lenient(tokens[0])
                        ypr = vec3_lenient(tokens[1]) if len(tokens) > 1 else (0.0, 0.0, 0.0)
                    except ValueError:
                        continue
                    obj.soldier_exit_location = (pos, ypr)
                elif cmd == "addfirearmsposition":
                    tokens = args.split()
                    if not tokens:
                        continue
                    try:
                        pos = vec3_lenient(tokens[0])
                        ypr = vec3_lenient(tokens[1]) if len(tokens) > 1 else (0.0, 0.0, 0.0)
                    except ValueError:
                        continue
                    obj.fire_arms_positions.append((pos, ypr))
                elif cmd == "projectileposition":
                    try:
                        obj.projectile_position = vec3_lenient(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd in ("projectiletemplate", "visiblebarreltemplate",
                             "visibledummyprojectiletemplate",
                             "starteffecttemplate", "setenginetype",
                             "setinputfire", "destblendmode", "texture"):
                    if args:
                        setattr(obj, {
                            "projectiletemplate": "projectile_template",
                            "visiblebarreltemplate": "visible_barrel_template",
                            "visibledummyprojectiletemplate":
                                "visible_dummy_projectile_template",
                            "starteffecttemplate": "start_effect_template",
                            "setenginetype": "engine_type",
                            "setinputfire": "input_fire",
                            "destblendmode": "dest_blend_mode",
                            "texture": "sprite_texture",
                        }[cmd], ENGINE_TYPES.get(args.split()[0].lower(), args.split()[0])
                           if cmd == "setenginetype" else args.split()[0])
                elif cmd in ("gravitymodifier", "positionalspeedindof",
                             "relativepositionindof"):
                    # Written as CRD triples (`CRD_UNIFORM/-5/-10/0`) or bare
                    # numbers (`gravityModifier 0`); the first value is the
                    # mean / fixed one either way.
                    if args and (value := crd(args.split()[0])) is not None:
                        setattr(obj, {
                            "gravitymodifier": "gravity_modifier",
                            "positionalspeedindof": "positional_speed_in_dof",
                            "relativepositionindof": "relative_position_in_dof",
                        }[cmd], value)
                elif cmd in ("mindamage", "disttostartlosedamage", "disttomindamage",
                             "radius", "material2", "damagetype",
                             "hascollisioneffect", "dieaftercoll",
                             "hasontimeeffect", "ymodonexplosion"):
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    if cmd == "material2":
                        obj.material2 = int(value)
                    elif cmd == "damagetype":
                        obj.damage_type = int(value)
                    elif cmd == "hascollisioneffect":
                        # The impact-versus-fuse discriminator (HP-9d). A bool
                        # on the wire; every one of the 4,207 declarations
                        # surveyed writes a bare 0 or 1.
                        obj.has_collision_effect = value != 0
                    elif cmd == "dieaftercoll":
                        # The other half of "does this round survive contact"
                        # (lnxded 0x0831ef4b). A bool on the wire; every one of
                        # the declarations surveyed writes a bare 0 or 1.
                        obj.die_after_coll = value != 0
                    elif cmd == "hasontimeeffect":
                        # Burst, or vanish, when `timeToLive` runs out (PROX-7).
                        obj.has_on_time_effect = value != 0
                    elif cmd == "radius":
                        # `ProjectileTemplate.radius` is a console **int**
                        # (HP-9): the parser is `istream >> int` at lnxded
                        # 0x082df83f and the value is `fild`ed into the float
                        # field at 0x082df8ef, so the truncation happens at
                        # PARSE, not at use. 384 templates across the installed
                        # mods author a fractional radius and every one of them
                        # is truncated toward zero before the engine ever sees
                        # it — DC's `50calSniper_Projectile radius 0.25` really
                        # does become 0, and with the engine's strictly
                        # `radius > d` gate that means no splash at all.
                        # `int()` on a float truncates toward zero, which is
                        # what `istream >> int` does to `-0.5` as well as to
                        # `17.63`.
                        obj.explosion_radius = float(int(value))
                    else:
                        setattr(obj, {
                            "mindamage": "min_damage",
                            "disttostartlosedamage": "dist_to_start_lose_damage",
                            "disttomindamage": "dist_to_min_damage",
                            "ymodonexplosion": "y_mod_on_explosion",
                        }[cmd], value)
                elif cmd == "endeffecttemplate":
                    obj.end_effect_template = args.split()[0] if args else None
                elif cmd == "settracertemplate":
                    tokens = args.split()
                    if tokens:
                        obj.tracer_template = tokens[0]
                    if len(tokens) > 1 and (interval := crd(tokens[1])) is not None:
                        obj.tracer_interval = int(interval) or None
                elif cmd in ("recoilsize", "recoilspeed", "roundoffire",
                             "velocity", "tracerscaler", "fireingforce"):
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    setattr(obj, {
                        "recoilsize": "recoil_size",
                        "recoilspeed": "recoil_speed",
                        "fireingforce": "fireing_force",
                        "roundoffire": "round_of_fire",
                        "velocity": "velocity",
                        "tracerscaler": "tracer_scaler",
                    }[cmd], value)
                elif cmd in ("magsize", "numofmag", "magtype", "setweaponlink"):
                    try:
                        value = int(float(args.split()[0]))
                    except (ValueError, IndexError):
                        continue
                    setattr(obj, {"magsize": "mag_size",
                                  "numofmag": "num_of_mag",
                                  "magtype": "mag_type",
                                  "setweaponlink": "weapon_link"}[cmd], value)
                # -- HandFireArms handling. Last write wins, deliberately: the
                # two snipers restate their whole HUD block three times over
                # and the engine keeps the last one, so a plain assignment is
                # the correct rule rather than a bug waiting to be found.
                elif cmd in ("ejectcliptime", "timetonotallowchange"):
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    setattr(obj, {
                        "ejectcliptime": "eject_clip_time",
                        "timetonotallowchange": "time_to_not_allow_change",
                    }[cmd], value)
                elif cmd in ("reloadtime", "zoomfov", "soldierzoomfov",
                             "unzoombetweenfiretime", "setmindev",
                             "mindeviation", "maxdeviation", "set1pfov",
                             "heataddwhenfire", "cooldownpersec",
                             "timedelayonoverheat", "firedelay",
                             "hideduringfiretime"):
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    setattr(obj, {
                        "reloadtime": "reload_time",
                        "zoomfov": "zoom_fov",
                        "soldierzoomfov": "soldier_zoom_fov",
                        "unzoombetweenfiretime": "unzoom_between_fire_time",
                        "setmindev": "min_dev",
                        "mindeviation": "min_deviation",
                        "maxdeviation": "max_deviation",
                        "set1pfov": "fov_1p",
                        "heataddwhenfire": "heat_add_when_fire",
                        "cooldownpersec": "cool_down_per_sec",
                        "timedelayonoverheat": "time_delay_on_overheat",
                        "firedelay": "fire_delay",
                        "hideduringfiretime": "hide_during_fire_time",
                    }[cmd], value)
                elif cmd in ("fireonce", "autoreload",
                             "allowreloadonemptycliponly", "usescope",
                             "setsnipersight", "sethasrecoilforce",
                             "setgobackonrecoil", "fireincameradof",
                             "altfireonce", "sethaspointphysics",
                             "detonateonwatercollision", "stopatendeffect",
                             "setasynchronyfire", "changeweaponwhennoammo",
                             "cantselectwhennoammo", "issticky",
                             "addrootspeed"):
                    if (value := truthy(args)) is not None:
                        setattr(obj, {
                            "fireonce": "fire_once",
                            "autoreload": "auto_reload",
                            "allowreloadonemptycliponly":
                                "reload_on_empty_only",
                            "usescope": "use_scope",
                            "setsnipersight": "sniper_sight",
                            "sethasrecoilforce": "has_recoil_force",
                            "setgobackonrecoil": "go_back_on_recoil",
                            "fireincameradof": "fire_in_camera_dof",
                            "altfireonce": "alt_fire_once",
                            "sethaspointphysics": "has_point_physics",
                            "detonateonwatercollision":
                                "detonate_on_water_collision",
                            "stopatendeffect": "stop_at_end_effect",
                            "setasynchronyfire": "asynchrony_fire",
                            "changeweaponwhennoammo": "change_weapon_when_no_ammo",
                            "cantselectwhennoammo": "cant_select_when_no_ammo",
                            "issticky": "is_sticky",
                            "addrootspeed": "add_root_speed",
                        }[cmd], value)
                elif cmd == "velocitydependentonheat":
                    if (value := truthy(args)) is not None:
                        obj.velocity_dependent_on_heat = value
                elif cmd in ("setblastammocount", "blastammocount"):
                    # Both spellings reach the word: the console strips a
                    # `set` prefix (CON-15). A value the bool read refuses
                    # leaves the field as it was.
                    if (value := engine_bool(args)) is not None:
                        obj.blast_ammo_count = value
                elif cmd in ("setfiredev", "setdevmod", "setturndev",
                             "setspeeddev", "setmiscdev"):
                    if (values := floats(args)) is not None:
                        setattr(obj, {
                            "setfiredev": "fire_dev",
                            "setdevmod": "dev_mod",
                            "setturndev": "turn_dev",
                            "setspeeddev": "speed_dev",
                            "setmiscdev": "misc_dev",
                        }[cmd], values)
                elif cmd in ("setrecoilforceup", "setrecoilforceleftright"):
                    if args and (span := crd_range(args.split()[0])) is not None:
                        setattr(obj,
                                "recoil_force_up" if cmd == "setrecoilforceup"
                                else "recoil_force_left_right", span)
                elif cmd == "loadsoundscript":
                    if token := args.strip().strip('"'):
                        obj.sound_script = token.replace("\\", "/")
                elif cmd in ("setscopeicon", "setsighticon", "setcrosshairtype",
                             "sethudammotype"):
                    # `setScopeIcon "sniper.tga"` is quoted; the other two are
                    # bare enum names.
                    if token := args.strip().strip('"'):
                        setattr(obj, {
                            "setscopeicon": "scope_icon",
                            "setsighticon": "sight_icon",
                            "setcrosshairtype": "cross_hair_type",
                            "sethudammotype": "hud_ammo_type",
                        }[cmd], token.split()[0])
                elif cmd in ("setammobar", "setammobarfill", "setammoicon"):
                    # Texture paths, quoted like `setScopeIcon` above.
                    if token := args.strip().strip('"'):
                        setattr(obj, {
                            "setammobar": "hud_ammo_bar",
                            "setammobarfill": "hud_ammo_bar_fill",
                            "setammoicon": "hud_ammo_icon",
                        }[cmd], token.split()[0])
                elif cmd in ("setammobarsize", "setammobarposx", "setammobarposy",
                             "setammobartextposx", "setammobartextposy",
                             # `setAmom...` is not a mod's typo: 13 of vanilla's
                             # 16 hand weapons that declare a bar position at
                             # all ship it spelled this way (K98, No4, Thompson,
                             # Mp40, Sg44, ...) and only 3 (M1Garand, Type5,
                             # JohnsonLMG) use `setAmmo...`. The size/fill/bar
                             # words are never affected, only these four.
                             "setamombarposx", "setamombarposy",
                             "setamombartextposx", "setamombartextposy"):
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    setattr(obj, {
                        "setammobarsize": "hud_ammo_bar_size",
                        "setammobarposx": "hud_ammo_bar_pos_x",
                        "setammobarposy": "hud_ammo_bar_pos_y",
                        "setammobartextposx": "hud_ammo_bar_text_pos_x",
                        "setammobartextposy": "hud_ammo_bar_text_pos_y",
                        "setamombarposx": "hud_ammo_bar_pos_x",
                        "setamombarposy": "hud_ammo_bar_pos_y",
                        "setamombartextposx": "hud_ammo_bar_text_pos_x",
                        "setamombartextposy": "hud_ammo_bar_text_pos_y",
                    }[cmd], value)
                elif cmd == "timetolive":
                    # First declaration wins: `timeToLive` restated after an
                    # `addTemplate` is a per-instance override on that child
                    # (`CRD_NONE/-1/0/0`, live as long as the parent), not a
                    # redefinition of the template's own lifetime.
                    if obj.time_to_live is None and args:
                        obj.time_to_live = crd(args.split()[0])
                        obj.time_to_live_crd = crd4(args.split()[0])
                elif cmd in ("explodenearenemydistance", "proximityfuseprimer"):
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    setattr(obj, {
                        "explodenearenemydistance": "explode_near_enemy_distance",
                        "proximityfuseprimer": "proximity_fuse_primer",
                    }[cmd], value)
                elif cmd == "template":
                    obj.emitter_template = args.split()[0] if args else None
                elif cmd == "size":
                    if args:
                        obj.sprite_size = crd(args.split()[0])
                elif cmd in ("sizeovertime", "colorrgbaovertime"):
                    if args.strip():
                        setattr(obj,
                                "size_over_time" if cmd == "sizeovertime"
                                else "color_over_time",
                                curve(args.split()[0],
                                      1 if cmd == "sizeovertime" else 4))
                elif cmd in ("showinfirstperson", "showinthirdperson"):
                    setattr(obj,
                            "show_in_first_person" if cmd == "showinfirstperson"
                            else "show_in_third_person",
                            args.strip().startswith("1"))
                elif cmd in ("cvminside", "cvmchase", "cvmfrontchase",
                             "cvmflyby", "cvmtrace", "cvmexterntrace"):
                    # CVM* booleans on a Camera template (camera-modes.md §2).
                    # Omission means on, so only declared flags land here. Last
                    # write wins — the data never restates one.
                    value = truthy(args)
                    if value is None:
                        continue
                    if obj.camera_view_modes is None:
                        obj.camera_view_modes = {}
                    obj.camera_view_modes[cmd.upper()] = value
                elif cmd == "togglemouselook":
                    # A byte on the Camera template (MLK rows,
                    # `viewer/mouse-look-key.js`): the seat needs the
                    # mouse-look key to look around. Last write wins.
                    value = truthy(args)
                    if value is not None:
                        obj.toggle_mouse_look = value
                elif child is None:
                    continue
                elif cmd == "setisfirstpersonpart":
                    try:
                        child.first_person_part = int(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd == "setrandomgeometries":
                    try:
                        child.random_geometries = int(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd == "setlodvalue":
                    try:
                        child.lod_value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif cmd == "bindtoskeletonpart":
                    # Soldiers write a trailing bone index (`Bip01_Spine3 3`);
                    # only the name is load-bearing.
                    child.skeleton_part = args.split()[0] if args else None
                elif cmd == "useasbone":
                    try:
                        child.use_as_bone = vec3_lenient(args.split()[0])
                    except (ValueError, IndexError):
                        child.use_as_bone = (0.0, 0.0, 0.0)
                elif cmd == "setboneoriginoffset":
                    # Writes the LAST BoneInfo, so a child with no `useAsBone`
                    # of its own does not gain one from it.
                    if child.use_as_bone is not None:
                        try:
                            child.bone_origin_offset = vec3_lenient(args.split()[0])
                        except (ValueError, IndexError):
                            pass

            elif ns == "lodselectortemplate":
                if cmd == "create":
                    parts = args.split()
                    if len(parts) < 2:
                        continue
                    selector = LodSelector(name=parts[1], kind=parts[0])
                    self.selectors.setdefault(parts[1].lower(), selector)
                elif selector is None:
                    continue
                elif cmd == "hasdestroyedlod":
                    tokens = args.split()
                    selector.has_destroyed_lod = bool(tokens) and tokens[0] != "0"
                elif cmd in ("addloddistance", "addlodcomparison"):
                    # Written one threshold per line, in alternative order, so
                    # they accumulate rather than overwrite: `DistCompareSelector2`
                    # blocks declare several.
                    try:
                        value = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                    (selector.distances if cmd == "addloddistance"
                     else selector.comparisons).append(value)

            elif ns == "geometrytemplate":
                if cmd == "create":
                    parts = args.split()
                    if len(parts) < 2:
                        continue
                    geom = GeometryTemplate(name=parts[1], kind=parts[0], source=path)
                    self.geometries.setdefault(parts[1].lower(), geom)
                    self.geometry_dir.setdefault(parts[1].lower(), folder)
                elif geom is not None and cmd == "file":
                    geom.file = args.split()[0] if args else None
                elif geom is not None and cmd == "setskin":
                    geom.skin = args.split()[0] if args else None
                elif geom is not None and cmd == "scale":
                    # One argument, so the first token, the way `getArgs`
                    # splits it. A bare line with no value is a read.
                    if args.split():
                        geom.scale = stream_vec3(args.split()[0]) or geom.scale
                elif geom is not None and cmd == "cullfactor":
                    try:
                        geom.cull_factor = float(args.split()[0])
                    except (ValueError, IndexError):
                        continue
                elif geom is not None and cmd == "setloddistance":
                    # `setLodDistance <index> <metres>`; indexed so the table
                    # lands in lod order whatever the file's line order.
                    parts = args.split()
                    try:
                        index, metres = int(parts[0]), float(parts[1])
                    except (ValueError, IndexError):
                        continue
                    if index >= 0:
                        # A gap stays None: the engine keeps its constructor
                        # default for an index the file never names.
                        while len(geom.lod_distances) <= index:
                            geom.lod_distances.append(None)
                        geom.lod_distances[index] = metres

            elif ns == "soldier":
                read_soldier_global(self.soldier_globals, cmd, args)

            elif ns == "weapontemplate":
                if cmd == "create":
                    name = args.split()[0] if args else None
                    if name:
                        ai_wep = AiWeaponTemplate(name=name, source=path)
                        self.ai_weapons.setdefault(name.lower(), ai_wep)
                elif ai_wep is None:
                    pass
                elif cmd == "burst":
                    try:
                        ai_wep.burst = int(float(args.split()[0]))
                    except (ValueError, IndexError):
                        pass
                elif cmd == "deviation":
                    try:
                        ai_wep.deviation = float(args.split()[0])
                    except (ValueError, IndexError):
                        pass
                elif cmd == "deviationcorrectiontime":
                    try:
                        ai_wep.deviation_correction_time = float(args.split()[0])
                    except (ValueError, IndexError):
                        pass
                elif cmd == "indirect":
                    try:
                        ai_wep.indirect = int(float(args.split()[0]))
                    except (ValueError, IndexError):
                        pass
                elif cmd == "isthrown":
                    try:
                        ai_wep.is_thrown = int(float(args.split()[0])) != 0
                    except (ValueError, IndexError):
                        pass
                elif cmd == "minrange":
                    try:
                        ai_wep.min_range = float(args.split()[0])
                    except (ValueError, IndexError):
                        pass
                elif cmd == "maxrange":
                    try:
                        ai_wep.max_range = float(args.split()[0])
                    except (ValueError, IndexError):
                        pass
                elif cmd == "healing":
                    # `weaponTemplate.healing 1`: the MedPack and RepairPack;
                    # `BBMedicAssist` runs only with one of these.
                    try:
                        ai_wep.healing = int(float(args.split()[0])) != 0
                    except (ValueError, IndexError):
                        pass
                elif cmd == "weaponactivate":
                    ai_wep.weapon_activate = args.split()[0] if args else None
                elif cmd == "weaponfire":
                    ai_wep.weapon_fire = args.split()[0] if args else None
                elif cmd == "setsoundsphereradius":
                    try:
                        ai_wep.sound_sphere_radius = float(args.split()[0])
                    except (ValueError, IndexError):
                        pass
                elif cmd == "setstrength":
                    # `setStrength Infantry 4.0 LightArmour 0.0 ...`
                    tokens = args.split()
                    i = 0
                    while i + 1 < len(tokens):
                        try:
                            ai_wep.strength[tokens[i]] = float(tokens[i + 1])
                        except ValueError:
                            pass
                        i += 2

            elif ns == "aitemplate":
                if cmd == "addtype":
                    # `aiTemplate.addType ITxxx` — the object type mask (§4.3).
                    # Stored raw; the viewer resolves enum names later.
                    pass  # Type mask not needed for Stage 1

            elif ns == "aitemplateplugin":
                if cmd == "covervalue":
                    # `Objects/Buildings/Afrhouse/Ai/Objects.con`: the object is
                    # the folder above the `Ai` one.
                    parts = folder.split("/") if folder else []
                    if parts and parts[-1].lower() == "ai":
                        parts = parts[:-1]
                    cover_obj = parts[-1] if parts else None
                    if cover_obj and args.split():
                        try:
                            self.ai_cover[cover_obj.lower()] = float(args.split()[0])
                        except ValueError:
                            pass
                if cmd == "create" and args.split()[:1] and args.split()[0].lower() == "physical":
                    parts = folder.split("/") if folder else []
                    if parts and parts[-1].lower() == "ai":
                        parts = parts[:-1]
                    if parts:
                        self.ai_physical.add(parts[-1].lower())
                if cmd == "create":
                    # `aiTemplatePlugIn.create ControlInfo` — the channel mapping.
                    # We key it by the object name (folder's last component).
                    ai_ctrl_obj = folder.rsplit("/", 1)[-1] if folder else None
                    if ai_ctrl_obj:
                        self.ai_control.setdefault(
                            ai_ctrl_obj.lower(), AiControlInfo())
                elif ai_ctrl_obj is None:
                    pass
                elif (ctrl := self.ai_control.get(ai_ctrl_obj.lower())):
                    if cmd == "driveturncontrol":
                        ctrl.drive_turn_control = args.split()[0] if args else None
                    elif cmd == "drivethrottlecontrol":
                        ctrl.drive_throttle_control = args.split()[0] if args else None
                    elif cmd == "aimhorizontalcontrol":
                        ctrl.aim_horizontal_control = args.split()[0] if args else None
                    elif cmd == "aimverticalcontrol":
                        ctrl.aim_vertical_control = args.split()[0] if args else None
                    elif cmd == "lookhorizontalcontrol":
                        ctrl.look_horizontal_control = args.split()[0] if args else None
                    elif cmd == "lookverticalcontrol":
                        ctrl.look_vertical_control = args.split()[0] if args else None
                    elif cmd == "throttlesensitivity":
                        try:
                            ctrl.throttle_sensitivity = float(args.split()[0])
                        except (ValueError, IndexError):
                            pass
                    elif cmd == "yawsensitivity":
                        try:
                            ctrl.yaw_sensitivity = float(args.split()[0])
                        except (ValueError, IndexError):
                            pass
                    elif cmd == "pitchsensitivity":
                        try:
                            ctrl.pitch_sensitivity = float(args.split()[0])
                        except (ValueError, IndexError):
                            pass
                    elif cmd == "rollsensitivity":
                        try:
                            ctrl.roll_sensitivity = float(args.split()[0])
                        except (ValueError, IndexError):
                            pass
                    elif cmd == "lookverticalsensitivity":
                        try:
                            ctrl.look_vertical_sensitivity = float(args.split()[0])
                        except (ValueError, IndexError):
                            pass
                    elif cmd == "lookhorizontalsensitivity":
                        try:
                            ctrl.look_horizontal_sensitivity = float(args.split()[0])
                        except (ValueError, IndexError):
                            pass
                    elif cmd == "throttlescale":
                        try:
                            ctrl.throttle_scale = float(args.split()[0])
                        except (ValueError, IndexError):
                            pass
                    elif cmd == "pitchscale":
                        try:
                            ctrl.pitch_scale = float(args.split()[0])
                        except (ValueError, IndexError):
                            pass
                    elif cmd == "rollscale":
                        try:
                            ctrl.roll_scale = float(args.split()[0])
                        except (ValueError, IndexError):
                            pass
                    elif cmd == "yawscale":
                        try:
                            ctrl.yaw_scale = float(args.split()[0])
                        except (ValueError, IndexError):
                            pass
                    elif cmd == "setcamerarelativeminrotationdeg":
                        try:
                            ctrl.camera_relative_min_rotation = vec3(args.split()[0])
                        except (ValueError, IndexError):
                            pass
                    elif cmd == "setcamerarelativemaxrotationdeg":
                        try:
                            ctrl.camera_relative_max_rotation = vec3(args.split()[0])
                        except (ValueError, IndexError):
                            pass

    def object(self, name: str) -> ObjectTemplate | None:
        return self.objects.get(name.lower())

    def geometry(self, name: str) -> GeometryTemplate | None:
        kind, bare = split_geometry_qualifier(name)
        template = self.geometries.get(bare.lower())
        if template is None and kind is not None and bare:
            # `GeometryTemplateManager::getTemplate` (lnxded 0x0838b1e0): a
            # name that is no template and holds a ':' is split at it, and a
            # template of the type before it is created on the spot with the
            # FILE after it (`createTemplate(type, name)`, then the file through
            # interface 0x9c48). So Desert Combat's CBU-87 bomblets,
            # `geometry StandardMesh:DesertCombat/Bomb_CBU87/CBU87bomb_m1`,
            # name a mesh path, not a template, and a reader that looked the
            # path up as a template name lost `e_CBU87Emission2` entirely.
            return GeometryTemplate(name=name, kind=kind, file=bare,
                                    source="inline")
        if template is None or kind is None:
            return template
        # A qualifier that disagrees with the declaration is not this template:
        # report it missing rather than paint the wrong mesh.
        return template if template.kind.lower() == kind.lower() else None

    def selector(self, name: str | None) -> LodSelector | None:
        return self.selectors.get(name.lower()) if name else None

    def ai_weapon(self, name: str) -> AiWeaponTemplate | None:
        return self.ai_weapons.get(name.lower())

    def ai_control_info(self, name: str) -> AiControlInfo | None:
        return self.ai_control.get(name.lower())

    def art_dir(self, geometry_name: str) -> str | None:
        _, bare = split_geometry_qualifier(geometry_name)
        folder = self.geometry_dir.get(bare.lower())
        return f"{folder}/Art" if folder else None

    def available_configurations(self, root_name: str) -> list[str]:
        """Configurations represented by LodObject alternatives below a root."""
        if self.object(root_name) is None:
            return []

        available = {"complex"}
        visited: set[str] = set()

        def visit(template_name: str, depth: int = 0) -> None:
            if depth > 24:
                return
            template = self.object(template_name)
            if template is None:
                return
            key = template.name.lower()
            if key in visited:
                return
            visited.add(key)
            if template.is_lod_selector:
                for child in template.children:
                    role = lod_alternative_role(child.template)
                    if role is not None:
                        available.add(role)
            for child in template.children:
                visit(child.template, depth + 1)

        visit(root_name)
        return [name for name in MODEL_CONFIGURATIONS if name in available]
