#!/usr/bin/env python3
"""
OilWatch Nigeria — Dashboard HTTP Server (v2)
Serves the dashboard static files and provides API endpoints.

Usage:
    python server.py [--port PORT]

Endpoints:
    /               → Dashboard (index.html)
    /api/latest     → Latest report JSON (from ../data/reports/latest.json)
    /api/tiles      → GEE Sentinel-2 + NDVI tile URLs (cached 1 hour)
    /api/thermal-buffer → Contextual heat/fire analysis around a point
"""

import http.server
import json
import os
import sys
import argparse
import time
import logging
import traceback
import mimetypes
import math
import csv
import io
import threading
import urllib.request
import urllib.error
import subprocess
import tempfile
from urllib.parse import parse_qs, urlparse
from pathlib import Path
from datetime import datetime, timezone, timedelta
from dotenv import load_dotenv

# ── Add parent dir to sys.path so we can import auth ────────
PROJECT_ROOT = Path(__file__).parent.parent.resolve()
load_dotenv(PROJECT_ROOT / ".env")
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))
RUNTIME_PACKAGES = PROJECT_ROOT / ".runtime_packages"
if RUNTIME_PACKAGES.exists():
    # Keep the active virtual environment authoritative. Bundled packages are
    # a fallback only; placing them first can load incompatible native DLLs.
    sys.path.append(str(RUNTIME_PACKAGES))

# ── Configuration ───────────────────────────────────────────
DEFAULT_PORT = 8080
DASHBOARD_DIR = Path(__file__).parent.resolve()
DATA_DIR = DASHBOARD_DIR.parent / "data" / "reports"
DOWNLOADS_DIR = DASHBOARD_DIR.parent / "data" / "downloads"
TILE_CACHE_TTL = 3600  # 1 hour in seconds
AMFAT_CACHE_DIR = PROJECT_ROOT / "tmp" / "sen2sr_tiles"
AMFAT_CACHE_DIR.mkdir(parents=True, exist_ok=True)
_amfat_inference_lock = threading.Lock()


logger = logging.getLogger("oilwatch.server")
logging.basicConfig(level=logging.INFO, format="  [%(levelname)s] %(message)s")

# ── GEE State ───────────────────────────────────────────────
GEE_AVAILABLE = False
_gee_init_lock = threading.Lock()
_gee_last_attempt = 0.0
GEE_RETRY_INTERVAL = 60
GEE_KEEPALIVE_INTERVAL = 5 * 60
_gee_keepalive_stop = threading.Event()
_tile_cache = {
    "satellite_url": None,
    "sr_rgb_url": None,
    "sr_nir_url": None,
    "ndvi_url": None,
    "vegetation_anomaly_url": None,
    "thermal_url": None,
    "sar_screening_url": None,
    "timestamp": None,
    "vegetation_timestamp": None,
    "generated_at": 0,  # epoch seconds
}


def _haversine_km(lat1, lon1, lat2, lon2):
    """Great-circle distance between two WGS84 coordinates."""
    radius = 6371.0088
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2) ** 2
    return 2 * radius * math.asin(math.sqrt(a))


def _geometry_vertices(geometry):
    """Return all lon/lat pairs from a supported GeoJSON geometry."""
    geometry_type = geometry.get("type")
    coordinates = geometry.get("coordinates")
    if geometry_type == "Point":
        vertices = [coordinates]
    elif geometry_type == "LineString":
        vertices = coordinates
    elif geometry_type == "Polygon":
        vertices = coordinates[0] if coordinates else []
    else:
        raise ValueError("Geometry must be a Point, LineString or Polygon")
    if not isinstance(vertices, list) or not 1 <= len(vertices) <= 100:
        raise ValueError("Geometry must contain between 1 and 100 vertices")
    cleaned = []
    for coordinate in vertices:
        if not isinstance(coordinate, list) or len(coordinate) < 2:
            raise ValueError("Each geometry vertex must contain longitude and latitude")
        lon, lat = float(coordinate[0]), float(coordinate[1])
        if not (2.0 <= lon <= 15.0 and 3.0 <= lat <= 15.0):
            raise ValueError("Geometry is outside the Nigeria analysis bounds")
        cleaned.append((lon, lat))
    if geometry_type == "LineString" and len(cleaned) < 2:
        raise ValueError("A line requires at least two vertices")
    if geometry_type == "Polygon" and len(cleaned) < 4:
        raise ValueError("A polygon requires at least three vertices and a closing vertex")
    return cleaned


def _point_segment_distance_km(lat, lon, start, end):
    """Approximate point-to-segment distance in kilometres for Nigeria."""
    mean_lat = math.radians((lat + start[1] + end[1]) / 3)
    scale_x = 111.320 * math.cos(mean_lat)
    scale_y = 110.574
    px, py = lon * scale_x, lat * scale_y
    ax, ay = start[0] * scale_x, start[1] * scale_y
    bx, by = end[0] * scale_x, end[1] * scale_y
    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        return math.hypot(px - ax, py - ay)
    fraction = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + fraction * dx), py - (ay + fraction * dy))


def _point_in_polygon(lat, lon, vertices):
    inside = False
    previous = vertices[-1]
    for current in vertices:
        x1, y1 = current
        x2, y2 = previous
        intersects = ((y1 > lat) != (y2 > lat)) and (
            lon < (x2 - x1) * (lat - y1) / ((y2 - y1) or 1e-12) + x1
        )
        if intersects:
            inside = not inside
        previous = current
    return inside


def _distance_to_geometry_km(lat, lon, geometry):
    vertices = _geometry_vertices(geometry)
    if geometry["type"] == "Point":
        return _haversine_km(lat, lon, vertices[0][1], vertices[0][0])
    if geometry["type"] == "Polygon" and _point_in_polygon(lat, lon, vertices):
        return 0.0
    segments = list(zip(vertices, vertices[1:]))
    return min(_point_segment_distance_km(lat, lon, start, end) for start, end in segments)


def _try_gee_init():
    """Attempt to authenticate and initialise GEE. Returns True on success."""
    global GEE_AVAILABLE, _gee_last_attempt
    GEE_AVAILABLE = False
    _gee_last_attempt = time.time()
    try:
        import ee  # noqa: F811
        from auth import authenticate_gee, _credentials_exist

        if not _credentials_exist() and not os.getenv("GOOGLE_APPLICATION_CREDENTIALS"):
            logger.warning("No Earth Engine credentials found — run '.venv\\Scripts\\python run.py auth'.")
            return False

        success = authenticate_gee()
        if success:
            GEE_AVAILABLE = True
            logger.info("✓ Google Earth Engine initialised successfully.")
            return True
        else:
            logger.warning("✗ GEE authentication returned False — tiles will use fallback.")
            return False
    except ImportError as exc:
        logger.warning("✗ GEE/auth import failed (%s) — tiles will use fallback.", exc)
        return False
    except Exception as exc:
        logger.warning("✗ GEE init error (%s) — tiles will use fallback.", exc)
        return False


def _ensure_gee_online():
    """Start or reconnect Earth Engine when data is requested."""
    if GEE_AVAILABLE:
        return True
    if time.time() - _gee_last_attempt < GEE_RETRY_INTERVAL:
        return False
    with _gee_init_lock:
        if GEE_AVAILABLE:
            return True
        if time.time() - _gee_last_attempt < GEE_RETRY_INTERVAL:
            return False
        logger.info("Data request received while GEE is offline; reconnecting automatically.")
        return _try_gee_init()


