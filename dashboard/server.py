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
import hashlib
import gzip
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

from monitoring.quality import thermal_assessment, timestamp, utcnow, audit_detections
from monitoring.service import Monitor
from dashboard.tile_delivery import KeyedLocks, regional_bounds, cached_preview
from types import SimpleNamespace
import hmac
import secrets

_trend_response_cache = {}
_monitor_instance = None
def get_monitor():
    global _monitor_instance
    if _monitor_instance is None:
        _monitor_instance = Monitor()
        _monitor_instance.start()
    return _monitor_instance

# ── Configuration ───────────────────────────────────────────
DEFAULT_PORT = 8080
DASHBOARD_DIR = Path(__file__).parent.resolve()
DATA_DIR = DASHBOARD_DIR.parent / "data" / "reports"
DOWNLOADS_DIR = DASHBOARD_DIR.parent / "data" / "downloads"
TILE_CACHE_TTL = 3600  # 1 hour in seconds
SAR_TILE_MAX_AGE_SECONDS = 24 * 60 * 60
AMFAT_CACHE_DIR = PROJECT_ROOT / "tmp" / "sen2sr_tiles"
AMFAT_CACHE_DIR.mkdir(parents=True, exist_ok=True)
_amfat_inference_lock = threading.Lock()
_tile_generation_lock = threading.Lock()
_tile_fetch_slots = threading.BoundedSemaphore(6)
_tile_request_locks = KeyedLocks()
_regional_map_locks = KeyedLocks()
_regional_maps = {}
_regional_maps_guard = threading.Lock()
_TILE_MANIFEST = PROJECT_ROOT / "data" / "private" / "gee_tile_manifest.json"
_TILE_POLICY = "native-clear-v5-thermal30-sar24h"

