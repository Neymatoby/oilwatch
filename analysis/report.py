"""
analysis/report.py — JSON report generation and aggregation.

Generates per-run report files at ``data/reports/<date>_report.json`` and
maintains a ``latest.json`` that always points to the most recent results
so the dashboard can read a single, stable path.
"""

from __future__ import annotations

import json
import logging
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import config
from analysis.thermal_analysis import analyze_site

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def generate_report(
    analysis_results: List[Dict[str, Any]],
    output_dir: str | Path | None = None,
    date: str | None = None,
) -> Path:
    """Write a JSON report containing analysis results for all sites.

    Parameters
    ----------
    analysis_results : list[dict]
        Each element is the dict returned by
        :func:`~analysis.thermal_analysis.analyze_site`.
    output_dir : str, Path, or None
        Where to write the report.  Defaults to ``config.REPORT_DIR``.
    date : str or None
        ISO date string for the report filename.  Defaults to today
        (UTC).

    Returns
    -------
    Path
        Path to the written report JSON file.
    """
    out = Path(output_dir) if output_dir else config.REPORT_DIR
    out.mkdir(parents=True, exist_ok=True)

    report_date = date or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    # isoformat() already includes "+00:00" for an aware UTC datetime.  Appending
    # another "Z" produced invalid browser dates such as "+00:00Z".
    timestamp = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")

    # Build per-site entries
    sites_section: List[Dict[str, Any]] = []
    total_fires = 0
    status_counts = {"normal": 0, "warning": 0, "critical": 0, "insufficient_data": 0}

    for res in analysis_results:
        site_status = res.get("status", "normal")
        status_counts[site_status] = status_counts.get(site_status, 0) + 1

        fires_info = res.get("fires", {})
        fire_count = fires_info.get("count", 0)
        total_fires += fire_count

        # Extract thermal stats from the best available dataset
        thermal = _best_thermal_stats(res)

        site_entry: Dict[str, Any] = {
            "name": res.get("name", res.get("site", "unknown")),
            "lat": res.get("lat"),
            "lon": res.get("lon"),
            "status": site_status,
            "observed_at": res.get("observed_at"),
            "analysis_date": report_date,
            "observation_period": res.get("observation_period"),
            "facility_type": res.get("facility_type", "oilwell"),
            "thermal": thermal,
            "data_quality": res.get("data_quality", {}),
            "fires": {
                "active_count": fire_count,
                "max_frp": fires_info.get("max_frp", 0.0),
                "max_confidence": fires_info.get("max_confidence", 0),
            },
            "alerts": _build_alerts(res),
        }
        site_key = res.get("site")
        if site_key:
            candidates = sorted((config.OUTPUT_DIR / site_key / "modis_thermal").glob("*/timeseries.json"))
            if candidates:
                try:
                    site_entry["timeseries"] = json.loads(candidates[-1].read_text(encoding="utf-8"))
                except (json.JSONDecodeError, OSError):
                    logger.warning("Could not read time series for %s", site_key)
        sites_section.append(site_entry)

    report: Dict[str, Any] = {
        "schema_version": "2.0",
        "timestamp": timestamp,
        "period": {
            "start": _period_start(report_date),
            "end": report_date,
        },
        "sites": sites_section,
        "summary": {
            "total_sites": len(sites_section),
            "normal": status_counts.get("normal", 0),
            "warning": status_counts.get("warning", 0),
            "critical": status_counts.get("critical", 0),
            "insufficient_data": status_counts.get("insufficient_data", 0),
            "total_active_fires": total_fires,
        },
    }

    # Write report
    report_path = out / f"{report_date}_report.json"
    report_path.write_text(
        json.dumps(report, indent=2, default=str), encoding="utf-8"
    )
    logger.info("Report written → %s", report_path)

    # Update latest.json
    latest_path = out / "latest.json"
    temporary_latest = out / "latest.json.tmp"
    shutil.copy2(report_path, temporary_latest)
    temporary_latest.replace(latest_path)
    logger.info("latest.json updated → %s", latest_path)

    return report_path


