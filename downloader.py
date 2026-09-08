"""
downloader.py — Orchestration pipeline for bulk satellite data acquisition.

Iterates over configured Nigerian oil-infrastructure sites, queries each
satellite dataset (VIIRS, MODIS, Landsat, Sentinel-2), and exports the
results to local GeoTIFF / CSV files under ``data/downloads/<site>/<dataset>/<date>/``.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional
import json

import ee

import config
from datasets import landsat_tirs, modis_thermal, sentinel_swir, viirs
from exporter import export_image_direct, export_table_to_drive

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _make_roi(site: config.SiteInfo) -> ee.Geometry:
    """Create a circular ROI geometry for a site (point + buffer in km)."""
    point = ee.Geometry.Point([site.lon, site.lat])
    return point.buffer(site.buffer_km * 1000)


def _today_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _site_output_dir(site_key: str, dataset: str, date_str: str) -> Path:
    """Return and create the output directory for a site / dataset / date."""
    out = config.OUTPUT_DIR / site_key / dataset / date_str
    out.mkdir(parents=True, exist_ok=True)
    return out


# ---------------------------------------------------------------------------
# Per-dataset download helpers
# ---------------------------------------------------------------------------

def _download_viirs(
    site_key: str,
    site: config.SiteInfo,
    roi: ee.Geometry,
    start: str,
    end: str,
) -> Dict[str, Any]:
    """Download VIIRS/FIRMS fire data for a single site."""
    logger.info("[%s] Downloading VIIRS fire data …", site_key)
    result: Dict[str, Any] = {"dataset": "viirs", "status": "skipped"}

    try:
        fires = viirs.get_active_fires(roi, start, end)
        df = viirs.active_fires_to_dataframe(fires, roi)
        count = len(df)
        result["fire_count"] = count
        out_dir = _site_output_dir(site_key, "viirs", _today_iso())
        csv_path = out_dir / "active_fires.csv"
        df.to_csv(csv_path, index=False)
        logger.info("[%s] Saved %d QA-qualified fire records → %s", site_key, count, csv_path)
        result["file"] = str(csv_path)

        result["status"] = "success"
    except Exception as exc:
        logger.error("[%s] VIIRS download failed: %s", site_key, exc)
        result["status"] = "error"
        result["error"] = str(exc)

    return result


def _download_modis(
    site_key: str,
    site: config.SiteInfo,
    roi: ee.Geometry,
    start: str,
    end: str,
) -> Dict[str, Any]:
    """Download MODIS LST data for a single site."""
    logger.info("[%s] Downloading MODIS LST …", site_key)
    result: Dict[str, Any] = {"dataset": "modis_thermal", "status": "skipped"}

    try:
        mean_img = modis_thermal.get_mean_lst_image(roi, start, end)
        out_dir = _site_output_dir(site_key, "modis_thermal", _today_iso())
        tif_path = out_dir / "mean_lst.tif"

        export_image_direct(
            mean_img, roi, tif_path, scale=1000, crs=config.DEFAULT_CRS
        )
        timeseries = modis_thermal.get_lst_timeseries(roi, start, end, scale=1000)
        ts_path = out_dir / "timeseries.json"
        ts_path.write_text(json.dumps(timeseries, indent=2), encoding="utf-8")
        result["file"] = str(tif_path)
        result["timeseries_file"] = str(ts_path)
        result["timeseries_observations"] = sum(
            1 for row in timeseries if row.get("mean_lst_celsius") is not None
        )
        result["status"] = "success"
    except Exception as exc:
        logger.error("[%s] MODIS download failed: %s", site_key, exc)
        result["status"] = "error"
        result["error"] = str(exc)

    return result


def _download_landsat(
    site_key: str,
    site: config.SiteInfo,
    roi: ee.Geometry,
    start: str,
    end: str,
) -> Dict[str, Any]:
    """Download Landsat 8/9 surface temperature for a single site."""
    logger.info("[%s] Downloading Landsat thermal …", site_key)
    result: Dict[str, Any] = {"dataset": "landsat_tirs", "status": "skipped"}

    try:
        mean_img = landsat_tirs.get_surface_temp_image(roi, start, end)
        out_dir = _site_output_dir(site_key, "landsat_tirs", _today_iso())
        tif_path = out_dir / "surface_temp.tif"

        export_image_direct(
            mean_img, roi, tif_path, scale=30, crs=config.DEFAULT_CRS
        )
        result["file"] = str(tif_path)
        result["status"] = "success"
    except ValueError as exc:
        logger.info("[%s] Landsat has no usable observation: %s", site_key, exc)
        result["status"] = "no_data"
        result["reason"] = str(exc)
    except Exception as exc:
        logger.error("[%s] Landsat download failed: %s", site_key, exc)
        result["status"] = "error"
        result["error"] = str(exc)

    return result


def _download_sentinel(
    site_key: str,
    site: config.SiteInfo,
    roi: ee.Geometry,
    start: str,
    end: str,
) -> Dict[str, Any]:
    """Download Sentinel-2 hotspot mask for a single site."""
    logger.info("[%s] Downloading Sentinel-2 hotspot mask …", site_key)
    result: Dict[str, Any] = {"dataset": "sentinel_swir", "status": "skipped"}

    try:
        hotspot_img = sentinel_swir.detect_hotspots(roi, start, end)
        out_dir = _site_output_dir(site_key, "sentinel_swir", _today_iso())
        tif_path = out_dir / "hotspot_mask.tif"

        export_image_direct(
            hotspot_img, roi, tif_path, scale=20, crs=config.DEFAULT_CRS
        )
        result["file"] = str(tif_path)
        result["status"] = "success"
    except ValueError as exc:
        logger.info("[%s] Sentinel-2 has no usable observation: %s", site_key, exc)
        result["status"] = "no_data"
        result["reason"] = str(exc)
    except Exception as exc:
        logger.error("[%s] Sentinel download failed: %s", site_key, exc)
        result["status"] = "error"
        result["error"] = str(exc)

    return result


def _download_leak(
    site_key: str,
    site: config.SiteInfo,
    roi: ee.Geometry,
    start: str,
    end: str,
) -> Dict[str, Any]:
    """Screen site for pipeline leaks, spills, and flares with 10m buffer generation."""
    logger.info("[%s] Screening for pipeline leaks and water discoloration …", site_key)
    result: Dict[str, Any] = {"dataset": "sentinel_leak", "status": "skipped"}

    try:
        from datasets.sentinel_leak import detect_leak_candidates
        date_str = _today_iso()
        out_dir = _site_output_dir(site_key, "sentinel_leak", date_str)
        res = detect_leak_candidates(roi, start, end)
        summary = res.get("summary", {})

        if summary.get("status") == "no_data":
            result["status"] = "no_data"
            return result

        geojson_path = out_dir / "leak_search_buffers.geojson"
        summary_path = out_dir / "leak_summary.json"

        with open(geojson_path, "w", encoding="utf-8") as f:
            json.dump(res["geojson"], f, indent=2)
        with open(summary_path, "w", encoding="utf-8") as f:
            json.dump(summary, f, indent=2)

        result["file"] = str(geojson_path)
        result["status"] = "success"
        result["alerts"] = summary.get("total_alerts", 0)
    except Exception as exc:
        logger.error("[%s] Sentinel-2 leak detection failed: %s", site_key, exc)
        result["status"] = "error"
        result["error"] = str(exc)

    return result


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def download_all_sites(
    sites: Optional[List[str]] = None,
    days: int = 30,
) -> Dict[str, Any]:
    """Run the full download pipeline for all (or selected) sites.

    Parameters
    ----------
    sites : list[str] or None
        Site keys to process.  ``None`` means all sites in
        ``config.SITES``.
    days : int
        Number of look-back days from today.

    Returns
    -------
    dict
        Summary keyed by site, each containing per-dataset results.
    """
    # Earth Engine filterDate uses an exclusive end. Tomorrow includes every
    # observation timestamped today while still tolerating normal product lag.
    end_date = (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%d")
    start_date = (
        datetime.now(timezone.utc) - timedelta(days=days)
    ).strftime("%Y-%m-%d")

    site_keys = sites if sites else list(config.SITES.keys())
    logger.info(
        "=== Download pipeline  %s → %s  (%d site(s)) ===",
        start_date, end_date, len(site_keys),
    )

    summary: Dict[str, Any] = {}

    for key in site_keys:
        site = config.SITES.get(key)
        if site is None:
            logger.warning("Unknown site key '%s' — skipping.", key)
            continue

        logger.info("--- Processing site: %s (%s) ---", site.name, key)
        roi = _make_roi(site)

        site_results: Dict[str, Any] = {
            "name": site.name,
            "lat": site.lat,
            "lon": site.lon,
            "datasets": {},
        }

        for name, downloader_fn in [
            ("viirs", _download_viirs),
            ("modis_thermal", _download_modis),
            ("landsat_tirs", _download_landsat),
            ("sentinel_swir", _download_sentinel),
            ("sentinel_leak", _download_leak),
        ]:
            site_results["datasets"][name] = downloader_fn(
                key, site, roi, start_date, end_date
            )

        summary[key] = site_results

    manifest = {
        "schema_version": "1.0",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "query": {"start": start_date, "end_exclusive": end_date, "lookback_days": days},
        "quality_policy": {
            "modis": "QC_Day produced pixels (00/01) with estimated LST error <=1K",
            "landsat": "Collection 2 L2SP ST_B10; fill/cloud/cirrus/shadow/snow/radiometric saturation masked",
            "sentinel2": "SCL cloud/shadow mask; SWIR hotspot mask is not a temperature product",
            "viirs": "NASA LANCE Suomi-NPP VIIRS C2 375m; nominal/high-confidence pixels; Bright_ti4 and FRP retained",
        },
        "sites": summary,
    }
    manifest_json = json.dumps(manifest, indent=2, default=str)
    (config.REPORT_DIR / f"{_today_iso()}_acquisition.json").write_text(manifest_json, encoding="utf-8")
    (config.REPORT_DIR / "latest_acquisition.json").write_text(manifest_json, encoding="utf-8")

    # Log overall summary
    total = len(summary)
    successes = sum(
        1
        for s in summary.values()
        for d in s["datasets"].values()
        if d["status"] == "success"
    )
    errors = sum(
        1
        for s in summary.values()
        for d in s["datasets"].values()
        if d["status"] == "error"
    )
    logger.info(
        "=== Pipeline complete: %d sites, %d successful downloads, %d errors ===",
        total, successes, errors,
    )

    return summary


def download_latest(
    sites: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Download only the latest available data (last 7 days).

    This is a convenience wrapper around :func:`download_all_sites` with
    a shorter look-back window, suitable for scheduled daily runs.

    Parameters
    ----------
    sites : list[str] or None
        Site keys to process.  ``None`` means all.

    Returns
    -------
    dict
        Same summary format as :func:`download_all_sites`.
    """
    logger.info("Running latest-data download (7-day window) …")
    return download_all_sites(sites=sites, days=7)
