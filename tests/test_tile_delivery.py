import concurrent.futures
import io
import tempfile
import threading
import unittest
from pathlib import Path
from PIL import Image
from dashboard.tile_delivery import KeyedLocks, cached_preview, regional_bounds


class DeliveryTests(unittest.TestCase):
    def test_different_tiles_do_not_wait_for_same_lock(self):
        locks=KeyedLocks()
        entered=threading.Event()
        release=threading.Event()
        def hold_first():
            with locks.hold('first'):
                entered.set();release.wait(2)
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            first=pool.submit(hold_first)
            self.assertTrue(entered.wait(1))
            with locks.hold('different'):
                self.assertFalse(release.is_set())
            release.set();first.result()
        self.assertEqual(locks.entries,{})

    def test_preview_has_correct_location_and_is_never_native(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]/"tmp") as directory:
            root=Path(directory)
            path=root/'today'/'ndvi'/'8'/'133'/'124.png'
            path.parent.mkdir(parents=True)
            image=Image.new('RGBA',(256,256),(255,0,0,255))
            image.paste((0,255,0,255),(128,0,256,256))
            image.save(path)
            payload,source=cached_preview(root,'today','ndvi',9,267,248)
            self.assertEqual(source,8)
            with Image.open(io.BytesIO(payload)) as preview:
                self.assertEqual(preview.getpixel((128,128)),(0,255,0,255))
            self.assertFalse((root/'today'/'ndvi'/'9').exists())
            self.assertEqual(cached_preview(root,'yesterday','ndvi',9,267,248),(None,None))
            self.assertEqual(cached_preview(root,'today','thermal',9,267,248),(None,None))

    def test_processing_region_is_shared_and_local(self):
        key,bounds=regional_bounds(12,2128,1993)
        adjacent,_=regional_bounds(12,2129,1993)
        self.assertEqual(key,adjacent)
        self.assertLess(bounds[2]-bounds[0],3)
        self.assertLess(bounds[3]-bounds[1],3)
        self.assertLess(bounds[0],7.1055)
        self.assertGreater(bounds[2],7.1055)