def _check_gee_health():
    """Verify the active EE session with a minimal server-side request."""
    global GEE_AVAILABLE
    if not GEE_AVAILABLE:
        return _ensure_gee_online()
    try:
        import ee
        ee.Number(1).getInfo()
        return True
    except Exception as exc:
        GEE_AVAILABLE = False
        logger.warning("Earth Engine health check failed (%s); reconnecting.", exc)
        return _try_gee_init()


def _gee_keepalive_loop():
    """Keep Earth Engine initialized for the lifetime of the dashboard."""
    while not _gee_keepalive_stop.wait(GEE_KEEPALIVE_INTERVAL):
        if _check_gee_health():
            logger.info("Earth Engine keep-alive check passed.")
        else:
            logger.warning("Earth Engine keep-alive could not reconnect; retrying in %d seconds.", GEE_KEEPALIVE_INTERVAL)


def _start_gee_keepalive():
    """Start one daemon watchdog for automatic EE reconnection."""
    thread = threading.Thread(target=_gee_keepalive_loop, name="gee-keepalive", daemon=True)
    thread.start()
    return thread


def _generate_tile_urls():
    """Generate optical, vegetation, thermal, and SAR screening tile URLs."""
    import ee
    from datetime import datetime as dt, timedelta as td

    end_date = dt.utcnow().strftime('%Y-%m-%d')
    start_date = (dt.utcnow() - td(days=90)).strftime('%Y-%m-%d')
    thermal_start = (dt.utcnow() - td(days=120)).strftime('%Y-%m-%d')
    sar_recent_start = (dt.utcnow() - td(days=24)).strftime('%Y-%m-%d')
    sar_baseline_start = (dt.utcnow() - td(days=96)).strftime('%Y-%m-%d')

    # Niger Delta + Nigeria bounds
    nigeria = ee.Geometry.Rectangle([2.5, 4.0, 14.7, 13.9])

    # Sentinel-2: Cloud Score+ gives per-pixel surface visibility (0..1).
    # qualityMosaic selects the clearest available observation per pixel.
    qa_band = 'cs_cdf'
    clear_threshold = 0.75
    cloud_scores = ee.ImageCollection('GOOGLE/CLOUD_SCORE_PLUS/V1/S2_HARMONIZED')
    s2 = (ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
          .filterDate(start_date, end_date)
          .filterBounds(nigeria)
          .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', 80))
          .linkCollection(cloud_scores, [qa_band]))

    clear_s2 = s2.map(
        lambda image: image.updateMask(image.select(qa_band).gte(clear_threshold))
    )
    composite = clear_s2.qualityMosaic(qa_band)

    # True color. Fill strict Cloud Score+ mask holes from the full-window
    # median so map tiles never expose stepped no-data tears.
    rgb_fallback = s2.select(['B4', 'B3', 'B2']).median()
    rgb = composite.select(['B4', 'B3', 'B2']).unmask(rgb_fallback).clip(nigeria)
    rgb_vis = {'min': 0, 'max': 3000}
    rgb_map = rgb.getMapId(rgb_vis)
    satellite_url = rgb_map['tile_fetcher'].url_format

    # SEN2SRLite consumes normalized L2A B04/B03/B02/B08 reflectance. These
    # private tile streams use a fixed 0..10000 scale so the inference adapter
    # can reconstruct 0..1 reflectance instead of learning from display colors.
    model_rgb_map = rgb.getMapId({'min': 0, 'max': 10000})
    nir_fallback = s2.select('B8').median()
    nir = composite.select('B8').unmask(nir_fallback).clip(nigeria)
    model_nir_map = nir.getMapId({'min': 0, 'max': 10000, 'palette': ['000000', 'ffffff']})

    # Persistent vegetation products adapted from vegetation.txt. Six monthly
    # SCL-masked composites are compared with a rolling three-year baseline.
    def process_vegetation(image):
        scl = image.select('SCL')
        mask = scl.neq(3).And(scl.neq(9)).And(scl.neq(10))
        vegetation_ndvi = image.normalizedDifference(['B8', 'B4']).rename('NDVI')
        return image.addBands(vegetation_ndvi).updateMask(mask)

    vegetation_source = (ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
                         .filterBounds(nigeria)
                         .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', 100))
                         .map(process_vegetation))
    end_ee = ee.Date(end_date)
    vegetation_start = end_ee.advance(-6, 'month')
    baseline_ndvi = (vegetation_source
                     .filterDate(end_ee.advance(-3, 'year'), end_ee)
                     .select('NDVI').mean())

    def monthly_vegetation(month_index):
        month_start = vegetation_start.advance(month_index, 'month')
        monthly = (vegetation_source
                   .filterDate(month_start, month_start.advance(1, 'month'))
                   .median().select('NDVI').unmask(0))
        anomaly = monthly.subtract(baseline_ndvi).rename('Anomaly')
        return monthly.addBands(anomaly).set('system:time_start', month_start.millis())

    vegetation_collection = ee.ImageCollection.fromImages(
        ee.List.sequence(0, 5).map(monthly_vegetation)
    )
    latest_vegetation = ee.Image(
        vegetation_collection.sort('system:time_start', False).first()
    ).clip(nigeria)
    ndvi = latest_vegetation.select('NDVI')
    ndvi_vis = {
        'min': 0, 'max': 0.8,
        'palette': ['#1a1a1a', '#c7e9c0', '#74c476', '#31a354', '#006d2c']
    }
    ndvi_map = ndvi.getMapId(ndvi_vis)
    ndvi_url = ndvi_map['tile_fetcher'].url_format
    anomaly_map = latest_vegetation.select('Anomaly').getMapId({
        'min': -0.2, 'max': 0.2,
        'palette': ['#d7191c', '#ffffbf', '#2b83ba'],
    })
    vegetation_timestamp = ee.Date(
        latest_vegetation.get('system:time_start')
    ).format('YYYY-MM-dd').getInfo()

    # Landsat Collection 2 Level 2 surface temperature. ST_B10 is native
    # 100 m thermal data resampled to 30 m; QA_PIXEL removes invalid pixels.
    def landsat_lst(image):
        qa = image.select('QA_PIXEL')
        clear = (qa.bitwiseAnd(1 << 0).eq(0)
                 .And(qa.bitwiseAnd(1 << 1).eq(0))
                 .And(qa.bitwiseAnd(1 << 2).eq(0))
                 .And(qa.bitwiseAnd(1 << 3).eq(0))
                 .And(qa.bitwiseAnd(1 << 4).eq(0))
                 .And(image.select('QA_RADSAT').eq(0)))
        lst = image.select('ST_B10').multiply(0.00341802).add(149.0).subtract(273.15)
        return lst.updateMask(clear).rename('LST_C').copyProperties(image, ['system:time_start'])

    landsat = (ee.ImageCollection('LANDSAT/LC08/C02/T1_L2')
               .merge(ee.ImageCollection('LANDSAT/LC09/C02/T1_L2'))
               .filterBounds(nigeria)
               .filterDate(thermal_start, end_date)
               .filter(ee.Filter.eq('PROCESSING_LEVEL', 'L2SP'))
               .map(landsat_lst))
    thermal = landsat.median().clip(nigeria)
    thermal_map = thermal.getMapId({
        'min': 20, 'max': 55,
        'palette': ['#1d4ed8', '#06b6d4', '#22c55e', '#facc15', '#f97316', '#dc2626']
    })

    # Sentinel-1 VV change screening. This highlights unusually dark recent
    # returns over JRC-mapped water; it is evidence for review, never a spill
    # confirmation because calm water, rain cells and natural films look alike.
    sar_source = (ee.ImageCollection('COPERNICUS/S1_GRD')
                  .filterBounds(nigeria)
                  .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VV'))
                  .filter(ee.Filter.eq('instrumentMode', 'IW'))
                  .select('VV'))
    sar_recent_collection = sar_source.filterDate(sar_recent_start, end_date)
    sar_baseline_collection = sar_source.filterDate(sar_baseline_start, sar_recent_start)
    sar_recent = sar_recent_collection.median()
    sar_baseline = sar_baseline_collection.median()
    permanent_or_seasonal_water = ee.Image('JRC/GSW1_4/GlobalSurfaceWater').select('occurrence').gte(25)
    sar_darkening = sar_baseline.subtract(sar_recent).updateMask(permanent_or_seasonal_water)
    sar_screening_map = sar_darkening.updateMask(sar_darkening.gte(2.5)).clip(nigeria).getMapId({
        'min': 2.5, 'max': 8,
        'palette': ['#67e8f9', '#2563eb', '#7c3aed'],
    })

    scene_count = s2.size().getInfo()
    thermal_scene_count = landsat.size().getInfo()
    sar_recent_scene_count = sar_recent_collection.size().getInfo()
    sar_baseline_scene_count = sar_baseline_collection.size().getInfo()
    newest = s2.aggregate_max('system:time_start').getInfo()
    newest_date = dt.utcfromtimestamp(newest / 1000).strftime('%Y-%m-%d') if newest else None

    return {
        'satellite_url': satellite_url,
        'sr_rgb_url': model_rgb_map['tile_fetcher'].url_format,
        'sr_nir_url': model_nir_map['tile_fetcher'].url_format,
        'ndvi_url': ndvi_url,
        'vegetation_anomaly_url': anomaly_map['tile_fetcher'].url_format,
        'thermal_url': thermal_map['tile_fetcher'].url_format,
        'sar_screening_url': sar_screening_map['tile_fetcher'].url_format,
        'vegetation_timestamp': vegetation_timestamp,
        'metadata': {
            'optical_dataset': 'COPERNICUS/S2_SR_HARMONIZED + Cloud Score+',
            'optical_resolution_m': 10,
            'quality_method': 'Per-pixel Cloud Score+ cs_cdf quality mosaic',
            'gap_fill_method': '90-day Sentinel-2 median for masked Cloud Score+ holes',
            'mosaic_window_days': 90,
            'newest_scene_scope': 'Newest catalog scene anywhere in Nigeria; individual mosaic pixels may be older',
            'clear_threshold': clear_threshold,
            'date_start': start_date,
            'date_end': end_date,
            'newest_scene_date': newest_date,
            'scene_count': scene_count,
            'vegetation_dataset': 'COPERNICUS/S2_SR_HARMONIZED',
            'vegetation_window_months': 6,
            'vegetation_baseline_years': 3,
            'vegetation_latest_month': vegetation_timestamp,
            'thermal_dataset': 'Landsat 8/9 Collection 2 Level 2 ST_B10',
            'thermal_resolution_m': 100,
            'thermal_display_pixel_m': 30,
            'thermal_scene_count': thermal_scene_count,
            'thermal_start': thermal_start,
            'sar_dataset': 'COPERNICUS/S1_GRD VV',
            'sar_recent_start': sar_recent_start,
            'sar_recent_scene_count': sar_recent_scene_count,
            'sar_baseline_start': sar_baseline_start,
            'sar_baseline_scene_count': sar_baseline_scene_count,
            'sar_method': 'Recent VV darkening >= 2.5 dB over JRC mapped water; candidate screening only',
        },
    }


