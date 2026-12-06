#!/usr/bin/env python3
"""Extract each hand weapon's fire report as an mp3 the viewer plays per shot.

    python3 extract_weapon_sounds.py                       # vanilla, whole armoury
    python3 extract_weapon_sounds.py Thompson K98 --out ./out/sounds

Every `HandFireArms` declares `ObjectTemplate.loadSoundScript Sounds/<Name>.ssc`
next to its `Objects.con` (the binoculars alone carry nothing), and the script
is the same six-slot layout the vehicle guns use — Fire, Reload, Release, Shell
Bounce, MG distance, Fire Loop (and a seventh, the clip's eject, on a weapon
with `ejectClipTime`: `_eject_edge`). The one that matters here is decided by what
kind of weapon it is, and the data says which without being asked: a bolt rifle
or a pistol puts its report in the Fire slot and leaves the Fire Loop out, an
automatic declares its Fire slot as `silence.wav` and holds the trigger on a
looped sample at the end. `fire_sample` reads it in exactly that order.

What ships is one sample per weapon, `<Name>.mp3`, chosen for the first-person
ear: of the layers a patch stacks, the ones audible at the muzzle (their
`Volume <- Distance` ramps evaluated at zero) beat the ones that only exist
150 m out, and the loudest of those is the report. A `weapons.json` manifest
beside them holds what the viewer needs to play it honestly — the authored
volume, the `randomStartPitch` jitter, and the `Time` gate on weapons whose
sound is not at the trigger (the knife's swish lands 0.4 s into the swing).

The report is not the whole Fire slot. Its other one-shots that the shooter
hears ride along as `also` (`_fire_companions`): the Bazooka's launch hiss,
a bolt rifle's bolt and cloth, a Garand's casings.

Alongside that first-person pick, the same entry now also carries `layers`:
the whole firing patch through `_sound_layers`, exactly as
`extract_vehicle_sounds` ships a tank's guns. That is what a listener who is
NOT the shooter needs — a BAR's near and far loops hand over on `Volume <-
Distance`, and playing only the muzzle pick attenuates to silence where the
game still has a crackle. `viewer/world-fire.js` plays those layers
positionally, one cycle per round.

Weapons whose fire slot is foley are shipped as they are authored — a grenade
throw is a grunt of cloth, a landmine goes down with a rustle — and weapons
with nothing to play are named in the manifest with the reason, so "the medkit
is quiet" is a recorded fact rather than a missing file.

Standard library plus ffmpeg, same as the map sound pipeline.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from bf42 import con as con_mod
from bf42 import roster as roster_mod
from bf42.level import SoundSample, parse_ssc, resolve_ssc_path
from bf42.rfa import ArchivePool, find_archives_dir
from extract_map import (
    FIRE_LOOP_SLOT, RELEASE_AFTER, RELEASE_SLOTS, RELOAD_SLOT,
    SOUND_ARCHIVES, VEHICLE_RATES, _SILENCE, TranscodeError,
    _firing_patch, _sound_layers, _trigger_slots, sample_writer,
    ffmpeg_available, resolve_sound, transcode_to_mp3,
)
from extract_models import (
    DEFAULT_GAME_DIR, LEVEL_SOURCE, OBJECT_ARCHIVES, add_level_objects, build_library,
    catalogue, discover_levels, mod_chain,
)

# A hand weapon's sound is heard from its own stock, so like the vehicles it
# gets the tier the game plays on a desktop and the 44 kHz masters first.
WEAPON_SOUND_LEVEL = "high"

# The patch `FireArms::EjectClip` triggers (ledger FA-7, SND-35): the seventh,
# after Fire, Reload, Release, Shell Bounce, MG distance and Fire Loop.
EJECT_SLOT = 6
# `MGdist.ssc`'s patch, the report heard from a far gun: the fifth (ledger SND-12, SND-16).
DISTANT_PATCH = 4


def _ramp_at(params: list[float], x: float) -> float:
    """`Ramp p1 p2 p3 p4 [p5 p6]` evaluated at `x`, as BF1942.exe does it
    (`getModulation` 0x00803aa0, ledger SSC-7) and `viewer/ssc-curves.js`
    `rampAt` does: p2 raised to p1, p5 the curve (0 linear, 1 quick, 2 slow,
    any other p3 + p3), p6 its exponent, and a step already up at p1."""
    a, b, base, delta, shape, exp = (
        list(params) + [0.0, 0.0, 0.0, 0.0, 0.0, 1.0][len(params):])[:6]
    b = max(a, b)
    if x > a:
        if not x < b:
            return base + delta
        s = int(shape)
        if s == 0:
            return base + delta * ((x - a) / (b - a))
        if s == 1:
            return base + delta * (1 - ((x - b) / (a - b)) ** exp)
        if s == 2:
            return base + delta * ((x - a) / (b - a)) ** exp
        return base + base
    return base + delta if a == b and x >= a else base


def muzzle_gain(sample: SoundSample, at_time: float | None = 0.0) -> float:
    """The sample's volume where the shooter stands: distance zero, time `at_time`.

    Only the ramps whose control value is known here are evaluated —
    `Distance` is zero at the muzzle by definition, `Time` is the moment the
    patch was triggered. Anything else leaves the gain alone, the same
    unknown-source rule `engine-audio.js` follows. `at_time=None` skips the
    time gates too, which is how the delayed-but-only samples (the knife) are
    admitted on the second pass.
    """
    gain = sample.volume
    for effect in sample.effects:
        if effect.destination != "volume" or effect.envelope != "ramp":
            continue
        if effect.source == "distance":
            gain *= _ramp_at(effect.params, 0.0)
        elif effect.source == "time" and at_time is not None:
            gain *= _ramp_at(effect.params, at_time)
    return gain


def fire_delay(sample: SoundSample) -> float:
    """Seconds after the trigger before this sample is audible.

    A `Volume <- Time` ramp that starts at zero is the script's own start
    delay (`trigger Volume` holds the voice until its volume first goes
    non-zero). Ramps multiply, so the sample sounds when the *last* gate
    opens — the max, though nothing in vanilla stacks two on one fire layer.
    """
    delay = 0.0
    for effect in sample.effects:
        if (effect.destination == "volume" and effect.source == "time"
                and effect.envelope == "ramp" and len(effect.params) >= 1
                and _ramp_at(effect.params, 0.0) <= 0):
            delay = max(delay, effect.params[0])
    return delay


def _non_silence(samples: list[SoundSample]) -> list[SoundSample]:
    return [s for s in samples
            if not s.file.replace("\\", "/").lower().endswith(_SILENCE)]


def fire_sample(patches) -> tuple[SoundSample | None, str]:
    """The one sample a shot should play, and which slot supplied it.

    Slot one is the Fire patch. If it holds anything real, this is a
    single-shot weapon and the report is its loudest muzzle-audible immediate
    layer — `priority` breaks ties the way the engine's voice stealing would.
    A fire patch whose every sample is time-gated (the knife, the grenades)
    still fires; the gate is honest data and rides out as `delay`.

    If slot one is silence, the weapon is an automatic and its voice is the
    Fire Loop: the last patch holding looped samples, searched from the end
    because the loop closes every vanilla script while the includes between
    (`ShellBounce.ssc`, `MGdist.ssc`) can scatter one-shot layers into
    whatever patch is open. Taking only the looped samples is what keeps that
    scatter out of the pick.

    A Fire Loop slot (patch 5) that loops nothing is still the round's voice:
    the engine triggers it every round and starts each of its samples again
    on a new voice (ledger SND-13, SND-14), so it plays per shot like a Fire
    slot. DC's CAR-15 and Skorpion are authored that way (`Car15s_*`,
    `scorpion_fire*`, one shot and its tail).

    Past that, a weapon whose Fire and Fire Loop slots are both silent or
    absent is heard only from the slots `FireArms::updateSound` triggers when
    the rounds stop (Release, Shell Bounce, MG distance; lnxded 0x0828cc10),
    which for a single-shot weapon is every shot, `RELEASE_AFTER` behind it.
    DC's grenade launchers are authored that way: the M203 and AK47GP30 keep
    `M203_fire_*` in the MG distance slot of a five-patch script (DC 0.7) or
    the Shell Bounce and Release slots of a four- and three-patch one (DC
    Final). Slot `release` says so, and the delay rides out with the pick.

    Returns `(None, reason)` when there is nothing to play, in words the
    manifest can carry.
    """
    if not patches:
        return None, "script declares no patches"

    def loudest(candidates):
        immediate = [s for s in candidates if muzzle_gain(s) > 0]
        pool = immediate or [s for s in candidates
                             if muzzle_gain(s, at_time=None) > 0]
        if not pool:
            return None
        return max(enumerate(pool),
                   key=lambda pair: (muzzle_gain(pair[1], at_time=None),
                                     pair[1].priority or 0, -pair[0]))[1]

    candidates = _non_silence(patches[0].samples)
    if candidates:
        best = loudest(candidates)
        if best is not None:
            return best, "fire"
    for patch in reversed(patches):
        loops = [s for s in _non_silence(patch.samples) if s.loop]
        audible = [s for s in loops if muzzle_gain(s) > 0]
        if audible:
            best = max(enumerate(audible),
                       key=lambda pair: (muzzle_gain(pair[1]),
                                         pair[1].priority or 0, -pair[0]))
            return best[1], "fireLoop"
    if len(patches) > FIRE_LOOP_SLOT:
        best = loudest(_non_silence(patches[FIRE_LOOP_SLOT].samples))
        if best is not None:
            return best, "fireLoop"
    # All three sound together on a release, so the loudest of them is the
    # report: DC 0.7's M203 puts its shell casings in slot 2, the distant
    # rattle in 3 and its report in 4.
    released = [s for index in RELEASE_SLOTS if index < len(patches)
                for s in _non_silence(patches[index].samples)]
    best = loudest(released)
    if best is not None:
        return best, "release"
    return None, "every patch is silence"


def firing_samples(kind: str | None, patches) -> list:
    """The samples a bystander hears for one trigger of `kind`'s script.

    A weapon's is its firing patch (`_firing_patch`). An `ActiveKitPart`'s
    script is an engine's, not a gun's: XPack2's rocket pack (`RocketPack.ssc`
    -> `EngineHigh.ssc`) has patch 0 "Engine ON" (`jetpack-thrusters`, a
    one-shot, gone 0.2 s after the trigger lets go) and patch 1 "Engine off"
    (`jetpack-idle`, a loop that fades in from silence over its first 1.2 s).
    `_firing_patch` prefers a looping patch, so the pack shipped the idle loop
    as its burst's voice: every burst triggered it again, its Time gate never
    opened, and a burn was all but silent. A burst is patch 0's.
    """
    if (kind or "").lower() == "activekitpart":
        return _non_silence(patches[0].samples) if patches else []
    return _firing_patch(patches)


def extract_weapon_sound(name: str, library: con_mod.ObjectLibrary,
                         objects: ArchivePool, sounds: ArchivePool,
                         out: Path, previous: dict | None = None
                         ) -> tuple[dict | None, str | None]:
    """One weapon: `(manifest entry, None)` or `(None, why it is quiet)`.

    `previous` is the weapon's entry in the manifest already on disk. An mp3
    already there is kept, unless that entry says it was made from another
    wav: a pick that moves (the parser's tier fix moved none, DC's CAR-15
    gained one) must not leave the old recording under the weapon's name.
    """
    template = library.object(name)
    if template is None:
        return None, "template not found"
    if not template.sound_script:
        return None, "no loadSoundScript"
    script_path = resolve_ssc_path(template.source, template.sound_script)

    def read_script(path: str) -> str | None:
        hit = objects.find(path)
        return objects.read(hit).decode("latin-1") if hit else None

    text = read_script(script_path)
    if text is None:
        return None, f"sound script missing: {script_path}"
    patches = parse_ssc(text, level=WEAPON_SOUND_LEVEL,
                        include=read_script, source=script_path)
    sample, slot = fire_sample(patches)
    if sample is None:
        return None, slot
    resolved = resolve_sound(sample.file, None, sounds, VEHICLE_RATES)
    if resolved is None:
        return None, f"wav not in sound archives: {sample.file}"
    basename, data = resolved

    out.mkdir(parents=True, exist_ok=True)
    target = out / f"{name}.mp3"
    # Named for the weapon, not the wav: two weapons sharing rktfireST.wav
    # (Bazooka, Panzershreck) each get their own file, small and cheap, and
    # the viewer needs no lookup beyond the name it already holds.
    stale = previous is not None and previous.get("wav") != basename
    _write_mp3(data, target, stale)

    entry = {
        "file": target.name,
        "wav": basename,
        "script": script_path,
        "slot": slot,
        "volume": sample.volume,
        "loop": sample.loop,
    }
    if sample.random_start_pitch:
        entry["randomStartPitch"] = list(sample.random_start_pitch)
    delay = fire_delay(sample)
    if slot == "release":
        delay += RELEASE_AFTER
    if delay > 0:
        entry["delay"] = delay
    # The whole firing patch, near and far, for a listener who is not the
    # shooter. Same `_sound_layers` the vehicle guns ship through, so a
    # hand weapon's `Volume <- Distance` hand-over reaches `world-fire.js`
    # intact. The `_firing_patch` pick (loops, for an automatic) is the held
    # trigger's own voice; `world-fire` plays each layer as a single cycle,
    # one report per round, which is what a bystander hears.
    #
    # Wrapped, because the first-person pick above is the one the player
    # fires every round and a layer that cannot resolve (a level-local wav
    # this pass has no level archive for) must not cost it. `world-fire`
    # falls back to `FALLBACK_RAMP` over that pick.
    try:
        write = sample_writer(out, out, sounds=sounds)
        firing = firing_samples(template.kind, patches)
        layers = _sound_layers(firing, sounds, write, patches=patches)
    except Exception as exc:            # noqa: BLE001 - a sample must not kill the armoury
        print(f"  {name}: layers skipped ({exc})", file=sys.stderr)
        layers = []
    if layers:
        entry["layers"] = layers
    # An `ActiveKitPart` sounds its patch 1 while it is passive (on, not
    # bursting): the client's `ActiveKitPart::update` selects patch 0 with a
    # trigger on every burst, patch 1 when the burst lapses, 2 on overheat and
    # 3 when blocked (Mac client `0x000c2e88`, the third-party corpus). The
    # rocket pack's patch 1 is its idle loop; 2 and 3 are empty.
    if (template.kind or "").lower() == "activekitpart" and len(patches) > 1:
        try:
            write = sample_writer(out, out, sounds=sounds)
            idle = _sound_layers(_non_silence(patches[1].samples), sounds, write,
                                 patches=patches)
        except Exception as exc:        # noqa: BLE001
            print(f"  {name}: idle skipped ({exc})", file=sys.stderr)
            idle = []
        if idle:
            entry["idle"] = idle
    # Patch 4 of a hand weapon's script is `MGdist.ssc`: the report a far
    # listener hears (`mgdist1..14` on a distance ramp), which the retail
    # client plays at a burst's end, behind its 0.5..1.5 s gate, for a gun it
    # hears from afar. Shipped as layers the same way as the firing patch.
    # A rifle's or a pack's patch 4 is a `silence.wav` placeholder: no layer.
    far = _non_silence(patches[DISTANT_PATCH].samples) if len(patches) > DISTANT_PATCH else []
    if (template.kind or "").lower() != "activekitpart" and far:
        try:
            write = sample_writer(out, out, sounds=sounds)
            distant = _sound_layers(far, sounds, write, patches=patches)
        except Exception as exc:        # noqa: BLE001 - a far report must not cost the armoury
            print(f"  {name}: distant layers skipped ({exc})", file=sys.stderr)
            distant = []
        if distant:
            entry["distant"] = distant
    picks = _alternates(name, sample, patches, sounds, out, previous)
    if picks:
        entry["randomPlay"] = picks
    press, release = _burst_edges(name, sample, slot, patches, sounds, out,
                                  previous)
    if press:
        entry["press"] = press
    if release:
        entry["release"] = release
    # An engine script has no reload: its second patch is the pack's idle.
    reload = (None if (template.kind or "").lower() == "activekitpart"
              else _reload_edge(name, patches, sounds, out, previous))
    if reload:
        entry["reload"] = reload
    eject = _eject_edge(name, getattr(template, "eject_clip_time", None),
                        patches, sounds, out, previous)
    if eject:
        entry["eject"] = eject
    also = _fire_companions(name, sample, slot, patches, sounds, out, previous)
    if also:
        entry["also"] = also
    return entry, None


def _fire_companions(name: str, sample: SoundSample, slot: str, patches,
                     sounds: ArchivePool, out: Path, previous: dict | None
                     ) -> list[dict]:
    """The Fire slot's other one-shots the shooter hears with the report.

    A trigger starts every sample of the patch (ledger SND-14), and the
    report is only the loudest of them. The Bazooka's is `rktfirest.wav`, a
    0.37 s thump with nothing above 4 kHz; the hiss of the launch is the
    patch's second load, `rcktfiremono.wav`, at full volume out to 50 m. The
    K98's bolt (`snpreload_2`, 1.18 s after the shot) and its cloth are the
    same shape. One mp3 each (`<Name>.f<load>.mp3`), with the `delay` its
    `Volume <- Time` gate gives.

    Not a second copy of the report's own wav (a near/far pair of one
    sample is a hand-over, section 11 of the mod-extraction skill), not a
    `randomPlay` patch (`_alternates` rolls those), and not a loop.
    """
    if slot != "fire" or sample.loop:
        return []
    home = next((p for p in patches if any(s is sample for s in p.samples)),
                None)
    if home is None or home.random_play:
        return []
    report = Path(sample.file.replace("\\", "/")).name.lower()
    before = {pick.get("file"): pick.get("wav")
              for pick in ((previous or {}).get("also") or [])}
    picks = []
    # One voice a wav: the Gewehr 43 loads `patron9` three times at one gate,
    # and three copies of one sample at one rate are one sound, louder.
    heard: set[str] = set()
    for index, load in enumerate(home.samples):
        if load is sample or load.loop or load not in _non_silence([load]):
            continue
        wav = Path(load.file.replace("\\", "/")).name.lower()
        if wav == report or wav in heard:
            continue
        pick = _edge_pick(load, out / f"{name}.f{index}.mp3", sounds, before)
        if pick:
            heard.add(wav)
            picks.append({"load": index, **pick})
    return picks


def _burst_edges(name: str, sample: SoundSample, slot: str, patches,
                 sounds: ArchivePool, out: Path, previous: dict | None
                 ) -> tuple[list[dict], list[dict]]:
    """The shooter's spin-up and release tail: `(press, release)`.

    The same two edges `extract_map._trigger_slots` gives a vehicle gun
    (ledger SND-12, SND-14, SND-16), for the ear at the muzzle: a loop pick's
    patch plays its one-shots once a press, and a stop triggers Release,
    Shell Bounce and MG distance -- DC's `akm_release`, `m16_release`,
    `hk_fire_release`, vanilla's casings. Only loads audible at the muzzle get
    a file (`<Name>.p<n>.mp3`, `<Name>.r<slot>.<load>.mp3`); a patch that
    rolls one load a trigger (`randomPlay`, SND-15) keeps its `loads` count so
    a roll can land on one the shooter does not hear. A weapon whose report
    already comes out of the release slots (`slot == "release"`) has none.
    """
    home = next((p for p in patches if any(s is sample for s in p.samples)),
                None)
    chosen = [sample] if home is None else [
        s for s in home.samples if bool(s.loop) is bool(sample.loop)]
    press, release = _trigger_slots(patches, chosen or [sample])
    if slot == "release":
        release = {}
    before = _edge_wavs(previous)
    press_picks = [pick for index, load in enumerate(press)
                   if (pick := _edge_pick(load, out / f"{name}.p{index}.mp3",
                                          sounds, before))]
    release_groups = []
    for index, loads in release.items():
        group = _slot_group(name, index, patches[index], loads, sounds, out,
                            before)
        if group:
            release_groups.append(group)
    return press_picks, release_groups


def _reload_edge(name: str, patches, sounds: ArchivePool, out: Path,
                 previous: dict | None) -> dict | None:
    """The Reload slot (patch 1), as the shooter and a bystander hear it.

    `FireArms::Reload` triggers patch 1 once, at the start of a magazine
    change (lnxded `0x08289d80`, client `0x00539c80`, the call at
    `0x00539cdf`; ledger SND-17), and every reload goes through it: R, the
    automatic change on a dry magazine, and `Fire` on an empty `autoReload`
    one (AI-133). Each load waits for its own `Volume <- Time` gate, which is
    how DC's M16 lays thirteen recordings over its 2.6 s change (`delay` per
    pick, as the knife's swish has always had it).

    `picks` are the loads audible at the muzzle, one mp3 each
    (`<Name>.r1.<load>.mp3`, the release groups' naming), for the shooter's
    ear; `layers` is the whole patch through `_sound_layers` for
    `world-fire.js`, whose `Volume <- Distance` ramps are why nobody hears
    another soldier reload: every one of vanilla's 239 reload loads stops at
    1 m, and 563 of Desert Combat's 573. None when the slot is silent.
    """
    return _slot_edge(name, RELOAD_SLOT, "reload", patches, sounds, out, previous)


def _eject_edge(name: str, eject_clip_time: float | None, patches,
                sounds: ArchivePool, out: Path, previous: dict | None
                ) -> dict | None:
    """The clip's eject (patch 6): the M1 Garand's ping.

    `FireArms::EjectClip` (lnxded `0x08289d20`; ledger FA-7, SND-35) triggers
    slot 6 once, when the fire cycle of a magazine's last round is over, and
    only a weapon whose template writes `ejectClipTime` above 0 ever gets
    there. So the word is the gate, not the patch: FH's
    `RandomGerTankcommander4` and FHSW's Vickers K guns have a seventh patch
    and no `ejectClipTime`, and nothing plays it; FH's `GarandGrenade` has
    the word and a three-patch script, and ejects in silence (a trigger of a
    slot the script lacks is dropped, SND-13).

    The same shape as the reload: `picks` for the shooter, `layers` for a
    bystander. The Garand's `M1Reload_2.wav` carries `Volume <- Distance`
    1 to 10 m, 0 at 20, so a neighbour hears it.
    """
    if not eject_clip_time or eject_clip_time <= 0:
        return None
    return _slot_edge(name, EJECT_SLOT, "eject", patches, sounds, out, previous)


def _slot_edge(name: str, index: int, label: str, patches, sounds: ArchivePool,
               out: Path, previous: dict | None) -> dict | None:
    """Patch `index` as one trigger plays it: `{slot, picks, layers}`, or
    None when the script has no such patch or it holds only silence."""
    if len(patches) <= index:
        return None
    patch = patches[index]
    loads = _non_silence(patch.samples)
    if not loads:
        return None
    group = _slot_group(name, index, patch, loads, sounds, out,
                        _edge_wavs(previous))
    if not group:
        return None
    try:
        write = sample_writer(out, out, sounds=sounds)
        layers = _sound_layers(loads, sounds, write, patches=patches)
    except Exception as exc:            # noqa: BLE001 - the shooter's picks stand
        print(f"  {name}: {label} layers skipped ({exc})", file=sys.stderr)
        layers = []
    if layers:
        group["layers"] = layers
    return group


def _edge_wavs(previous: dict | None) -> dict[str, str]:
    """`file -> wav` for every edge pick the manifest on disk already names."""
    previous = previous or {}
    before = {pick.get("file"): pick.get("wav")
              for group in (previous.get("release") or [])
              for pick in group.get("picks", [])}
    before.update({pick.get("file"): pick.get("wav")
                   for pick in (previous.get("press") or [])})
    for slot in ("reload", "eject"):
        before.update({pick.get("file"): pick.get("wav")
                       for pick in (previous.get(slot) or {}).get("picks", [])})
    return before


def _edge_pick(load: SoundSample, target: Path, sounds: ArchivePool,
               before: dict[str, str]) -> dict | None:
    """One edge load as an mp3 the shooter hears, or None where he does not."""
    if muzzle_gain(load, at_time=None) <= 0:
        return None
    resolved = resolve_sound(load.file, None, sounds, VEHICLE_RATES)
    if resolved is None:
        return None
    wav, data = resolved
    _write_mp3(data, target, target.exists()
               and before.get(target.name) not in (None, wav))
    pick = {"file": target.name, "wav": wav, "volume": load.volume}
    if load.random_start_pitch:
        pick["randomStartPitch"] = list(load.random_start_pitch)
    if (delay := fire_delay(load)) > 0:
        pick["delay"] = delay
    return pick


def _slot_group(name: str, index: int, patch, loads, sounds: ArchivePool,
                out: Path, before: dict[str, str]) -> dict | None:
    """Patch `index`'s `loads` as `{slot, picks}`, with `randomPlay` and
    `loads` kept for a patch that rolls one load a trigger (SND-15). None
    when the shooter hears none of them."""
    picks = []
    for load_index, load in enumerate(patch.samples):
        if not any(load is kept for kept in loads):
            continue
        pick = _edge_pick(load, out / f"{name}.r{index}.{load_index}.mp3",
                          sounds, before)
        if pick:
            picks.append({"load": load_index, **pick})
    if not picks:
        return None
    group = {"slot": index, "picks": picks}
    if patch.random_play:
        group["randomPlay"] = True
        group["loads"] = len(patch.samples)
    return group


def merge_manifest(before: dict, before_silent: dict, weapons: dict, silent: dict
                   ) -> tuple[dict, dict]:
    """A named run's `weapons`/`silent` over what the manifest already held:
    the entries it was not asked for stay; a name it now finds quiet leaves
    `weapons`, one it now finds a sound for leaves `silent`."""
    merged = {**{k: v for k, v in before.items() if k not in silent}, **weapons}
    merged_silent = {**{k: v for k, v in before_silent.items() if k not in weapons}, **silent}
    return merged, merged_silent


def _write_mp3(data: bytes, target: Path, stale: bool) -> None:
    """`target` from `data`: made when missing, remade in place when `stale`.

    In place (the same inode) because `viewer/models` has hard-link mirrors
    that must see the new bytes too.
    """
    if target.exists() and not stale:
        return
    if not target.exists():
        transcode_to_mp3(data, target)
        return
    fresh = target.with_name(target.name + ".new.mp3")
    try:
        transcode_to_mp3(data, fresh)
        with open(target, "wb") as handle:
            handle.write(fresh.read_bytes())
    finally:
        fresh.unlink(missing_ok=True)


def _alternates(name: str, sample: SoundSample, patches, sounds: ArchivePool,
                out: Path, previous: dict | None) -> list[str | None] | None:
    """A `randomPlay` fire patch's picks, one mp3 per load, for the shooter.

    Every round rolls one load of such a patch (`rand() % loads`, silence
    included; ledger SND-15), so the shooter hears a different recording
    per shot: DC Final's CAR-15 has two, `Car15s_ST` and `Car15s_ST2`. The
    list is in load order; a load that is silence, or that is silent at the
    muzzle (a far layer), is `None`, because a roll that lands on it plays
    nothing where the shooter stands. The pick itself keeps `<Name>.mp3`;
    the other loads are `<Name>.<load>.mp3`. None when the patch is not one.
    """
    home = next((p for p in patches if any(s is sample for s in p.samples)), None)
    if home is None or not home.random_play:
        return None
    before = (previous or {}).get("randomPlay") or []
    picks: list[str | None] = []
    # One file per wav: a load that repeats the pick's wav (the landmine's two
    # `minedeploy`) is the pick's file.
    made = {sample.file.lower(): f"{name}.mp3"}
    for index, load in enumerate(home.samples):
        if load is sample or load.file.lower() in made:
            if muzzle_gain(load, at_time=None) > 0:
                picks.append(made[load.file.lower()] if load is not sample
                             else f"{name}.mp3")
            else:
                picks.append(None)
            continue
        if not _non_silence([load]) or muzzle_gain(load, at_time=None) <= 0:
            picks.append(None)
            continue
        resolved = resolve_sound(load.file, None, sounds, VEHICLE_RATES)
        if resolved is None:
            picks.append(None)
            continue
        target = out / f"{name}.{index}.mp3"
        # No wav name is kept per alternate; a list that moved is the sign.
        stale = index >= len(before) or before[index] != target.name
        _write_mp3(resolved[1], target, stale and target.exists())
        made[load.file.lower()] = target.name
        picks.append(target.name)
    # A pick every roll of which plays the same file needs no list.
    return picks if any(p != f"{name}.mp3" for p in picks) else None


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("templates", nargs="*",
                    help="hand weapon template names (default: the whole armoury)")
    ap.add_argument("--game-dir", type=Path, default=DEFAULT_GAME_DIR)
    ap.add_argument("--mod", default="bf1942")
    ap.add_argument("--out", type=Path,
                    default=Path(__file__).resolve().parent / "viewer" / "models" / "sounds")
    args = ap.parse_args()

    if not ffmpeg_available():
        sys.exit("ffmpeg not found — the fire sounds ship as mp3 or not at all")

    game_dir = args.game_dir.expanduser()
    if not game_dir.is_dir():
        sys.exit(f"game dir not found: {game_dir}")

    chain = mod_chain(game_dir, args.mod)
    objects, sounds = ArchivePool(), ArchivePool()
    for mod_dir in chain:
        archives = find_archives_dir(mod_dir)
        if archives is None:
            continue
        objects.add_dir(archives, OBJECT_ARCHIVES)
        sounds.add_dir(archives, SOUND_ARCHIVES)
    # Every level's own templates, behind the global ones, as `extract_models`
    # and the rig and pose extractors read them: a hand weapon a level
    # declares for itself (FHSWEurope's `Hagle`, the Norwegian anti-tank
    # kit's shotgun, lives in four level archives and in no `Objects.rfa`)
    # gets its rig and its model from those, and was left out of the armoury
    # here, so it fired in silence. A global template keeps its name.
    levels = discover_levels(chain)
    add_level_objects(objects, levels, chain)
    # And their own samples, behind the sound archives: such a weapon's script
    # may load a wav from its level by full path (FHSWEurope's Aragon `M98`,
    # `@ROOT/bf1942/levels/aragon-1938/sound/44kHz/M98ST.wav`). Registered
    # under the full archive path only, so no global lookup can land on one.
    for name, path in levels:
        for layer in [*roster_mod.level_patches(path), path]:
            try:
                sounds.add(layer, label=f"{name} sounds", mounted=False)
            except Exception as exc:
                print(f"  {layer.name}: sounds unreadable ({exc})", file=sys.stderr)
    library = build_library(objects)

    names = args.templates or [name for name, category, _ in
                               catalogue(objects, library)
                               if category == "handweapon"]
    if not args.templates:
        # `catalogue` admits a level's template only when an ObjectSpawner
        # names it, and a hand weapon is bound by a kit, never spawned: every
        # HandFireArms a level declares for itself joins the armoury here.
        listed = {name.lower() for name in names}
        names += sorted(template.name for template in library.objects.values()
                        if template.kind.lower() == "handfirearms"
                        and LEVEL_SOURCE.match(template.source)
                        and template.name.lower() not in listed)
        # An `ActiveKitPart` with a script of its own: XPack2's rocket pack
        # (`loadSoundScript Sounds/RocketPack.ssc`, patch 0 the thrusters, patch
        # 1 the idle loop). It is played by name through the same world-fire
        # path a weapon's report is (`playWorldShot`).
        names += sorted(template.name for template in library.objects.values()
                        if template.kind.lower() == "activekitpart"
                        and getattr(template, "sound_script", None))
        # A hand weapon's alternate fire: the stab FireArms its right button
        # fires (`setInputFire c_PIAltFire`, SW's knives and RtR's bayonets),
        # a child of the HandFireArms with a script of its own
        # (`Sounds/knife2.ssc`).
        for template in library.objects.values():
            if template.kind.lower() != "handfirearms":
                continue
            for ref in template.children:
                child = library.object(ref.template)
                if (child is not None and child.kind.lower() == "firearms"
                        and (child.input_fire or "").lower() == "c_pialtfire"
                        and getattr(child, "sound_script", None)
                        and child.name not in names):
                    names.append(child.name)

    weapons: dict[str, dict] = {}
    silent: dict[str, str] = {}
    failures = 0
    try:
        manifest = json.loads((args.out / "weapons.json").read_text())
        before = manifest["weapons"]
        before_silent = manifest.get("silent") or {}
    except (OSError, ValueError, KeyError):
        before, before_silent = {}, {}
    for name in names:
        try:
            entry, reason = extract_weapon_sound(
                name, library, objects, sounds, args.out, before.get(name))
        except TranscodeError as exc:
            print(f"  {name}: {exc}", file=sys.stderr)
            failures += 1
            continue
        if entry is not None:
            weapons[name] = entry
            extras = "".join([
                f" delay={entry['delay']}s" if "delay" in entry else "",
                " loop" if entry["loop"] else "",
            ])
            print(f"  {name}: {entry['wav']} ({entry['slot']}){extras}"
                  f" -> {entry['file']}", file=sys.stderr)
        else:
            silent[name] = reason
            print(f"  {name}: quiet ({reason})", file=sys.stderr)

    if args.templates:
        # A named run is a narrow install: the weapons it was not asked for keep
        # the entries (and the samples) the manifest already has, as `--out` the
        # tree's own `sounds/` is meant to be used. Without this the manifest
        # held only the named entries, a tree was patched by hand-merging, and
        # the numbered `randomPlay` variants stayed behind (SW's knives,
        # RtR's bayonets: `<Name>.1.mp3`..`.N.mp3` named and not on disk).
        weapons, silent = merge_manifest(before, before_silent, weapons, silent)
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "weapons.json").write_text(json.dumps({
        "mod": args.mod,
        "level": WEAPON_SOUND_LEVEL,
        "weapons": weapons,
        "silent": silent,
    }, indent=2))
    print(f"{len(weapons)} weapon(s) with a fire sound, {len(silent)} quiet"
          + (f", {failures} failed" if failures else "")
          + f" -> {args.out / 'weapons.json'}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
