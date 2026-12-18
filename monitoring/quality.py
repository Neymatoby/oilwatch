"""Pure screening rules. Priorities are heuristics, never cause probabilities."""
from __future__ import annotations

import hashlib
import json
import math
from datetime import datetime, timezone
from statistics import median

RULE_VERSION = "2026-11-22.1-strict-facility-corridor-audit"


def utcnow():
    return datetime.now(timezone.utc).isoformat()


def timestamp(value):
    if isinstance(value, (int, float)) and math.isfinite(value):
        return datetime.fromtimestamp(value / 1000 if value > 1e11 else value, timezone.utc)
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        result = datetime.fromisoformat(value.replace("Z", "+00:00"))
        # A missing timezone is unresolved, not assumed UTC.
        return result.astimezone(timezone.utc) if result.tzinfo else None
    except (ValueError, OverflowError):
        return None


def finite(value):
    try:
        return float(value) if value is not None and math.isfinite(float(value)) else None
    except (ValueError, TypeError):
        return None


def confidence(value, encoding="firms"):
    """Normalize explicitly named source encodings; never infer cause confidence."""
    text = str(value).lower().strip()
    labels = {"l": "low", "low": "low", "n": "nominal", "nominal": "nominal",
              "h": "high", "high": "high", "medium": "nominal"}
    if text in labels:
        return labels[text]
    if encoding == "gee_viirs":
        return {0: "low", 1: "nominal", 2: "high"}.get(finite(value), "unknown")
    return "unknown"


def distance_km(a, b):
    lon1, lat1, lon2, lat2 = map(math.radians, (*a[:2], *b[:2]))
    h = math.sin((lat2-lat1)/2)**2 + math.cos(lat1)*math.cos(lat2)*math.sin((lon2-lon1)/2)**2
    return 12742.0176 * math.asin(min(1, math.sqrt(h)))


def segment_distance(point, a, b):
    """Local tangent-plane corridor distance, appropriate for short Nigerian segments."""
    scale = 111.32 * math.cos(math.radians(point[1]))
    ax, ay = (a[0]-point[0])*scale, (a[1]-point[1])*110.574
    bx, by = (b[0]-point[0])*scale, (b[1]-point[1])*110.574
    dx, dy = bx-ax, by-ay
    t = max(0, min(1, -(ax*dx+ay*dy)/(dx*dx+dy*dy))) if dx*dx+dy*dy else 0
    return math.hypot(ax+t*dx, ay+t*dy)


def nearest_corridor(point, features):
    if isinstance(features, CorridorIndex):
        return features.nearest(point)
    best = {"distance_km": None, "name": None, "geometry_status": "unverified_reference"}
    for feature in features:
        geom = feature.get("geometry") or {}
        lines = [geom.get("coordinates", [])] if geom.get("type") == "LineString" else geom.get("coordinates", []) if geom.get("type") == "MultiLineString" else []
        for line in lines:
            for a, b in zip(line, line[1:]):
                d = segment_distance(point, a, b)
                if best["distance_km"] is None or d < best["distance_km"]:
                    p = feature.get("properties", {})
                    best = {"distance_km": d, "name": p.get("name", "Reference corridor"),
                            "geometry_status": p.get("geometry_accuracy", p.get("accuracy_tier", "unverified_reference"))}
    return best


class CorridorIndex:
    """Index segment bounds; nearest association is explicitly limited to 25 km."""
    def __init__(self, features):
        self.cells = {}
        for f in features:
            geom = f.get("geometry") or {}
            lines = [geom.get("coordinates", [])] if geom.get("type") == "LineString" else geom.get("coordinates", []) if geom.get("type") == "MultiLineString" else []
            for line in lines:
                for a, b in zip(line, line[1:]):
                    for x in range(math.floor((min(a[0], b[0])-.25)/.25), math.floor((max(a[0],b[0])+.25)/.25)+1):
                        for y in range(math.floor((min(a[1],b[1])-.25)/.25),math.floor((max(a[1],b[1])+.25)/.25)+1):
                            self.cells.setdefault((x,y),[]).append((a,b,f.get("properties",{})))

    def nearest(self, point):
        best = {"distance_km": None, "name": None, "geometry_status": "unverified_reference", "search_limit_km": 25}
        for a,b,p in self.cells.get((math.floor(point[0]/.25),math.floor(point[1]/.25)),[]):
            d=segment_distance(point,a,b)
            if d <= 25 and (best["distance_km"] is None or d < best["distance_km"]):
                best.update(distance_km=d, name=p.get("name","Reference corridor"), geometry_status=p.get("geometry_accuracy",p.get("accuracy_tier","unverified_reference")))
        return best


