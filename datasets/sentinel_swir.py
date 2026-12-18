"""
datasets/sentinel_swir.py — Sentinel-2 SWIR hotspot detection.

Uses the COPERNICUS/S2_SR_HARMONIZED collection to compute a Normalized
Hotspot Index (NHI) from the B11 and B12 SWIR bands, then thresholds the
result to produce a binary hotspot mask.

    NHI = (B12 − B11) / (B12 + B11)

Cloud/shadow masking uses the Scene Classification Layer (SCL).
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
_COLLECTION_ID: str = config.SENTINEL2_COLLECTION  # COPERNICUS/S2_SR_HARMONIZED
_B11: str = "B11"   # SWIR-1 (1610 nm)
_B12: str = "B12"   # SWIR-2 (2190 nm)
_SCL: str = "SCL"   # Scene Classification Layer

# SCL classes to mask out:
#   3 = Cloud shadow, 8 = Cloud medium probability,
#   9 = Cloud high probability, 10 = Thin cirrus
_BAD_SCL_CLASSES = [0, 1, 3, 7, 8, 9, 10, 11]


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _apply_scl_mask(image: ee.Image) -> ee.Image:
    """Mask clouds and cloud shadows using the SCL band.

    Keeps pixels where SCL is NOT in ``_BAD_SCL_CLASSES``.
    """
    scl = image.select(_SCL)
    mask = ee.Image(1)
    for cls in _BAD_SCL_CLASSES:
        mask = mask.And(scl.neq(cls))
    return image.updateMask(mask)


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def get_swir_collection(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
    max_cloud_pct: int = 30,
) -> ee.ImageCollection:
    """Return a cloud-masked Sentinel-2 SR collection filtered to the ROI.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest.
    start_date, end_date : str
        ISO date strings.
    max_cloud_pct : int, optional
        Maximum scene-level cloud percentage to include.  Defaults to 30.

    Returns
    -------
    ee.ImageCollection
        SCL-masked images with all original bands.
    """
    logger.info(
        "Fetching Sentinel-2 SWIR collection  %s → %s  (max cloud %d%%)",
        start_date, end_date, max_cloud_pct,
    )

    collection = (
        ee.ImageCollection(_COLLECTION_ID)
        .filterBounds(roi_geometry)
        .filterDate(start_date, end_date)
        .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", max_cloud_pct))
        .map(_apply_scl_mask)
    )

    count = collection.size().getInfo()
    logger.info("Sentinel-2 SWIR collection contains %d image(s).", count)
    return collection


def compute_nhi(image: ee.Image) -> ee.Image:
    """Compute the Normalized Hotspot Index (NHI) for a single image.

    .. math::

        NHI = \\frac{B12 - B11}{B12 + B11}

    Parameters
    ----------
    image : ee.Image
        A Sentinel-2 image containing B11 and B12 bands.

    Returns
    -------
    ee.Image
        Single-band image ``NHI`` with values in [−1, 1].
    """
    b11 = image.select(_B11).toFloat()
    b12 = image.select(_B12).toFloat()
    nhi = b12.subtract(b11).divide(b12.add(b11)).rename("NHI")
    return nhi.copyProperties(image, ["system:time_start"])


def detect_hotspots(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
    nhi_threshold: float = 0.5,
) -> ee.Image:
    """Produce a binary hotspot mask from Sentinel-2 SWIR data.

    Steps:

    1. Retrieve cloud-masked Sentinel-2 collection.
    2. Compute NHI for every image.
    3. Take the temporal **maximum** NHI composite.
    4. Threshold at *nhi_threshold* to produce a binary mask.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest.
    start_date, end_date : str
        ISO date strings.
    nhi_threshold : float, optional
        NHI value above which a pixel is classified as a hotspot.
        Defaults to 0.5.

    Returns
    -------
    ee.Image
        Binary mask (1 = hotspot, 0 = background) clipped to
        *roi_geometry*.  Band name: ``hotspot``.
    """
    logger.info(
        "Detecting Sentinel-2 SWIR hotspots  %s → %s  (NHI > %.2f)",
        start_date, end_date, nhi_threshold,
    )

    collection = get_swir_collection(roi_geometry, start_date, end_date)
    if collection.size().getInfo() == 0:
        raise ValueError("no cloud-qualified Sentinel-2 observations in the requested window")
    nhi_collection = collection.map(compute_nhi)

    max_nhi = nhi_collection.max().clip(roi_geometry)
    hotspot_mask = max_nhi.gt(nhi_threshold).rename("hotspot")

    logger.info("Hotspot detection complete.")
    return hotspot_mask


def get_nhi_timeseries(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
    scale: int = 20,
) -> List[Dict[str, Any]]:
    """Build a per-image time-series of mean NHI within the ROI.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest.
    start_date, end_date : str
        ISO date strings.
    scale : int, optional
        Spatial resolution in metres for the reducer.  Defaults to 20
        (Sentinel-2 SWIR native).

    Returns
    -------
    list[dict]
        Each dict: ``{"date": "YYYY-MM-DD", "mean_nhi": float}``.
    """
    logger.info(
        "Building Sentinel-2 NHI time-series  %s → %s  (scale=%d m)",
        start_date, end_date, scale,
    )

    collection = get_swir_collection(roi_geometry, start_date, end_date)
    nhi_collection = collection.map(compute_nhi)

    def _extract_mean(image: ee.Image) -> ee.Feature:
        stats = image.reduceRegion(
            reducer=ee.Reducer.mean(),
            geometry=roi_geometry,
            scale=scale,
            bestEffort=True,
        )
        return ee.Feature(None, {
            "date": ee.Date(image.get("system:time_start")).format("YYYY-MM-dd"),
            "mean_nhi": stats.get("NHI"),
        })

    ts_fc = nhi_collection.map(_extract_mean)

    try:
        features = ts_fc.getInfo()["features"]
        timeseries = [
            {
                "date": f["properties"]["date"],
                "mean_nhi": f["properties"].get("mean_nhi"),
            }
            for f in features
        ]
        logger.info("NHI time-series has %d record(s).", len(timeseries))
        return timeseries
    except Exception as exc:
        logger.error("Failed to build NHI time-series: %s", exc)
        return []
