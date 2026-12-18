"""Bounded tile coordination and same-version display previews."""
from contextlib import contextmanager
import io
import math
import threading


class KeyedLocks:
    def __init__(self):
        self.guard = threading.Lock()
        self.entries = {}

    @contextmanager
    def hold(self, key):
        with self.guard:
            entry = self.entries.setdefault(key, [threading.Lock(), 0])
            entry[1] += 1
        try:
            with entry[0]:
                yield
        finally:
            with self.guard:
                entry[1] -= 1
                if not entry[1]:
                    del self.entries[key]


def regional_bounds(z, x, y):
    """A shared zoom-7 processing region; includes every target tile pixel."""
    level = min(z, 7)
    factor = 2 ** (z-level)
    rx, ry = x//factor, y//factor
    n = 2 ** level
    latitude = lambda v: math.degrees(math.atan(math.sinh(math.pi*(1-2*v/n))))
    return (level, rx, ry), [
        max(1.5, rx/n*360-180-.02), max(2., latitude(ry+1)-.02),
        min(15.5, (rx+1)/n*360-180+.02), min(14.5, latitude(ry)+.02),
    ]


def cached_preview(root, version, layer, z, x, y):
    """Crop a cached same-layer ancestor. Never fetch or write a native tile."""
    from PIL import Image
    for parent_z in range(z-1, max(-1, z-10), -1):
        scale = 2 ** (z-parent_z)
        path = root/version/layer/str(parent_z)/str(x//scale)/f"{y//scale}.png"
        if not path.is_file():
            continue
        try:
            with Image.open(path) as source:
                source.load()
                if source.size != (256, 256):
                    continue
                left, top = (x % scale)*256/scale, (y % scale)*256/scale
                # EXTENT supports subpixel extents, including deep overzoom.
                preview = source.convert("RGBA").transform(
                    (256, 256), Image.Transform.EXTENT,
                    (left, top, left+256/scale, top+256/scale),
                    resample=Image.Resampling.BILINEAR)
                output = io.BytesIO()
                preview.save(output, format="PNG")
                return output.getvalue(), parent_z
        except (OSError, ValueError):
            continue
    return None, None