def generate_summary_report(
    reports_dir: str | Path | None = None,
) -> Dict[str, Any]:
    """Aggregate multiple date-specific reports into a trend summary.

    Parameters
    ----------
    reports_dir : str, Path, or None
        Directory containing ``*_report.json`` files.  Defaults to
        ``config.REPORT_DIR``.

    Returns
    -------
    dict
        Aggregated summary with per-site trends.
    """
    rdir = Path(reports_dir) if reports_dir else config.REPORT_DIR

    report_files = sorted(rdir.glob("*_report.json"))
    if not report_files:
        logger.warning("No report files found in %s", rdir)
        return {"reports_count": 0, "sites": {}}

    logger.info("Aggregating %d report(s) from %s …", len(report_files), rdir)

    site_history: Dict[str, List[Dict[str, Any]]] = {}
    for fp in report_files:
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
        except Exception as exc:
            logger.warning("Skipping corrupt report %s: %s", fp.name, exc)
            continue

        report_date = data.get("period", {}).get("end", fp.stem.split("_")[0])
        for site in data.get("sites", []):
            name = site.get("name", "unknown")
            site_history.setdefault(name, []).append({
                "date": report_date,
                "status": site.get("status"),
                "thermal": site.get("thermal"),
                "fires": site.get("fires"),
            })

    summary: Dict[str, Any] = {
        "reports_count": len(report_files),
        "date_range": {
            "earliest": report_files[0].stem.split("_")[0],
            "latest": report_files[-1].stem.split("_")[0],
        },
        "sites": {},
    }

    for name, history in site_history.items():
        statuses = [h["status"] for h in history if h.get("status")]
        summary["sites"][name] = {
            "observations": len(history),
            "latest_status": statuses[-1] if statuses else "unknown",
            "warning_count": statuses.count("warning"),
            "critical_count": statuses.count("critical"),
            "history": history,
        }

    # Write summary file
    summary_path = (
        Path(reports_dir) if reports_dir else config.REPORT_DIR
    ) / "summary.json"
    summary_path.write_text(
        json.dumps(summary, indent=2, default=str), encoding="utf-8"
    )
    logger.info("Summary report written → %s", summary_path)

    return summary


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _best_thermal_stats(result: Dict[str, Any]) -> Dict[str, Any]:
    """Extract the most informative thermal stats from analysis results."""
    for dataset in ("landsat_tirs", "modis_thermal"):
        ds = result.get("datasets", {}).get(dataset, {})
        if ds.get("status") == "analyzed":
            stats = ds.get("stats", {})
            anomaly = ds.get("anomaly", {})
            return {
                "mean_lst_celsius": stats.get("mean"),
                "max_lst_celsius": stats.get("max_val"),
                "anomaly_score": abs(anomaly.get("deviation_sigma") or 0),
                "baseline_deviation_sigma": anomaly.get("deviation_sigma"),
                "source": "Landsat 8/9 Collection 2 L2 ST_B10" if dataset == "landsat_tirs" else "MODIS MOD11A1 LST",
                "provenance": ds.get("provenance", {}),
            }

    # Fallback — no thermal data available
    return {
        "mean_lst_celsius": None,
        "max_lst_celsius": None,
        "anomaly_score": 0,
        "baseline_deviation_sigma": 0,
    }


def _build_alerts(result: Dict[str, Any]) -> List[str]:
    """Build human-readable alert strings from analysis results."""
    alerts: List[str] = []

    for ds_name, ds_data in result.get("datasets", {}).items():
        if isinstance(ds_data, dict):
            anomaly = ds_data.get("anomaly", {})
            if anomaly.get("is_anomaly"):
                alerts.append(
                    f"[{ds_name}] {anomaly.get('severity', 'warning').upper()}: "
                    f"{anomaly.get('details', 'thermal anomaly detected')}"
                )

    fires = result.get("fires", {})
    if fires.get("count", 0) > 5:
        alerts.append(
            f"High fire activity: {fires['count']} active fires detected"
        )
    if fires.get("max_frp", 0) > config.THRESHOLDS.frp_critical:
        alerts.append(
            f"CRITICAL FRP: {fires['max_frp']:.1f} MW exceeds threshold"
        )

    return alerts


def _period_start(end_date_str: str) -> str:
    """Compute the period start date (30 days before end)."""
    try:
        end = datetime.strptime(end_date_str, "%Y-%m-%d")
        start = end - __import__("datetime").timedelta(days=30)
        return start.strftime("%Y-%m-%d")
    except ValueError:
        return "unknown"
