"""
datasets — Satellite dataset access modules for the Oil Rig Thermal Monitor.

Each sub-module wraps a specific GEE collection and exposes functions to
query, filter, and convert data for downstream analysis.

Available modules
-----------------
- ``viirs``           — VIIRS/FIRMS active fire detections
- ``modis_thermal``   — MODIS MOD11A1 Land Surface Temperature
- ``landsat_tirs``    — Landsat 8/9 Collection-2 Surface Temperature
- ``sentinel_swir``   — Sentinel-2 SWIR-based hotspot detection (NHI)
"""

from __future__ import annotations

from datasets import landsat_tirs, modis_thermal, sentinel_swir, viirs

DATASETS: dict[str, object] = {
    "viirs": viirs,
    "modis_thermal": modis_thermal,
    "landsat_tirs": landsat_tirs,
    "sentinel_swir": sentinel_swir,
}

__all__ = [
    "viirs",
    "modis_thermal",
    "landsat_tirs",
    "sentinel_swir",
    "DATASETS",
]