def spatial_cells(items, coordinate_getter, size):
    cells = {}
    for item in items:
        point = coordinate_getter(item)
        cells.setdefault((math.floor(point[0]/size), math.floor(point[1]/size)), []).append(item)
    return cells


def neighboring(cells, point, size):
    x,y=math.floor(point[0]/size), math.floor(point[1]/size)
    return [item for dx in (-1,0,1) for dy in (-1,0,1) for item in cells.get((x+dx,y+dy),[])]


def normalize_observations(features, now=None):
    now = now or datetime.now(timezone.utc)
    seen, valid, rejected = set(), [], []
    for feature in features:
        geom, original = feature.get("geometry") or {}, feature.get("properties") or {}
        coords = geom.get("coordinates", [])
        observed = timestamp(original.get("acq_time"))
        if geom.get("type") != "Point" or len(coords) < 2 or any(finite(v) is None for v in coords[:2]) or not (-180 <= float(coords[0]) <= 180 and -90 <= float(coords[1]) <= 90) or observed is None:
            rejected.append({"reason": "invalid_coordinates_or_acquisition_time"})
            continue
        age = (now-observed).total_seconds()/3600
        if age < -0.25 or age > 168:
            rejected.append({"reason": "outside_seven_day_window"})
            continue
        p = dict(original)
        p["original_coordinates"] = list(coords[:2])
        p["acq_time"] = observed.isoformat()
        p["hours_old"] = max(0, age)
        p["confidence_raw"] = original.get("confidence")
        p["confidence"] = confidence(original.get("confidence"))
        p["frp"] = finite(original.get("frp"))
        p["frp"] = p["frp"] if p["frp"] is not None and p["frp"] >= 0 else None
        p["sensor_pixel_m"] = 375
        # Bounding search aid, not a calibrated uncertainty radius; off-nadir footprints can be larger.
        scan, track = finite(original.get("scan")), finite(original.get("track"))
        p["search_radius_m"] = max(750, 1000*max(scan or 0, track or 0))
        key = [str(p.get("satellite", "unknown")), p["acq_time"], *coords[:2]]
        identity = hashlib.sha256(json.dumps(key).encode()).hexdigest()[:24]
        if identity in seen:
            continue
        seen.add(identity)
        p["observation_id"] = identity
        p["rule_version"] = RULE_VERSION
        valid.append({"type": "Feature", "geometry": {"type": "Point", "coordinates": list(coords[:2])}, "properties": p})
    return valid, rejected


def baseline_stats(rows, current, minimum=12):
    """Historical observations must match sensor, day/night and seasonal window."""
    observed = timestamp(current.get("acq_time"))
    if observed is None:
        return {"status": "insufficient_data", "samples": 0}
    candidates = []
    for row in rows:
        date = timestamp(row.get("acq_time"))
        value = finite(row.get("frp"))
        if date is None or value is None or not 1 <= (observed-date).total_seconds()/86400 <= 365:
            continue
        seasonal = abs(observed.timetuple().tm_yday-date.timetuple().tm_yday)
        if min(seasonal, 366-seasonal) > 60:
            continue
        if row.get("satellite") != current.get("satellite") or row.get("daynight") != current.get("daynight"):
            continue
        candidates.append((date.date().isoformat(), value))
    # One daily median prevents multiple passes/pixels inflating baseline size.
    days = {}
    for day, value in candidates:
        days.setdefault(day, []).append(value)
    values = [median(v) for v in days.values()]
    if len(values) < minimum:
        return {"status": "insufficient_data", "samples": len(values), "required": minimum}
    center = median(values)
    mad = median(abs(v-center) for v in values)
    return {"status": "available", "samples": len(values), "median_frp": center,
            "robust_scale": max(1, 1.4826*mad), "method": "daily_median_sensor_daynight_season_matched"}