def _get_tile_urls():
    """Return cached tile URLs, regenerating if cache expired."""
    global _tile_cache

    now = time.time()
    if _tile_cache["satellite_url"] and (now - _tile_cache["generated_at"]) < TILE_CACHE_TTL:
        return _tile_cache

    if not GEE_AVAILABLE:
        return {
            "satellite_url": None,
            "sr_rgb_url": None,
            "sr_nir_url": None,
            "ndvi_url": None,
            "vegetation_anomaly_url": None,
            "thermal_url": None,
            "sar_screening_url": None,
            "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "gee_available": False,
            "fallback": True,
            "message": "GEE not authenticated. Use Sentinel-2 Cloudless fallback tiles.",
        }

    try:
        logger.info("Generating fresh GEE tile URLs…")
        generated = _generate_tile_urls()
        _tile_cache = {
            **generated,
            "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "generated_at": now,
            "gee_available": True,
            "fallback": False,
        }
        logger.info("✓ Tile URLs generated and cached for %d seconds.", TILE_CACHE_TTL)
        return _tile_cache
    except Exception as exc:
        logger.error("Failed to generate GEE tiles: %s", exc)
        traceback.print_exc()
        return {
            "satellite_url": None,
            "sr_rgb_url": None,
            "sr_nir_url": None,
            "ndvi_url": None,
            "vegetation_anomaly_url": None,
            "thermal_url": None,
            "sar_screening_url": None,
            "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "gee_available": False,
            "fallback": True,
            "message": f"GEE tile generation error: {str(exc)}",
        }


# ── Fallback mock data ──────────────────────────────────────
MOCK_DATA = {
    "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "sites": [
        {"name": "Bonny Island LNG Terminal", "lat": 4.43, "lon": 7.15, "status": "normal", "temp": 31.2, "maxTemp": 38.7, "fires": 2, "alerts": []},
        {"name": "Forcados Terminal", "lat": 5.35, "lon": 5.35, "status": "warning", "temp": 34.8, "maxTemp": 42.1, "fires": 5, "alerts": ["Elevated thermal signature detected"]},
        {"name": "Escravos Terminal", "lat": 5.59, "lon": 5.17, "status": "normal", "temp": 30.5, "maxTemp": 36.2, "fires": 1, "alerts": []},
        {"name": "Brass Terminal", "lat": 4.31, "lon": 6.24, "status": "normal", "temp": 29.8, "maxTemp": 35.1, "fires": 0, "alerts": []},
        {"name": "Qua Iboe Terminal", "lat": 4.52, "lon": 8.01, "status": "normal", "temp": 30.1, "maxTemp": 37.3, "fires": 1, "alerts": []},
        {"name": "Port Harcourt Refinery", "lat": 4.75, "lon": 7.05, "status": "warning", "temp": 35.6, "maxTemp": 44.2, "fires": 3, "alerts": ["Thermal anomaly above baseline", "Multiple fire detections"]},
        {"name": "Warri Refinery", "lat": 5.52, "lon": 5.73, "status": "normal", "temp": 31.0, "maxTemp": 37.8, "fires": 1, "alerts": []},
        {"name": "Kaduna Refinery", "lat": 10.52, "lon": 7.43, "status": "normal", "temp": 33.2, "maxTemp": 39.5, "fires": 0, "alerts": []},
        {"name": "Bonga FPSO (Offshore)", "lat": 4.10, "lon": 4.80, "status": "critical", "temp": 41.3, "maxTemp": 58.7, "fires": 8, "alerts": [
            "CRITICAL: Extreme thermal anomaly",
            "Multiple high-confidence fire detections",
            "Temperature 3.2\u03c3 above baseline"
        ]},
        {"name": "Agbami FPSO (Offshore)", "lat": 4.28, "lon": 4.65, "status": "normal", "temp": 29.5, "maxTemp": 34.2, "fires": 0, "alerts": []},
    ],
    "summary": {"total": 10, "normal": 7, "warning": 2, "critical": 1, "fires": 15}
}


