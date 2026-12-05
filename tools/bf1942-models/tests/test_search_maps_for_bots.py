"""A level's search maps (`pathfinding/`, `viewer/nav-baked.js`) are fetched
only on a page that spawns bots (features/replay-performance, "Twenty
recordings"). A phone's replay of FHSW Europe's Stalingrad Urban Area sat 45 s
on one whose body went silent after 4 KB (2026-12-06), and nothing but the
bots reads them: their nav map (`nav-map.js`) and their vehicles
(`bot-units.js`). A replay, a room and a level opened without `?botCount=`
leave them on the server.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

VIEWER = Path(__file__).resolve().parents[1] / "viewer"
# watches: tools/bf1942-models/viewer/*.js tools/bf1942-models/viewer/map.html

# The bots' code, which reads the maps; and the code that loads and hands them on.
READERS = {"nav-map.js", "bot-units.js"}
LOADERS = {"nav-baked.js", "level-terrain.js", "level-load.js"}
MENTION = re.compile(r"\bsearchMaps\b|bakedSearchMaps")


class SearchMapsOnlyForBotsTest(unittest.TestCase):
    def test_the_load_asks_for_them_only_when_the_page_spawns_bots(self) -> None:
        src = (VIEWER / "level-load.js").read_text()
        self.assertIn("const botMaps = page.spawnsBots !== false;", src)
        self.assertIn("botMaps ? terrain.loadSearchMaps(dir) : null", src)
        self.assertEqual(src.count("terrain.loadSearchMaps("), 1)
        # The loading screen does not name what it is not loading.
        self.assertIn("botMaps ? 'the ground, the damage tables and the bots\\' maps' : 'the ground and the damage tables'",
                      src)

    def test_the_page_spawns_bots_only_with_a_bot_count(self) -> None:
        html = (VIEWER / "map.html").read_text()
        self.assertIn("get spawnsBots() { return BOT_COUNT > 0; }", html)
        # The one place the page spawns bots is gated on the same count, and
        # the count is a constant, read once from the address.
        self.assertIn("if (BOT_COUNT <= 0 || !level.world) {", html)
        self.assertEqual(html.count("const BOT_COUNT = Math.max(0, Math.min(32, Number(params.get('botCount')) || 0));"),
                         1)
        self.assertEqual(len(re.findall(r"(?:let|var|const)\s+BOT_COUNT\b", html)), 1)

    def test_nothing_but_the_bots_reads_them(self) -> None:
        mentions = {p.name for p in [*VIEWER.glob("*.js"), VIEWER / "map.html"]
                    if MENTION.search(p.read_text(errors="replace"))}
        self.assertEqual(mentions - LOADERS, READERS,
                         "a new reader of the search maps: a page that spawns no bots (a replay) no longer "
                         "fetches them (level-load.js `spawnsBots`), so it would find none")


if __name__ == "__main__":
    unittest.main()
