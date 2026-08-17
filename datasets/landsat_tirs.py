"""
datasets/landsat_tirs.py — Landsat 8/9 Surface Temperature access.

Merges LANDSAT/LC08/C02/T1_L2 and LANDSAT/LC09/C02/T1_L2 collections,
applies cloud masking via the QA_PIXEL band, and converts the ST_B10
thermal band to degrees Celsius using the Collection-2 scale factor
(0.00341802) and offset (149.0).
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List

import ee

import config

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
_LC08: str = config.LANDSAT8_COLLECTION   # "LANDSAT/LC08/C02/T1_L2"
_LC09: str = config.LANDSAT9_COLLECTION   # "LANDSAT/LC09/C02/T1_L2"
_THERMAL_BAND: str = "ST_B10"
_QA_BAND: str = "QA_PIXEL"
_SCALE_FACTOR: float = 0.00341802
_OFFSET: float = 149.0
_KELVIN_TO_CELSIUS: float = -273.15


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def apply_cloud_mask(image: ee.Image) -> ee.Image:
    """Mask clouds, cloud shadows, and cirrus using QA_PIXEL.

    Parameters
    ----------
    image : ee.Image
        A Landsat Collection-2 Level-2 image containing the ``QA_PIXEL``
        band.

    Returns
    -------
    ee.Image
        The input image with cloudy / shadowed pixels masked out.

    Notes
    -----
    QA_PIXEL bit flags used:

    * Bit 1 — Dilated Cloud
    * Bit 3 — Cloud
    * Bit 4 — Cloud Shadow
    * Bit 5 — Snow (optional, kept here for caution)
    """
    qa = image.select(_QA_BAND)
    # Collection 2 QA: exclude fill, dilated cloud, cirrus, cloud, shadow,
    # snow, and radiometrically saturated pixels.
    cloud_mask = (
        qa.bitwiseAnd(1 << 0).eq(0)      # fill
        .And(qa.bitwiseAnd(1 << 1).eq(0))  # dilated cloud
        .And(qa.bitwiseAnd(1 << 2).eq(0))  # cirrus
        .And(qa.bitwiseAnd(1 << 3).eq(0))  # cloud
        .And(qa.bitwiseAnd(1 << 4).eq(0))  # cloud shadow
        .And(qa.bitwiseAnd(1 << 5).eq(0))  # snow
        .And(image.select("QA_RADSAT").eq(0))
    )
    return image.updateMask(cloud_mask)


def _to_celsius(image: ee.Image) -> ee.Image:
    """Convert ST_B10 DN to degrees Celsius and rename the band.

    Conversion: ``(DN × 0.00341802 + 149.0) − 273.15``
    """
    st_celsius = (
        image.select(_THERMAL_BAND)
        .multiply(_SCALE_FACTOR)
        .add(_OFFSET)
        .add(_KELVIN_TO_CELSIUS)
        .rename("surface_temp_celsius")
    )
    return st_celsius.copyProperties(image, ["system:time_start"])


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def get_thermal_collection(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
) -> ee.ImageCollection:
    """Return a merged, cloud-masked, Celsius-converted Landsat 8+9 collection.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest.
    start_date, end_date : str
        ISO date strings.

    Returns
    -------
    ee.ImageCollection
        Each image has one band: ``surface_temp_celsius`` (°C).
    """
    logger.info(
        "Fetching Landsat 8/9 thermal collection  %s → %s",
        start_date, end_date,
    )

    lc08 = (
        ee.ImageCollection(_LC08)
        .filterBounds(roi_geometry)
        .filterDate(start_date, end_date)
    )
    lc09 = (
        ee.ImageCollection(_LC09)
        .filterBounds(roi_geometry)
        .filterDate(start_date, end_date)
    )

    merged = lc08.merge(lc09).sort("system:time_start")
    processed = merged.map(apply_cloud_mask).map(_to_celsius)

    count = processed.size().getInfo()
    logger.info(
        "Landsat thermal collection contains %d image(s).", count
    )
    return processed


def get_surface_temp_image(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
) -> ee.Image:
    """Compute the cloud-masked mean surface temperature image (°C).

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest.
    start_date, end_date : str
        ISO date strings.

    Returns
    -------
    ee.Image
        Single-band mean ``surface_temp_celsius`` clipped to *roi_geometry*.
    """
    logger.info(
        "Computing mean Landsat surface-temperature image  %s → %s",
        start_date, end_date,
    )
    collection = get_thermal_collection(roi_geometry, start_date, end_date)
    if collection.size().getInfo() == 0:
        raise ValueError("no Landsat L2SP observations in the requested window")
    return collection.mean().clip(roi_geometry)


def get_thermal_timeseries(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
    scale: int = 30,
) -> List[Dict[str, Any]]:
    """Build a per-image time-series of mean surface temperature.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest.
    start_date, end_date : str
        ISO date strings.
    scale : int, optional
        Spatial resolution in metres for the reducer.  Defaults to 30.

    Returns
    -------
    list[dict]
        Each dict: ``{"date": "YYYY-MM-DD", "mean_surface_temp_celsius": float}``.
    """
    logger.info(
        "Building Landsat thermal time-series  %s → %s  (scale=%d m)",
        start_date, end_date, scale,
    )

    collection = get_thermal_collection(roi_geometry, start_date, end_date)

    def _extract_mean(image: ee.Image) -> ee.Feature:
        stats = image.reduceRegion(
            reducer=ee.Reducer.mean(),
            geometry=roi_geometry,
            scale=scale,
            bestEffort=True,
        )
        return ee.Feature(None, {
            "date": ee.Date(image.get("system:time_start")).format("YYYY-MM-dd"),
            "mean_surface_temp_celsius": stats.get("surface_temp_celsius"),
        })

    ts_fc = collection.map(_extract_mean)

    try:
        features = ts_fc.getInfo()["features"]
        timeseries = [
            {
                "date": f["properties"]["date"],
                "mean_surface_temp_celsius": f["properties"].get(
                    "mean_surface_temp_celsius"
                ),
            }
            for f in features
        ]
        logger.info(
            "Landsat thermal time-series has %d record(s).", len(timeseries)
        )
        return timeseries
    except Exception as exc:
        logger.error("Failed to build Landsat thermal time-series: %s", exc)
        return []