class DashboardHandler(http.server.SimpleHTTPRequestHandler):
    """Custom handler with API endpoints and CORS support."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(DASHBOARD_DIR), **kwargs)

    def end_headers(self):
        """Add CORS headers to every response."""
        configured = [item.strip() for item in os.getenv("EMBED_ALLOWED_ORIGINS", "").split(",") if item.strip()]
        request_origin = self.headers.get("Origin")
        allowed_origin = "*" if "*" in configured else request_origin if request_origin in configured else None
        if allowed_origin:
            self.send_header("Access-Control-Allow-Origin", allowed_origin)
            if allowed_origin != "*":
                self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        frame_ancestors = "*" if "*" in configured else " ".join(["'self'", *configured])
        self.send_header("Content-Security-Policy", "; ".join([
            "default-src 'self'",
            "script-src 'self' https://unpkg.com https://cdn.jsdelivr.net https://maps.googleapis.com https://maps.gstatic.com",
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com",
            "font-src 'self' data: https://fonts.gstatic.com",
            "img-src 'self' data: blob: https:",
            "connect-src 'self' https:",
            "worker-src 'self' blob:",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'self'",
            f"frame-ancestors {frame_ancestors}",
        ]))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), browsing-topics=()")
        self.send_header("Cross-Origin-Resource-Policy", "same-site")
        if not configured:
            self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_OPTIONS(self):
        """Handle CORS preflight."""
        self.send_response(200)
        self.end_headers()

    def do_POST(self):
        """Accept geometry-based analysis requests without oversized URLs."""
        if self.path != "/api/thermal-buffer":
            self.send_error(404, "Endpoint not found")
            return
        try:
            content_length = int(self.headers.get("Content-Length", "0"))
            if content_length <= 0 or content_length > 64 * 1024:
                raise ValueError("Request body must be between 1 byte and 64 KB")
            payload = json.loads(self.rfile.read(content_length).decode("utf-8"))
            self._handle_thermal_buffer(payload)
        except (ValueError, json.JSONDecodeError) as exc:
            self.send_error(400, str(exc))

    def do_GET(self):
        """Route API requests, fall through to static files."""
        if self.path == "/embed" or self.path.startswith("/embed?"):
            original_path = self.path
            self.path = "/index.html"
            try:
                super().do_GET()
            finally:
                self.path = original_path
        elif self.path == "/api/latest":
            self._handle_api_latest()
        elif self.path.startswith("/api/street-level?"):
            self._handle_street_level()
        elif self.path == "/api/tiles":
            self._handle_api_tiles()
        elif self.path == "/api/gee/status":
            self._handle_gee_status()
        elif self.path == "/api/planet/status":
            self._handle_planet_status()
        elif self.path.startswith("/api/planet/tiles/"):
            self._handle_planet_tile()
        elif self.path in {"/api/amfat/status", "/api/sen2sr/status"}:
            self._handle_amfat_status()
        elif self.path.startswith(("/api/amfat/tiles/", "/api/sen2sr/tiles/")):
            self._handle_amfat_tile()
        elif self.path == "/api/datasets":
            self._handle_api_datasets()
        elif self.path.startswith("/api/download?"):
            self._handle_api_download()
        elif self.path.startswith("/api/elevation-profile?"):
            self._handle_elevation_profile()
        elif self.path.startswith("/api/thermal-buffer?"):
            self._handle_thermal_buffer()
        elif self.path.startswith("/api/site-thermal-trend?"):
            self._handle_site_thermal_trend()
        else:
            super().do_GET()

    def _handle_street_level(self):
        """Proxy KartaView's public nearby-photo search without requiring a key."""
        try:
            query = parse_qs(urlparse(self.path).query)
            lat = float(query.get("lat", [""])[0])
            lon = float(query.get("lon", [""])[0])
            if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                raise ValueError("Coordinates are outside valid bounds")
            remote = (
                "https://api.openstreetcam.org/2.0/photo/"
                f"?lat={lat:.7f}&lng={lon:.7f}&radius=2000&zoomLevel=18"
                "&join=sequence&orderBy=id&orderDirection=desc"
            )
            request = urllib.request.Request(remote, headers={"User-Agent": "OilWatch-Nigeria/1.0"})
            with urllib.request.urlopen(request, timeout=6) as response:
                payload = response.read()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except (ValueError, urllib.error.URLError, TimeoutError) as exc:
            payload = json.dumps({"status": {"result": None}, "message": str(exc)}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    def _handle_api_latest(self):
        """Serve latest report JSON from disk, or fallback to mock data."""
        _ensure_gee_online()
        latest_file = DATA_DIR / "latest.json"
        data = None

        if latest_file.exists():
            try:
                data = json.loads(latest_file.read_text(encoding="utf-8"))
                self.log_message("Serving live data from %s", latest_file)
            except (json.JSONDecodeError, OSError) as e:
                self.log_message("Error reading %s: %s — using mock data", latest_file, e)

        if data is None:
            data = MOCK_DATA.copy()
            data["_source"] = "mock"
            data["timestamp"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            self.log_message("Serving mock data (no live data found)")

        # Distinguish report generation time from the most recent satellite pull.
        acquisition_file = DATA_DIR / "latest_acquisition.json"
        if acquisition_file.exists():
            try:
                acquisition = json.loads(acquisition_file.read_text(encoding="utf-8"))
                data["satellite_acquisition"] = {
                    "last_pulled_at": acquisition.get("generated_at"),
                    "query_start": acquisition.get("query", {}).get("start"),
                    "query_end_exclusive": acquisition.get("query", {}).get("end_exclusive"),
                    "lookback_days": acquisition.get("query", {}).get("lookback_days"),
                    "quality_policy": acquisition.get("quality_policy", {}),
                }
            except (json.JSONDecodeError, OSError) as e:
                self.log_message("Error reading acquisition metadata: %s", e)

        try:
            import config as app_config
            site_keys = {info.name: key for key, info in app_config.SITES.items()}
            for site in data.get("sites", []):
                key = site_keys.get(site.get("name"))
                if not key:
                    continue
                candidates = sorted((DOWNLOADS_DIR / key / "modis_thermal").glob("*/timeseries.json"))
                if candidates:
                    site["timeseries"] = json.loads(candidates[-1].read_text(encoding="utf-8"))
        except (ImportError, json.JSONDecodeError, OSError) as e:
            self.log_message("Could not attach thermal trend cache: %s", e)

        payload = json.dumps(data, indent=2).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _handle_api_tiles(self):
        """Serve GEE tile URLs (cached) or fallback response."""
        # Browser startup and every client tile refresh validate the session.
        _check_gee_health()
        tile_data = _get_tile_urls()

        # Strip internal 'generated_at' from response
        response = {k: v for k, v in tile_data.items() if k != "generated_at"}

        payload = json.dumps(response, indent=2).encode("utf-8")

        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _handle_gee_status(self):
        """Report connection readiness without exposing credential details."""
        _check_gee_health()
        try:
            from auth import _credentials_exist
            credentials_present = _credentials_exist() or bool(os.getenv("GOOGLE_APPLICATION_CREDENTIALS"))
        except Exception:
            credentials_present = False
        payload = json.dumps({
            "connected": GEE_AVAILABLE,
            "credentials_present": credentials_present,
            "project": os.getenv("GEE_PROJECT_ID", "gis-course-automation"),
            "automatic_startup": True,
            "setup_guide": "/GEE_SETUP.md",
        }, indent=2).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _planet_config(self):
        """Return validated Planet settings without exposing the API key."""
        api_key = os.getenv("PLANET_API_KEY", "").strip()
        mosaic = os.getenv("PLANET_MOSAIC_NAME", "").strip()
        if mosaic and not all(char.isalnum() or char in "-_." for char in mosaic):
            mosaic = ""
        return api_key, mosaic

    def _handle_planet_status(self):
        """Report whether the server can proxy an entitled Planet mosaic."""
        api_key, mosaic = self._planet_config()
        configured = bool(api_key and mosaic)
        message = (
            "Planet imagery is ready. Imagery date and cadence follow the configured mosaic."
            if configured else
            "Set PLANET_API_KEY and PLANET_MOSAIC_NAME in .env, then restart the dashboard."
        )
        payload = json.dumps({
            "configured": configured,
            "mosaic": mosaic or None,
            "tile_url": "/api/planet/tiles/{z}/{x}/{y}.png" if configured else None,
            "message": message,
        }, indent=2).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _handle_planet_tile(self):
        """Proxy Planet XYZ tiles so browser clients never receive the API key."""
        api_key, mosaic = self._planet_config()
        if not api_key or not mosaic:
            self.send_error(503, "Planet imagery is not configured")
            return
        try:
            tile_path = urlparse(self.path).path.removeprefix("/api/planet/tiles/")
            z_text, x_text, y_file = tile_path.split("/")
            y_text = y_file.removesuffix(".png")
            z, x, y = int(z_text), int(x_text), int(y_text)
            if not (0 <= z <= 18 and 0 <= x < 2 ** z and 0 <= y < 2 ** z):
                raise ValueError("Tile coordinate is outside the valid XYZ range")
            remote = (
                f"https://tiles.planet.com/basemaps/v1/planet-tiles/{mosaic}"
                f"/gmap/{z}/{x}/{y}.png?api_key={api_key}"
            )
            request = urllib.request.Request(remote, headers={"User-Agent": "OilWatch-Nigeria/1.0"})
            with urllib.request.urlopen(request, timeout=15) as response:
                payload = response.read()
                content_type = response.headers.get_content_type()
            self.send_response(200)
            self.send_header("Content-Type", content_type if content_type.startswith("image/") else "image/png")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except ValueError as exc:
            self.send_error(400, str(exc))
        except urllib.error.HTTPError as exc:
            status = exc.code if exc.code in (401, 403, 404) else 502
            self.send_error(status, "Planet tile request was rejected")
        except (urllib.error.URLError, TimeoutError):
            self.send_error(502, "Planet tile service is unavailable")

    def _amfat_config(self):
        """Resolve the bundled SEN2SRLite adapter and official CC0 model."""
        runner = PROJECT_ROOT / "tools" / "sen2sr_infer.py"
        model_dir = PROJECT_ROOT / "models" / "SEN2SRLite_RGBN"
        python_executable = PROJECT_ROOT / ".sen2sr-venv" / "Scripts" / "python.exe"
        model_files = (
            model_dir / "mlm.json", model_dir / "load.py",
            model_dir / "model.safetensor", model_dir / "hard_constraint.safetensor",
        )
        ready_file = model_dir / ".runtime-ok"
        return {
            "runner": runner,
            "model_dir": model_dir,
            "python": python_executable,
            "model_files": model_files,
            "ready_file": ready_file,
            "available": runner.is_file() and python_executable.is_file() and ready_file.is_file() and all(path.is_file() for path in model_files),
        }

    def _handle_amfat_status(self):
        config = self._amfat_config()
        missing = []
        if not config["runner"].is_file():
            missing.append("inference runner")
        if not all(path.is_file() for path in config["model_files"]):
            missing.append("official pretrained model")
        if not config["python"].is_file():
            missing.append("SEN2SR Python runtime")
        elif not config["ready_file"].is_file():
            missing.append("validated GPU inference")
        payload = json.dumps({
            "available": config["available"],
            "model": "SEN2SRLite NonReference_RGBN_x4",
            "input_resolution_m": 10,
            "display_pixel_spacing_m": 2.5,
            "analysis_authorized": False,
            "source": "Best-clear Sentinel-2 L2A B04/B03/B02/B08 reflectance",
            "tile_url": "/api/sen2sr/tiles/{z}/{x}/{y}.png" if config["available"] else None,
            "missing": missing,
            "license": "CC0-1.0",
            "warning": "AI-reconstructed visualization; details may be synthetic. Use original 10 m imagery for analysis and evidence.",
        }, indent=2).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    @staticmethod
    def _tile_intersects_nigeria(z, x, y):
        """Limit expensive experimental inference to the application's operating area."""
        n = 2 ** z
        lon_left = x / n * 360.0 - 180.0
        lon_right = (x + 1) / n * 360.0 - 180.0
        lat_top = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / n))))
        lat_bottom = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + 1) / n))))
        return lon_right >= 2.0 and lon_left <= 15.0 and lat_top >= 3.0 and lat_bottom <= 15.0

    def _handle_amfat_tile(self):
        """Create and cache one display-only x4 tile with SEN2SRLite."""
        config = self._amfat_config()
        if not config["available"]:
            self.send_error(503, "SEN2SRLite is not configured; see /api/amfat/status")
            return
        try:
            tile_path = urlparse(self.path).path
            prefix = "/api/sen2sr/tiles/" if tile_path.startswith("/api/sen2sr/tiles/") else "/api/amfat/tiles/"
            tile_path = tile_path.removeprefix(prefix)
            z_text, x_text, y_file = tile_path.split("/")
            z, x, y = int(z_text), int(x_text), int(y_file.removesuffix(".png"))
            if not (z == 16 and 0 <= x < 2 ** z and 0 <= y < 2 ** z):
                raise ValueError("SEN2SRLite native inference is available at zoom 16")
            if not self._tile_intersects_nigeria(z, x, y):
                raise ValueError("SEN2SRLite inference is limited to Nigeria")
            tile_data = _get_tile_urls()
            rgb_template = tile_data.get("sr_rgb_url")
            nir_template = tile_data.get("sr_nir_url")
            if not rgb_template or not nir_template or tile_data.get("fallback"):
                self.send_error(503, "Best-clear Sentinel-2 imagery is unavailable")
                return
            raw_scene_id = str(tile_data.get("timestamp") or "unknown")
            scene_id = "".join(char if char.isalnum() or char in "-_." else "_" for char in raw_scene_id)
            cache_file = AMFAT_CACHE_DIR / scene_id / str(z) / str(x) / f"{y}.png"
            if not cache_file.is_file():
                cache_file.parent.mkdir(parents=True, exist_ok=True)
                # A source tile two levels lower spans a 4x4 grid at the
                # requested zoom. SEN2SRLite x4 produces the matching 1024 px image.
                source_z, source_x, source_y = z - 2, x // 4, y // 4
                rgb_url = rgb_template.replace("{z}", str(source_z)).replace("{x}", str(source_x)).replace("{y}", str(source_y))
                nir_url = nir_template.replace("{z}", str(source_z)).replace("{x}", str(source_x)).replace("{y}", str(source_y))
                with _amfat_inference_lock:
                    if not cache_file.is_file():
                        def fetch_tile(url):
                            request = urllib.request.Request(url, headers={"User-Agent": "OilWatch-Nigeria/1.0"})
                            with urllib.request.urlopen(request, timeout=20) as response:
                                return response.read()
                        rgb_png, nir_png = fetch_tile(rgb_url), fetch_tile(nir_url)
                        with tempfile.TemporaryDirectory(prefix="oilwatch-sen2sr-") as temp_dir:
                            rgb_path = Path(temp_dir) / "rgb.png"
                            nir_path = Path(temp_dir) / "nir.png"
                            output_path = Path(temp_dir) / "output.png"
                            rgb_path.write_bytes(rgb_png)
                            nir_path.write_bytes(nir_png)
                            completed = subprocess.run([
                                str(config["python"]), str(config["runner"]),
                                "--rgb", str(rgb_path), "--nir", str(nir_path),
                                "--output", str(output_path), "--model-dir", str(config["model_dir"]),
                            ], capture_output=True, text=True, timeout=180, check=False)
                            if completed.returncode != 0 or not output_path.is_file():
                                logger.error("SEN2SR runner failed: %s", completed.stderr[-2000:])
                                self.send_error(502, "SEN2SR inference failed")
                                return
                            from PIL import Image
                            with Image.open(output_path) as enhanced:
                                if enhanced.width < 1024 or enhanced.height < 1024:
                                    raise ValueError("SEN2SR runner must return at least a 1024 x 1024 PNG")
                                enhanced = enhanced.convert("RGB")
                                # One inference supplies every 4x4 child tile.
                                for offset_y in range(4):
                                    for offset_x in range(4):
                                        target_x, target_y = source_x * 4 + offset_x, source_y * 4 + offset_y
                                        target = AMFAT_CACHE_DIR / scene_id / str(z) / str(target_x) / f"{target_y}.png"
                                        target.parent.mkdir(parents=True, exist_ok=True)
                                        left, top = offset_x * 256, offset_y * 256
                                        staging = target.with_suffix(".png.tmp")
                                        enhanced.crop((left, top, left + 256, top + 256)).save(staging, "PNG", optimize=True)
                                        staging.replace(target)
            payload = cache_file.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("X-OilWatch-Source", "Sentinel-2-10m")
            self.send_header("X-OilWatch-Enhancement", "SEN2SRLite-RGBN-x4-display-only")
            self.send_header("X-OilWatch-Analysis-Authorized", "false")
            self.end_headers()
            self.wfile.write(payload)
        except ValueError as exc:
            self.send_error(400, str(exc))
        except subprocess.TimeoutExpired:
            self.send_error(504, "SEN2SR inference timed out")
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            logger.warning("SEN2SR tile error: %s", exc)
            self.send_error(502, "SEN2SR source tile is unavailable")

    def _handle_elevation_profile(self):
        """Sample SRTM elevation along a user-drawn lon,lat line."""
        if not GEE_AVAILABLE:
            self.send_error(503, "Earth Engine is not available")
            return
        try:
            import ee
            query = parse_qs(urlparse(self.path).query)
            raw_points = query.get("points", [""])[0].split(";")
            vertices = []
            for item in raw_points:
                lon, lat = (float(value) for value in item.split(","))
                if not (2.0 <= lon <= 15.0 and 3.0 <= lat <= 15.0):
                    raise ValueError("Point is outside the Nigeria profile bounds")
                vertices.append((lon, lat))
            if len(vertices) < 2 or len(vertices) > 50:
                raise ValueError("Provide between 2 and 50 points")

            samples = []
            distance_km = 0.0
            previous = None
            for segment_start, segment_end in zip(vertices, vertices[1:]):
                lon1, lat1 = segment_start
                lon2, lat2 = segment_end
                segment_km = _haversine_km(lat1, lon1, lat2, lon2)
                steps = max(1, min(100, math.ceil(segment_km / 2.0)))
                for step in range(steps + 1):
                    if samples and step == 0:
                        continue
                    fraction = step / steps
                    point = (lon1 + (lon2 - lon1) * fraction, lat1 + (lat2 - lat1) * fraction)
                    if previous:
                        distance_km += _haversine_km(previous[1], previous[0], point[1], point[0])
                    samples.append((point[0], point[1], distance_km))
                    previous = point
            samples = samples[:250]
            features = ee.FeatureCollection([
                ee.Feature(ee.Geometry.Point([lon, lat]), {"distance_km": distance})
                for lon, lat, distance in samples
            ])
            values = (
                ee.Image("USGS/SRTMGL1_003")
                .select("elevation")
                .sampleRegions(collection=features, scale=30, geometries=True)
                .getInfo()
            )
            profile = sorted([
                {
                    "distance_km": round(feature["properties"]["distance_km"], 2),
                    "elevation_m": feature["properties"].get("elevation"),
                }
                for feature in values.get("features", [])
            ], key=lambda row: row["distance_km"])
            payload = json.dumps({
                "source": "USGS SRTMGL1 v3 via Google Earth Engine",
                "native_resolution_m": 30,
                "profile": profile,
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except (ValueError, TypeError) as e:
            self.send_error(400, str(e))
        except Exception as e:
            self.log_message("Elevation profile failed: %s", e)
            self.send_error(500, "Elevation sampling failed")

    def _handle_thermal_buffer(self, request_payload=None):
        """Query VIIRS/Landsat/Sentinel context around a point, line or polygon.

        NOAA-21 is deliberately reported as unavailable until a NASA FIRMS MAP_KEY
        is configured; it is not silently replaced with another sensor.
        """
        if not GEE_AVAILABLE:
            self.send_error(503, "Earth Engine is not available")
            return
        try:
            import ee
            if request_payload is None:
                query = parse_qs(urlparse(self.path).query)
                lat = float(query.get("lat", [""])[0])
                lon = float(query.get("lon", [""])[0])
                geometry = {"type": "Point", "coordinates": [lon, lat]}
                radius_km = float(query.get("radius_km", ["5"])[0])
                days = int(query.get("days", ["7"])[0])
            else:
                geometry = request_payload.get("geometry")
                radius_km = float(request_payload.get("radius_km", 5))
                days = int(request_payload.get("days", 7))
            vertices = _geometry_vertices(geometry)
            if not 0.1 <= radius_km <= 100.0:
                raise ValueError("Radius must be between 0.1 and 100 km")
            if not 1 <= days <= 30:
                raise ValueError("Days must be between 1 and 30")

            lon = sum(vertex[0] for vertex in vertices) / len(vertices)
            lat = sum(vertex[1] for vertex in vertices) / len(vertices)

            end = datetime.now(timezone.utc)
            start = end - timedelta(days=days)
            start_text, end_text = start.strftime("%Y-%m-%d"), (end + timedelta(days=1)).strftime("%Y-%m-%d")
            analysis_geometry = ee.Geometry(geometry)
            region = analysis_geometry.buffer(radius_km * 1000)
            background = analysis_geometry.buffer(radius_km * 2000).difference(region)
            observations = []
            feeds = []

            for sensor, collection_id in (
                ("Suomi-NPP VIIRS 375 m", "NASA/LANCE/SNPP_VIIRS/C2"),
                ("NOAA-20 VIIRS 375 m", "NASA/LANCE/NOAA20_VIIRS/C2"),
            ):
                collection = (ee.ImageCollection(collection_id)
                              .filterDate(start_text, end_text)
                              .filterBounds(region))

                def sample_fire(image):
                    fire = image.updateMask(image.select("confidence").gte(1))
                    return fire.select(["Bright_ti4", "Bright_ti5", "confidence", "frp", "acq_epoch", "DayNight"]).sample(
                        region=region, scale=375, geometries=True, tileScale=2
                    ).map(lambda feature: feature.set({
                        "sensor": sensor,
                        "observed_date": image.date().format("YYYY-MM-dd"),
                    }))

                sampled = ee.FeatureCollection(collection.map(sample_fire).flatten()).limit(300).getInfo()
                sensor_rows = []
                for feature in sampled.get("features", []):
                    props = feature.get("properties", {})
                    coords = feature.get("geometry", {}).get("coordinates", [None, None])
                    if coords[0] is None:
                        continue
                    row = {
                        "sensor": sensor,
                        "lon": round(coords[0], 6), "lat": round(coords[1], 6),
                        "observed_date": props.get("observed_date"),
                        "brightness_k": props.get("Bright_ti4"),
                        "frp_mw": props.get("frp"),
                        "confidence": props.get("confidence"),
                        "day_night": props.get("DayNight"),
                        "distance_km": round(_distance_to_geometry_km(coords[1], coords[0], geometry), 2),
                    }
                    sensor_rows.append(row)
                observations.extend(sensor_rows)
                feeds.append({"name": sensor, "status": "live", "detections": len(sensor_rows), "collection": collection_id})

            firms_key = os.getenv("FIRMS_MAP_KEY", "").strip()
            if firms_key:
                query_days = min(days, 10)  # FIRMS area API limit per request
                min_lon = min(vertex[0] for vertex in vertices)
                max_lon = max(vertex[0] for vertex in vertices)
                min_lat = min(vertex[1] for vertex in vertices)
                max_lat = max(vertex[1] for vertex in vertices)
                lat_pad = radius_km / 110.574
                lon_pad = radius_km / (111.320 * max(0.2, math.cos(math.radians(lat))))
                area = f"{min_lon-lon_pad},{min_lat-lat_pad},{max_lon+lon_pad},{max_lat+lat_pad}"
                firms_url = f"https://firms.modaps.eosdis.nasa.gov/api/area/csv/{firms_key}/VIIRS_NOAA21_NRT/{area}/{query_days}/{end.strftime('%Y-%m-%d')}"
                try:
                    with urllib.request.urlopen(firms_url, timeout=25) as response:
                        rows = list(csv.DictReader(io.StringIO(response.read().decode("utf-8-sig"))))
                    noaa21_rows = []
                    for row in rows:
                        row_lat, row_lon = float(row["latitude"]), float(row["longitude"])
                        distance = _distance_to_geometry_km(row_lat, row_lon, geometry)
                        if distance > radius_km:
                            continue
                        noaa21_rows.append({
                            "sensor": "NOAA-21 VIIRS 375 m", "lat": row_lat, "lon": row_lon,
                            "observed_date": row.get("acq_date"), "brightness_k": float(row["bright_ti4"]) if row.get("bright_ti4") else None,
                            "frp_mw": float(row["frp"]) if row.get("frp") else None,
                            "confidence": row.get("confidence"), "day_night": row.get("daynight"),
                            "distance_km": round(distance, 2),
                        })
                    observations.extend(noaa21_rows)
                    feeds.append({"name": "NOAA-21 VIIRS 375 m", "status": "live", "detections": len(noaa21_rows), "collection": "NASA FIRMS Area API", "window_days": query_days})
                except Exception as exc:
                    feeds.append({"name": "NOAA-21 VIIRS 375 m", "status": "error", "detections": None, "collection": "NASA FIRMS Area API", "message": str(exc)[:160]})
            else:
                feeds.append({
                    "name": "NOAA-21 VIIRS 375 m", "status": "configuration_required",
                    "detections": None, "collection": "NASA FIRMS Area API",
                    "message": "Set FIRMS_MAP_KEY to enable NOAA-21; this feed is not in the Earth Engine catalog.",
                })

            def landsat_lst(image):
                qa = image.select("QA_PIXEL")
                clear = qa.bitwiseAnd(31).eq(0).And(image.select("QA_RADSAT").eq(0))
                return image.select("ST_B10").multiply(0.00341802).add(149).subtract(273.15).updateMask(clear).rename("LST_C")

            lst = (ee.ImageCollection("LANDSAT/LC08/C02/T1_L2")
                   .merge(ee.ImageCollection("LANDSAT/LC09/C02/T1_L2"))
                   .filterDate((end - timedelta(days=120)).strftime("%Y-%m-%d"), end_text)
                   .filterBounds(region).filter(ee.Filter.eq("PROCESSING_LEVEL", "L2SP"))
                   .map(landsat_lst).median())
            lst_site = lst.reduceRegion(ee.Reducer.mean().combine(ee.Reducer.max(), sharedInputs=True), region, 100, maxPixels=1e7).getInfo()
            lst_background = lst.reduceRegion(ee.Reducer.mean(), background, 100, maxPixels=1e7).getInfo()

            cloud_score = ee.ImageCollection("GOOGLE/CLOUD_SCORE_PLUS/V1/S2_HARMONIZED")
            s2 = (ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
                  .filterDate((end - timedelta(days=90)).strftime("%Y-%m-%d"), end_text)
                  .filterBounds(region).linkCollection(cloud_score, ["cs_cdf"])
                  .map(lambda image: image.updateMask(image.select("cs_cdf").gte(0.75))))
            swir = s2.median().normalizedDifference(["B12", "B8A"]).rename("SWIR_ANOMALY")
            swir_site = swir.reduceRegion(ee.Reducer.mean().combine(ee.Reducer.max(), sharedInputs=True), region, 20, maxPixels=1e7).getInfo()
            swir_background = swir.reduceRegion(ee.Reducer.mean(), background, 20, maxPixels=1e7).getInfo()

            lst_mean = lst_site.get("LST_C_mean")
            lst_bg = lst_background.get("LST_C")
            delta = round(lst_mean - lst_bg, 2) if lst_mean is not None and lst_bg is not None else None
            recurring = len({(row["sensor"], row["observed_date"]) for row in observations}) >= 2
            evidence_count = sum([bool(observations), delta is not None and delta >= 2, recurring])
            confidence = "high" if evidence_count == 3 else "medium" if evidence_count == 2 else "low"
            result = {
                "centre": {"lat": lat, "lon": lon}, "radius_km": radius_km,
                "geometry": geometry,
                "geometry_type": geometry["type"],
                "buffer_geojson": region.getInfo(),
                "period": {"start": start_text, "end": end.strftime("%Y-%m-%d"), "days": days},
                "generated_at": datetime.now(timezone.utc).isoformat(),
                "feeds": feeds, "observations": observations,
                "land_surface_temperature": {
                    "source": "Landsat 8/9 Collection 2 Level 2", "resolution_m": 100,
                    "buffer_mean_c": round(lst_mean, 2) if lst_mean is not None else None,
                    "buffer_max_c": round(lst_site.get("LST_C_max"), 2) if lst_site.get("LST_C_max") is not None else None,
                    "background_mean_c": round(lst_bg, 2) if lst_bg is not None else None,
                    "delta_c": delta,
                },
                "swir_context": {
                    "source": "Sentinel-2 SR Cloud Score+", "resolution_m": 20,
                    "buffer_mean": swir_site.get("SWIR_ANOMALY_mean"), "buffer_max": swir_site.get("SWIR_ANOMALY_max"),
                    "background_mean": swir_background.get("SWIR_ANOMALY"),
                },
                "assessment": {
                    "confidence": confidence, "recurring_detection": recurring,
                    "label": "Satellite heat detected near selected area" if observations else "No VIIRS detection in selected period",
                    "caution": "A thermal anomaly does not by itself identify flaring, bunkering, leakage or equipment status.",
                },
            }
            payload = json.dumps(result, allow_nan=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except (ValueError, TypeError) as e:
            self.send_error(400, str(e))
        except Exception as e:
            self.log_message("Thermal buffer failed: %s", e)
            logger.exception("Thermal buffer failed")
            self.send_error(500, "Thermal buffer analysis failed")

    def _handle_site_thermal_trend(self):
        """Return dated heat observations for one selected asset location."""
        if not GEE_AVAILABLE:
            self.send_error(503, "Earth Engine is not available")
            return
        try:
            import ee
            query = parse_qs(urlparse(self.path).query)
            lat = float(query.get("lat", [""])[0])
            lon = float(query.get("lon", [""])[0])
            days = int(query.get("days", ["30"])[0])
            radius_km = float(query.get("radius_km", ["5"])[0])
            if not (3 <= lat <= 15 and 2 <= lon <= 15):
                raise ValueError("Site is outside Nigeria analysis bounds")
            if not 7 <= days <= 120 or not 1 <= radius_km <= 10:
                raise ValueError("Use 7-120 days and a 1-10 km radius")
            end = datetime.now(timezone.utc)
            start_text = (end - timedelta(days=days)).strftime("%Y-%m-%d")
            end_text = (end + timedelta(days=1)).strftime("%Y-%m-%d")
            region = ee.Geometry.Point([lon, lat]).buffer(radius_km * 1000)
            viirs_rows = []

            for sensor, collection_id in (
                ("Suomi-NPP", "NASA/LANCE/SNPP_VIIRS/C2"),
                ("NOAA-20", "NASA/LANCE/NOAA20_VIIRS/C2"),
            ):
                collection = (ee.ImageCollection(collection_id).filterDate(start_text, end_text).filterBounds(region))

                def image_stats(image):
                    valid = image.updateMask(image.select("confidence").gte(1))
                    stats = valid.select(["Bright_ti4", "frp"]).reduceRegion(
                        ee.Reducer.max(), region, 375, bestEffort=True, maxPixels=1e6
                    )
                    return ee.Feature(None, {
                        "date": image.date().format("YYYY-MM-dd"), "sensor": sensor,
                        "brightness_k": stats.get("Bright_ti4"), "frp_mw": stats.get("frp"),
                    })

                image_list = collection.toList(collection.size())
                features = ee.FeatureCollection(image_list.map(lambda image: image_stats(ee.Image(image)))).getInfo().get("features", [])
                for feature in features:
                    props = feature.get("properties", {})
                    value = props.get("brightness_k")
                    if value is not None:
                        viirs_rows.append({
                            "date": props.get("date"), "sensor": sensor,
                            "brightness_k": round(value, 2),
                            "brightness_c": round(value - 273.15, 2),
                            "frp_mw": round(props.get("frp_mw"), 3) if props.get("frp_mw") is not None else None,
                        })

            # Collapse same-day overpasses to the strongest validated signature.
            daily = {}
            for row in viirs_rows:
                current = daily.get(row["date"])
                if current is None or row["brightness_k"] > current["brightness_k"]:
                    daily[row["date"]] = row
            series = sorted(daily.values(), key=lambda row: row["date"])
            highest = max(series, key=lambda row: row["brightness_k"]) if series else None
            payload = json.dumps({
                "site": {"lat": lat, "lon": lon}, "radius_km": radius_km,
                "period": {"start": start_text, "end": end.strftime("%Y-%m-%d"), "days": days},
                "metric": "VIIRS I-4 fire-pixel brightness temperature",
                "unit": "°C", "native_unit": "K", "resolution_m": 375,
                "series": series, "highest": highest,
                "sources": ["NASA/LANCE/SNPP_VIIRS/C2", "NASA/LANCE/NOAA20_VIIRS/C2"],
                "caution": "Brightness temperature is a satellite heat signature, not ambient air or equipment temperature.",
            }, allow_nan=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except (ValueError, TypeError) as e:
            self.send_error(400, str(e))
        except Exception as e:
            logger.exception("Site thermal trend failed")
            self.send_error(500, "Site thermal trend failed")

    def _handle_api_datasets(self):
        """Return a compact inventory of locally extracted geospatial assets."""
        assets = []
        if DOWNLOADS_DIR.exists():
            for path in DOWNLOADS_DIR.rglob("*"):
                if path.is_file() and path.suffix.lower() in {".tif", ".tiff", ".csv", ".json", ".geojson"}:
                    rel = path.relative_to(DOWNLOADS_DIR).as_posix()
                    assets.append({
                        "path": rel,
                        "format": path.suffix.lower().lstrip("."),
                        "size_bytes": path.stat().st_size,
                        "download_url": f"/api/download?path={rel}",
                    })
        payload = json.dumps({
            "catalog_standard": "STAC-ready asset inventory",
            "asset_count": len(assets),
            "assets": assets,
        }, indent=2).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _handle_api_download(self):
        """Download one allow-listed asset without permitting path traversal."""
        requested = parse_qs(urlparse(self.path).query).get("path", [""])[0]
        root = DOWNLOADS_DIR.resolve()
        target = (root / requested).resolve()
        if root not in target.parents or not target.is_file():
            self.send_error(404, "Dataset not found")
            return
        content_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Disposition", f'attachment; filename="{target.name}"')
        self.send_header("Content-Length", str(target.stat().st_size))
        self.end_headers()
        with target.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                self.wfile.write(chunk)

    def log_message(self, format, *args):
        """Custom log formatting."""
        timestamp = datetime.now().strftime("%H:%M:%S")
        sys.stderr.write(f"  [{timestamp}] {format % args}\n")


def main():
    parser = argparse.ArgumentParser(description="OilWatch Nigeria Dashboard Server")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"Port to serve on (default: {DEFAULT_PORT})")
    parser.add_argument("--gee", action="store_true", help="Deprecated: Earth Engine now connects automatically when credentials exist")
    parser.add_argument("--offline", action="store_true", help="Skip automatic Earth Engine initialisation")
    args = parser.parse_args()

    port = args.port

    print(flush=True)
    print("  +------------------------------------------------------+", flush=True)
    print("  |     OilWatch Nigeria -- Dashboard Server  v2          |", flush=True)
    print("  +------------------------------------------------------+", flush=True)
    print(f"  |  Dashboard:  http://localhost:{port}                    |", flush=True)
    print(f"  |  API:        http://localhost:{port}/api/latest         |", flush=True)
    print(f"  |  Tiles:      http://localhost:{port}/api/tiles          |", flush=True)
    print("  +------------------------------------------------------+", flush=True)

    # Try GEE initialisation
    print("  Checking Google Earth Engine credentials..." if not args.offline else "  Starting in forced offline mode...", flush=True)
    gee_ok = _try_gee_init() if not args.offline else False
    if gee_ok:
        print("  [OK] GEE authenticated - live Sentinel-2 tiles ready", flush=True)
    else:
        print("  [!!] GEE unavailable - using dated NASA VIIRS fallback", flush=True)

    if not args.offline:
        _start_gee_keepalive()
        print(f"  [OK] GEE keep-alive enabled - health check every {GEE_KEEPALIVE_INTERVAL // 60} minutes", flush=True)

    if DATA_DIR.exists():
        latest = DATA_DIR / "latest.json"
        if latest.exists():
            print("  [OK] Live data file found", flush=True)
        else:
            print("  [!!] No latest.json - will serve mock data", flush=True)
    else:
        print("  [!!] Data directory not found - using mock data", flush=True)

    print(flush=True)
    print(f"  Server is running! Open http://localhost:{port} in your browser.", flush=True)
    print(f"  Press Ctrl+C to stop.\n", flush=True)

    with http.server.ThreadingHTTPServer(("127.0.0.1", port), DashboardHandler) as server:
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            _gee_keepalive_stop.set()
            print("\n  Server stopped.")


if __name__ == "__main__":
    main()
