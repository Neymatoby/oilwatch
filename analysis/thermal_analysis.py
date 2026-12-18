"""
analysis/thermal_analysis.py — Thermal anomaly detection and statistics.

Operates on downloaded GeoTIFF files to compute per-site temperature
statistics, compare against historical baselines, and flag anomalies
using configurable sigma thresholds.
"""

from __future__ import annotations

import glob
import logging
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

import config
from monitoring.baselines import temperature_baseline

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Data classes
# ---------------------------------------------------------------------------

@dataclass
class ThermalStats:
    """Summary statistics for a set of temperature values."""
    count: int = 0
    mean: float = float("nan")
    std: float = float("nan")
    min_val: float = float("nan")
    max_val: float = float("nan")
    median: float = float("nan")

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class AnomalyResult:
    """Result of a threshold-based anomaly detection."""
    is_anomaly: bool = False
    deviation_sigma: float = 0.0
    severity: str = "normal"  # "normal" | "warning" | "critical"
    details: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _load_geotiff_as_array(filepath: Path, variable: str = "temperature") -> Optional[np.ndarray]:
    """Load a single-band GeoTIFF as a masked numpy array.

    Returns *None* if the file cannot be read or has no valid pixels.
    """
    try:
        import rasterio
    except ImportError:
        logger.warning(
            "rasterio not installed — cannot read GeoTIFFs.  "
            "Install with:  pip install rasterio"
        )
        return None

    try:
        with rasterio.open(filepath) as src:
            data = src.read(1)  # first band
            nodata = src.nodata

        # Mask nodata / NaN values
        if nodata is not None:
            data = np.where(data == nodata, np.nan, data)
        data = data.astype(np.float64)
        valid = data[np.isfinite(data)]
        # Physically plausible land-surface temperature guardrail. This also
        # prevents binary masks/indices from being mistaken for Celsius data.
        if variable == "temperature":
            valid = valid[(valid >= 5.0) & (valid <= 90.0)]
        elif variable == "binary_mask":
            valid = valid[np.isin(valid, [0.0, 1.0])]
        elif variable == "spectral_index":
            valid = valid[(valid >= -1.0) & (valid <= 1.0)]
        else:
            raise ValueError("Unknown raster variable")

        if valid.size == 0:
            logger.warning("No valid pixels in %s", filepath)
            return None

        return valid
    except Exception as exc:
        logger.error("Failed to read %s: %s", filepath, exc)
        return None


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def compute_thermal_stats(data_dir: str | Path) -> ThermalStats:
    """Compute aggregate temperature statistics from GeoTIFFs in *data_dir*.

    Scans for ``*.tif`` files recursively, reads each as a temperature
    array, concatenates them, and returns summary statistics.

    Parameters
    ----------
    data_dir : str or Path
        Directory tree containing GeoTIFF files.

    Returns
    -------
    ThermalStats
    """
    data_dir = Path(data_dir)
    tif_files = sorted(data_dir.rglob("*.tif"))

    if not tif_files:
        logger.warning("No .tif files found in %s", data_dir)
        return ThermalStats()

    arrays: List[np.ndarray] = []
    for fp in tif_files:
        arr = _load_geotiff_as_array(fp)
        if arr is not None:
            arrays.append(arr)

    if not arrays:
        return ThermalStats()

    combined = np.concatenate(arrays)
    stats = ThermalStats(
        count=int(combined.size),
        mean=float(np.nanmean(combined)),
        std=float(np.nanstd(combined)),
        min_val=float(np.nanmin(combined)),
        max_val=float(np.nanmax(combined)),
        median=float(np.nanmedian(combined)),
    )
    logger.info(
        "Thermal stats from %d file(s): mean=%.2f°C, std=%.2f, "
        "range=[%.2f, %.2f]",
        len(arrays), stats.mean, stats.std, stats.min_val, stats.max_val,
    )
    return stats


