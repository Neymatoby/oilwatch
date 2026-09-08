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

import logging

logger = logging.getLogger(__name__)

DATASETS: dict[str, object] = {}

try:
    from datasets import sentinel_leak
    DATASETS["sentinel_leak"] = sentinel_leak
except Exception as e:
    logger.debug("Could not import sentinel_leak: %s", e)

try:
    from datasets import sentinel_swir
    DATASETS["sentinel_swir"] = sentinel_swir
except Exception as e:
    logger.debug("Could not import sentinel_swir: %s", e)

try:
    from datasets import modis_thermal
    DATASETS["modis_thermal"] = modis_thermal
except Exception as e:
    logger.debug("Could not import modis_thermal: %s", e)

try:
    from datasets import landsat_tirs
    DATASETS["landsat_tirs"] = landsat_tirs
except Exception as e:
    logger.debug("Could not import landsat_tirs: %s", e)

try:
    from datasets import viirs
    DATASETS["viirs"] = viirs
except Exception as e:
    logger.debug("Could not import viirs (requires pandas): %s", e)

__all__ = [
    "sentinel_leak",
    "sentinel_swir",
    "modis_thermal",
    "landsat_tirs",
    "viirs",
    "DATASETS",
]