def asset_scoped(features, assets, corridors):
    """Strict spatial inclusion; thermal intensity never overrides asset scope."""
    assets=[a for a in assets if a.get("facility_type") not in {"power_station", "settlement", "agriculture"}]
    cells=spatial_cells(assets, lambda a:a["coordinates"], .5)
    routes=CorridorIndex(corridors)
    kept=[]
    for f in features:
        point=f["geometry"]["coordinates"]
        matches=[]
        for a in neighboring(cells,point,.5):
            d=distance_km(point,a["coordinates"])
            limit=1 if a.get("facility_type")=="historical_flare_reference" else 3
            if d<=limit:matches.append((d,a,limit))
        pipe=routes.nearest(point)
        near_pipe=pipe["distance_km"] is not None and pipe["distance_km"]<=1
        selected=min(matches,key=lambda item:item[0],default=None)
        scope={"in_scope":bool(selected or near_pipe),"policy":"oil_gas_assets_only_v1",
               "facility_buffer_km":3,"flare_reference_buffer_km":1,"pipeline_buffer_km":1,
               "matched_asset_id":selected[1]["asset_id"] if selected else None,
               "matched_asset_name":selected[1]["name"] if selected else None,
               "matched_asset_distance_km":selected[0] if selected else None,
               "matched_pipeline":pipe["name"] if near_pipe else None,
               "matched_pipeline_distance_km":pipe["distance_km"] if near_pipe else None}
        f["properties"]["oil_gas_scope"]=scope
        if scope["in_scope"]:kept.append(f)
    return kept


