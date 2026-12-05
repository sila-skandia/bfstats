"""A phone's colour textures: `viewer/texture-budget.js`, with the drop's
counterparts in `viewer/texture-quality.js` (`textureMinLod`) and
`viewer/replay-phone.js` (`phoneMipDrop`), under node through
`texture_budget_harness.mjs`.

features/replay-performance, "A phone's memory". The sentence these tests
defend:

    on a phone every glTF colour map that reads mips is decoded a mip down,
    straight to the smaller size, once a file however many glbs name it,
    and its decoded bitmap is closed once the GPU has it and no upload has
    read it for a while, or when no upload has read it at all for longer,
    though never while a level loads; an upload that meets a closed one is
    put off, and the GL texture it was for is filled from the
    file fetched and decoded again, the context's binding and unpack state
    left as they were. A tablet does the same with its files decoded whole;
    nothing changes on a desktop.
"""

from __future__ import annotations

import json
import subprocess
import unittest
from pathlib import Path

HARNESS = Path(__file__).resolve().parent / "texture_budget_harness.mjs"


def run_harness() -> dict:
    proc = subprocess.run(["node", str(HARNESS)], capture_output=True, text=True, timeout=60)
    if proc.returncode != 0:
        raise AssertionError(f"harness failed:\n{proc.stderr}")
    return json.loads(proc.stdout)


class TextureBudgetTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.r = run_harness()

    # --- which images, and how small ----------------------------------------

    def test_only_colour_maps_that_read_mips_drop(self) -> None:
        # 0 (default sampler, and the same texture as an emissive map), 1
        # (LINEAR_MIPMAP_LINEAR), 4 (colour once and colour only through
        # that texture) and 5 (a WebP source). Not 2 (no mips), 3 (a normal
        # map), 6 (compressed).
        self.assertEqual([0, 1, 4, 5], self.r["droppable"])
        self.assertEqual(0, self.r["droppableNone"])

    def test_a_texture_halves_until_its_long_side_is_64(self) -> None:
        d = self.r["droppedSize"]
        self.assertEqual({"width": 512, "height": 512, "dropped": 1}, d["one"])
        self.assertEqual({"width": 512, "height": 256, "dropped": 2}, d["two"])
        self.assertEqual({"width": 64, "height": 64, "dropped": 0}, d["keepSmall"])
        self.assertEqual({"width": 64, "height": 16, "dropped": 1}, d["stopsAtKeep"])
        self.assertEqual({"width": 1024, "height": 1024, "dropped": 0}, d["none"])
        self.assertEqual({"width": 256, "height": 1, "dropped": 2}, d["thin"])

    def test_the_header_gives_the_size(self) -> None:
        s = self.r["imageSizeOf"]
        self.assertEqual({"width": 1024, "height": 512}, s["vp8x"])
        self.assertEqual({"width": 256, "height": 128}, s["vp8l"])
        self.assertEqual({"width": 512, "height": 1024}, s["vp8"])
        self.assertEqual({"width": 2048, "height": 64}, s["png"])
        self.assertIsNone(s["junk"])
        self.assertIsNone(s["short"])

    def test_a_file_is_decoded_straight_to_the_smaller_size(self) -> None:
        d = self.r["decodeSmall"]
        self.assertEqual([512, 512], d["oneStep"]["size"])
        self.assertEqual([{"from": "blob", "resize": [512, 512]}], d["oneStep"]["calls"])
        # A browser that resizes bitmaps but not files: decoded whole, made
        # smaller, the whole one closed.
        self.assertEqual([256, 128], d["twoStep"]["size"])
        self.assertTrue(d["twoStep"]["wholeClosed"])
        # One that never resizes keeps the whole image (and the sampler skip).
        self.assertEqual([512, 256], d["neverResized"]["size"])
        # A header it cannot read: decoded whole, then made smaller.
        self.assertEqual([150, 100], d["unknown"]["size"])
        self.assertEqual([64, 64], d["small"])

    def test_a_loaded_texture_is_made_smaller_and_marked(self) -> None:
        s = self.r["shrinkTexture"]
        self.assertEqual([256, 256], s["size"])
        self.assertEqual(1, s["mipsDropped"])
        self.assertTrue(s["needsUpdate"])
        self.assertTrue(s["fullClosed"])
        self.assertTrue(s["dataUntouched"])

    def test_no_more_than_the_slots_decode_at_once(self) -> None:
        self.assertEqual({"most": 2, "done": 5, "busyAfter": 0, "waitingAfter": 0}, self.r["slots"])
        self.assertEqual(4, self.r["constants"]["DECODE_SLOTS"])

    def test_the_small_loader_keeps_threes_request_and_bookkeeping(self) -> None:
        s = self.r["smallLoader"]
        self.assertEqual([512, 512], s["size"])
        self.assertTrue(s["isImageBitmapLoader"])
        self.assertEqual("include", s["credentials"])
        self.assertEqual("HTTP 404 for https://mesh/missing.webp?r=2", s["failed"])
        self.assertEqual([
            ["start", "https://mesh/a.webp?r=2"], ["end", "https://mesh/a.webp?r=2"],
            ["start", "https://mesh/missing.webp?r=2"], ["error", "https://mesh/missing.webp?r=2"],
            ["end", "https://mesh/missing.webp?r=2"],
        ], s["manager"])

    # --- the plugin ---------------------------------------------------------

    def test_with_no_drop_the_parser_is_left_alone(self) -> None:
        self.assertEqual({"untouched": True, "size": [1024, 1024]}, self.r["pluginOff"])
        self.assertEqual({"three": 2, "junk": 0, "one": 1, "now": 1}, self.r["setDrop"])

    def test_a_droppable_source_loads_small_and_its_clones_share_it(self) -> None:
        p = self.r["pluginOn"]
        self.assertEqual({"size": [512, 512], "mipsDropped": 1, "viaStock": False}, p["colour"])
        self.assertEqual({"sharesSource": True, "mipsDropped": 1}, p["clone"])
        # A normal map comes through three's own loader, whole.
        self.assertEqual({"size": [1024, 1024], "viaStock": True, "mipsDropped": 0}, p["normal"])
        self.assertEqual({"size": [32, 32], "mipsDropped": 0}, p["tiny"])
        # Both small-loaded bitmaps are followed, to be let go once uploaded.
        self.assertEqual(2, p["tracked"])
        # A second glb that names the same file holds the same bitmap, in a
        # source of its own, with no fetch: one more source on its record.
        self.assertEqual({"sameBitmap": True, "ownSource": True, "mipsDropped": 1, "fetches": 0, "shared": 1},
                         p["secondGlb"])

    def test_a_file_is_decoded_once_while_its_bitmap_lives(self) -> None:
        o = self.r["oneDecode"]
        # Two glbs asking together and one asking later: one decode.
        self.assertTrue(o["same"])
        self.assertEqual(1, o["decodes"])
        self.assertTrue(o["oneRecord"])
        self.assertEqual(1, o["sharedStat"])
        # Let go once, for every glb that held it, and out of the shared map,
        # so the next glb to ask decodes the file again.
        self.assertEqual({"first": True, "second": True, "closed": True, "unshared": True}, o["released"])
        self.assertTrue(o["decodedAgain"])
        # An upload of either glb's texture fills them both from one fetch;
        # the decode made meanwhile stays the one shared.
        self.assertEqual({"fetches": 1, "put": ["remade7"], "bothBack": "remade7", "sharedStill": True}, o["refill"])

    def test_an_img_texture_is_made_smaller_and_fetched_again_from_its_own_address(self) -> None:
        # An iPhone's Chrome or Firefox: three loads an `<img>`, the plugin
        # makes it smaller, and the page's releaser follows the small bitmap
        # by the image's own URL.
        i = self.r["imgRoute"]
        self.assertEqual([512, 512], i["size"])
        self.assertEqual(1, i["mipsDropped"])
        self.assertEqual(1, i["tracked"])
        self.assertTrue(i["tinyLeftAlone"])
        self.assertTrue(i["released"])
        self.assertEqual([{"url": "https://mesh/b.webp?r=2", "credentials": "same-origin"}], i["refetched"])
        # Two glbs on this route that name one file hold one small bitmap.
        self.assertEqual({"sameBitmap": True, "mipsDropped": 1, "size": [512, 512], "shared": 1}, i["secondGlb"])
        self.assertEqual(["Bitmap"], i["filled"])
        self.assertEqual(1, i["deferred"])
        self.assertEqual(1, i["filledCount"])

    # --- letting go ----------------------------------------------------------

    def test_a_bitmap_is_let_go_only_after_an_upload_and_the_wait(self) -> None:
        rel = self.r["release"]
        self.assertEqual({"kept": True, "stillKept": True}, rel["neverUploaded"])
        self.assertEqual({"kept": True, "closed": False}, rel["inWait"])
        self.assertEqual({"released": True, "closed": True, "size": [512, 512]}, rel["after"])
        self.assertEqual(1, rel["stats"]["released"])
        self.assertEqual(512 * 512 * 4, rel["stats"]["releasedBytes"])

    def test_a_bitmap_nothing_draws_is_let_go_but_not_while_a_level_loads(self) -> None:
        u = self.r["undrawn"]
        # Kept 15 s, then let go though no upload read it, and filled from
        # its file the first time one does.
        self.assertTrue(u["at14"])
        self.assertEqual({"released": True, "closed": True, "undrawn": 1}, u["at16"])
        self.assertEqual({"put": ["remade8"], "filled": 1}, u["drawn"])
        # Kept while a level loads, and 15 s from the load's end.
        self.assertTrue(u["whileHeld"])
        self.assertTrue(u["soonAfter"])
        self.assertTrue(u["later"])
        # A load that never ends holds them for its cap, not for good.
        self.assertEqual({"kept": True, "released": True}, u["neverSettles"])
        self.assertEqual(15000, self.r["constants"]["UNDRAWN_MS"])
        self.assertEqual(600000, self.r["constants"]["MAX_HOLD_MS"])

    def test_an_upload_that_meets_a_released_image_is_filled_later(self) -> None:
        f = self.r["refill"]
        # Nothing reached GL with the stand-in.
        self.assertEqual(0, f["metAtOnce"])
        # The fill: unpack rows zeroed, the GL texture the upload was for
        # bound, the new bitmap put, its mips made, then the page's binding
        # (texture 1) and row length (64) back.
        self.assertEqual([
            ["unpack", 3314, 0], ["unpack", 3316, 0], ["unpack", 3315, 0],
            ["bind", 2], ["texSubImage2D", 2, "remade1"], ["mips", 2],
            ["bind", 1], ["unpack", 3314, 64], ["unpack", 3316, 0], ["unpack", 3315, 0],
        ], f["fill"])
        self.assertEqual(1, f["boundAfter"])
        self.assertEqual(64, f["rowLengthAfter"])
        self.assertEqual("remade1", f["sourceBack"])
        self.assertEqual(1, f["stats"]["deferred"])
        self.assertEqual(1, f["stats"]["filled"])
        self.assertTrue(f["releasedAgain"])

    def test_webgl1_and_two_textures_on_one_fetch(self) -> None:
        w = self.r["webgl1"]
        self.assertEqual(1, w["fetches"])
        self.assertEqual([1, 2], w["puts"])
        # Mips only where the sampler reads them; WebGL 1 has no unpack rows.
        self.assertEqual([1], w["mips"])
        self.assertEqual(0, w["unpack"])
        self.assertEqual(2, w["stats"]["filled"])

    def test_a_refill_is_tried_three_times(self) -> None:
        r = self.r["retries"]
        self.assertEqual({"fetches": 3, "filled": 1}, r["flaky"])
        self.assertEqual({"fetches": 3, "filled": 0, "failed": 1, "warned": 1}, r["dead"])

    def test_nothing_is_filled_into_the_wrong_size_a_lost_context_or_a_deleted_texture(self) -> None:
        u = self.r["unfilled"]
        self.assertEqual({"filled": 0, "failed": 1, "stillReleased": True}, u["wrongSize"])
        # Not filled, but the bitmap goes back in the source, so the context
        # brought back uploads it as three always did.
        self.assertEqual({"filled": 0, "sourceBack": True}, u["lostContext"])
        self.assertEqual({"filled": 0, "sourceBack": True}, u["deleted"])

    def test_only_its_own_bitmaps_are_closed(self) -> None:
        n = self.r["notOurs"]
        self.assertEqual({"kept": True, "oursClosed": False, "theirsClosed": False}, n["swapped"])
        self.assertIsNone(n["blob"])
        self.assertIsNone(n["data"])
        self.assertTrue(n["sameGuard"])
        self.assertIsNone(n["notGl"])

    def test_every_webgl_context_is_watched_once_a_drop_is_set(self) -> None:
        e = self.r["everyContext"]
        self.assertTrue(e["unwatched"])
        self.assertTrue(e["stillUnwatched"])
        self.assertTrue(e["webgl2"])
        self.assertTrue(e["webgl"])
        self.assertEqual(["two"], e["twoD"])
        self.assertTrue(e["patchedOnce"])

    # --- the rest of the page -----------------------------------------------

    # --- a tablet -------------------------------------------------------------

    def test_a_tablet_keeps_the_size_and_lets_the_bitmaps_go(self) -> None:
        t = self.r["releaseOnly"]
        self.assertEqual(0, t["set"])
        self.assertEqual(0, t["drop"])
        self.assertTrue(t["releases"])
        # Through the page's own loader, so followed, and whole.
        self.assertTrue(t["swapped"])
        self.assertEqual({"size": [1024, 1024], "viaStock": False, "mipsDropped": 0}, t["colour"])
        self.assertEqual(1, t["tracked"])
        self.assertFalse(t["neither"])
        self.assertTrue(t["dropReleases"])
        # Decoded whole: the file asked for once, at no size.
        self.assertEqual({"size": [1024, 512], "calls": [{"from": "blob", "resize": None}]}, self.r["decodeWhole"])

    def test_the_sampler_skip_counts_the_dropped_mip(self) -> None:
        self.assertEqual({"untouched": 1, "none": 1, "dropped": 0, "low": 2, "full": 0}, self.r["minLod"])

    def test_a_phone_drops_a_mip_in_replay_and_play_and_nothing_else_does(self) -> None:
        self.assertEqual({
            "PHONE_MIP_DROP": 1, "phoneReplay": 1, "phonePlay": 1, "phoneOptOut": 0,
            "laptop": 0, "laptopOptIn": 1, "tablet": 0,
        }, self.r["phoneMipDrop"])


if __name__ == "__main__":
    unittest.main()
