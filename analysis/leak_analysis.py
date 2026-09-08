"""
analysis/leak_analysis.py — Pipeline leak analysis and reporting.

Orchestrates per-site Sentinel-2 leak detection, applies flare-exclusion
filters, computes priority scores, and produces structured result dicts
compatible with the existing ``analysis/report.py`` pipeline.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import ee

import config

logger = logging.getLogger(__name__)


def _make_roi(site: config.SiteInfo) -> ee.Geometry:
    """Create a circular ROI geometry for a site (point + buffer in km)."""
    point = ee.Geometry.Point([site.lon, site.lat])
    return point.buffer(site.buffer_km * 1000)


def analyze_site_leaks(
    site_key: str,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
    output_dir: Optional[str | Path] = None,
) -> Dict[str, Any]:
    """Run full pipeline leak analysis for a single monitored site.

    Parameters
    ----------
    site_key : str
        Key from ``config.SITES`` (e.g. ``"bonny_island"``).
    start_date, end_date : str or None
        ISO date strings.  Defaults to last 30 days.
    output_dir : str, Path, or None
        Where to write GeoJSON and summary files.  Defaults to
        ``config.OUTPUT_DIR / <site_key> / sentinel_leak / <date>/``.

    Returns
    -------
    dict
        Structured analysis result with keys: ``site``, ``name``,
        ``leak_summary``, ``geojson_path``, ``status``.
    """
    from datasets.sentinel_leak import detect_leak_candidates

    site_info = config.SITES.get(site_key)
    if site_info is None:
        logger.error("Unknown site: %s", site_key)
        return {"site": site_key, "error": "unknown site", "status": "error"}

    if not end_date:
        end_date = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    if not start_date:
        start_date = (
            datetime.now(timezone.utc) - timedelta(days=config.DEFAULT_LOOKBACK_DAYS)
        ).strftime("%Y-%m-%d")

    logger.info(
        "Running leak analysis for '%s' (%s) from %s to %s …",
        site_key, site_info.name, start_date, end_date,
    )

    roi = _make_roi(site_info)

    # Run Sentinel-2 leak detection via GEE
    detection_result = detect_leak_candidates(roi, start_date, end_date)
    summary = detection_result.get("summary", {})

    if summary.get("status") == "no_data":
        logger.warning("[%s] No imagery available for leak detection.", site_key)
        return {
            "site": site_key,
            "name": site_info.name,
            "lat": site_info.lat,
            "lon": site_info.lon,
            "status": "no_data",
            "leak_summary": summary,
        }

    # Save outputs
    date_str = end_date
    if output_dir:
        out_path = Path(output_dir)
    else:
        out_path = config.OUTPUT_DIR / site_key / "sentinel_leak" / date_str
    out_path.mkdir(parents=True, exist_ok=True)

    geojson_path = out_path / "leak_search_buffers.geojson"
    summary_path = out_path / "leak_summary.json"

    with open(geojson_path, "w", encoding="utf-8") as f:
        json.dump(detection_result["geojson"], f, indent=2)
    with open(summary_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2)

    logger.info("[%s] Saved leak results to %s", site_key, out_path)

    # Determine alert status
    total = summary.get("total_alerts", 0)
    flares = summary.get("flares", 0)
    if flares > 0:
        status = "critical"
    elif total > 0:
        status = "warning"
    else:
        status = "normal"

    return {
        "site": site_key,
        "name": site_info.name,
        "lat": site_info.lat,
        "lon": site_info.lon,
        "date": date_str,
        "status": status,
        "leak_summary": summary,
        "geojson_path": str(geojson_path),
        "scene_id": detection_result.get("scene_id"),
        "scene_date": detection_result.get("scene_date"),
    }


def analyze_all_sites_leaks(
    sites: Optional[List[str]] = None,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Run pipeline leak analysis for all (or selected) monitored sites.

    Parameters
    ----------
    sites : list[str] or None
        Site keys to analyse.  ``None`` means all sites in config.
    start_date, end_date : str or None
        ISO date strings.  Defaults to last 30 days.

    Returns
    -------
    list[dict]
        One analysis result dict per site.
    """
    site_keys = sites if sites else list(config.SITES.keys())

    results = []
    for key in site_keys:
        try:
            result = analyze_site_leaks(key, start_date, end_date)
            results.append(result)
        except Exception as exc:
            logger.error("[%s] Leak analysis failed: %s", key, exc, exc_info=True)
            results.append({
                "site": key,
                "status": "error",
                "error": str(exc),
            })

    # Summary log
    total_alerts = sum(
        r.get("leak_summary", {}).get("total_alerts", 0) for r in results
    )
    logger.info(
        "Leak analysis complete: %d sites processed, %d total alerts.",
        len(results), total_alerts,
    )

    return results