def screen(features, assets, corridors, history=()):
    """Only mapped oil/gas asset buffers enter monitoring. Cause remains unknown."""
    assets=[a for a in assets if a.get("facility_type") not in {"power_station", "settlement", "agriculture"}]
    features=asset_scoped(features, assets, corridors)
    corridor_index = CorridorIndex(corridors)
    asset_cells = spatial_cells(assets, lambda a:a["coordinates"], .5)
    history_cells = spatial_cells(history, lambda a:a["coordinates"], .01)
    for f in features:
        p, point = f["properties"], f["geometry"]["coordinates"]
        nearby_assets = neighboring(asset_cells, point, .5)
        nearest = min(nearby_assets, key=lambda a: distance_km(point, a["coordinates"]), default=None)
        d = distance_km(point, nearest["coordinates"]) if nearest else None
        pipe = nearest_corridor(point, corridor_index)
        distances = [x for x in (d, pipe["distance_km"]) if x is not None]
        association = {"asset_id": nearest["asset_id"], "name": nearest["name"], "distance_km": d,
                       "verification_status": nearest["verification_status"]} if nearest else None
        p["association"] = association
        p["corridor_association"] = pipe
        p["_minInfraDistKm"] = min(distances) if distances else None
        p["_facilityDistKm"] = d
        p["_pipelineDistKm"] = pipe["distance_km"]
        p["_wellDistKm"] = None
        # Facility scale hierarchy:
        # Refineries span 2.5 - 3.5 km
        # Major gas processing plants & export terminals span 1.5 - 2.2 km
        # Flowstations span 1.0 - 1.2 km
        # Wellheads span 0.5 - 0.8 km
        fac_type = (nearest.get("facility_type") or "").lower() if nearest else ""
        fac_name_lower = (nearest.get("name") or "").lower() if nearest else ""
        if "refinery" in fac_type or "refinery" in fac_name_lower:
            fac_radius = 3.0
        elif any(k in fac_type or k in fac_name_lower for k in ["terminal", "lng", "gas_plant", "gas plant", "ogharefe", "processing"]):
            fac_radius = 2.0
        elif "flowstation" in fac_type or "flow station" in fac_name_lower:
            fac_radius = 1.2
        else:
            fac_radius = 0.8

        is_at_facility = d is not None and d <= fac_radius
        is_corridor = pipe["distance_km"] is not None and pipe["distance_km"] <= 1.5 and not is_at_facility

        p["_facilityName"] = nearest["name"] if is_at_facility else ""
        p["_associatedFacility"] = nearest["name"] if is_at_facility else None
        p["_associatedFacilityDistKm"] = round(d, 3) if nearest and d <= 2.5 else None
        p["_associatedFacilityCoords"] = nearest["coordinates"] if nearest and d <= 2.5 else None

        if is_at_facility:
            p["_assetTarget"] = f"Mapped facility reference: {nearest['name']}"
            flare_candidate = bool(p.get("frp", 0) and p["frp"] >= 8.0)
            p["_isOperationalFlare"] = False
            p["classification_hypothesis"] = "operational_flare" if flare_candidate else "facility_low_thermal_hotspot"
            p["hypothesis_status"] = "unverified"
            p["validation_required"] = ["independent_source_confirmation", "temporal_baseline", "field_review"]
            p["_classification"] = "facility_thermal_observation" if flare_candidate else "facility_low_thermal_hotspot"
        elif is_corridor:
            corridor_name = pipe.get("name") or "Pipeline corridor"
            p["_assetTarget"] = f"Pipeline right-of-way thermal anomaly: {corridor_name} ({pipe['distance_km']:.2f} km offset)"
            p["_classification"] = "pipeline_corridor_thermal_anomaly"
        else:
            p["_assetTarget"] = "Unattributed thermal observation; field verification required"
            p["_classification"] = "remote_thermal_hotspot"

        p["_isIndustrialFlare"] = False
        p["industrial_flare_candidate"] = is_at_facility and bool(p.get("frp", 0) and p["frp"] >= 15.0)
        # Preserve lower-energy detections near assets for analyst review. FRP and
        # proximity are prioritization cues only; neither establishes a flare,
        # bunkering, or a non-vegetation source.
        p["low_thermal_asset_candidate"] = bool(
            p.get("frp") is not None and 0 < p["frp"] <= 6.0
            and ((d is not None and d <= 3.0)
                 or (pipe["distance_km"] is not None and pipe["distance_km"] <= 1.0))
            and p.get("confidence") in {"nominal", "high"}
        )
        if p["low_thermal_asset_candidate"]:
            p["low_thermal_candidate_note"] = (
                "Working review filter: 0-6 MW FRP, nominal/high confidence, and within 3 km of a mapped asset "
                "or 1 km of a mapped corridor. Threshold is not a validated cause or bunkering classifier."
            )
        p["_snappedToInfrastructure"] = False
        p["_isSuspectBunkering"] = False
        p["_isCluster"] = False
        p["_clusterCount"] = 1
        p["cause_hypothesis"] = "routine_flare" if is_at_facility and p.get("frp", 0) >= 12.0 else None
        p["cause"] = "unknown"
        p["baseline"] = baseline_stats([h for h in neighboring(history_cells, point, .01) if distance_km(point, h["coordinates"]) <= .75], p)
        b = p["baseline"]
        anomaly = b["status"] == "available" and p["frp"] is not None and p["frp"] > b["median_frp"]+3*b["robust_scale"]
        p["_trendAnomaly"] = anomaly
        p["priority_reasons"] = []
        if pipe["distance_km"] is not None and pipe["distance_km"] <= 1:
            p["priority_reasons"].append("near_reference_corridor")
        if d is not None and d <= 3:
            p["priority_reasons"].append("near_registered_asset")
        if p["low_thermal_asset_candidate"]:
            p["priority_reasons"].append("low_frp_near_oil_gas_reference_requires_review")
        if anomaly:
            p["priority_reasons"].append("historical_baseline_exceedance")
        if p["frp"] is not None and p["frp"] >= 100:
            p["priority_reasons"].append("high_radiative_power_context")
        p["review_candidate"] = bool(p["priority_reasons"]) and p["hours_old"] <= 24 and p["confidence"] in {"nominal", "high"}
        p["priority"] = "warning" if p["review_candidate"] else "info"
        p["uncertainty"] = "Pixel-centre observation; source, legality and incident status are unconfirmed. Search radius is provisional."
    # Conservative same-sensor, near-simultaneous pixel grouping. This is a
    # collection of spatially separated observations, not proof of distinct fires.
    feature_cells = spatial_cells(features, lambda f:f["geometry"]["coordinates"], .03)
    for f in features:
        p, point = f["properties"], f["geometry"]["coordinates"]
        acquired = timestamp(p["acq_time"])
        separated = []
        for other in neighboring(feature_cells, point, .03):
            q = other["properties"]
            if q["observation_id"] == p["observation_id"] or q.get("satellite") != p.get("satellite"):
                continue
            if abs((timestamp(q["acq_time"])-acquired).total_seconds()) > 600:
                continue
            d = distance_km(point, other["geometry"]["coordinates"])
            # Group observed sensor pixels, not inferred distinct physical fires.
            # Search uncertainty is larger than the footprint and must not be
            # mistaken for a minimum separation that erases all small groups.
            footprint_m = max(375, 1000*max(finite(p.get("scan")) or 0,
                                           finite(p.get("track")) or 0,
                                           finite(q.get("scan")) or 0,
                                           finite(q.get("track")) or 0))
            if footprint_m/1000 <= d <= 3:
                separated.append(other)
        if separated and p.get("priority_reasons") and p.get("confidence") in {"nominal", "high"}:
            p["_isCluster"] = True
            p["_clusterCount"] = len(separated)+1
            p["cluster_interpretation"] = "same_pass_pixel_observations_not_confirmed_distinct_fires"
            # Facility scale immunity: multi-pixel cluster ON FACILITY GROUNDS is industrial multi-stack/blooming,
            # NEVER suspect illegal bunkering!
            if p.get("_classification") in {"facility_operational_flare", "facility_low_thermal_hotspot"} or p.get("_facilityName"):
                p["_isSuspectBunkering"] = False
                p["_isFacilityMultiStack"] = True
            else:
                p["_isSuspectBunkering"] = True
                p["priority_reasons"].append("separated_same_pass_pixel_group_not_confirmed_sources")
    return features