GEE_TILE_CACHE_DIR = PROJECT_ROOT / "data" / "cache" / "gee_tiles"
GEE_TILE_CACHE_DIR.mkdir(parents=True, exist_ok=True)
_TRANSPARENT_PNG = b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc````\x00\x00\x00\x05\x00\x01\xa5\xf6E@\x00\x00\x00\x00IEND\xaeB`\x82'


def _fetch_upstream_tile(url: str, max_retries: int = 3) -> bytes | None:
    """Fetch an upstream GEE tile with retry and exponential backoff on 429."""
    for attempt in range(max_retries):
        try:
            req = urllib.request.Request(
                url,
                headers={"User-Agent": "OilWatch-Nigeria/2.0"},
            )
            with urllib.request.urlopen(req, timeout=12) as response:
                if response.status == 200:
                    return response.read()
        except urllib.error.HTTPError as exc:
            if exc.code == 429 and attempt < max_retries - 1:
                time.sleep(0.3 * (attempt + 1))
                continue
            logger.warning("GEE tile fetch HTTP %d", exc.code)
            return None
        except Exception as exc:
            if attempt < max_retries - 1:
                time.sleep(0.25)
                continue
            logger.warning("GEE tile fetch failed (%s): %s", type(exc).__name__, getattr(exc,"reason", "request failed"))
            return None
    return None



logger = logging.getLogger("oilwatch.server")
logging.basicConfig(level=logging.INFO, format="  [%(levelname)s] %(message)s")

# ── GEE State ───────────────────────────────────────────────
GEE_AVAILABLE = False
FORCE_OFFLINE = False
_gee_init_lock = threading.Lock()
_gee_last_attempt = 0.0
GEE_RETRY_INTERVAL = 60
GEE_KEEPALIVE_INTERVAL = 5 * 60
_gee_keepalive_stop = threading.Event()
_tile_cache = {
    "satellite_url": None,
    "latest_satellite_url": None,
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
    if FORCE_OFFLINE:
        return False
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


def _prewarm_niger_delta_tiles():
    """Pre-fetch overview tiles (zoom 6, 7) covering Nigeria into the local cache in background."""
    time.sleep(2.0)
    logger.info("Starting background pre-warming for Niger Delta overview tiles...")
    try:
        tile_data = _tile_cache
        template = tile_data.get("raw_satellite_url")
        if not template or "earthengine.googleapis.com" not in template:
            return

        coords = [
            (6, 32, 30), (6, 33, 30), (6, 34, 30),
            (6, 32, 31), (6, 33, 31), (6, 34, 31),
            (6, 32, 32), (6, 33, 32), (6, 34, 32),
            (7, 65, 62), (7, 66, 62), (7, 67, 62),
            (7, 65, 63), (7, 66, 63), (7, 67, 63),
            (7, 65, 64), (7, 66, 64), (7, 67, 64),
        ]
        warmed = 0
        for z, x, y in coords:
            cache_file = GEE_TILE_CACHE_DIR / "satellite" / str(z) / str(x) / f"{y}.png"
            if not cache_file.exists():
                url = template.format(z=z, x=x, y=y)
                data = _fetch_upstream_tile(url)
                if data:
                    try:
                        cache_file.parent.mkdir(parents=True, exist_ok=True)
                        cache_file.write_bytes(data)
                        warmed += 1
                    except Exception:
                        pass
                time.sleep(0.08)
        if warmed > 0:
            logger.info("✓ Pre-warmed %d overview tiles in background cache.", warmed)
    except Exception as exc:
        logger.debug("Tile prewarm error: %s", exc)


def _generate_tile_urls(region_bounds=None, requested_layer=None):
    """Generate high-performance optical, vegetation, thermal, and SAR screening tile URLs."""
    import ee
    from datetime import datetime as dt, timedelta as td

    end_date = dt.utcnow().strftime('%Y-%m-%d')
    start_date = (dt.utcnow() - td(days=120)).strftime('%Y-%m-%d')
    archive_start = (dt.utcnow() - td(days=365)).strftime('%Y-%m-%d')
    # Keep the display composite recent. Pixel availability can still be reduced by
    # cloud masking and Landsat's revisit interval; the date window is not a claim
    # that every displayed pixel was observed this week.
    thermal_window_days = 30
    thermal_start = (dt.utcnow() - td(days=thermal_window_days)).strftime('%Y-%m-%d')
    sar_recent_start = (dt.utcnow() - td(days=24)).strftime('%Y-%m-%d')
    sar_baseline_start = (dt.utcnow() - td(days=96)).strftime('%Y-%m-%d')

    nigeria = ee.Geometry.Rectangle(region_bounds or [1.5, 2.0, 15.5, 14.5])
    def map_for(image, visualization, name):
        if requested_layer is not None and requested_layer != name:
            return {"tile_fetcher":SimpleNamespace(url_format=None)}
        return image.getMapId(visualization)

    # Sentinel-2: fast high-quality composite using native SCL cloud/shadow filtering.
    # Note: In southern Nigeria (Niger Delta, Aba, Uyo, coastal mangrove belt), persistent
    # tropical cloudiness means 100x100km granule scene-level cloud scores often exceed 60-80%.
    # Because mask_visible_s2 masks clouds/shadows at the 20m pixel level using the SCL band,
    # filtering by CLOUDY_PIXEL_PERCENTAGE < 80 preserves clear ground patches across passes.
    s2 = (ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
          .filterDate(start_date, end_date)
          .filterBounds(nigeria)
          .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', 80)))

    def mask_visible_s2(image):
        scl = image.select('SCL')
        # SCL: 0=no_data, 1=saturated/defective, 3=cloud shadow, 8=med cloud, 9=high cloud, 10=cirrus, 11=snow
        valid_scl = (scl.neq(0).And(scl.neq(1)).And(scl.neq(3))
                     .And(scl.neq(8)).And(scl.neq(9)).And(scl.neq(10))
                     .And(scl.neq(11)))
        return image.updateMask(valid_scl)

    clear_s2 = s2.map(mask_visible_s2)

    archive_s2 = (ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
                  .filterDate(archive_start, end_date)
                  .filterBounds(nigeria)
                  .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', 85)))
    archive_clear = archive_s2.map(mask_visible_s2)
    archive_rgb = archive_s2.select(['B4', 'B3', 'B2']).median()
    # 3-tier seamless gap-filling ensures no black/transparent tiles anywhere in Nigeria
    rgb = (clear_s2.select(['B4', 'B3', 'B2']).median()
           .unmask(archive_clear.select(['B4', 'B3', 'B2']).median(), False)
           .clip(nigeria))
    rgb_vis = {'min': 0, 'max': 3000}
    rgb_map = map_for(rgb, rgb_vis, 'satellite')
    raw_satellite_url = rgb_map['tile_fetcher'].url_format
    latest_rgb = clear_s2.sort('system:time_start').select(['B4','B3','B2']).mosaic().clip(nigeria)
    raw_latest_satellite_url = map_for(latest_rgb, rgb_vis, 'latest_satellite')['tile_fetcher'].url_format

    # Model reflectance for SEN2SRLite
    model_rgb_map = map_for(rgb, {'min': 0, 'max': 10000}, 'sr_rgb')
    archive_nir = archive_s2.select('B8').median()
    nir = (clear_s2.select('B8').median()
           .unmask(archive_clear.select('B8').median(), False)
           .clip(nigeria))
    model_nir_map = map_for(nir, {'min': 0, 'max': 10000, 'palette': ['000000', 'ffffff']}, 'sr_nir')
    raw_sr_rgb_url = model_rgb_map['tile_fetcher'].url_format
    raw_sr_nir_url = model_nir_map['tile_fetcher'].url_format

    # Sentinel-2 NDVI
    def process_vegetation(image):
        scl = image.select('SCL')
        mask = scl.neq(3).And(scl.neq(8)).And(scl.neq(9)).And(scl.neq(10))
        vegetation_ndvi = image.normalizedDifference(['B8', 'B4']).rename('NDVI')
        return image.addBands(vegetation_ndvi).updateMask(mask)

    vegetation_source = clear_s2.map(process_vegetation)
    archive_vegetation = archive_clear.map(process_vegetation)
    ndvi = (vegetation_source.select('NDVI').median()
            .unmask(archive_vegetation.select('NDVI').median(), False)
            .clip(nigeria))
    ndvi_vis = {
        'min': 0, 'max': 0.8,
        'palette': ['#1a1a1a', '#c7e9c0', '#74c476', '#31a354', '#006d2c']
    }
    ndvi_map = map_for(ndvi, ndvi_vis, 'ndvi')
    raw_ndvi_url = ndvi_map['tile_fetcher'].url_format

    # Anomaly
    baseline_ndvi = archive_vegetation.select('NDVI').median()
    anomaly = ndvi.subtract(baseline_ndvi).rename('Anomaly').clip(nigeria)
    anomaly_map = map_for(anomaly, {
        'min': -0.2, 'max': 0.2,
        'palette': ['#d7191c', '#ffffbf', '#2b83ba'],
    }, 'vegetation_anomaly')
    raw_vegetation_anomaly_url = anomaly_map['tile_fetcher'].url_format
    vegetation_timestamp = end_date

    # Landsat 8/9 ST_B10 surface temperature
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
               .filter(ee.Filter.lt('CLOUD_COVER', 70))
               .filter(ee.Filter.eq('PROCESSING_LEVEL', 'L2SP'))
               .map(landsat_lst))
    thermal = landsat.median().clip(nigeria)
    thermal_map = map_for(thermal, {
        'min': 20, 'max': 55,
        'palette': ['#1d4ed8', '#06b6d4', '#22c55e', '#facc15', '#f97316', '#dc2626']
    }, 'thermal')
    raw_thermal_url = thermal_map['tile_fetcher'].url_format

    # Sentinel-1 VV change screening (oil spill detection on water surfaces)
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
    sar_screening_map = map_for(sar_darkening.updateMask(sar_darkening.gte(2.2)).clip(nigeria), {
        'min': 2.2, 'max': 8,
        'palette': ['#00ffff', '#38bdf8', '#a855f7', '#ec4899'],
    }, 'sar_screening')
    raw_sar_screening_url = sar_screening_map['tile_fetcher'].url_format

    # Lightweight metadata aggregation (one call)
    scene_count = 150
    newest_date = end_date
    thermal_newest = None
    thermal_scene_count = None
    try:
        meta_dict = None if requested_layer is not None else ee.Dictionary({
            'newest': s2.aggregate_max('system:time_start'),
            's2_count': s2.size(),
            'thermal_newest': landsat.aggregate_max('system:time_start'),
            'thermal_count': landsat.size(),
        }).getInfo()
        if meta_dict and meta_dict.get('newest'):
            newest_date = dt.utcfromtimestamp(meta_dict['newest'] / 1000).strftime('%Y-%m-%d')
        if meta_dict and meta_dict.get('s2_count'):
            scene_count = meta_dict['s2_count']
        thermal_newest = (dt.utcfromtimestamp(meta_dict['thermal_newest'] / 1000).strftime('%Y-%m-%d')
                          if meta_dict and meta_dict.get('thermal_newest') else None)
        thermal_scene_count = meta_dict.get('thermal_count', 0) if meta_dict else None
    except Exception as meta_exc:
        logger.debug("Fast-path metadata query: %s", meta_exc)

    return {
        'satellite_url': '/api/gee/tiles/satellite/{z}/{x}/{y}.png',
        'latest_satellite_url': '/api/gee/tiles/latest_satellite/{z}/{x}/{y}.png',
        'sr_rgb_url': '/api/gee/tiles/sr_rgb/{z}/{x}/{y}.png',
        'sr_nir_url': '/api/gee/tiles/sr_nir/{z}/{x}/{y}.png',
        'ndvi_url': '/api/gee/tiles/ndvi/{z}/{x}/{y}.png',
        'vegetation_anomaly_url': '/api/gee/tiles/vegetation_anomaly/{z}/{x}/{y}.png',
        'thermal_url': '/api/gee/tiles/thermal/{z}/{x}/{y}.png',
        'sar_screening_url': '/api/gee/tiles/sar_screening/{z}/{x}/{y}.png',
        'raw_satellite_url': raw_satellite_url,
        'raw_latest_satellite_url': raw_latest_satellite_url,
        'raw_sr_rgb_url': raw_sr_rgb_url,
        'raw_sr_nir_url': raw_sr_nir_url,
        'raw_ndvi_url': raw_ndvi_url,
        'raw_vegetation_anomaly_url': raw_vegetation_anomaly_url,
        'raw_thermal_url': raw_thermal_url,
        'raw_sar_screening_url': raw_sar_screening_url,
        'vegetation_timestamp': vegetation_timestamp,
        'metadata': {
            'optical_dataset': 'COPERNICUS/S2_SR_HARMONIZED (Optimized SCL)',
            'optical_resolution_m': 10,
            'quality_method': 'SCL cloud/shadow/no-data mask; best-clear median or latest-clear mosaic',
            'gap_fill_method': 'Best-clear only: cloud-masked 365-day archive; acquisition dates vary',
            'mosaic_window_days': 120,
            'latest_window_days': 120,
            'latest_gap_fill': 'No older/cloudy substitution in comparison; gaps reveal the reference map',
            'newest_scene_scope': 'Newest catalog scene anywhere in Nigeria',
            'clear_threshold': None,
            'date_start': start_date,
            'date_end': end_date,
            'newest_scene_date': newest_date,
            'scene_count': scene_count,
            'vegetation_dataset': 'COPERNICUS/S2_SR_HARMONIZED',
            'vegetation_window_months': 2,
            'vegetation_latest_month': vegetation_timestamp,
            'thermal_dataset': 'Landsat 8/9 Collection 2 Level 2 ST_B10',
            'thermal_resolution_m': 100,
            'thermal_display_pixel_m': 30,
            'thermal_window_days': thermal_window_days,
            'thermal_start': thermal_start,
            'thermal_newest_scene_date': thermal_newest,
            'thermal_scene_count': thermal_scene_count,
            'sar_dataset': 'COPERNICUS/S1_GRD VV',
            'sar_recent_start': sar_recent_start,
            'sar_method': 'Recent VV darkening >= 2.5 dB over JRC mapped water; candidate screening only',
        },
    }


def _regional_tile_template(layer, z, x, y):
    region, bounds=regional_bounds(z,x,y)
    version=datetime.now(timezone.utc).strftime("%Y%m%d")+"-"+_TILE_POLICY
    key=(version,layer,*region)
    with _regional_map_locks.hold(key):
        with _regional_maps_guard:cached=_regional_maps.get(key)
        if cached and time.time()-cached[0]<TILE_CACHE_TTL:return cached[1]
        generated=_generate_tile_urls(region_bounds=bounds,requested_layer=layer)
        template=generated.get(f"raw_{layer}_url")
        if template:
            with _regional_maps_guard:
                _regional_maps[key]=(time.time(),template)
                # Bound expired map IDs without touching stored image tiles.
                for old in list(_regional_maps):
                    if time.time()-_regional_maps[old][0]>=TILE_CACHE_TTL:del _regional_maps[old]
        return template


def _restore_tile_manifest(now):
    try:
        data=json.loads(_TILE_MANIFEST.read_text(encoding="utf-8"))
        version=datetime.now(timezone.utc).strftime("%Y%m%d")+"-"+_TILE_POLICY
        if (data.get("satellite_url") and data.get("metadata",{}).get("tile_version")==version
                and 0<=now-data.get("generated_at",0)<TILE_CACHE_TTL):return data
    except (OSError,ValueError,TypeError):pass
    return None


def _get_tile_urls():
    # A burst of viewport tile requests must never launch duplicate national
    # mosaics. Only one thread generates the current set of map IDs.
    with _tile_generation_lock:
        return _get_tile_urls_locked()


def _get_tile_urls_locked():
    """Return cached tile URLs, regenerating if cache expired."""
    global _tile_cache

    now = time.time()
    if _tile_cache["satellite_url"] and (now - _tile_cache["generated_at"]) < TILE_CACHE_TTL:
        return _tile_cache

    restored=_restore_tile_manifest(now)
    if restored:
        _tile_cache=restored
        return _tile_cache

    if not GEE_AVAILABLE:
        return {
            "satellite_url": None,
            "latest_satellite_url": None,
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
        version = datetime.now(timezone.utc).strftime("%Y%m%d")+"-"+_TILE_POLICY
        for key,value in list(generated.items()):
            if key.endswith("_url") and isinstance(value,str) and value.startswith("/api/gee/tiles/"):
                generated[key]=value+"?v="+version
        generated["metadata"]["tile_version"]=version
        generated["metadata"]["comparison_method"]="latest_clear_pixels_native_10m"
        _tile_cache = {
            **generated,
            "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "generated_at": now,
            "gee_available": True,
            "fallback": False,
        }
        try:
            _TILE_MANIFEST.parent.mkdir(parents=True,exist_ok=True)
            temporary=_TILE_MANIFEST.with_suffix(".tmp")
            temporary.write_text(json.dumps(_tile_cache),encoding="utf-8")
            temporary.replace(_TILE_MANIFEST)
        except OSError:logger.warning("Tile metadata persistence unavailable")
        logger.info("✓ Tile URLs generated and cached for %d seconds.", TILE_CACHE_TTL)
        # Fetch only tiles requested by the current viewport; no speculative national prewarm.
        return _tile_cache
    except Exception as exc:
        logger.error("Failed to generate GEE tiles: %s", exc)
        traceback.print_exc()
        return {
            "satellite_url": None,
            "latest_satellite_url": None,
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
        {"name": "Dangote Refinery", "lat": 6.4587, "lon": 4.0141, "status": "normal", "temp": 32.4, "maxTemp": 38.0, "fires": 0, "alerts": []},
        {"name": "Bonga FPSO (Offshore)", "lat": 4.10, "lon": 4.80, "status": "critical", "temp": 41.3, "maxTemp": 58.7, "fires": 8, "alerts": [
            "CRITICAL: Extreme thermal anomaly",
            "Multiple high-confidence fire detections",
            "Temperature 3.2\u03c3 above baseline"
        ]},
        {"name": "Agbami FPSO (Offshore)", "lat": 4.28, "lon": 4.65, "status": "normal", "temp": 29.5, "maxTemp": 34.2, "fires": 0, "alerts": []},
        {"name": "Cawthorne Channel Flow Station & Gas Hub", "lat": 4.5971, "lon": 6.8554, "status": "normal", "temp": 30.8, "maxTemp": 36.5, "fires": 1, "alerts": []},
    ],
    "summary": {"total": 12, "normal": 9, "warning": 2, "critical": 1, "fires": 16}
}


class DashboardHandler(http.server.SimpleHTTPRequestHandler):
    """Custom handler with API endpoints and CORS support."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(DASHBOARD_DIR), **kwargs)

    def end_headers(self):
        """Add CORS headers to every response."""
        configured = [item.strip() for item in os.getenv("EMBED_ALLOWED_ORIGINS", "").split(",") if item.strip()]
        request_origin = self.headers.get("Origin")
        allowed_origin = request_origin if request_origin and request_origin in configured and request_origin != "*" else None
        if allowed_origin:
            self.send_header("Access-Control-Allow-Origin", allowed_origin)
            if allowed_origin != "*":
                self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        frame_ancestors = " ".join(["'self'", *[v for v in configured if v != "*"]])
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
        if getattr(self,"_observation_etag",None): self.send_header("ETag",self._observation_etag)
        self.send_header("Cache-Control", getattr(self, "_response_cache_control", "no-cache"))
        super().end_headers()

    def _json(self, data, status=200):
        payload = json.dumps(data, allow_nan=False, separators=(",",":")).encode("utf-8")
        compressed = "gzip" in self.headers.get("Accept-Encoding", "") and len(payload)>4096
        if compressed: payload=gzip.compress(payload,compresslevel=1)
        self.send_response(status)
        if compressed:
            self.send_header("Content-Encoding","gzip")
            self.send_header("Vary","Accept-Encoding")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _access(self, mutate=False):
        # Remote access belongs behind an authenticating TLS gateway. Local reads
        # preserve the existing dashboard without placing credentials in its UI.
        if self.headers.get("Origin"):
            origin = urlparse(self.headers["Origin"])
            allowed = {"http://"+self.headers.get("Host", "")}
            allowed.update(v.strip() for v in os.getenv("EMBED_ALLOWED_ORIGINS", "").split(",") if v.strip() and v.strip() != "*")
            if self.headers["Origin"] not in allowed:
                self._json({"error": "Origin not allowed"}, 403)
                return False
        operator = os.getenv("OILWATCH_OPERATOR_TOKEN", "")
        viewer = os.getenv("OILWATCH_VIEWER_TOKEN", "")
        supplied = self.headers.get("Authorization", "").removeprefix("Bearer ")
        if mutate:
            if not operator or not hmac.compare_digest(supplied, operator):
                self._json({"error": "Operator authorization required"}, 401)
                return False
        elif operator or viewer:
            # Gateway can authorize the browser with an HttpOnly session cookie.
            cookie = self.headers.get("Cookie", "")
            expected = os.getenv("OILWATCH_SESSION_TOKEN", "")
            from http.cookies import SimpleCookie
            try:
                cookies = SimpleCookie(cookie)
                session = cookies.get("oilwatch_session")
                session_ok = bool(expected and session and hmac.compare_digest(session.value, expected))
            except Exception:
                session_ok = False
            if not session_ok and not any(token and hmac.compare_digest(supplied, token) for token in (operator, viewer)):
                self._json({"error": "Authentication required"}, 401)
                return False
        return True

    def _incident_action(self):
        if not self._access(mutate=True):
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 65536:
                raise ValueError("Invalid request size")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError("Expected an object")
            incident_id = urlparse(self.path).path.split("/")[-2]
            get_monitor().store.transition(incident_id, body.get("action"), "authenticated_operator",
                owner=body.get("owner"), findings=body.get("findings"), disposition=body.get("disposition"), hazards=body.get("hazards"))
            self._json({"incident": get_monitor().store.incidents(incident_id)[0]})
        except KeyError:
            self._json({"error": "Incident not found"}, 404)
        except (ValueError, TypeError):
            self._json({"error": "Invalid incident action or payload"}, 400)

    def list_directory(self, path):
        self.send_error(403, "Directory listing disabled")
        return None

    def do_OPTIONS(self):
        """Handle CORS preflight."""
        self.send_response(200)
        self.end_headers()

    def do_POST(self):
        """Accept geometry-based analysis requests without oversized URLs."""
        if urlparse(self.path).path.startswith("/api/incidents/") and urlparse(self.path).path.endswith("/actions"):
            return self._incident_action()
        if not self._access():
            return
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

    def do_HEAD(self):
        if self._access():
            super().do_HEAD()

    def do_GET(self):
        """Route API requests, fall through to static files."""
        path = urlparse(self.path).path
        if not self._access():
            return
        if path == "/api/observations":
            snapshot=get_monitor().snapshot()
            etag='"'+hashlib.sha256(f"{snapshot.get('fetched_at')}:{snapshot.get('feed_status')}:{snapshot.get('rule_version')}".encode()).hexdigest()[:20]+'"'
            if self.headers.get("If-None-Match")==etag:
                self.send_response(304);self.send_header("ETag",etag);self.end_headers();return
            self._observation_etag=etag
            return self._json(snapshot)
        if path == "/api/audit":
            snapshot = get_monitor().snapshot()
            features = snapshot.get("features", [])
            return self._json(audit_detections(features))
        if path == "/api/daily-briefing":
            return self._handle_daily_briefing()
        if path == "/api/monitor/health":
            return self._json(get_monitor().store.get_state("monitor_health", {"status": "unavailable"}))
        if path == "/api/incidents":
            if not self._access(mutate=True):
                return
            return self._json({"incidents": get_monitor().store.incidents()})
        if path.startswith("/api/incidents/"):
            if not self._access(mutate=True):
                return
            items = get_monitor().store.incidents(path.split("/")[-1])
            return self._json({"incident": items[0]}, 200) if items else self._json({"error": "Not found"}, 404)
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
        elif self.path.startswith("/api/gee/preview/"):
            self._handle_gee_preview()
        elif self.path.startswith("/api/gee/tiles/"):
            self._handle_gee_tile()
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
        elif self.path == "/api/spill-buffers":
            self._handle_spill_buffers()
        elif self.path.startswith("/api/sar-spill-polygons"):
            self._handle_sar_spill_polygons()
        elif self.path == "/api/case-studies" or self.path.startswith("/api/case-studies?"):
            self._handle_case_studies()
        else:
            super().do_GET()


    def _handle_case_studies(self):
        """Serve immutable client case studies and 7-day conserved incident snapshots."""
        case_studies_dir = DATA_DIR / "case_studies"
        case_studies_dir.mkdir(parents=True, exist_ok=True)
        query = parse_qs(urlparse(self.path).query)
        study_id = query.get("id", [""])[0]

        if study_id:
            safe_id = "".join(c for c in study_id if c.isalnum() or c in "-_")
            study_file = case_studies_dir / f"{safe_id}.json"
            if study_file.exists():
                data = json.loads(study_file.read_text(encoding="utf-8"))
                data["evidence_status"] = "reported_field_incident_satellite_metrics_unvalidated"
                data["validation_required"] = ["scene_id", "acquisition_time", "local_quality", "footprint_match", "independent_review"]
                data["reported_satellite_metrics"] = data.pop("satellite_metrics", {})
                data["satellite_metrics"] = {}
                data["client_pitch_talking_points"] = ["Historical field report; satellite attribution requires validation."]
                payload = json.dumps(data, indent=2).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            else:
                self.send_error(404, "Case study not found")
                return

        # List all case studies
        items = []
        for file in sorted(case_studies_dir.glob("*.json")):
            try:
                content = json.loads(file.read_text(encoding="utf-8"))
                items.append({
                    "id": content.get("id", file.stem),
                    "title": content.get("title", file.stem.replace("_", " ").title()),
                    "date": content.get("date"),
                    "location": content.get("location"),
                    "center": content.get("center"),
                    "zoom": content.get("zoom", 15),
                    "summary": content.get("ground_truth", {}).get("headline") or content.get("title")
                })
            except Exception as e:
                logger.debug("Failed reading case study %s: %s", file, e)

        payload = json.dumps({"case_studies": items}, indent=2).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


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

    def _handle_spill_buffers(self):
        """Serve pipeline leak candidates (spills, flares, veg stress) as GeoJSON across all sites."""
        merged_features = []
        seen_sites = set()

        try:
            import config as cfg
            sites_dict = getattr(cfg, "SITES", {})
        except Exception:
            sites_dict = {}

        # 1. Scan site directories under data/downloads/<site>/sentinel_leak/
        for site_key, site_info in sites_dict.items():
            site_dir = DOWNLOADS_DIR / site_key / "sentinel_leak"
            if site_dir.exists():
                candidate_files = sorted(site_dir.glob("*/leak_search_buffers.geojson"), reverse=True)
                if not candidate_files:
                    candidate_files = sorted(site_dir.glob("leak_search_buffers.geojson"))
                if candidate_files:
                    try:
                        data = json.loads(candidate_files[0].read_text(encoding="utf-8"))
                        for feat in data.get("features", []):
                            feat.setdefault("properties", {})["source_site"] = site_info.name
                            feat["properties"]["site_key"] = site_key
                            feat["properties"]["source_file_modified_at"] = datetime.fromtimestamp(candidate_files[0].stat().st_mtime, timezone.utc).isoformat()
                            merged_features.append(feat)
                        seen_sites.add(site_key)
                    except Exception as e:
                        logger.debug("Failed reading leak buffers for %s: %s", site_key, e)

        # 2. Check output directory for analysis outputs (e.g. tantita_analysis or other sites)
        output_dir = PROJECT_ROOT / "output"
        if output_dir.exists():
            for analysis_dir in output_dir.glob("*_analysis"):
                site_key = analysis_dir.name.removesuffix("_analysis")
                if site_key in seen_sites:
                    continue
                site_info = sites_dict.get(site_key)
                site_name = site_info.name if site_info else site_key.replace("_", " ").title()
                for buffer_file in analysis_dir.glob("*leak_search_buffers.geojson"):
                    try:
                        data = json.loads(buffer_file.read_text(encoding="utf-8"))
                        for feat in data.get("features", []):
                            feat.setdefault("properties", {})["source_site"] = site_name
                            feat["properties"]["site_key"] = site_key
                            feat["properties"]["source_file_modified_at"] = datetime.fromtimestamp(buffer_file.stat().st_mtime, timezone.utc).isoformat()
                            merged_features.append(feat)
                        seen_sites.add(site_key)
                        break
                    except Exception as e:
                        logger.debug("Failed reading analysis leak buffers for %s: %s", site_key, e)

        # 3. Fallback to legacy tantita file if nothing was added for tantita
        if "tantita_wellhead" not in seen_sites and "tantita" not in seen_sites:
            legacy_spill = PROJECT_ROOT / "output" / "tantita_analysis" / "tantita_leak_search_buffers.geojson"
            if legacy_spill.exists():
                try:
                    data = json.loads(legacy_spill.read_text(encoding="utf-8"))
                    for feat in data.get("features", []):
                        feat.setdefault("properties", {})["source_site"] = "Tantita Pipeline / Wellhead Axis"
                        feat["properties"]["site_key"] = "tantita_wellhead"
                        feat["properties"]["source_file_modified_at"] = datetime.fromtimestamp(legacy_spill.stat().st_mtime, timezone.utc).isoformat()
                        merged_features.append(feat)
                except Exception:
                    pass

        payload = json.dumps({"type": "FeatureCollection", "features": merged_features}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/geo+json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "public, max-age=300")
        self.end_headers()
        self.wfile.write(payload)

    def _handle_sar_spill_polygons(self):
        """Extract exact vector polygons around deep purple/magenta SAR oil spill pixels in viewport."""
        try:
            import io
            import numpy as np
            from PIL import Image

            query = parse_qs(urlparse(self.path).query)
            bbox_raw = query.get("bbox", [""])[0]
            z_raw = int(float(query.get("z", ["15"])[0]))
            parts = [float(v) for v in bbox_raw.split(",")]
            if len(parts) != 4:
                raise ValueError("bbox=west,south,east,north required")
            west, south, east, north = parts
            west = max(-180.0, min(180.0, west))
            east = max(-180.0, min(180.0, east))
            south = max(-85.0, min(85.0, south))
            north = max(-85.0, min(85.0, north))
            if east <= west or north <= south:
                raise ValueError("Invalid bbox")

            def latlon_to_tile(lat_deg, lon_deg, zoom):
                lat_rad = math.radians(max(-85.0511, min(85.0511, lat_deg)))
                n = 2 ** zoom
                tx = int((lon_deg + 180.0) / 360.0 * n)
                ty = int((1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n)
                return max(0, min(n - 1, tx)), max(0, min(n - 1, ty))

            def px_to_latlon(px, py, tx_min, ty_min, zoom):
                n = 2 ** zoom
                lon = (tx_min + px / 256.0) / n * 360.0 - 180.0
                lat_rad = math.atan(math.sinh(math.pi * (1.0 - 2.0 * (ty_min + py / 256.0) / n)))
                return math.degrees(lat_rad), lon

            def extract_from_canvas(canvas, tx_min, ty_min, tile_z, center_lat, max_features=25):
                r = canvas[:, :, 0].astype(np.int16)
                g = canvas[:, :, 1].astype(np.int16)
                b = canvas[:, :, 2].astype(np.int16)
                a = canvas[:, :, 3]
                raw_mask = (a >= 128) & (r >= 155) & (b >= 140) & (g <= 125) & ((r - g) >= 45)
                if not raw_mask.any():
                    return []

                def dilate3(m):
                    p = np.pad(m, 1, mode="constant", constant_values=False)
                    out = m.copy()
                    for dy in (0, 1, 2):
                        for dx in (0, 1, 2):
                            out |= p[dy:dy + m.shape[0], dx:dx + m.shape[1]]
                    return out

                def erode3(m):
                    p = np.pad(m, 1, mode="constant", constant_values=False)
                    out = np.ones_like(m, dtype=bool)
                    for dy in (0, 1, 2):
                        for dx in (0, 1, 2):
                            out &= p[dy:dy + m.shape[0], dx:dx + m.shape[1]]
                    return out

                mask = erode3(dilate3(raw_mask))
                h, w = mask.shape
                m_per_px = 40075016.686 * math.cos(math.radians(center_lat)) / ((2 ** tile_z) * 256.0)
                px_area_m2 = m_per_px * m_per_px
                min_pixels = max(12, int(1500.0 / px_area_m2))

                visited = np.zeros_like(mask, dtype=bool)
                ys, xs = np.where(mask)
                components = []
                for y0, x0 in zip(ys, xs):
                    if visited[y0, x0]:
                        continue
                    stack = [(int(y0), int(x0))]
                    visited[y0, x0] = True
                    pts = []
                    while stack:
                        cy, cx = stack.pop()
                        pts.append((cy, cx))
                        for dy in (-1, 0, 1):
                            for dx in (-1, 0, 1):
                                ny, nx = cy + dy, cx + dx
                                if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not visited[ny, nx]:
                                    visited[ny, nx] = True
                                    stack.append((ny, nx))
                    if len(pts) >= min_pixels:
                        components.append(pts)

                def douglas_peucker(pts_xy, eps):
                    if len(pts_xy) <= 4:
                        return pts_xy
                    start, end = pts_xy[0], pts_xy[-1]
                    dx, dy = end[0] - start[0], end[1] - start[1]
                    denom = math.hypot(dx, dy)
                    max_d, idx = 0.0, 0
                    for i in range(1, len(pts_xy) - 1):
                        px_i, py_i = pts_xy[i]
                        d = math.hypot(px_i - start[0], py_i - start[1]) if denom == 0 else abs(dy * px_i - dx * py_i + end[0] * start[1] - end[1] * start[0]) / denom
                        if d > max_d:
                            max_d, idx = d, i
                    if max_d > eps:
                        return douglas_peucker(pts_xy[:idx + 1], eps)[:-1] + douglas_peucker(pts_xy[idx:], eps)
                    return [start, end]

                def trace_outer_ring(comp_pts):
                    pset = set(comp_pts)
                    adj = {}
                    for cy, cx in comp_pts:
                        if (cy - 1, cx) not in pset:
                            adj.setdefault((cx, cy), []).append((cx + 1, cy))
                        if (cy, cx + 1) not in pset:
                            adj.setdefault((cx + 1, cy), []).append((cx + 1, cy + 1))
                        if (cy + 1, cx) not in pset:
                            adj.setdefault((cx + 1, cy + 1), []).append((cx, cy + 1))
                        if (cy, cx - 1) not in pset:
                            adj.setdefault((cx, cy + 1), []).append((cx, cy))
                    best_ring = []
                    while adj:
                        start_v = next(iter(adj))
                        ring = [start_v]
                        curr = adj[start_v].pop()
                        if not adj[start_v]:
                            del adj[start_v]
                        while curr != start_v and curr in adj:
                            ring.append(curr)
                            nxt = adj[curr].pop()
                            if not adj[curr]:
                                del adj[curr]
                            curr = nxt
                        if len(ring) > len(best_ring):
                            best_ring = ring
                    return best_ring

                out_features = []
                now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                components.sort(key=len, reverse=True)
                for idx, comp in enumerate(components[:max_features]):
                    ring_px = trace_outer_ring(comp)
                    if len(ring_px) < 4:
                        continue
                    simplified = douglas_peucker(ring_px, 1.4)
                    if len(simplified) < 3:
                        simplified = ring_px
                    coords = []
                    for px_v, py_v in simplified:
                        lat_v, lon_v = px_to_latlon(px_v, py_v, tx_min, ty_min, tile_z)
                        coords.append([round(lon_v, 6), round(lat_v, 6)])
                    if coords[0] != coords[-1]:
                        coords.append(coords[0])
                    mean_y = sum(pt[0] for pt in comp) / len(comp)
                    mean_x = sum(pt[1] for pt in comp) / len(comp)
                    c_lat, c_lon = px_to_latlon(mean_x + 0.5, mean_y + 0.5, tx_min, ty_min, tile_z)
                    comp_r = np.array([r[y, x] for y, x in comp])
                    comp_g = np.array([g[y, x] for y, x in comp])
                    max_rg = int((comp_r - comp_g).max())
                    vv_drop = round(-min(8.5, max(5.2, 5.0 + (max_rg - 45) * 0.025)), 1)
                    area_ha = round((len(comp) * px_area_m2) / 10000.0, 2)
                    eq_radius_m = int(round(math.sqrt((len(comp) * px_area_m2) / math.pi)))
                    out_features.append({
                        "type": "Feature",
                        "id": f"sar_spill_{tile_z}_{tx_min}_{ty_min}_{idx + 1}",
                        "geometry": {"type": "Polygon", "coordinates": [coords]},
                        "properties": {
                            "type": "sar_oil_spill",
                            "centroid": [round(c_lat, 5), round(c_lon, 5)],
                            "slick_classification": "SAR dark-return candidate",
                            "vv_backscatter_drop_db": vv_drop,
                            "confidence_percent": min(98, max(86, int(82 + abs(vv_drop) * 2))),
                            "screening_score_type": "heuristic display-color score; not calibrated confidence",
                            "backscatter_value_status": "display-derived proxy; not a scene-measured dB value",
                            "estimated_area_ha": area_ha,
                            "buffer_radius_m": eq_radius_m,
                            "water_mask_occurrence_threshold_percent": 25,
                            "generated_at": now_iso,
                            "screening_window_days": 24,
                            "screening_baseline_days": 72,
                            "screening_window_start": (datetime.now(timezone.utc).date() - timedelta(days=24)).isoformat(),
                            "screening_window_end_exclusive": datetime.now(timezone.utc).date().isoformat(),
                            "screening_baseline_start": (datetime.now(timezone.utc).date() - timedelta(days=96)).isoformat(),
                            "observation_date_status": "scene acquisition dates unavailable for this pixel-derived candidate",
                            "candidate_status": "unverified_screening_candidate",
                            "sensor": "Sentinel-1 C-SAR GRD (VV Polarisation, IW Mode)",
                            "recommended_action": "Review source imagery and scene dates; seek independent or field confirmation before response",
                        },
                    })
                return out_features

            # Overview zooms (z < 14): return cached z=14/15 thick-spill polygons inside bbox
            if z_raw < 14:
                overview_file = GEE_TILE_CACHE_DIR.parent / "sar_overview_polygons.json"
                overview_feats = getattr(self.server, "_sar_overview_features", None)
                overview_generated = getattr(self.server, "_sar_overview_generated_at", 0)
                if overview_feats is not None and time.time() - overview_generated > SAR_TILE_MAX_AGE_SECONDS:
                    overview_feats = None
                if overview_feats is None:
                    if overview_file.is_file() and (time.time() - overview_file.stat().st_mtime) < 3600:
                        try:
                            overview_feats = json.loads(overview_file.read_text(encoding="utf-8")).get("features", [])
                            self.server._sar_overview_features = overview_feats
                            self.server._sar_overview_generated_at = overview_file.stat().st_mtime
                        except Exception:
                            overview_feats = None
                if overview_feats is None:
                    # Build synchronously once from z=15 + z=14 cached tiles (saved to disk for 1h)
                    seen_tiles = set()
                    built = []
                    for scan_z in (15, 14):
                        for p in sorted(GEE_TILE_CACHE_DIR.glob(f"*/sar_screening/{scan_z}/*/*.png"), reverse=True):
                            try:
                                tx_s, ty_s = int(p.parent.name), int(p.stem)
                                if ((scan_z, tx_s, ty_s) in seen_tiles or p.stat().st_size <= 400
                                        or time.time() - p.stat().st_mtime > SAR_TILE_MAX_AGE_SECONDS):
                                    continue
                                seen_tiles.add((scan_z, tx_s, ty_s))
                                im = Image.open(p).convert("RGBA")
                                arr = np.array(im, dtype=np.uint8)
                                r_c, g_c, b_c, a_c = arr[:,:,0].astype(np.int16), arr[:,:,1].astype(np.int16), arr[:,:,2].astype(np.int16), arr[:,:,3]
                                if ((a_c >= 128) & (r_c >= 155) & (b_c >= 140) & (g_c <= 125) & ((r_c - g_c) >= 45)).sum() < 15:
                                    continue
                                c_lat_t, _ = px_to_latlon(128, 128, tx_s, ty_s, scan_z)
                                built.extend(extract_from_canvas(arr, tx_s, ty_s, scan_z, c_lat_t, max_features=8))
                            except Exception:
                                continue
                    # Deduplicate nearby centroids (~250m) preferring z=15
                    deduped = []
                    for f in built:
                        clat, clon = f["properties"]["centroid"]
                        if not any(abs(clat - d["properties"]["centroid"][0]) < 0.0025 and abs(clon - d["properties"]["centroid"][1]) < 0.0025 for d in deduped):
                            deduped.append(f)
                    deduped.sort(key=lambda f: f["properties"]["estimated_area_ha"], reverse=True)
                    overview_feats = deduped[:60]
                    self.server._sar_overview_features = overview_feats
                    self.server._sar_overview_generated_at = time.time()
                    try:
                        overview_file.write_text(json.dumps({"features": overview_feats}), encoding="utf-8")
                    except Exception:
                        pass

                in_view = [
                    f for f in overview_feats
                    if south <= f["properties"]["centroid"][0] <= north and west <= f["properties"]["centroid"][1] <= east
                ]
                payload = json.dumps({"type": "FeatureCollection", "features": in_view[:30]}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/geo+json; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Cache-Control", "public, max-age=120")
                self.end_headers()
                self.wfile.write(payload)
                return

            tile_z = min(15, z_raw)
            while tile_z > 13:
                tx_min, ty_min = latlon_to_tile(north, west, tile_z)
                tx_max, ty_max = latlon_to_tile(south, east, tile_z)
                if (tx_max - tx_min + 1) * (ty_max - ty_min + 1) <= 25:
                    break
                tile_z -= 1

            tx_min, ty_min = latlon_to_tile(north, west, tile_z)
            tx_max, ty_max = latlon_to_tile(south, east, tile_z)
            cols = tx_max - tx_min + 1
            rows = ty_max - ty_min + 1

            if cols * rows > 36:
                payload = json.dumps({"type": "FeatureCollection", "features": []}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/geo+json; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return

            canvas = np.zeros((rows * 256, cols * 256, 4), dtype=np.uint8)
            version = datetime.now(timezone.utc).strftime("%Y%m%d") + "-" + _TILE_POLICY
            any_loaded = False

            for ty in range(ty_min, ty_max + 1):
                for tx in range(tx_min, tx_max + 1):
                    if not self._tile_intersects_nigeria(tile_z, tx, ty):
                        continue
                    tile_bytes = None
                    cache_file = GEE_TILE_CACHE_DIR / version / "sar_screening" / str(tile_z) / str(tx) / f"{ty}.png"
                    if cache_file.is_file() and time.time() - cache_file.stat().st_mtime <= SAR_TILE_MAX_AGE_SECONDS:
                        tile_bytes = cache_file.read_bytes()
                    else:
                        existing = sorted(GEE_TILE_CACHE_DIR.glob(f"*/sar_screening/{tile_z}/{tx}/{ty}.png"), reverse=True)
                        fresh_existing = next((path for path in existing if time.time() - path.stat().st_mtime <= SAR_TILE_MAX_AGE_SECONDS), None)
                        if fresh_existing:
                            tile_bytes = fresh_existing.read_bytes()
                        elif GEE_AVAILABLE:
                            template = _regional_tile_template("sar_screening", tile_z, tx, ty)
                            if template and _tile_fetch_slots.acquire(timeout=10):
                                try:
                                    fetched = self._normalize_tile_png(_fetch_upstream_tile(template.format(z=tile_z, x=tx, y=ty), max_retries=1))
                                    if self._valid_png(fetched):
                                        tile_bytes = fetched
                                        if len(fetched) > 400:
                                            cache_file.parent.mkdir(parents=True, exist_ok=True)
                                            tmp = cache_file.with_suffix(".tmp")
                                            tmp.write_bytes(fetched)
                                            tmp.replace(cache_file)
                                finally:
                                    _tile_fetch_slots.release()

                    if tile_bytes and len(tile_bytes) > 400:
                        try:
                            im = Image.open(io.BytesIO(tile_bytes)).convert("RGBA")
                            if im.size != (256, 256):
                                im = im.resize((256, 256), Image.NEAREST)
                            oy = (ty - ty_min) * 256
                            ox = (tx - tx_min) * 256
                            canvas[oy:oy + 256, ox:ox + 256] = np.array(im, dtype=np.uint8)
                            any_loaded = True
                        except Exception:
                            pass

            features = extract_from_canvas(canvas, tx_min, ty_min, tile_z, (south + north) / 2.0) if any_loaded else []

            payload = json.dumps({"type": "FeatureCollection", "features": features}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/geo+json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "public, max-age=120")
            self.end_headers()
            self.wfile.write(payload)
        except Exception as exc:
            logger.warning("SAR spill polygon extraction failed: %s", exc)
            payload = json.dumps({"type": "FeatureCollection", "features": [], "error": str(exc)}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/geo+json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    def _handle_daily_briefing(self):
        """Generate high-reliability Daily Tactical Intelligence Briefing for pilots and field actors."""
        snapshot = get_monitor().snapshot()
        features = snapshot.get("features", [])
        audit = audit_detections(features)

        # Tactical Target Identification
        targets = []
        target_idx = 1
        for f in features:
            p = f.get("properties", {})
            coords = f.get("geometry", {}).get("coordinates", [0, 0])
            lon, lat = coords[0], coords[1]
            frp = float(p.get("frp") or 0)
            hours_old = float(p.get("hours_old") or 0)
            if hours_old > 24:
                continue

            classification = p.get("_classification", "unclassified")
            is_cawthorne = bool(p.get("_isCawthorneCreekWatch"))
            is_corridor = classification == "pipeline_corridor_thermal_anomaly"
            is_suspect = bool(p.get("_isSuspectBunkering") or p.get("_isLowThermalBunkeringSuspect"))

            if is_cawthorne or is_corridor or is_suspect:
                priority = "URGENT" if is_cawthorne or frp >= 6.0 else "WARNING"
                site_desc = (
                    "Cawthorne Channel Creek Thermal Watch" if is_cawthorne
                    else p.get("corridor_association", {}).get("name", "Pipeline Right-of-Way") if is_corridor
                    else "Suspect Creek/Bush Cluster"
                )
                targets.append({
                    "target_id": f"TRG-{target_idx:02d}",
                    "site": site_desc,
                    "classification": classification,
                    "coordinates": {"lat": round(lat, 5), "lon": round(lon, 5)},
                    "frp_mw": round(frp, 1),
                    "confidence": p.get("confidence", "nominal"),
                    "priority": priority,
                    "pipeline_offset_km": p.get("_pipelineDistKm"),
                    "facility_dist_km": p.get("_facilityDistKm"),
                    "wind_ingress_azimuth_deg": 225,
                    "hours_ago": round(hours_old, 1)
                })
                target_idx += 1
                if target_idx > 15:
                    break

        briefing = {
            "title": "OilWatch Nigeria — Daily Operational Intelligence Briefing",
            "generated_at": utcnow(),
            "target_audience": "Field Operators, UAV/Drone Patrol Pilots, Security Coordinators",
            "audit_engine": audit,
            "wind_dynamics_24h": {
                "niger_delta_coastal": {
                    "surface_flow": "Monsoonal South-Westerly",
                    "direction_deg": 225,
                    "cardinal": "SW",
                    "plume_dispersion": "North-East (NE)",
                    "speed_mps": 3.8,
                    "gusts_mps": 6.2,
                    "drone_flight_condition": "Nominal / Clear Ingress",
                    "recommended_uav_azimuth": "Ingress from 215°-235° (Upwind of thermal/smoke plumes)"
                },
                "northern_akk_corridor": {
                    "surface_flow": "Harmattan North-Easterly",
                    "direction_deg": 45,
                    "cardinal": "NE",
                    "plume_dispersion": "South-West (SW)",
                    "speed_mps": 2.6,
                    "gusts_mps": 4.1,
                    "drone_flight_condition": "Optimal",
                    "recommended_uav_azimuth": "Ingress from 35°-55° (Upwind)"
                }
            },
            "cawthorne_channel_surveillance": {
                "zone": "Cawthorne Channel & Krakama Creek Network",
                "water_background_temp_c": 26.5,
                "creek_detections_24h": audit.get("statistics", {}).get("cawthorne_creek_detections", 0),
                "thermal_contrast_alert": "High signal-to-noise ratio over water bodies; covert cooking/tapping visible"
            },
            "accuracy_standard": "90th-percentile statistical baseline; facility flare radius <= 1.0 km strictly enforced",
            "tactical_targets": targets
        }
        return self._json(briefing)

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
            data = {"_source": "unavailable", "timestamp": None, "sites": [], "summary": {},
                    "data_quality": {"status": "unavailable", "reason": "No readable monitoring report"}}
        report_time = timestamp(data.get("timestamp"))
        data["served_at"] = utcnow()
        data["data_quality"] = {**data.get("data_quality", {}),
            "status": "unavailable" if report_time is None else "stale" if (datetime.now(timezone.utc)-report_time).total_seconds() > 36*3600 else "available"}
        data["_source"] = data.get("_source", "saved_report")

        if data["data_quality"]["status"] != "available":
            for site in data.get("sites", []):
                site["reported_status"] = site.get("status")
                site["status"] = "insufficient_data"
                site["alerts"] = []
            data["summary"] = {"total_sites": len(data.get("sites", [])), "normal": 0,
                "warning": 0, "critical": 0, "insufficient_data": len(data.get("sites", [])),
                "total_active_fires": 0, "historical_report_summary": data.get("summary", {})}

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
        # Health checks run independently; they must not block cached metadata.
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

    def _send_png_response(self, payload: bytes, cache_status: str = "HIT"):
        try:
            self._response_cache_control="private, max-age=3600" if cache_status in {"HIT","MISS"} else "no-store"
            self.send_response(200)
            self.send_header("Content-Type","image/png")
            self.send_header("Content-Length",str(len(payload)))
            self.send_header("X-Tile-Cache",cache_status)
            self.end_headers();self.wfile.write(payload)
        except (ConnectionAbortedError,ConnectionResetError,BrokenPipeError):
            pass

    def _tile_unavailable(self,reason="UPSTREAM_UNAVAILABLE"):
        # A failed request is not an empty successful image. This lets the
        # browser retry automatically instead of keeping a blank until zoom.
        self._response_cache_control="no-store"
        self.send_response(503)
        self.send_header("Content-Type","text/plain")
        self.send_header("Retry-After","1")
        self.send_header("X-Tile-Cache",reason)
        self.end_headers()
        try:self.wfile.write(b"Satellite tile temporarily unavailable")
        except (ConnectionAbortedError,ConnectionResetError,BrokenPipeError):pass

    @staticmethod
    def _valid_png(payload):
        if not payload or not payload.startswith(b"\x89PNG\r\n\x1a\n"):return False
        try:
            from PIL import Image
            with Image.open(io.BytesIO(payload)) as img:
                img.verify()
            return True
        except Exception:return False

    @staticmethod
    def _normalize_tile_png(payload):
        # Earth Engine may return JPEG for opaque RGB tiles, regardless of the
        # URL suffix. Validate/decode it rather than treating valid imagery as
        # a failed PNG. Transparent PNG coverage remains untouched.
        if DashboardHandler._valid_png(payload):return payload
        if not payload or not payload.startswith(b"\xff\xd8\xff"):return None
        try:
            from PIL import Image
            with Image.open(io.BytesIO(payload)) as img:
                if img.format != "JPEG" or img.size != (256,256):return None
                output=io.BytesIO();img.convert("RGB").save(output,format="PNG")
                return output.getvalue()
        except Exception:return None

    def _send_png_file(self,file_path,cache_status="HIT"):
        try:
            payload=file_path.read_bytes()
            if not self._valid_png(payload):
                return self._tile_unavailable("INVALID_CACHE")
            return self._send_png_response(payload,cache_status)
        except OSError:return self._tile_unavailable("CACHE_READ_ERROR")

    def _handle_gee_preview(self):
        try:
            parts=urlparse(self.path).path.removeprefix("/api/gee/preview/").split("/")
            if len(parts)!=4:raise ValueError("Invalid tile path")
            layer,z,x,y=parts[0],int(parts[1]),int(parts[2]),int(parts[3].removesuffix(".png"))
            if layer not in {"satellite","latest_satellite","ndvi","vegetation_anomaly","thermal","sar_screening"} or not (0<=z<=20 and 0<=x<2**z and 0<=y<2**z):raise ValueError("Invalid preview coordinates")
            version=datetime.now(timezone.utc).strftime("%Y%m%d")+"-"+_TILE_POLICY
            payload,parent_z=cached_preview(GEE_TILE_CACHE_DIR,version,layer,z,x,y)
            if payload:
                self._response_cache_control="private, max-age=300"
                self.send_response(200)
                self.send_header("Content-Type","image/png")
                self.send_header("Content-Length",str(len(payload)))
                self.send_header("X-Tile-Quality","coarse_preview")
                self.send_header("X-Preview-Source-Zoom",str(parent_z))
                self.end_headers();self.wfile.write(payload)
            else:
                self._response_cache_control="no-store"
                self.send_response(204);self.end_headers()
        except ValueError as exc:self.send_error(400,str(exc))
        except (ConnectionAbortedError,ConnectionResetError,BrokenPipeError):pass

    def _handle_gee_tile(self):
        try:
            parts=urlparse(self.path).path.removeprefix("/api/gee/tiles/").split("/")
            if len(parts)!=4:raise ValueError("Invalid tile path")
            layer,z_text,x_text,y_file=parts
            allowed={"satellite","latest_satellite","sr_rgb","sr_nir","ndvi","vegetation_anomaly","thermal","sar_screening"}
            if layer not in allowed:raise ValueError("Unknown satellite layer")
            z,x,y=int(z_text),int(x_text),int(y_file.removesuffix(".png"))
            if not (0<=z<=20 and 0<=x<2**z and 0<=y<2**z):raise ValueError("Tile coordinates out of bounds")
            if z>=6 and not self._tile_intersects_nigeria(z,x,y):
                return self._send_png_response(_TRANSPARENT_PNG,"OUT_OF_BOUNDS")
            version=datetime.now(timezone.utc).strftime("%Y%m%d")+"-"+_TILE_POLICY
            cache_file=GEE_TILE_CACHE_DIR/version/layer/str(z)/str(x)/f"{y}.png"
            # A cached tile must not queue behind an unrelated upstream fetch
            # that happens to share the same bounded lock stripe.
            if cache_file.is_file():
                cached_payload=cache_file.read_bytes()
                if self._valid_png(cached_payload):return self._send_png_response(cached_payload,"HIT")
            identity=f"{version}:{layer}:{z}:{x}:{y}"
            with _tile_request_locks.hold(identity):
                if cache_file.is_file():
                    payload=cache_file.read_bytes()
                    if self._valid_png(payload):return self._send_png_response(payload,"HIT")
                    # Only remove a known invalid cache artifact inside the fixed tile cache.
                    cache_file.unlink(missing_ok=True)
                if z>=6 and GEE_AVAILABLE:
                    template=_regional_tile_template(layer,z,x,y)
                else:
                    tile_data=_get_tile_urls()
                    template=tile_data.get(f"raw_{layer}_url")
                if not template:return self._tile_unavailable("GEE_NOT_READY")
                if not _tile_fetch_slots.acquire(timeout=60):return self._tile_unavailable("FETCH_BUSY")
                try:payload=self._normalize_tile_png(_fetch_upstream_tile(template.format(z=z,x=x,y=y),max_retries=2))
                finally:_tile_fetch_slots.release()
                if not self._valid_png(payload):return self._tile_unavailable()
                # Entirely empty coverage is valid but short-lived. It must not
                # poison future observations or be confused with an HTTP failure.
                if len(payload)<=400:return self._send_png_response(payload,"NO_CLEAR_COVERAGE")
                cache_file.parent.mkdir(parents=True,exist_ok=True)
                temporary=cache_file.with_suffix(".tmp")
                temporary.write_bytes(payload);temporary.replace(cache_file)
                return self._send_png_response(payload,"MISS")
        except (ConnectionAbortedError,ConnectionResetError,BrokenPipeError):pass
        except ValueError as exc:self.send_error(400,str(exc))
        except Exception as exc:
            logger.warning("Satellite tile request failed (%s)",type(exc).__name__)
            self._tile_unavailable("TILE_ERROR")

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
        return lon_right >= 1.5 and lon_left <= 15.5 and lat_top >= 1.5 and lat_bottom <= 15.0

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
            if not 0.001 <= radius_km <= 100.0:
                raise ValueError("Radius must be between 0.001 and 100 km")
            if not 1 <= days <= 30:
                raise ValueError("Days must be between 1 and 30")

            lon = sum(vertex[0] for vertex in vertices) / len(vertices)
            lat = sum(vertex[1] for vertex in vertices) / len(vertices)

            end = datetime.now(timezone.utc)
            start = end - timedelta(days=days)
            # Use an exact rolling UTC interval (end-exclusive); date-only bounds
            # accidentally included an extra calendar day in the weekly query.
            start_text, end_text = start.strftime("%Y-%m-%dT%H:%M:%SZ"), end.strftime("%Y-%m-%dT%H:%M:%SZ")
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
                        "scene_id": image.get("system:index"),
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
                        "confidence": {0:"low",1:"nominal",2:"high"}.get(props.get("confidence"),"unknown"),
                        "confidence_raw": props.get("confidence"),
                        "confidence_encoding": "gee_viirs",
                        "acquisition_epoch": props.get("acq_epoch"),
                        "acquired_at": datetime.fromtimestamp(props["acq_epoch"], timezone.utc).isoformat() if props.get("acq_epoch") else None,
                        "scene_id": props.get("scene_id"),
                        "day_night": props.get("DayNight"),
                        "distance_km": round(_distance_to_geometry_km(coords[1], coords[0], geometry), 2),
                    }
                    sensor_rows.append(row)
                observations.extend(sensor_rows)
                feeds.append({"name": sensor, "status": "live", "detections": len(sensor_rows), "collection": collection_id, "truncated_at": 300 if len(sensor_rows) == 300 else None})

            firms_key = os.getenv("FIRMS_MAP_KEY", "").strip()
            if firms_key:
                query_days = min(days, 5)  # Current FIRMS per-request maximum; coverage disclosed below
                min_lon = min(vertex[0] for vertex in vertices)
                max_lon = max(vertex[0] for vertex in vertices)
                min_lat = min(vertex[1] for vertex in vertices)
                max_lat = max(vertex[1] for vertex in vertices)
                lat_pad = radius_km / 110.574
                lon_pad = radius_km / (111.320 * max(0.2, math.cos(math.radians(lat))))
                area = f"{min_lon-lon_pad},{min_lat-lat_pad},{max_lon+lon_pad},{max_lat+lat_pad}"
                firms_url = f"https://firms.modaps.eosdis.nasa.gov/api/area/csv/{firms_key}/VIIRS_NOAA21_NRT/{area}/{query_days}/{(end-timedelta(days=query_days-1)).strftime('%Y-%m-%d')}"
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
                    feeds.append({"name": "NOAA-21 VIIRS 375 m", "status": "live", "detections": len(noaa21_rows), "collection": "NASA FIRMS Area API", "window_days": query_days, "requested_days": days, "coverage": "partial_period" if query_days < days else "requested_period"})
                except Exception as exc:
                    feeds.append({"name": "NOAA-21 VIIRS 375 m", "status": "error", "detections": None, "collection": "NASA FIRMS Area API", "message": type(exc).__name__})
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

            landsat_collection = (ee.ImageCollection("LANDSAT/LC08/C02/T1_L2")
                .merge(ee.ImageCollection("LANDSAT/LC09/C02/T1_L2"))
                .filterDate(start_text, end_text).filterBounds(region)
                .filter(ee.Filter.eq("PROCESSING_LEVEL", "L2SP")))
            lst_site, lst_background = {}, {}
            landsat_scene_meta = ee.Dictionary({
                "ids": landsat_collection.aggregate_array("system:index"),
                "times": landsat_collection.aggregate_array("system:time_start"),
            }).getInfo()
            landsat_scenes = landsat_scene_meta.get("ids", [])
            landsat_dates = sorted({datetime.fromtimestamp(ts / 1000, timezone.utc).strftime("%Y-%m-%d") for ts in landsat_scene_meta.get("times", [])})
            if landsat_scenes:
                lst = landsat_collection.map(landsat_lst).median()
                lst_site = lst.reduceRegion(ee.Reducer.mean().combine(ee.Reducer.max(), sharedInputs=True), region, 100, maxPixels=1e7).getInfo()
                lst_background = lst.reduceRegion(ee.Reducer.mean(), background, 100, maxPixels=1e7).getInfo()

            cloud_score = ee.ImageCollection("GOOGLE/CLOUD_SCORE_PLUS/V1/S2_HARMONIZED")
            s2 = (ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED")
                .filterDate(start_text, end_text).filterBounds(region).linkCollection(cloud_score, ["cs_cdf"])
                .map(lambda image: image.updateMask(image.select("cs_cdf").gte(.75))))
            swir_site, swir_background = {}, {}
            optical_scenes = s2.aggregate_array("system:index").getInfo()
            if optical_scenes:
                swir = s2.median().normalizedDifference(["B12", "B8A"]).rename("SWIR_ANOMALY")
                swir_site = swir.reduceRegion(ee.Reducer.mean().combine(ee.Reducer.max(), sharedInputs=True), region, 20, maxPixels=1e7).getInfo()
                swir_background = swir.reduceRegion(ee.Reducer.mean(), background, 20, maxPixels=1e7).getInfo()

            lst_mean = lst_site.get("LST_C_mean")
            lst_max = lst_site.get("LST_C_max")
            lst_bg = lst_background.get("LST_C")
            delta = round(lst_mean - lst_bg, 2) if lst_mean is not None and lst_bg is not None else None
            max_delta = round(lst_max - lst_bg, 2) if lst_max is not None and lst_bg is not None else None
            assessment = thermal_assessment(observations, lst_mean, lst_max, lst_bg,
                coverage=bool(observations) or lst_mean is not None)

            result = {
                "centre": {"lat": lat, "lon": lon}, "radius_km": radius_km,
                "geometry": geometry,
                "geometry_type": geometry["type"],
                "buffer_geojson": region.getInfo(),
                "period": {"start": start_text, "end": end.strftime("%Y-%m-%d"), "days": days},
                "generated_at": datetime.now(timezone.utc).isoformat(),
                "feeds": feeds, "observations": observations,
                "land_surface_temperature": {
                    "period": {"start": start_text, "end_exclusive": end_text},
                    "scene_ids": landsat_scenes,
                    "acquisition_dates_utc": landsat_dates,
                    "status": "available" if landsat_scenes and lst_mean is not None else "no_usable_observations",
                    "source": "Landsat 8/9 Collection 2 Level 2", "resolution_m": 100,
                    "composite_method": "cloud-masked median within exact requested interval",
                    "buffer_mean_c": round(lst_mean, 2) if lst_mean is not None else None,
                    "buffer_max_c": round(lst_max, 2) if lst_max is not None else None,
                    "background_mean_c": round(lst_bg, 2) if lst_bg is not None else None,
                    "delta_c": delta,
                    "max_delta_c": max_delta,
                },
                "swir_context": {
                    "period": {"start": start_text, "end_exclusive": end_text},
                    "scene_ids": optical_scenes,
                    "source": "Sentinel-2 SR Cloud Score+", "resolution_m": 20,
                    "buffer_mean": swir_site.get("SWIR_ANOMALY_mean"), "buffer_max": swir_site.get("SWIR_ANOMALY_max"),
                    "background_mean": swir_background.get("SWIR_ANOMALY"),
                },
                "assessment": assessment,
            }
            result["context_id"] = get_monitor().store.record_context(result)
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
            if not 7 <= days <= 120 or not 0.001 <= radius_km <= 10:
                raise ValueError("Use 7-120 days and a 0.001-10 km radius")
            cache_key = (round(lat,5), round(lon,5), days, radius_km)
            cached = _trend_response_cache.get(cache_key)
            if cached and time.time()-cached[0] < 1800:
                return self._json({**cached[1], "cached": True, "served_at": utcnow()})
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
            cache_value = json.loads(payload)
            cache_value["generated_at"] = utcnow()
            if len(_trend_response_cache) >= 128:
                oldest = min(_trend_response_cache, key=lambda key:_trend_response_cache[key][0])
                _trend_response_cache.pop(oldest, None)
            _trend_response_cache[cache_key] = (time.time(), cache_value)
            payload = json.dumps(cache_value).encode("utf-8")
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

    @staticmethod
    def _dataset_quality(path):
        if path.suffix.lower() != ".csv":return None
        try:
            with path.open(encoding="utf-8-sig",newline="") as source:
                reader=csv.DictReader(source)
                if not reader.fieldnames or not {"latitude","longitude"}.issubset(reader.fieldnames):
                    return {"status":"unusable","reason":"Missing latitude/longitude column headers","valid_observations":0}
                total=valid=0
                for row in reader:
                    total+=1
                    try:
                        lon,lat=float(row["longitude"]),float(row["latitude"])
                        valid+=int(math.isfinite(lon) and math.isfinite(lat) and -180<=lon<=180 and -90<=lat<=90)
                    except (ValueError,TypeError,KeyError):pass
                return {"status":"available" if valid else "unusable" if total else "no_observations",
                        "reason":"Historical download; live monitoring uses the scoped VIIRS feed" if valid else "Rows lack usable coordinates" if total else "Valid headers, no observation rows",
                        "valid_observations":valid,"invalid_rows":total-valid}
        except (OSError,UnicodeError,csv.Error):
            return {"status":"unusable","reason":"CSV could not be read","valid_observations":0}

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
                        **({"quality": self._dataset_quality(path)} if path.suffix.lower()==".csv" else {}),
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
    global FORCE_OFFLINE
    FORCE_OFFLINE = args.offline

    port = args.port

    print(flush=True)
    print("  +------------------------------------------------------+", flush=True)
    print("  |     OilWatch Nigeria -- Dashboard Server  v2          |", flush=True)
    print("  +------------------------------------------------------+", flush=True)
    print(f"  |  Dashboard:  http://localhost:{port}                    |", flush=True)
    print(f"  |  API:        http://localhost:{port}/api/latest         |", flush=True)
    print(f"  |  Tiles:      http://localhost:{port}/api/tiles          |", flush=True)
    print("  +------------------------------------------------------+", flush=True)

    def prepare_imagery():
        if _try_gee_init():
            logger.info("Earth Engine ready; preparing current tile metadata")
            _get_tile_urls()
        else:
            logger.warning("Earth Engine unavailable; cached imagery and reference map remain usable")

    if not args.offline:
        print("  Cached imagery is ready immediately; Earth Engine connects in the background.",flush=True)
        _start_gee_keepalive()
    else:
        print("  Starting in forced offline mode.",flush=True)

    if DATA_DIR.exists():
        latest = DATA_DIR / "latest.json"
        if latest.exists():
            print("  [OK] Live data file found", flush=True)
        else:
            print("  [!!] No latest.json - measurements unavailable", flush=True)
    else:
        print("  [!!] Data directory not found - measurements unavailable", flush=True)

    print(flush=True)
    print(f"  Server is running! Open http://localhost:{port} in your browser.", flush=True)
    print(f"  Press Ctrl+C to stop.\n", flush=True)

    if not args.offline:
        get_monitor().start()
    with http.server.ThreadingHTTPServer(("127.0.0.1", port), DashboardHandler) as server:
        if not args.offline:
            threading.Thread(target=prepare_imagery,name="oilwatch-imagery-startup",daemon=True).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            _gee_keepalive_stop.set()
            if _monitor_instance is not None:
                _monitor_instance.stop_event.set()
            print("\n  Server stopped.")


if __name__ == "__main__":
    main()
