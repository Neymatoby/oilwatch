"""Private SQLite evidence, incident lifecycle, outbox and audit persistence."""
from __future__ import annotations

import hashlib
import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

from monitoring.quality import utcnow


class Store:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.db() as db:
            db.executescript('''
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS scope_exclusions(id TEXT PRIMARY KEY, reason TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS observations(id TEXT PRIMARY KEY, acquired TEXT NOT NULL, payload TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS incidents(id TEXT PRIMARY KEY, event_key TEXT NOT NULL, status TEXT NOT NULL,
                    owner TEXT, opened TEXT NOT NULL, updated TEXT NOT NULL, severity TEXT NOT NULL, payload TEXT NOT NULL,
                    disposition TEXT, findings TEXT);
                CREATE INDEX IF NOT EXISTS incident_event ON incidents(event_key, updated);
                CREATE TABLE IF NOT EXISTS evidence_links(incident_id TEXT, observation_id TEXT, PRIMARY KEY(incident_id,observation_id));
                CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL,
                    action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY, incident_id TEXT, status TEXT NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0, next_attempt TEXT NOT NULL, last_error TEXT);
                CREATE TABLE IF NOT EXISTS state(key TEXT PRIMARY KEY, payload TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS analyses(id TEXT PRIMARY KEY, generated TEXT NOT NULL, payload TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS context_links(incident_id TEXT, analysis_id TEXT, relation TEXT NOT NULL,
                    PRIMARY KEY(incident_id,analysis_id));
            ''')

    @contextmanager
    def db(self):
        connection = sqlite3.connect(self.path, timeout=20)
        connection.row_factory = sqlite3.Row
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    @staticmethod
    def audit(db, actor, action, target, detail):
        db.execute("INSERT INTO audit(at,actor,action,target,detail) VALUES(?,?,?,?,?)",
                   (utcnow(), actor, action, target, json.dumps(detail)))

    def set_state(self, key, value):
        with self.db() as db:
            db.execute("INSERT OR REPLACE INTO state VALUES(?,?)", (key, json.dumps(value)))

    def get_state(self, key, default=None):
        with self.db() as db:
            row = db.execute("SELECT payload FROM state WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else default

    def history(self):
        cutoff = (datetime.now(timezone.utc)-timedelta(days=365)).isoformat()
        with self.db() as db:
            rows = db.execute("SELECT payload FROM observations WHERE acquired>=? AND id NOT IN (SELECT id FROM scope_exclusions)", (cutoff,)).fetchall()
        return [dict(json.loads(r[0])["properties"], coordinates=json.loads(r[0])["geometry"]["coordinates"]) for r in rows]

    def restrict_asset_scope(self, assets, corridors):
        """Remove unrelated observations from operational history and alert queues.

        Original evidence remains private and recoverable for audit, never served
        by the monitoring layer/history/default incident list.
        """
        from monitoring.quality import asset_scoped
        with self.db() as db:
            rows=db.execute("SELECT id,payload FROM observations").fetchall()
            features=[json.loads(row["payload"]) for row in rows]
            allowed={f["properties"]["observation_id"] for f in asset_scoped(features,assets,corridors)}
            db.execute("DELETE FROM scope_exclusions")
            excluded=[(row["id"],"outside_oil_gas_asset_buffers") for row in rows if row["id"] not in allowed]
            db.executemany("INSERT INTO scope_exclusions VALUES(?,?)",excluded)
            db.execute("UPDATE outbox SET status='cancelled',last_error='outside_oil_gas_asset_buffers' WHERE status IN ('pending','retry') AND incident_id IN (SELECT id FROM incidents WHERE json_extract(payload, '$.observation.properties.observation_id') IN (SELECT id FROM scope_exclusions))")
            self.audit(db,"monitor","strict_asset_scope_applied","observations",{"included":len(allowed),"excluded":len(excluded)})
        return len(excluded)

    def ingest(self, features):
        now = utcnow()
        with self.db() as db:
            for feature in features:
                p = feature["properties"]
                cursor = db.execute("INSERT OR IGNORE INTO observations VALUES(?,?,?)",
                                    (p["observation_id"], p["acq_time"], json.dumps(feature)))
                if not p.get("review_candidate") or cursor.rowcount == 0:
                    continue
                lon, lat = feature["geometry"]["coordinates"]
                # Provisional incident bucketing, NOT a claim of distinct physical sources.
                event_key = f"thermal:{round(lon/.0075)}:{round(lat/.0075)}"
                cutoff = (datetime.now(timezone.utc)-timedelta(hours=24)).isoformat()
                active = db.execute("SELECT id,status FROM incidents WHERE event_key=? AND updated>=? ORDER BY updated DESC LIMIT 1", (event_key, cutoff)).fetchone()
                if active and active["status"] != "closed":
                    incident_id = active["id"]
                    db.execute("UPDATE incidents SET updated=? WHERE id=?", (now, incident_id))
                elif active:
                    # Closed investigations suppress matching automatic re-alerts for 24h.
                    continue
                else:
                    incident_id = "OW-"+hashlib.sha256((event_key+now).encode()).hexdigest()[:16]
                    package = {"observation": feature, "search_polygon": search_polygon(lon, lat, p["search_radius_m"]),
                               "hazards": [], "hazards_status": "operator_input_required",
                               "objective": "Verify source, current activity and associated hazards; do not infer safe conditions.",
                               "alternatives": ["routine flare", "vegetation fire", "industrial heat", "possible incident", "sensor artifact"],
                               "dispatch_authorized": False, "rule_version": p["rule_version"]}
                    db.execute("INSERT INTO incidents VALUES(?,?,?,?,?,?,?,?,?,?)",
                               (incident_id, event_key, "open", None, now, now, p["priority"], json.dumps(package), None, None))
                    db.execute("INSERT INTO outbox(incident_id,status,next_attempt) VALUES(?,'pending',?)", (incident_id, now))
                    self.audit(db, "monitor", "opened", incident_id, {"observation_id": p["observation_id"]})
                db.execute("INSERT OR IGNORE INTO evidence_links VALUES(?,?)", (incident_id, p["observation_id"]))

    def incidents(self, incident_id=None):
        with self.db() as db:
            rows = db.execute("SELECT * FROM incidents"+(" WHERE id=?" if incident_id else " WHERE json_extract(payload, '$.observation.properties.observation_id') NOT IN (SELECT id FROM scope_exclusions) ORDER BY updated DESC LIMIT 500"), (incident_id,) if incident_id else ()).fetchall()
            result = []
            for row in rows:
                item = dict(row)
                item["package"] = json.loads(item.pop("payload"))
                ids = db.execute("SELECT observation_id FROM evidence_links WHERE incident_id=?", (item["id"],)).fetchall()
                item["observation_ids"] = [r[0] for r in ids]
                item["observations"] = [json.loads(r[0]) for r in db.execute(
                    "SELECT o.payload FROM observations o JOIN evidence_links l ON o.id=l.observation_id WHERE l.incident_id=? ORDER BY o.acquired", (item["id"],))]
                item["context"] = [dict(analysis_id=r[0], relation=r[1], analysis=json.loads(r[2])) for r in db.execute(
                    "SELECT a.id,l.relation,a.payload FROM analyses a JOIN context_links l ON a.id=l.analysis_id WHERE l.incident_id=?", (item["id"],))]
                item["deliveries"] = [dict(r) for r in db.execute("SELECT status,attempts,next_attempt,last_error FROM outbox WHERE incident_id=?", (item["id"],))]
                result.append(item)
        return result

    def transition(self, incident_id, action, actor, owner=None, findings=None, disposition=None, hazards=None):
        if not isinstance(actor, str) or not actor.strip() or len(actor) > 128:
            raise ValueError("A named actor is required")
        if owner is not None and (not isinstance(owner, str) or not owner.strip() or len(owner) > 128):
            raise ValueError("Invalid owner")
        if findings is not None and (not isinstance(findings, str) or len(findings) > 16000):
            raise ValueError("Invalid findings")
        transitions = {"acknowledge": ({"open", "escalated"}, "acknowledged"),
                       "investigate": ({"acknowledged", "escalated"}, "investigating"),
                       "escalate": ({"open", "acknowledged", "investigating"}, "escalated"),
                       "close": ({"acknowledged", "investigating", "escalated"}, "closed")}
        if action not in transitions:
            raise ValueError("Unsupported incident action")
        with self.db() as db:
            row = db.execute("SELECT * FROM incidents WHERE id=?", (incident_id,)).fetchone()
            if row is None:
                raise KeyError("Incident not found")
            allowed, status = transitions[action]
            if row["status"] not in allowed:
                raise ValueError("Invalid incident state transition")
            assigned = owner or row["owner"]
            if not assigned:
                raise ValueError("An incident owner is required")
            if action == "close" and (not findings or disposition not in {"actionable", "routine", "false_positive", "unobservable", "unresolved"}):
                raise ValueError("Closure requires findings and a valid disposition")
            package = json.loads(row["payload"])
            if hazards is not None:
                if not isinstance(hazards, list) or any(not isinstance(h, str) for h in hazards):
                    raise ValueError("Hazards must be a list of operator-provided strings")
                package["hazards"] = hazards
                package["hazards_status"] = "operator_supplied"
            db.execute("UPDATE incidents SET status=?,owner=?,updated=?,findings=?,disposition=?,payload=? WHERE id=?",
                       (status, assigned, utcnow(), findings, disposition, json.dumps(package), incident_id))
            if status == "closed":
                db.execute("UPDATE outbox SET status='cancelled' WHERE incident_id=? AND status IN ('pending','retry')", (incident_id,))
            self.audit(db, actor, action, incident_id, {"owner": assigned, "findings": findings, "disposition": disposition, "hazards": hazards})

    def record_context(self, analysis):
        """Preserve user-requested multisensor context without calling it corroboration."""
        from monitoring.quality import distance_km, timestamp
        serialized = json.dumps(analysis, sort_keys=True)
        identity = hashlib.sha256(serialized.encode()).hexdigest()[:24]
        start = analysis.get("period", {}).get("start")
        end = analysis.get("period", {}).get("end")
        center = analysis.get("centre", {})
        with self.db() as db:
            db.execute("INSERT OR IGNORE INTO analyses VALUES(?,?,?)", (identity, utcnow(), serialized))
            for row in db.execute("SELECT id,payload FROM incidents WHERE status!='closed'").fetchall():
                feature = json.loads(row["payload"])["observation"]
                when = timestamp(feature["properties"].get("acq_time"))
                if not when or not start or not end or not start <= when.date().isoformat() <= end:
                    continue
                if center.get("lon") is None or center.get("lat") is None:
                    continue
                # Bounding-circle link only; the complete query geometry is retained.
                if analysis.get("geometry_type") != "Point":
                    continue
                if distance_km([center["lon"],center["lat"]], feature["geometry"]["coordinates"]) <= analysis.get("radius_km",0):
                    db.execute("INSERT OR IGNORE INTO context_links VALUES(?,?,'regional_spatiotemporal_context_not_confirmed_corroboration')", (row["id"],identity))
            self.audit(db, "analysis", "context_preserved", identity, {"channels": ["thermal", "optical"], "cause": "unknown"})
        return identity

    def escalate_overdue(self, hours=6):
        cutoff = (datetime.now(timezone.utc)-timedelta(hours=hours)).isoformat()
        with self.db() as db:
            rows = db.execute("SELECT id FROM incidents WHERE status='open' AND opened<? AND json_extract(payload, '$.observation.properties.observation_id') NOT IN (SELECT id FROM scope_exclusions)", (cutoff,)).fetchall()
            for row in rows:
                db.execute("UPDATE incidents SET status='escalated',updated=? WHERE id=?", (utcnow(), row[0]))
                db.execute("INSERT INTO outbox(incident_id,status,next_attempt) VALUES(?,'pending',?)", (row[0], utcnow()))
                self.audit(db, "monitor", "escalated_unacknowledged", row[0], {"hours": hours})

    def backup(self, destination):
        target = sqlite3.connect(destination)
        try:
            with self.db() as source:
                source.backup(target)
        finally:
            target.close()


def search_polygon(lon, lat, radius_m):
    import math
    coordinates = []
    for i in range(33):
        angle = i*math.tau/32
        coordinates.append([lon+radius_m*math.cos(angle)/(111320*max(.1, math.cos(math.radians(lat)))),
                            lat+radius_m*math.sin(angle)/110574])
    return {"type": "Polygon", "coordinates": [coordinates]}