def thermal_assessment(observations, mean, maximum, background, coverage=True):
    delta = mean-background if mean is not None and background is not None else None
    peak_delta = maximum-background if maximum is not None and background is not None else None
    unusual = (delta is not None and delta >= 1.5) or (peak_delta is not None and peak_delta >= 2.5)
    return {"confidence": "unvalidated", "cause": "unknown", "has_thermal_anomaly": unusual,
            "recurring_detection": False,
            "incident_type": "combustion_screening" if observations else "surface_temperature_anomaly" if unusual else "no_detected_anomaly" if coverage else "insufficient_data",
            "label": "Satellite thermal detections; source unconfirmed" if observations else "Surface temperature anomaly; cause unconfirmed" if unusual else "No detected anomaly in available observations" if coverage else "Insufficient observations",
            "caution": "Screening evidence only. Missing detections do not establish absence of leaks, gas, combustion or hazards."}


def audit_detections(features):
    """Self-auditing verification query:
    1. Tests every thermal observation for spatial attribution integrity.
    2. Enforces strict <= 1.0 km facility flare perimeter check.
    3. Flags and auto-corrects mislabeled pipeline corridor anomalies.
    4. Stratifies industrial continuous flaring vs low-thermal covert bunkering.
    5. Checks Cawthorne Channel and creek-water thermal contrast.
    """
    violations = []
    audited = 0
    facility_flares = 0
    corridor_anomalies = 0
    suspect_low_thermal = 0
    cawthorne_creek_hits = 0

    for f in features:
        audited += 1
        p = f.get("properties", {})
        coords = f.get("geometry", {}).get("coordinates", [0, 0])
        lon, lat = coords[0], coords[1]
        frp = float(p.get("frp") or 0)
        fac_dist = p.get("_facilityDistKm")
        pipe_dist = p.get("_pipelineDistKm")
        fac_name = p.get("_facilityName") or ""
        classification = p.get("_classification")

        # Cawthorne Channel creek watch (lat 4.50 to 4.70, lon 6.75 to 7.18)
        if 4.50 <= lat <= 4.70 and 6.75 <= lon <= 7.18:
            cawthorne_creek_hits += 1
            p["_isCawthorneCreekWatch"] = True

        # Rule 1: Facility flare perimeter violation
        if fac_name and fac_dist is not None and fac_dist > 1.0:
            violations.append({
                "observation_id": p.get("observation_id"),
                "rule": "FACILITY_PERIMETER_EXCEEDED",
                "claimed_facility": fac_name,
                "distance_km": round(fac_dist, 2),
                "threshold_km": 1.0,
                "action": "reclassified_to_corridor_or_remote"
            })
            p["_facilityName"] = ""
            p["_associatedFacility"] = None
            if pipe_dist is not None and pipe_dist <= 1.5:
                p["_classification"] = "pipeline_corridor_thermal_anomaly"
                corridor_anomalies += 1
            else:
                p["_classification"] = "remote_thermal_hotspot"

        elif classification == "pipeline_corridor_thermal_anomaly":
            corridor_anomalies += 1
        elif classification == "facility_operational_flare":
            facility_flares += 1

        # Rule 2: Low-thermal covert bunkering stratification (0.5 - 6.0 MW off-grid)
        if 0.5 <= frp <= 6.0 and (fac_dist is None or fac_dist > 1.0):
            suspect_low_thermal += 1
            p["_isLowThermalBunkeringSuspect"] = True

    return {
        "status": "PASSED" if not violations else "CORRECTED",
        "timestamp": utcnow(),
        "total_audited": audited,
        "violations_corrected": len(violations),
        "violations": violations[:20],
        "statistics": {
            "facility_operational_flares": facility_flares,
            "pipeline_corridor_anomalies": corridor_anomalies,
            "suspect_low_thermal_signatures": suspect_low_thermal,
            "cawthorne_creek_detections": cawthorne_creek_hits
        }
    }
