"""Persistent VIIRS screening worker; networking is explicit and bounded."""
from __future__ import annotations

import ipaddress
import json
import logging
import os
import threading
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from monitoring.quality import normalize_observations, screen, timestamp, utcnow, RULE_VERSION, asset_scoped
from monitoring.store import Store

ROOT = Path(__file__).resolve().parents[1]
PRIVATE = ROOT / "data" / "private"
LOG = logging.getLogger(__name__)
FEED = "https://services9.arcgis.com/RHVPKKiFTONKtxq3/arcgis/rest/services/Satellite_VIIRS_Thermal_Hotspots_and_Fire_Activity/FeatureServer/0/query"


def registry():
    path = PRIVATE / "facility_registry.json"
    if path.exists():
        data = json.loads(path.read_text(encoding="utf-8"))
        return data["assets"]
    return []


def corridors():
    path = ROOT / "dashboard" / "data" / "nigeria_infrastructure.geojson"
    return json.loads(path.read_text(encoding="utf-8"))["features"]


def fetch_viirs():
    features = []
    # Page explicitly; never silently truncate an upstream transfer limit.
    for offset in range(0, 100000, 2000):
        query = urllib.parse.urlencode({"where": "hours_old <= 168", "geometry": "2.6,3.8,14.8,14.2",
            "geometryType": "esriGeometryEnvelope", "inSR": "4326", "outSR": "4326",
            "spatialRel": "esriSpatialRelIntersects", "outFields": "*", "returnGeometry": "true",
            "f": "geojson", "resultRecordCount": 2000, "resultOffset": offset, "orderByFields": "OBJECTID ASC"})
        with urllib.request.urlopen(FEED+"?"+query, timeout=30) as response:
            data = json.load(response)
        if "error" in data:
            raise RuntimeError("VIIRS provider returned an error")
        batch = data.get("features", [])
        features.extend(batch)
        exceeded = data.get("exceededTransferLimit") or data.get("properties", {}).get("exceededTransferLimit")
        if not exceeded and len(batch) < 2000:
            return features
        if not batch:
            raise RuntimeError("VIIRS pagination returned no records before completion")
    raise RuntimeError("VIIRS record safety limit exceeded; feed marked incomplete")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Monitor:
    def __init__(self, store=None):
        self.store = store or Store(PRIVATE / "oilwatch.sqlite3")
        self.stop_event = threading.Event()
        self.lock = threading.Lock()
        self.thread = None
        self.rescreen_cached()

    def snapshot(self):
        snapshot = self.store.get_state("viirs_snapshot", {"type": "FeatureCollection", "features": [], "feed_status": "unavailable", "fetched_at": None})
        health = self.store.get_state("monitor_health", {})
        fetched = timestamp(snapshot.get("fetched_at"))
        snapshot["stale"] = fetched is None or (datetime.now(timezone.utc)-fetched).total_seconds() > 900
        snapshot["feed_status"] = "unavailable" if not fetched else "stale" if snapshot["stale"] or health.get("status") == "error" else "available"
        snapshot["health"] = health
        snapshot["served_at"] = utcnow()
        if snapshot["stale"] or not snapshot.get("features"):
            if not self.thread or not self.thread.is_alive():
                self.start()
            elif not self.lock.locked():
                threading.Thread(target=self.run_once, daemon=True, name="oilwatch-bg-fetch").start()
        # Recompute age when serving a cached feed; stale observations must not stay 'recent'.
        for f in snapshot["features"]:
            p = f["properties"]
            acquired = timestamp(p.get("acq_time"))
            p["hours_old"] = max(0, (datetime.now(timezone.utc)-acquired).total_seconds()/3600) if acquired else None
        return snapshot

    def rescreen_cached(self):
        """Update rule-derived flags without pretending cached data was fetched now."""
        cached=self.store.get_state("viirs_snapshot")
        if not cached or cached.get("rule_version")==RULE_VERSION:return
        self.store.restrict_asset_scope(registry(),corridors())
        normalized,rejected=normalize_observations(cached.get("features",[]))
        cached["features"]=screen(normalized,registry(),corridors(),self.store.history())
        cached["excluded_outside_asset_scope"]=len(normalized)-len(cached["features"])
        cached["scope"]="oil_gas_asset_buffers_only"
        cached["rule_version"]=RULE_VERSION
        cached["screened_at"]=utcnow()
        cached["rejected_count"]=len(rejected)
        self.store.set_state("viirs_snapshot",cached)
        with self.store.db() as db:
            self.store.audit(db,"monitor","cached_rescreen",RULE_VERSION,{"fetched_at_preserved":cached.get("fetched_at")})

    def run_once(self, supplied_features=None, deliver=False):
        if not self.lock.acquire(blocking=False):
            return
        try:
            raw = supplied_features if supplied_features is not None else fetch_viirs()
            normalized, rejected = normalize_observations(raw)
            screened = screen(normalized, registry(), corridors(), self.store.history())
            self.store.ingest(screened)
            self.store.set_state("viirs_snapshot", {"type": "FeatureCollection", "features": screened,
                "rule_version":RULE_VERSION,"scope":"oil_gas_asset_buffers_only",
                "excluded_outside_asset_scope":len(normalized)-len(screened),
                "fetched_at": utcnow(), "feed_status": "available", "rejected_count": len(rejected),
                "source": "ArcGIS hosted NASA/NOAA VIIRS", "coverage": "detections_only",
                "coverage_caution": "No detection does not establish a clear observation or an absence of hazards."})
            self.store.set_state("monitor_health", {"status": "success", "last_success": utcnow(), "detections": len(screened)})
            self.store.escalate_overdue(float(os.getenv("OILWATCH_ESCALATE_HOURS", "6")))
            if deliver:
                self.deliver_outbox()
        except Exception as exc:
            LOG.warning("Monitoring cycle failed (%s)", type(exc).__name__)
            self.store.set_state("monitor_health", {"status": "error", "failed_at": utcnow(), "error_type": type(exc).__name__})
            raise
        finally:
            self.lock.release()

    def deliver_outbox(self, allow_external=False):
        url = os.getenv("OILWATCH_NOTIFICATION_URL", "").strip()
        if not url:
            return  # Outbox remains pending; absence of configuration is never delivery success.
        parsed = urllib.parse.urlparse(url)
        try:
            loopback = ipaddress.ip_address(parsed.hostname or "").is_loopback
        except ValueError:
            loopback = parsed.hostname == "localhost"
        if parsed.username or parsed.password or parsed.scheme not in {"http", "https"}:
            raise ValueError("Invalid notification endpoint")
        if not loopback and (not allow_external or parsed.scheme != "https"):
            raise ValueError("External notifications require explicit enablement and HTTPS")
        with self.store.db() as db:
            rows = db.execute("SELECT * FROM outbox WHERE status IN ('pending','retry') AND next_attempt<=?", (utcnow(),)).fetchall()
        for row in rows:
            item = self.store.incidents(row["incident_id"])[0]
            payload = json.dumps({"delivery_id": row["id"], "incident": item}).encode()
            headers = {"Content-Type": "application/json", "Idempotency-Key": f"oilwatch-{row['id']}"}
            token = os.getenv("OILWATCH_NOTIFICATION_TOKEN")
            if token:
                headers["Authorization"] = "Bearer "+token
            try:
                request = urllib.request.Request(url, data=payload, headers=headers, method="POST")
                with urllib.request.build_opener(NoRedirect).open(request, timeout=15) as response:
                    if not 200 <= response.status < 300:
                        raise RuntimeError("Delivery not accepted")
                status, error = "accepted", None
            except Exception as exc:
                status, error = ("failed" if row["attempts"] >= 4 else "retry"), type(exc).__name__
            from datetime import timedelta
            next_attempt = (datetime.now(timezone.utc)+timedelta(seconds=min(3600, 60*2**row["attempts"]))).isoformat()
            with self.store.db() as db:
                db.execute("UPDATE outbox SET status=?,attempts=attempts+1,next_attempt=?,last_error=? WHERE id=?",
                           (status, next_attempt, error, row["id"]))
                self.store.audit(db, "monitor", "notification_"+status, row["incident_id"], {"delivery_id": row["id"], "error_type": error})

    def start(self):
        if self.thread and self.thread.is_alive():
            return
        def loop():
            while not self.stop_event.is_set():
                try:
                    self.run_once()
                except Exception:
                    try:self.rescreen_cached()
                    except Exception as exc:LOG.warning("Cached rescreen failed (%s)",type(exc).__name__)
                # Retries and escalation continue independently of feed success.
                try:
                    self.store.escalate_overdue(float(os.getenv("OILWATCH_ESCALATE_HOURS", "6")))
                    self.deliver_outbox(allow_external=os.getenv("OILWATCH_ENABLE_EXTERNAL_NOTIFICATIONS") == "1")
                except Exception as exc:
                    LOG.warning("Outbox/incident maintenance failed (%s)", type(exc).__name__)
                self.stop_event.wait(max(60, int(os.getenv("OILWATCH_POLL_SECONDS", "300"))))
        self.thread = threading.Thread(target=loop, name="oilwatch-monitor", daemon=True)
        self.thread.start()


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--backup")
    args = parser.parse_args()
    monitor = Monitor()
    if args.backup:
        monitor.store.backup(args.backup)
    elif args.once:
        monitor.run_once()
    else:
        monitor.start()
        try:
            while monitor.thread.is_alive():
                monitor.thread.join(1)
        except KeyboardInterrupt:
            monitor.stop_event.set()
