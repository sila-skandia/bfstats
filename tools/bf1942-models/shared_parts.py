"""A JSON document's repeated parts, written once.

A tree's vehicle sound table (`_shared/vehicle-sounds.json`,
extract_vehicle_sounds.py) repeats itself: FHSW Europe's was 113 MB of JSON
for 2 MB of distinct content. Its 2,777 vehicles carry 7,752 guns that share
516 layer lists, the same few `release` patches over and over, and the
turret and traverse parts every tank has. A phone downloaded and parsed all
of it, and kept 51 MB of objects, to sound the few vehicles a round fields
(features/replay-performance, "A phone's memory").

So every object or list that stands in two or more places and is
`SHARED_MIN_BYTES` or longer as JSON is written once, in the document's
`shared` list, with `{"$": n}` in each of its places; shorter, a reference
saves nothing. An entry of `shared` refers only to entries before it.
`unpack_shared` (`extract_vehicle_sounds.read_table`) and the page's
`unpackSharedTable` (vehicle-audio.js) put the parts back, each one object
wherever it stands.
"""

from __future__ import annotations

import json
from pathlib import Path

SHARED_MIN_BYTES = 40


def pack_shared(doc: dict, *, min_bytes: int = SHARED_MIN_BYTES) -> dict:
    """`doc` with the repeated parts of its `vehicles` written once.

    Two parts are the same when they are equal as JSON with their keys in the
    same order. Returns a new dict: `doc`'s other keys, `vehicles` with a
    `{"$": n}` for each shared part, and `shared`, in an order a reader can
    put back from the start: every part an entry holds comes before it.
    """
    ids: dict[tuple, int] = {}
    parts: list = []                 # id -> the part as first seen
    children: list[tuple] = []       # id -> its values' keys, in order
    sizes: list[int] = []            # id -> its length as compact JSON

    def size_of(key) -> int:
        return sizes[key] if isinstance(key, int) else len(json.dumps(key[2]))

    def intern(value):
        """A container's id, or a scalar's own key (its type and value: 1,
        1.0 and True are three values to JSON)."""
        if isinstance(value, list):
            kids = tuple(intern(v) for v in value)
            key = ("l", kids)
            body = sum(size_of(k) for k in kids)
        elif isinstance(value, dict):
            kids = tuple(intern(v) for v in value.values())
            key = ("d", tuple(value), kids)
            body = sum(len(json.dumps(k)) + 1 + size_of(c) for k, c in zip(value, kids))
        else:
            return ("s", type(value).__name__, value)
        found = ids.get(key)
        if found is None:
            found = ids[key] = len(parts)
            parts.append(value)
            children.append(kids)
            sizes.append(2 + body + max(0, len(kids) - 1))
        return found

    root = intern(doc.get("vehicles", []))
    refs = [0] * len(parts)
    for kids in children:
        for kid in kids:
            if isinstance(kid, int):
                refs[kid] += 1
    pooled = [refs[i] >= 2 and sizes[i] >= min_bytes for i in range(len(parts))]
    shared: list = []
    index: dict[int, int] = {}

    def build(i: int):
        value, kids = parts[i], children[i]
        if isinstance(value, list):
            return [emit(kid) for kid in kids]
        return {name: emit(kid) for name, kid in zip(value, kids)}

    def emit(key):
        if not isinstance(key, int):
            return key[2]
        if not pooled[key]:
            return build(key)
        if key not in index:
            entry = build(key)          # the parts it holds land first
            index[key] = len(shared)
            shared.append(entry)
        return {"$": index[key]}

    out = {name: value for name, value in doc.items() if name not in ("vehicles", "shared")}
    out["vehicles"] = emit(root)
    out["shared"] = shared
    return out


def unpack_shared(doc: dict) -> dict:
    """`doc` with every `{"$": n}` its `shared` list stands for put back,
    each shared part one object wherever it stands. A doc with no `shared`
    (a table written before it was packed) is returned as it is."""
    pool = doc.get("shared")
    if not isinstance(pool, list):
        return doc
    done: list = []

    def walk(value):
        if isinstance(value, list):
            return [walk(v) for v in value]
        if isinstance(value, dict):
            if len(value) == 1 and "$" in value:
                return done[value["$"]]
            return {name: walk(v) for name, v in value.items()}
        return value

    for entry in pool:
        done.append(walk(entry))
    return {name: walk(value) for name, value in doc.items() if name != "shared"}


def read_packed(path: Path) -> dict:
    """The JSON document at `path` with its shared parts put back, packed
    or not."""
    return unpack_shared(json.loads(Path(path).read_text()))