def detect_anomalies(
    temperatures: np.ndarray | List[float],
    baseline_mean: float,
    baseline_std: float,
    threshold_sigma: float = 2.0,
) -> AnomalyResult:
    """Flag anomalies by comparing *temperatures* against a baseline.

    A temperature value is anomalous if it deviates more than
    ``threshold_sigma × baseline_std`` from the ``baseline_mean``.

    Parameters
    ----------
    temperatures : array-like
        Current temperature measurements (°C).
    baseline_mean : float
        Historical mean temperature (°C).
    baseline_std : float
        Historical standard deviation (°C).
    threshold_sigma : float
        Number of standard deviations above the mean to trigger a
        warning.

    Returns
    -------
    AnomalyResult
    """
    temps = np.asarray(temperatures, dtype=np.float64)
    temps = temps[np.isfinite(temps)]

    if temps.size == 0 or not np.isfinite(baseline_mean) or not np.isfinite(baseline_std) or baseline_std <= 0:
        return AnomalyResult(
            is_anomaly=False,
            deviation_sigma=0.0,
            severity="insufficient_data",
            details="Insufficient data for anomaly detection.",
        )

    current_mean = float(np.mean(temps))
    deviation = (current_mean - baseline_mean) / baseline_std
    thresholds = config.THRESHOLDS

    if deviation >= max(threshold_sigma, thresholds.critical_sigma):
        severity = "critical"
    elif deviation >= threshold_sigma:
        severity = "warning"
    else:
        severity = "normal"

    is_anomaly = severity != "normal"

    result = AnomalyResult(
        is_anomaly=is_anomaly,
        deviation_sigma=round(deviation, 3),
        severity=severity,
        details=(
            f"Current mean {current_mean:.2f}°C vs baseline "
            f"{baseline_mean:.2f}±{baseline_std:.2f}°C "
            f"(deviation = {deviation:.2f}σ)"
        ),
    )

    if is_anomaly:
        logger.warning(
            "ANOMALY detected — %s — %s", severity.upper(), result.details
        )
    else:
        logger.info("No anomaly — %s", result.details)

    return result


def compare_to_baseline(
    current_temps: np.ndarray | List[float],
    historical_temps: np.ndarray | List[float],
) -> Dict[str, Any]:
    """Compare current temperatures to a historical baseline.

    Parameters
    ----------
    current_temps : array-like
        Current observation temperatures (°C).
    historical_temps : array-like
        Historical baseline temperatures (°C).

    Returns
    -------
    dict
        Keys: ``current_mean``, ``baseline_mean``, ``baseline_std``,
        ``absolute_diff``, ``deviation_sigma``, ``anomaly``.
    """
    current = np.asarray(current_temps, dtype=np.float64)
    historical = np.asarray(historical_temps, dtype=np.float64)

    current = current[~np.isnan(current)]
    historical = historical[~np.isnan(historical)]

    if current.size == 0 or historical.size == 0:
        logger.warning("Insufficient data for baseline comparison.")
        return {
            "current_mean": None,
            "baseline_mean": None,
            "baseline_std": None,
            "absolute_diff": None,
            "deviation_sigma": None,
            "anomaly": AnomalyResult().to_dict(),
        }

    baseline_mean = float(np.mean(historical))
    baseline_std = float(np.std(historical))
    current_mean = float(np.mean(current))

    anomaly = detect_anomalies(
        current, baseline_mean, baseline_std
    )

    return {
        "current_mean": round(current_mean, 3),
        "baseline_mean": round(baseline_mean, 3),
        "baseline_std": round(baseline_std, 3),
        "absolute_diff": round(current_mean - baseline_mean, 3),
        "deviation_sigma": anomaly.deviation_sigma,
        "anomaly": anomaly.to_dict(),
    }


