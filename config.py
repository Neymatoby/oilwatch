"""
config.py — Central configuration for the Oil Rig Thermal Monitoring System.

Loads environment variables from .env, defines regions of interest (ROI) for
Nigerian oil infrastructure, satellite collection IDs, date ranges, CRS/scale
defaults, and thermal anomaly-detection thresholds.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Dict, List, Tuple

from dotenv import load_dotenv

# ---------------------------------------------------------------------------
# Load .env from the project root (same directory as this file)
# ---------------------------------------------------------------------------
_PROJECT_ROOT = Path(__file__).resolve().parent
load_dotenv(_PROJECT_ROOT / ".env")

# ---------------------------------------------------------------------------
# Google Earth Engine
# ---------------------------------------------------------------------------
GEE_PROJECT_ID: str = os.getenv("GEE_PROJECT_ID", "gis-course-automation")

# ---------------------------------------------------------------------------
# Directory paths (resolved relative to the project root)
# ---------------------------------------------------------------------------
OUTPUT_DIR: Path = Path(os.getenv("OUTPUT_DIR", str(_PROJECT_ROOT / "data" / "downloads"))).resolve()
REPORT_DIR: Path = Path(os.getenv("REPORT_DIR", str(_PROJECT_ROOT / "data" / "reports"))).resolve()
LOG_DIR: Path = Path(os.getenv("LOG_DIR", str(_PROJECT_ROOT / "logs"))).resolve()

# Ensure directories exist on import
for _dir in (OUTPUT_DIR, REPORT_DIR, LOG_DIR):
    _dir.mkdir(parents=True, exist_ok=True)

# ---------------------------------------------------------------------------
# Scheduler
# ---------------------------------------------------------------------------
SCHEDULE_INTERVAL_HOURS: int = int(os.getenv("SCHEDULE_INTERVAL_HOURS", "24"))
SCHEDULE_DAILY_AT: str = os.getenv("SCHEDULE_DAILY_AT", "04:30")

# ---------------------------------------------------------------------------
# Regions of Interest — Nigerian Oil Infrastructure
# Each entry: name -> (latitude, longitude, buffer_km)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class SiteInfo:
    """Immutable descriptor for a monitored oil-infrastructure site."""
    name: str
    lat: float
    lon: float
    buffer_km: float = 10.0
    facility_type: str = "oilwell"  # "refinery" | "terminal" | "fpso" | "oilwell"


SITES: Dict[str, SiteInfo] = {
    "bonny_island": SiteInfo("Bonny Export Terminal", 4.4167, 7.1500, 10.0, "terminal"),
    "forcados": SiteInfo("Forcados Offshore Terminal", 5.1667, 5.1833, 10.0, "terminal"),
    "escravos": SiteInfo("Escravos Terminal", 5.6000, 5.2000, 10.0, "terminal"),
    "brass": SiteInfo("Brass Terminal", 4.0667, 6.2833, 10.0, "terminal"),
    "qua_iboe": SiteInfo("Qua Iboe Terminal", 4.5500, 7.9833, 10.0, "terminal"),
    "port_harcourt": SiteInfo("Port Harcourt Refinery", 4.7600, 7.1055, 10.0, "refinery"),
    "warri": SiteInfo("Warri Refinery", 5.5672, 5.7158, 10.0, "refinery"),
    "kaduna": SiteInfo("Kaduna Refinery", 10.4104, 7.4905, 10.0, "refinery"),
    "dangote": SiteInfo("Dangote Refinery", 6.4587, 4.0141, 10.0, "refinery"),
    "bonga_fpso": SiteInfo("Bonga FPSO (Offshore)", 4.10, 4.80, 15.0, "fpso"),
    "agbami_fpso": SiteInfo("Agbami FPSO (Offshore)", 4.28, 4.65, 15.0, "fpso"),
    "tantita_wellhead": SiteInfo("Tantita Pipeline / Wellhead Axis", 4.597136, 6.855383, 5.0, "oilwell"),
}

# ---------------------------------------------------------------------------
# Niger Delta bounding box (broad area for regional queries)
# [west, south, east, north]
# ---------------------------------------------------------------------------
NIGER_DELTA_BBOX: Tuple[float, float, float, float] = (4.0, 3.5, 9.0, 7.0)

# ---------------------------------------------------------------------------
# Satellite collection IDs
# ---------------------------------------------------------------------------
VIIRS_FIRES_COLLECTION: str = "NASA/LANCE/SNPP_VIIRS/C2"
MODIS_LST_COLLECTION: str = "MODIS/061/MOD11A1"
LANDSAT8_COLLECTION: str = "LANDSAT/LC08/C02/T1_L2"
LANDSAT9_COLLECTION: str = "LANDSAT/LC09/C02/T1_L2"
SENTINEL2_COLLECTION: str = "COPERNICUS/S2_SR_HARMONIZED"

# ---------------------------------------------------------------------------
# Default date range — last N days
# ---------------------------------------------------------------------------
DEFAULT_LOOKBACK_DAYS: int = 30

def default_date_range() -> Tuple[str, str]:
    """Return (start_iso, end_iso) for the last DEFAULT_LOOKBACK_DAYS days."""
    end = datetime.now(timezone.utc)
    start = end - timedelta(days=DEFAULT_LOOKBACK_DAYS)
    return start.strftime("%Y-%m-%d"), end.strftime("%Y-%m-%d")

# ---------------------------------------------------------------------------
# Spatial defaults
# ---------------------------------------------------------------------------
DEFAULT_SCALE: int = 30          # metres per pixel (Landsat-class)
DEFAULT_CRS: str = "EPSG:4326"  # WGS-84

# ---------------------------------------------------------------------------
# Thermal anomaly-detection thresholds
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class ThermalThresholds:
    """Configurable thresholds for thermal anomaly classification."""
    # Absolute temperature thresholds (°C)
    normal_max: float = 35.0
    warning_min: float = 35.0
    warning_max: float = 45.0
    critical_min: float = 45.0

    # Statistical deviation thresholds (sigma above baseline mean)
    warning_sigma: float = 2.0
    critical_sigma: float = 3.0

    # VIIRS / FIRMS fire-radiative-power thresholds (MW)
    frp_warning: float = 50.0
    frp_critical: float = 100.0

    # Normalized Hotspot Index (NHI) default threshold
THRESHOLDS = ThermalThresholds()

# ---------------------------------------------------------------------------
# Pipeline Leak Anomaly Detection thresholds
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class PipelineLeakThresholds:
    """Configurable thresholds for multi-spectral pipeline leak detection."""
    # Red-Green index cutoff for orange/brown hydrocarbon water discoloration
    ndrgi_spill_min: float = 0.12
    # Oil Spill Index (OSI = (B3 + B4) / B2) cutoff
    osi_spill_min: float = 1.5
    # Maximum NDVI for vegetation stress/dieback near water bodies
    ndvi_stress_max: float = 0.25
    # Proximity buffer (meters) from water edge to evaluate vegetation stress
    ndvi_stress_water_buffer_m: float = 50.0
    # Number of standard deviations above spatial mean to flag SWIR flares
    swir_flare_sigma: float = 3.0
    # Circular search buffer radius in meters for drone dispatch
    drone_buffer_m: float = 50.0


LEAK_THRESHOLDS = PipelineLeakThresholds()
