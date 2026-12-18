"""
datasets/sentinel_leak.py — Sentinel-2 multi-spectral pipeline leak detection.

Uses the COPERNICUS/S2_SR_HARMONIZED collection to compute water masks,
hydrocarbon discoloration indices, SWIR flare anomalies, and vegetation
stress indicators.  Produces vector GeoJSON search-buffer polygons for
drone dispatch.

Detection classes
-----------------
1. **SWIR anomaly** — spatial B12 outlier; source and combustion unconfirmed
2. **Water Discoloration** — spectral color anomaly, including sediment and other look-alikes
   via NDRGI > threshold AND OSI > threshold within the NDWI water mask
3. **Vegetation Stress** — Mangrove / riparian die-off (low NDVI) within
   50 m of water bodies; cause requires independent investigation
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

import ee

import config

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
_COLLECTION_ID: str = config.SENTINEL2_COLLECTION  # COPERNICUS/S2_SR_HARMONIZED
_BAD_SCL_CLASSES = [0, 1, 3, 7, 8, 9, 10, 11]  # Cloud shadow, medium/high cloud, thin cirrus


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _apply_scl_mask(image: ee.Image) -> ee.Image:
    """Mask clouds and cloud shadows using the SCL band."""
    scl = image.select("SCL")
    mask = ee.Image(1)
    for cls in _BAD_SCL_CLASSES:
        mask = mask.And(scl.neq(cls))
    return image.updateMask(mask)


# ---------------------------------------------------------------------------
# Collection access
# ---------------------------------------------------------------------------

def get_leak_collection(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
    max_cloud_pct: int = 35,
) -> ee.ImageCollection:
    """Return a cloud-masked Sentinel-2 SR collection filtered to the ROI.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest.
    start_date, end_date : str
        ISO date strings.
    max_cloud_pct : int, optional
        Maximum scene-level cloud percentage to include.  Defaults to 35.

    Returns
    -------
    ee.ImageCollection
        SCL-masked images with all original bands.
    """
    logger.info(
        "Fetching Sentinel-2 leak-detection collection  %s → %s  (max cloud %d%%)",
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
    logger.info("Sentinel-2 leak collection contains %d image(s).", count)
    return collection


# ---------------------------------------------------------------------------
# Spectral index computation
# ---------------------------------------------------------------------------

def compute_leak_indicators(image: ee.Image) -> ee.Image:
    """Compute all spectral indices needed for leak detection on a single image.

    Returns an image with bands: NDWI, NDRGI, OSI, NDVI, B12.
    """
    ndwi = image.normalizedDifference(["B3", "B8"]).rename("NDWI")
    ndrgi = image.normalizedDifference(["B4", "B3"]).rename("NDRGI")
    osi = (image.select("B3").add(image.select("B4"))
           .divide(image.select("B2"))).rename("OSI")
    ndvi = image.normalizedDifference(["B8", "B4"]).rename("NDVI")
    b12 = image.select("B12").toFloat().rename("SWIR2")

    return (ndwi.addBands(ndrgi)
            .addBands(osi)
            .addBands(ndvi)
            .addBands(b12)
            .copyProperties(image, ["system:time_start"]))


# ---------------------------------------------------------------------------
# Core detection API
# ---------------------------------------------------------------------------

def detect_leak_candidates(
    roi_geometry: ee.Geometry,
    start_date: str,
    end_date: str,
    thresholds: Optional[config.PipelineLeakThresholds] = None,
) -> Dict[str, Any]:
    """Detect pipeline leak candidates from Sentinel-2 L2A via GEE.

    Runs three detection algorithms on the cleanest available scene:

    1. **Flare** — SWIR B12 > mean + ``swir_flare_sigma`` × std
    2. **Water discoloration** — NDRGI > threshold AND OSI > threshold
       within the NDWI water mask
    3. **Vegetation stress** — NDVI < threshold within buffer of water

    Each detected cluster centroid is buffered to create a circular
    search polygon for drone dispatch.

    Parameters
    ----------
    roi_geometry : ee.Geometry
        Region of interest (typically site buffer geometry).
    start_date, end_date : str
        ISO date strings.
    thresholds : PipelineLeakThresholds or None
        Detection thresholds.  Defaults to ``config.LEAK_THRESHOLDS``.

    Returns
    -------
    dict
        ``{"summary": {...}, "geojson": {...}, "scene_id": str,
        "scene_date": str}``
    """
    if thresholds is None:
        thresholds = config.LEAK_THRESHOLDS

    logger.info(
        "Running pipeline leak detection  %s → %s  "
        "(NDRGI>%.2f, OSI>%.1f, NDVI<%.2f, SWIR %.1fσ, buffer=%dm)",
        start_date, end_date,
        thresholds.ndrgi_spill_min, thresholds.osi_spill_min,
        thresholds.ndvi_stress_max, thresholds.swir_flare_sigma,
        thresholds.drone_buffer_m,
    )

    collection = get_leak_collection(roi_geometry, start_date, end_date, max_cloud_pct=35)
    scene_count = collection.size().getInfo()

    if scene_count == 0:
        # Broaden cloud tolerance
        logger.warning("No scenes at ≤35%% cloud cover; broadening to 60%%.")
        collection = get_leak_collection(roi_geometry, start_date, end_date, max_cloud_pct=60)
        scene_count = collection.size().getInfo()

    if scene_count == 0:
        logger.error("No Sentinel-2 scenes found for leak detection.")
        return {
            "summary": {"status": "no_data", "total_alerts": 0},
            "geojson": {"type": "FeatureCollection", "features": []},
            "scene_id": None,
            "scene_date": None,
        }

    # Select on local valid coverage, not whole-tile cloud percentage alone.
    def local_quality(image):
        valid = image.select("B4").mask().unmask(0).reduceRegion(
            ee.Reducer.mean(), roi_geometry, 20, maxPixels=1e7).get("B4")
        return image.set("local_valid_fraction", valid)
    qualified = collection.map(local_quality).filter(ee.Filter.gte("local_valid_fraction", .5))
    if qualified.size().getInfo() == 0:
        return {"summary": {"status": "no_data", "total_alerts": 0,
                "reason": "No scene with at least 50% locally valid support; unobservable, not negative"},
                "geojson": {"type": "FeatureCollection", "features": []}, "scene_id": None, "scene_date": None}
    s2 = qualified.sort("system:time_start", False).first().clip(roi_geometry)
    scene_id = s2.get("system:index").getInfo()
    scene_time = s2.get("system:time_start").getInfo()

    from datetime import datetime, timezone
    scene_date = datetime.fromtimestamp(
        scene_time / 1000, tz=timezone.utc
    ).strftime("%Y-%m-%d %H:%M:%S UTC")

    logger.info("Using scene %s (acquired %s).", scene_id, scene_date)

    # --- 1. Water mask (NDWI) ---
    ndwi = s2.normalizedDifference(["B3", "B8"]).rename("NDWI")
    water_mask = ndwi.gt(0.0)

    # --- 2. Flare detection (SWIR B12 anomaly) ---
    b12 = s2.select("B12")
    stats = b12.reduceRegion(
        reducer=ee.Reducer.mean().combine(ee.Reducer.stdDev(), "", True),
        geometry=roi_geometry,
        scale=20,
        maxPixels=1e7,
    )
    materialized_stats = stats.getInfo()
    if materialized_stats.get("B12_mean") is None or materialized_stats.get("B12_stdDev") is None:
        return {"summary": {"status": "no_data", "total_alerts": 0, "reason": "No locally valid SWIR support"},
                "geojson": {"type": "FeatureCollection", "features": []}, "scene_id": scene_id, "scene_date": scene_date}
    b12_mean = ee.Number(stats.get("B12_mean"))
    b12_std = ee.Number(stats.get("B12_stdDev"))
    flare_thresh = b12_mean.add(b12_std.multiply(thresholds.swir_flare_sigma))
    flare_mask = b12.gt(flare_thresh)

    # --- 3. Water discoloration (NDRGI + OSI on water) ---
    ndrgi = s2.normalizedDifference(["B4", "B3"]).rename("NDRGI")
    osi = (s2.select("B3").add(s2.select("B4"))
           .divide(s2.select("B2"))).rename("OSI")
    discoloration_mask = (
        ndrgi.gt(thresholds.ndrgi_spill_min)
        .And(osi.gt(thresholds.osi_spill_min))
        .And(water_mask)
    )

    # --- 4. Vegetation stress near water ---
    ndvi = s2.normalizedDifference(["B8", "B4"]).rename("NDVI")
    water_buffer = water_mask.focal_max(
        thresholds.ndvi_stress_water_buffer_m, "circle", "meters"
    )
    veg_stress_mask = (
        ndvi.lt(thresholds.ndvi_stress_max)
        .And(ndvi.gt(0.0))
        .And(water_buffer)
        .And(water_mask.Not())
    )

    # --- Convert masks → vector centroids → buffered polygons ---
    buffer_m = max(50.0, thresholds.drone_buffer_m)

    def _mask_to_buffered_fc(
        mask: ee.Image, alert_type: str, priority: int,
    ) -> ee.FeatureCollection:
        vecs = mask.selfMask().reduceToVectors(
            geometry=roi_geometry,
            scale=20,
            geometryType="polygon",
            eightConnected=True,
            maxPixels=1e7,
            bestEffort=True,
        )
        return vecs.map(lambda f: f.set({
            "type": alert_type,
            "search_priority": priority,
            "scene_id": scene_id,
            "scene_date": scene_date,
            "buffer_radius_m": buffer_m,
            "cause": "unknown", "evidence_channel": "optical_screening",
            "confidence": "unvalidated", "source_resolution_m": 20,
            "search_geometry": "observed_cluster_footprint_plus_provisional_buffer",
            "local_valid_fraction": s2.get("local_valid_fraction"),
            "caution": "Spectral anomaly is not proof of combustion, gas, oil or equipment damage.",
        }).buffer(buffer_m))

    flare_fc = _mask_to_buffered_fc(flare_mask, "swir_anomaly", 1)
    spill_fc = _mask_to_buffered_fc(discoloration_mask, "water_discoloration", 2)
    veg_fc = _mask_to_buffered_fc(veg_stress_mask, "vegetation_stress", 3)

    all_alerts = flare_fc.merge(spill_fc).merge(veg_fc)

    # Materialise
    geojson_output = all_alerts.getInfo()
    features = geojson_output.get("features", [])

    flare_count = sum(1 for f in features if f["properties"].get("type") == "swir_anomaly")
    spill_count = sum(1 for f in features if f["properties"].get("type") == "water_discoloration")
    veg_count = sum(1 for f in features if f["properties"].get("type") == "vegetation_stress")

    summary = {
        "status": "success",
        "scene_id": scene_id,
        "scene_date": scene_date,
        "search_buffer_m": buffer_m,
        "total_alerts": len(features),
        "flares": 0,  # Compatibility: no confirmed flare classification.
        "swir_anomalies": flare_count,
        "cause": "unknown",
        "confidence": "unvalidated",
        "water_discoloration": spill_count,
        "vegetation_stress": veg_count,
    }

    logger.info(
        "Leak detection complete: %d flares, %d discolorations, %d veg-stress → %d total alerts.",
        flare_count, spill_count, veg_count, len(features),
    )

    return {
        "summary": summary,
        "geojson": geojson_output,
        "scene_id": scene_id,
        "scene_date": scene_date,
    }
