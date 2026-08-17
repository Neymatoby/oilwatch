"""
datasets/modis_thermal.py — MODIS Land Surface Temperature (MOD11A1) access.

Wraps the MODIS/061/MOD11A1 collection on Google Earth Engine to retrieve,
filter, and compute statistics from daytime Land Surface Temperature (LST)
imagery.  Values are converted from raw DN to degrees Celsius using the
official scale factor (0.02) and a −273.15 K→°C offset.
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
_COLLECTION_ID: str = config.MODIS_LST_COLLECTION  # "MODIS/061/MOD11A1"
_LST_BAND: str = "LST_Day_1km"
_QC_BAND: str = "QC_Day"
_SCALE_FACTOR: float = 0.02        # DN × 0.02 → Kelvin
_KELVIN_OFFSET: float = -273.15    # K → °C


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _apply_qc_and_convert(image: ee.Image) -> ee.Image:
    """Apply quality-control filtering and convert LST to Celsius.

    QC filtering keeps only pixels whose two least-significant bits of
    ``QC_Day`` equal 0 (good quality) or 1 (other quality).  Then the
    DN is multiplied by the scale factor and offset to yield °C.

    The result retains the original image's timestamp metadata.
    """
    qc = image.select(_QC_BAND)
    # Bits 0–1: retain 00 (good) and 01 (produced with documented QA).
    # The separate error mask below still limits estimated LST error to <=1 K;
    # this balances daily tropical-cloud coverage with defensible accuracy.
    mandatory_qa = qc.bitwiseAnd(3).lte(1)
    # Bits 6–7: LST error <= 1 K (00). This is the strictest advertised bin.
    lst_error = qc.rightShift(6).bitwiseAnd(3).eq(0)
    qc_mask = mandatory_qa.And(lst_error)

    lst_kelvin = (
        image.select(_LST_BAND)
        .multiply(_SCALE_FACTOR)
    )
    lst_celsius = lst_kelvin.add(_KELVIN_OFFSET).rename("LST_Celsius")

    return (
        lst_celsius
        .updateMask(qc_mask)
        .copyProperties(image, ["system:time_start"])
    )


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def get_lst_collection(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
) -> ee.ImageCollection:
    """Return a QC-filtered, Celsius-converted MODIS LST ImageCollection.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest.
    start_date, end_date : str
        ISO date strings.

    Returns
    -------
    ee.ImageCollection
        Each image has a single band ``LST_Celsius`` (°C).
    """
    logger.info(
        "Fetching MODIS LST collection  %s → %s", start_date, end_date
    )

    collection = (
        ee.ImageCollection(_COLLECTION_ID)
        .filterBounds(roi_geometry)
        .filterDate(start_date, end_date)
        .map(_apply_qc_and_convert)
    )

    count = collection.size().getInfo()
    logger.info("MODIS LST collection contains %d image(s).", count)
    return collection


def get_mean_lst_image(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
) -> ee.Image:
    """Compute the temporal mean LST image (°C) over the date range.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest.
    start_date, end_date : str
        ISO date strings.

    Returns
    -------
    ee.Image
        Single-band image ``LST_Celsius`` representing the mean LST
        over the requested period and clipped to *roi_geometry*.
    """
    logger.info(
        "Computing mean MODIS LST image  %s → %s", start_date, end_date
    )
    collection = get_lst_collection(roi_geometry, start_date, end_date)
    return collection.mean().clip(roi_geometry)


def get_lst_timeseries(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
    scale: int = 1000,
) -> List[Dict[str, Any]]:
    """Build a time-series of mean LST values within *roi_geometry*.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest.
    start_date, end_date : str
        ISO date strings.
    scale : int, optional
        Spatial resolution in metres for the reducer.  Defaults to 1000
        (native MODIS resolution).

    Returns
    -------
    list[dict]
        Each dict: ``{"date": "YYYY-MM-DD", "mean_lst_celsius": float}``.
    """
    logger.info(
        "Building MODIS LST time-series  %s → %s  (scale=%d m)",
        start_date, end_date, scale,
    )

    collection = get_lst_collection(roi_geometry, start_date, end_date)

    def _extract_mean(image: ee.Image) -> ee.Feature:
        """Reduce a single image to its mean LST within the ROI."""
        stats = image.reduceRegion(
            reducer=ee.Reducer.mean(),
            geometry=roi_geometry,
            scale=scale,
            bestEffort=True,
        )
        return ee.Feature(None, {
            "date": ee.Date(image.get("system:time_start")).format("YYYY-MM-dd"),
            "mean_lst_celsius": stats.get("LST_Celsius"),
        })

    # ImageCollection.map must return Images; using a List map allows each
    # image to become a Feature and avoids a deferred server-side type error.
    image_list = collection.toList(collection.size())
    ts_fc = ee.FeatureCollection(image_list.map(lambda image: _extract_mean(ee.Image(image))))

    try:
        features = ts_fc.getInfo()["features"]
        timeseries = [
            {
                "date": f["properties"]["date"],
                "mean_lst_celsius": f["properties"].get("mean_lst_celsius"),
            }
            for f in features
        ]
        logger.info("MODIS LST time-series has %d record(s).", len(timeseries))
        return timeseries
    except Exception as exc:
        logger.error("Failed to build MODIS LST time-series: %s", exc)
        return []