def analyze_site(
    site_name: str,
    date: str,
    baseline_mean: Optional[float] = None,
    baseline_std: Optional[float] = None,
) -> Dict[str, Any]:
    """Run full thermal analysis for a single site on a given date.

    Reads downloaded data from
    ``config.OUTPUT_DIR / <site_name> / ** / <date> /`` and computes
    statistics and anomaly scores.

    Parameters
    ----------
    site_name : str
        Site key (e.g. ``"bonny_island"``).
    date : str
        ISO date string (e.g. ``"2026-06-05"``).
    baseline_mean : float or None
        Known baseline mean (°C).  If *None*, uses tropical climate
        default of 30.0 °C.
    baseline_std : float or None
        Known baseline std (°C).  If *None*, uses default 3.0 °C.

    Returns
    -------
    dict
        Analysis results including stats, anomaly flags, severity.
    """
    logger.info("Analyzing site '%s' for date %s …", site_name, date)

    site_info = config.SITES.get(site_name)
    if site_info is None:
        logger.error("Unknown site: %s", site_name)
        return {"site": site_name, "error": "unknown site"}

    # Defaults are retained only as an explicitly provisional fallback. A
    # production alert requires a site- and season-matched historical baseline.
    bl_mean = baseline_mean if baseline_mean is not None else 30.0
    bl_std = baseline_std if baseline_std is not None else 3.0

    results: Dict[str, Any] = {
        "site": site_name,
        "name": site_info.name,
        "lat": site_info.lat,
        "lon": site_info.lon,
        "date": date,
        "facility_type": getattr(site_info, "facility_type", "oilwell"),
        "datasets": {},
        "data_quality": {
            "baseline": "site_historical" if baseline_mean is not None and baseline_std is not None else "provisional_climatology",
            "alert_confidence": "unvalidated" if baseline_mean is not None and baseline_std is not None else "none",
            "limitations": [] if baseline_mean is not None and baseline_std is not None else [
                "Uses a generic 30±3°C baseline; do not treat status as a validated incident alert."
            ],
        },
    }

    # Scan each dataset directory for the given date
    for dataset_name in ["modis_thermal", "landsat_tirs"]:
        data_path = config.OUTPUT_DIR / site_name / dataset_name / date

        if not data_path.exists():
            logger.info(
                "[%s] No data for dataset '%s' on %s.",
                site_name, dataset_name, date,
            )
            results["datasets"][dataset_name] = {"status": "no_data"}
            continue

        stats = compute_thermal_stats(data_path)
        if stats.count == 0 or np.isnan(stats.mean):
            results["datasets"][dataset_name] = {
                "status": "no_valid_pixels",
                "reason": "All pixels were masked by source QA or failed physical-range validation.",
            }
            continue
        matched = temperature_baseline(config.OUTPUT_DIR / site_name / dataset_name, date)
        matched_available = matched["status"] == "available"
        has_baseline = (baseline_mean is not None and baseline_std is not None) or matched_available
        dataset_mean = baseline_mean if baseline_mean is not None else matched.get("mean", bl_mean)
        dataset_std = baseline_std if baseline_std is not None else matched.get("std", bl_std)
        anomaly = detect_anomalies(
            [stats.mean] if not np.isnan(stats.mean) else [],
            dataset_mean,
            dataset_std,
        ) if has_baseline else AnomalyResult(severity="insufficient_data", details="Matched historical baseline unavailable")

        results["datasets"][dataset_name] = {
            "status": "analyzed",
            "stats": stats.to_dict(),
            "baseline": matched,
            "anomaly": anomaly.to_dict() if has_baseline else {
                "is_anomaly": False, "severity": "insufficient_data", "deviation_sigma": None,
                "details": "No matched site historical baseline; temperature context only."},
            "provenance": {
                "variable": "land_surface_temperature_celsius",
                "spatial_resolution_m": 1000 if dataset_name == "modis_thermal" else 100,
                "display_pixel_m": 1000 if dataset_name == "modis_thermal" else 30,
                "qa_masked": True,
            },
        }

    # Sentinel-2 SWIR output is a binary hotspot mask, not temperature.
    swir_path = config.OUTPUT_DIR / site_name / "sentinel_swir" / date
    if swir_path.exists():
        hotspot_files = sorted(swir_path.rglob("*.tif"))
        hotspot_pixels = []
        for hotspot_file in hotspot_files:
            values = _load_geotiff_as_array(hotspot_file, variable="binary_mask")
            if values is not None:
                hotspot_pixels.append(values)
        if hotspot_pixels:
            pixels = np.concatenate(hotspot_pixels)
            results["datasets"]["sentinel_swir"] = {
                "status": "analyzed",
                "hotspot_pixel_fraction": round(float(np.mean(pixels >= 0.5)), 6),
                "provenance": {"variable": "binary_swir_hotspot_mask", "spatial_resolution_m": 20},
            }
        else:
            results["datasets"]["sentinel_swir"] = {"status": "no_valid_data"}
    else:
        results["datasets"]["sentinel_swir"] = {"status": "no_data"}

    # VIIRS fire data
    viirs_csv = config.OUTPUT_DIR / site_name / "viirs" / date / "active_fires.csv"
    if viirs_csv.exists():
        try:
            import pandas as pd
            try:
                df = pd.read_csv(viirs_csv)
            except pd.errors.EmptyDataError:
                df = pd.DataFrame()
            confidence = pd.to_numeric(df.get("confidence", pd.Series(dtype=float)), errors="coerce").dropna()
            frp = pd.to_numeric(df.get("frp", pd.Series(dtype=float)), errors="coerce").dropna()
            results["fires"] = {
                "count": len(df),
                "max_frp": float(frp.max()) if not frp.empty else 0.0,
                "max_confidence": int(confidence.max()) if not confidence.empty else 0,
            }
        except Exception as exc:
            logger.error("[%s] Failed to read VIIRS CSV: %s", site_name, exc)
            results["fires"] = {"count": 0, "error": str(exc)}
    else:
        results["fires"] = {"count": 0}

    # Determine overall status
    severities = [
        d.get("anomaly", {}).get("severity", "normal")
        for d in results["datasets"].values()
        if isinstance(d, dict) and "anomaly" in d
    ]
    if not severities:
        results["status"] = "insufficient_data"
        results["data_quality"]["alert_confidence"] = "none"
        results["data_quality"]["limitations"].append(
            "No QA-valid thermal pixels were available; no thermal status was assigned."
        )
    elif all(value == "insufficient_data" for value in severities):
        results["status"] = "insufficient_data"
    elif "critical" in severities:
        results["status"] = "critical"
    elif "warning" in severities:
        results["status"] = "warning"
    else:
        results["status"] = "normal"

    logger.info(
        "Site '%s' analysis complete — status: %s",
        site_name, results["status"],
    )
    return results
