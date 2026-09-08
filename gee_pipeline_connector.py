"""
gee_pipeline_connector.py — Google Earth Engine Sentinel-2 L2A Pipeline & Wellhead Analyzer.

Part of the Oil Rig Monitor project (C:\\oil-rig-monitor).

Capabilities:
1. Automated Sentinel-2 L2A data acquisition via GEE (COPERNICUS/S2_SR_HARMONIZED)
2. Multi-temporal SWIR analysis to detect and map nearby wellheads and flaring infrastructure
3. Pipeline leak identification (thermal flares, water discoloration, vegetation stress)
4. Georeferenced 10-meter search buffer polygon generation for drone dispatch (GeoJSON)
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import ee

import auth
import config

logger = logging.getLogger(__name__)

# Cloud mask for Sentinel-2 SR via Scene Classification Layer (SCL)
BAD_SCL_CLASSES = [3, 8, 9, 10]  # Cloud shadow, medium/high cloud, thin cirrus


def _mask_s2_clouds(image: ee.Image) -> ee.Image:
    """Mask clouds and cloud shadows in Sentinel-2 SR using the SCL band."""
    scl = image.select("SCL")
    mask = ee.Image(1)
    for cls in BAD_SCL_CLASSES:
        mask = mask.And(scl.neq(cls))
    return image.updateMask(mask)


def ensure_gee_authenticated() -> bool:
    """Ensure Earth Engine client is initialized using existing credentials."""
    try:
        ee.Number(1).getInfo()
        return True
    except Exception:
        return auth.authenticate_gee()


def get_s2_l2a_collection(
    roi: ee.Geometry,
    start_date: str,
    end_date: str,
    max_cloud_pct: int = 35,
) -> ee.ImageCollection:
    """Query cloud-masked Sentinel-2 L2A collection from GEE."""
    return (
        ee.ImageCollection(config.SENTINEL2_COLLECTION)
        .filterBounds(roi)
        .filterDate(start_date, end_date)
        .filter(ee.Filter.lt("CLOUDY_PIXEL_PERCENTAGE", max_cloud_pct))
        .map(_mask_s2_clouds)
    )


def map_nearby_wellheads_swir(
    center_lat: float = 4.597136,
    center_lon: float = 6.855383,
    radius_km: float = 5.0,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    output_dir: Optional[str] = None,
) -> Dict[str, Any]:
    """Perform multi-temporal SWIR analysis to map persistent wellheads,
    flow stations, and flaring points along the pipeline corridor.
    """
    ensure_gee_authenticated()

    if not end_date:
        end_date = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    if not start_date:
        start_date = (datetime.now(timezone.utc) - timedelta(days=365)).strftime("%Y-%m-%d")

    logger.info(
        "Running multi-temporal SWIR wellhead mapping around (%.6f, %.6f) r=%.1fkm from %s to %s",
        center_lat, center_lon, radius_km, start_date, end_date
    )

    center_point = ee.Geometry.Point([center_lon, center_lat])
    roi = center_point.buffer(radius_km * 1000)

    s2_col = get_s2_l2a_collection(roi, start_date, end_date, max_cloud_pct=40)
    img_count = s2_col.size().getInfo()
    logger.info("Found %d cloud-screened Sentinel-2 scenes over time window.", img_count)

    if img_count == 0:
        return {"error": "No cloud-free Sentinel-2 scenes found in date range."}

    swir_bands = s2_col.select(["B11", "B12"])
    p95_swir = swir_bands.reduce(ee.Reducer.percentile([95]))

    b12_p95 = p95_swir.select("B12_p95")
    b11_p95 = p95_swir.select("B11_p95")
    nhi_p95 = b12_p95.subtract(b11_p95).divide(b12_p95.add(b11_p95)).rename("NHI_p95")

    def _is_flare(img):
        return img.select("B12").gt(3000).rename("flare_flag")

    flare_frequency = s2_col.map(_is_flare).sum().rename("flare_frequency")

    # Persistent thermal cluster mask
    wellhead_mask = (b12_p95.gt(2400)).Or(nhi_p95.gt(0.0).And(b12_p95.gt(2000)))

    vectors = wellhead_mask.selfMask().reduceToVectors(
        geometry=roi,
        scale=20,
        geometryType="centroid",
        eightConnected=True,
        maxPixels=1e8,
        bestEffort=True,
    )

    samples = vectors.map(
        lambda feat: feat.set({
            "b12_max": b12_p95.reduceRegion(ee.Reducer.mean(), feat.geometry().buffer(30), 20).get("B12_p95"),
            "flare_events": flare_frequency.reduceRegion(ee.Reducer.max(), feat.geometry().buffer(30), 20).get("flare_frequency"),
        })
    )

    vector_info = samples.getInfo()
    features = vector_info.get("features", [])
    logger.info("Identified %d candidate wellhead/hotspot clusters.", len(features))

    results = []
    for feat in features:
        geom = feat.get("geometry", {})
        coords = geom.get("coordinates", [])
        if not coords or len(coords) < 2:
            continue
        lon, lat = coords[0], coords[1]

        d_lat = math.radians(lat - center_lat)
        d_lon = math.radians(lon - center_lon)
        a = (math.sin(d_lat / 2) ** 2 +
             math.cos(math.radians(center_lat)) * math.cos(math.radians(lat)) *
             math.sin(d_lon / 2) ** 2)
        dist_m = 6371000 * 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))

        y = math.sin(d_lon) * math.cos(math.radians(lat))
        x = (math.cos(math.radians(center_lat)) * math.sin(math.radians(lat)) -
             math.sin(math.radians(center_lat)) * math.cos(math.radians(lat)) * math.cos(d_lon))
        bearing_deg = (math.degrees(math.atan2(y, x)) + 360) % 360

        props = feat.get("properties", {})
        b12_val = props.get("b12_max") or 0.0
        flare_events = props.get("flare_events") or 0

        classification = "Wellhead / Flow Station"
        if flare_events >= 3:
            classification = "Active Gas Flaring Wellhead"
        elif dist_m < 500:
            classification = "Nearby Wellhead Pad / Pipeline Junction"

        results.append({
            "lat": round(lat, 6),
            "lon": round(lon, 6),
            "distance_meters": round(dist_m, 1),
            "bearing_degrees": round(bearing_deg, 1),
            "classification": classification,
            "b12_swir_p95": round(float(b12_val), 1) if b12_val else None,
            "flare_event_count": int(flare_events) if flare_events else 0,
        })

    results.sort(key=lambda x: x["distance_meters"])

    report = {
        "reference_point": {"lat": center_lat, "lon": center_lon},
        "search_radius_km": radius_km,
        "date_range": {"start": start_date, "end": end_date},
        "scenes_analyzed": img_count,
        "total_wellhead_clusters_found": len(results),
        "wellheads": results,
    }

    if output_dir:
        out_path = Path(output_dir)
        out_path.mkdir(parents=True, exist_ok=True)
        json_file = out_path / "nearby_wellheads_swir.json"
        with open(json_file, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2)

        geojson_feats = []
        for w in results:
            geojson_feats.append({
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [w["lon"], w["lat"]]},
                "properties": w,
            })
        geojson_file = out_path / "nearby_wellheads_swir.geojson"
        with open(geojson_file, "w", encoding="utf-8") as f:
            json.dump({"type": "FeatureCollection", "features": geojson_feats}, f, indent=2)
        logger.info("Saved wellhead mapping to %s and %s", json_file, geojson_file)

    return report


def identify_pipeline_leak_areas(
    center_lat: float = 4.597136,
    center_lon: float = 6.855383,
    buffer_km: float = 5.0,
    search_buffer_m: float = 10.0,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    output_dir: Optional[str] = None,
) -> Dict[str, Any]:
    """Query latest Sentinel-2 L2A scene via GEE, identify leak anomalies,
    and generate 10-meter search buffer polygons for drone dispatch.
    """
    ensure_gee_authenticated()

    if not end_date:
        end_date = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    if not start_date:
        start_date = (datetime.now(timezone.utc) - timedelta(days=30)).strftime("%Y-%m-%d")

    logger.info(
        "Identifying leak areas around (%.6f, %.6f) buffer=%.1fkm from %s to %s",
        center_lat, center_lon, buffer_km, start_date, end_date
    )

    center_point = ee.Geometry.Point([center_lon, center_lat])
    roi = center_point.buffer(buffer_km * 1000)

    s2_col = get_s2_l2a_collection(roi, start_date, end_date, max_cloud_pct=30)
    scene_count = s2_col.size().getInfo()

    if scene_count == 0:
        logger.warning("No low-cloud Sentinel-2 scenes found in the last 30 days. Broadening cloud filter to 60%%.")
        s2_col = get_s2_l2a_collection(roi, start_date, end_date, max_cloud_pct=60)
        scene_count = s2_col.size().getInfo()

    if scene_count == 0:
        return {"error": "No Sentinel-2 imagery available in given date range."}

    s2 = s2_col.sort("CLOUDY_PIXEL_PERCENTAGE").first().clip(roi)
    scene_id = s2.get("system:index").getInfo()
    scene_time = s2.get("system:time_start").getInfo()
    scene_date = datetime.fromtimestamp(scene_time / 1000, tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")

    logger.info("Using Sentinel-2 scene: %s (Acquired: %s)", scene_id, scene_date)

    # 1. Water Mask: NDWI = (B3 - B8) / (B3 + B8)
    ndwi = s2.normalizedDifference(["B3", "B8"]).rename("NDWI")
    water_mask = ndwi.gt(0.0)

    # 2. Flare Anomaly (SWIR B12 > mean + 3*std)
    b12 = s2.select("B12")
    stats = b12.reduceRegion(
        reducer=ee.Reducer.mean().combine(ee.Reducer.stdDev(), "", True),
        geometry=roi,
        scale=20,
        maxPixels=1e7
    )
    b12_mean = ee.Number(stats.get("B12_mean"))
    b12_std = ee.Number(stats.get("B12_stdDev"))
    flare_thresh = b12_mean.add(b12_std.multiply(3.0))
    flare_mask = b12.gt(flare_thresh)

    # 3. Water Discoloration / Orange Plumes (NDRGI on water)
    ndrgi = s2.normalizedDifference(["B4", "B3"]).rename("NDRGI")
    osi = s2.select("B3").add(s2.select("B4")).divide(s2.select("B2")).rename("OSI")
    discoloration_mask = ndrgi.gt(0.12).And(osi.gt(1.5)).And(water_mask)

    # 4. Vegetation Stress near water (NDVI < 0.2 within 50m of water)
    ndvi = s2.normalizedDifference(["B8", "B4"]).rename("NDVI")
    water_buffer_50m = water_mask.focal_max(50, "circle", "meters")
    veg_stress_mask = ndvi.lt(0.25).And(ndvi.gt(0.0)).And(water_buffer_50m).And(water_mask.Not())

    def _mask_to_points(mask: ee.Image, alert_type: str, priority: int) -> ee.FeatureCollection:
        vecs = mask.selfMask().reduceToVectors(
            geometry=roi,
            scale=10,
            geometryType="centroid",
            eightConnected=True,
            maxPixels=1e7,
            bestEffort=True
        )
        return vecs.map(lambda f: f.set({
            "type": alert_type,
            "search_priority": priority,
            "scene_id": scene_id,
            "scene_date": scene_date,
            "buffer_radius_m": search_buffer_m,
        }))

    flare_fc = _mask_to_points(flare_mask, "flare", 1)
    spill_fc = _mask_to_points(discoloration_mask, "water_discoloration", 2)
    veg_fc = _mask_to_points(veg_stress_mask, "vegetation_stress", 3)

    all_alerts = flare_fc.merge(spill_fc).merge(veg_fc)
    buffered_alerts = all_alerts.map(lambda f: f.buffer(search_buffer_m))

    geojson_output = buffered_alerts.getInfo()
    features = geojson_output.get("features", [])

    flare_count = sum(1 for f in features if f["properties"].get("type") == "flare")
    spill_count = sum(1 for f in features if f["properties"].get("type") == "water_discoloration")
    veg_count = sum(1 for f in features if f["properties"].get("type") == "vegetation_stress")

    summary = {
        "status": "success",
        "scene_id": scene_id,
        "scene_date": scene_date,
        "search_buffer_m": search_buffer_m,
        "total_alerts": len(features),
        "flares": flare_count,
        "water_discoloration": spill_count,
        "vegetation_stress": veg_count,
    }

    result = {
        "summary": summary,
        "geojson": geojson_output,
    }

    if output_dir:
        out_path = Path(output_dir)
        out_path.mkdir(parents=True, exist_ok=True)
        geojson_file = out_path / "tantita_leak_search_buffers.geojson"
        summary_file = out_path / "tantita_leak_summary.json"

        with open(geojson_file, "w", encoding="utf-8") as f:
            json.dump(geojson_output, f, indent=2)
        with open(summary_file, "w", encoding="utf-8") as f:
            json.dump(summary, f, indent=2)

        logger.info("Saved search buffer GeoJSON to %s", geojson_file)

    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="GEE Pipeline & Wellhead Analyzer")
    parser.add_argument("--task", choices=["find_wellheads", "detect_leaks", "all"], default="all")
    parser.add_argument("--lat", type=float, default=4.597136, help="Reference latitude")
    parser.add_argument("--lon", type=float, default=6.855383, help="Reference longitude")
    parser.add_argument("--radius-km", type=float, default=5.0, help="Search radius in km")
    parser.add_argument("--buffer", type=float, default=10.0, help="Search buffer radius in meters")
    parser.add_argument("--start", type=str, default=None, help="Start date YYYY-MM-DD")
    parser.add_argument("--end", type=str, default=None, help="End date YYYY-MM-DD")
    parser.add_argument("--out-dir", type=str, default="./output/tantita_analysis")

    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")

    if args.task in ["find_wellheads", "all"]:
        logger.info("=== STEP 1: Multi-Temporal SWIR Wellhead Mapping ===")
        wellheads = map_nearby_wellheads_swir(
            center_lat=args.lat,
            center_lon=args.lon,
            radius_km=args.radius_km,
            start_date=args.start,
            end_date=args.end,
            output_dir=args.out_dir,
        )
        print(f"\nFound {wellheads.get('total_wellhead_clusters_found', 0)} wellheads/facilities within {args.radius_km}km.")
        for w in wellheads.get("wellheads", [])[:10]:
            print(f" -> {w['classification']}: ({w['lat']}, {w['lon']}) at {w['distance_meters']}m bearing {w['bearing_degrees']} deg (Flares: {w['flare_event_count']})")

    if args.task in ["detect_leaks", "all"]:
        logger.info("\n=== STEP 2: Pipeline Leak Anomaly Detection + 10m Buffers ===")
        leaks = identify_pipeline_leak_areas(
            center_lat=args.lat,
            center_lon=args.lon,
            buffer_km=args.radius_km,
            search_buffer_m=args.buffer,
            output_dir=args.out_dir,
        )
        print(f"Scan complete: {leaks['summary']['total_alerts']} potential leak search zones generated.")
