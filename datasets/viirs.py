"""
datasets/viirs.py — VIIRS / FIRMS active-fire data access.

Provides helpers for the daily NASA LANCE Suomi-NPP VIIRS 375 m active-fire
raster product on Google Earth Engine.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

import ee
import pandas as pd

import config

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
_COLLECTION_ID: str = config.VIIRS_FIRES_COLLECTION  # "FIRMS"


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def get_active_fires(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
) -> ee.ImageCollection:
    """Return VIIRS 375 m daily fire rasters within the ROI/date range.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest geometry (point-buffer, polygon, etc.).
    start_date, end_date : str
        ISO-format date strings, e.g. ``"2026-05-01"``.

    Returns
    -------
    ee.FeatureCollection
        Each feature is a fire detection point with properties such as
        ``brightness``, ``confidence``, ``frp``, and ``acq_date``.
    """
    logger.info(
        "Querying FIRMS active fires  %s → %s", start_date, end_date
    )

    fires = (
        ee.ImageCollection(_COLLECTION_ID)
        .filterBounds(roi_geometry)
        .filterDate(start_date, end_date)
    )

    count = fires.size().getInfo()
    logger.info("FIRMS query returned %d fire detection(s).", count)
    return fires


def active_fires_to_dataframe(
    image_collection: ee.ImageCollection,
    roi_geometry: ee.Geometry,
    max_features: int = 50_000,
) -> pd.DataFrame:
    """Sample nominal/high-confidence VIIRS fire pixels to a DataFrame.

    Parameters
    ----------
    feature_collection : ee.FeatureCollection
        Output of :func:`get_active_fires`.
    max_features : int, optional
        Safety cap on the number of features to download.  Defaults to
        50 000.

    Returns
    -------
    pd.DataFrame
        Columns: ``latitude``, ``longitude``, ``brightness``,
        ``confidence``, ``frp``, ``acq_date``.
    """
    logger.info("Converting fire FeatureCollection to DataFrame …")

    try:
        def sample_image(image):
            fire = image.updateMask(image.select("confidence").gte(1))
            return fire.select(["Bright_ti4", "Bright_ti5", "confidence", "frp", "acq_epoch"]).sample(
                region=roi_geometry, scale=375, geometries=True, dropNulls=True,
            ).map(lambda f: f.set({"scene_id": image.get("system:index"),
                "observed_date": image.date().format("YYYY-MM-dd")}))
        # Keep acquisition-specific values; maxima of separate bands can describe
        # different passes and must not be combined into a fictitious observation.
        samples = ee.FeatureCollection(image_collection.map(sample_image).flatten()).limit(max_features+1)
        features: List[Dict[str, Any]] = samples.getInfo()["features"]
        if len(features) > max_features:
            raise ValueError("VIIRS observation safety limit exceeded; narrow the query")
    except Exception as exc:
        logger.error("Failed to fetch fire features: %s", exc)
        raise RuntimeError("VIIRS acquisition failed; unavailable is not zero detections") from exc

    rows: List[Dict[str, Any]] = []
    for feat in features:
        props = feat.get("properties", {})
        geom = feat.get("geometry", {})
        coords = geom.get("coordinates", [None, None])

        rows.append({
            "longitude": coords[0],
            "latitude": coords[1],
            "brightness": props.get("Bright_ti4"),
            "brightness_ti5": props.get("Bright_ti5"),
            "confidence": props.get("confidence"),
            "frp": props.get("frp"),
            "acq_date": props.get("observed_date"),
            "acq_epoch": props.get("acq_epoch"),
            "scene_id": props.get("scene_id"),
            "confidence_encoding": "gee_viirs",
        })

    df = pd.DataFrame(rows, columns=[
        "latitude", "longitude", "brightness", "brightness_ti5",
        "confidence", "frp", "acq_date", "acq_epoch", "scene_id", "confidence_encoding",
    ])
    logger.info("Converted %d fire detections to DataFrame.", len(df))
    return df


def get_fire_count_timeseries(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
) -> List[Dict[str, Any]]:
    """Build a daily fire-count time-series for *roi_geometry*.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest.
    start_date, end_date : str
        ISO date strings.

    Returns
    -------
    list[dict]
        Each dict has ``{"date": "YYYY-MM-DD", "fire_count": int}``.
    """
    logger.info(
        "Building daily fire-count time-series  %s → %s",
        start_date, end_date,
    )

    fires = get_active_fires(roi_geometry, start_date, end_date)

    # Create a list of dates to iterate
    start = ee.Date(start_date)
    end = ee.Date(end_date)
    n_days = end.difference(start, "day").round()

    def _count_for_day(day_offset: ee.Number) -> ee.Feature:
        """Count fires for a single day."""
        day_offset = ee.Number(day_offset)
        day_start = start.advance(day_offset, "day")
        day_end = day_start.advance(1, "day")
        daily = fires.filterDate(day_start, day_end).select("Bright_ti4").max()
        count = daily.gt(0).reduceRegion(
            reducer=ee.Reducer.sum(), geometry=roi_geometry, scale=375, bestEffort=True
        ).get("Bright_ti4")
        return ee.Feature(None, {
            "date": day_start.format("YYYY-MM-dd"),
            "fire_count": ee.Number(ee.Algorithms.If(count, count, 0)),
        })

    day_offsets = ee.List.sequence(0, n_days.subtract(1))
    daily_fc = ee.FeatureCollection(day_offsets.map(_count_for_day))

    try:
        result = daily_fc.getInfo()["features"]
        timeseries = [
            {
                "date": f["properties"]["date"],
                "fire_count": f["properties"]["fire_count"],
            }
            for f in result
        ]
        logger.info("Fire time-series has %d day(s).", len(timeseries))
        return timeseries
    except Exception as exc:
        logger.error("Failed to build fire time-series: %s", exc)
        return []
