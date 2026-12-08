"""A browse thumbnail is the model alone (`shoot.mjs --thumbs`).

The shooter takes `main canvas` with `locator.screenshot`, which captures the
canvas's rectangle on screen, so anything the page lays over the stage lands
in the picture. The part inspector's "Take apart" button (2026-11-12,
4cd0ddea6) sits in the stage's top-right corner, and from that day every
thumbnail shot carried it: 741 in dc_final, finnwars, gcmod, fhsw and
fhsweurope before the shooter hid the page around the canvas (2026-12-08).
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SHOOT = ROOT / "shoot.mjs"
INDEX = ROOT / "viewer" / "index.html"


class ThumbnailOverlayTests(unittest.TestCase):
    def setUp(self) -> None:
        self.shoot = SHOOT.read_text(encoding="utf-8")
        self.html = INDEX.read_text(encoding="utf-8")

    def test_the_stage_carries_controls_over_its_canvas(self) -> None:
        # Why the shooter has to hide them: the controls are <main>'s own
        # children, laid over the canvas the thumbnail is taken from.
        main = re.search(r"<main\b.*?</main>", self.html, re.S)
        self.assertIsNotNone(main)
        self.assertIn("data-builder", main.group(0))

    def test_the_thumbs_worker_hides_everything_but_the_canvas_before_a_shot(self) -> None:
        worker = re.search(r"async function worker\(workerPage\) \{.*?\n  \}\n", self.shoot, re.S)
        self.assertIsNotNone(worker, "shoot.mjs's thumbs worker moved")
        body = worker.group(0)
        style = body.find("addStyleTag")
        shot = body.find("await canvas.screenshot(")
        self.assertGreaterEqual(style, 0, "the thumbs worker no longer hides the stage's overlays")
        self.assertLess(style, shot, "the overlays are hidden only after the shot")
        rule = re.search(r"content:\s*'([^']*)'", body[style:shot])
        self.assertIsNotNone(rule)
        self.assertRegex(rule.group(1), r"body \* \{ visibility: hidden !important; \}")
        self.assertRegex(rule.group(1), r"main canvas \{ visibility: visible !important; \}")


if __name__ == "__main__":
    unittest.main()
