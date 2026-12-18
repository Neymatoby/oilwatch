"""Read-only field-evidence import and conservative validation accounting."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta
from pathlib import Path

from monitoring.quality import finite, utcnow

NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def coordinate(value, axis):
    number = finite(value)
    limit = 90 if axis == "lat" else 180
    if number is not None and abs(number) <= limit:
        return {"value": number, "status": "decimal_range_valid_unverified"}
    # Proposal only. Dot-separated DMS strings are not self-authenticating.
    proposals = []
    text = str(value).strip()
    match = re.fullmatch(r"(\d{1,3})\.(\d{1,2})(\d{2})\.(\d+)", text)
    if match:
        degrees, minutes, seconds, fraction = match.groups()
        if int(minutes) < 60 and int(seconds) < 60:
            proposals.append({"interpretation": "possible_DMS", "value": int(degrees)+int(minutes)/60+float(seconds+"."+fraction)/3600})
    return {"value": None, "status": "ambiguous_requires_corroboration", "proposals": proposals}


def event_class(description):
    text = description.lower()
    if re.search(r"\bfire\b|burning|flam", text):
        return "reported_combustion", ["thermal"]
    if "gas" in text and ("leak" in text or "spill" in text):
        return "reported_gas_release", []
    if "spill" in text or ("leak" in text and "crude" in text):
        return "reported_liquid_release", ["optical_feasibility", "radar_feasibility"]
    return "reported_security_or_other_event", []


def import_workbook(path):
    path = Path(path)
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    records = []
    with zipfile.ZipFile(path) as archive:
        strings = []
        if "xl/sharedStrings.xml" in archive.namelist():
            strings = ["".join(t.itertext()) for t in ET.fromstring(archive.read("xl/sharedStrings.xml")).findall("s:si", NS)]
        workbook = ET.fromstring(archive.read("xl/workbook.xml"))
        epoch = datetime(1904, 1, 1) if (workbook.find("s:workbookPr", NS) is not None and workbook.find("s:workbookPr", NS).get("date1904") == "1") else datetime(1899, 12, 30)
        relationships = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        targets = {r.get("Id"): r.get("Target") for r in relationships}
        for sheet in workbook.findall("s:sheets/s:sheet", NS):
            target = targets[sheet.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id")]
            filename = target.lstrip("/") if target.startswith("/") else "xl/"+target
            rows = ET.fromstring(archive.read(filename)).findall("s:sheetData/s:row", NS)
            for row in rows[1:]:
                cells = {}
                for cell in row.findall("s:c", NS):
                    column = re.sub(r"\d", "", cell.get("r", ""))
                    v = cell.find("s:v", NS)
                    inline = cell.find("s:is", NS)
                    value = v.text if v is not None else "".join(inline.itertext()) if inline is not None else ""
                    if cell.get("t") == "s":
                        value = strings[int(value)]
                    cells[column] = value
                if not any(cells.values()) or not cells.get("A"):
                    continue
                lat, lon = coordinate(cells.get("H"), "lat"), coordinate(cells.get("I"), "lon")
                date_raw = cells.get("C", "")
                serial = finite(date_raw)
                date = (epoch+timedelta(days=serial)).date().isoformat() if serial is not None and 1 <= serial < 100000 else None
                description = cells.get("J", "")
                category, channels = event_class(description)
                key = f"{digest}:{sheet.get('name')}:{row.get('r')}"
                records.append({"event_id": "FIELD-"+hashlib.sha256(key.encode()).hexdigest()[:16],
                    "source": {"path": str(path), "sha256": digest, "sheet": sheet.get("name"), "row": int(row.get("r"))},
                    "original_cells": cells, "asset": cells.get("A"), "field": cells.get("B"), "facility": cells.get("F"),
                    "reported_category": cells.get("D"), "reported_subcategory": cells.get("E"),
                    "description": description, "incident_date": date, "time": None, "timezone": None,
                    "date_status": "parsed_excel_date" if date else "unresolved", "time_uncertainty": "date_only_timezone_unverified",
                    "coordinates": [lon["value"], lat["value"]] if lat["value"] is not None and lon["value"] is not None else None,
                    "coordinate_review": {"latitude": lat, "longitude": lon, "crs": "assumed_WGS84_requires_confirmation", "meaning": "unresolved_camera_facility_release_or_footprint", "uncertainty_m": None},
                    "evidence_status": "reported_field_incident", "event_class": category, "candidate_channels": channels,
                    "satellite_match": "not_evaluated", "images": [], "duplicate_group": None,
                    "validation_eligible": False, "exclusion_reason": "Requires independent verification, footprint/time matching and acquisition-quality assessment"})
    return records


def wilson(successes, total):
    if not total:
        return None
    z, p = 1.96, successes/total
    denominator = 1+z*z/total
    center = (p+z*z/(2*total))/denominator
    half = z*((p*(1-p)/total+z*z/(4*total*total))**.5)/denominator
    return [max(0, center-half), min(1, center+half)]


def evaluate(rows):
    """One row per independently adjudicated EVENT or dispatched investigation."""
    required = {"event_id", "group_id", "partition", "truth", "predicted", "observable", "independent_review"}
    seen, groups, eligible, excluded = set(), {}, [], []
    for row in rows:
        if not required <= row.keys():
            raise ValueError("Validation row missing required fields")
        if row["event_id"] in seen:
            raise ValueError("Duplicate event in evaluation")
        seen.add(row["event_id"])
        group = row["group_id"]
        if not group or row["partition"] not in {"development", "evaluation"}:
            raise ValueError("A stable group and explicit partition are required")
        if group in groups and groups[group] != row["partition"]:
            raise ValueError("Event-group leakage across development/evaluation")
        groups[group] = row["partition"]
        if row["partition"] != "evaluation" or row["observable"] is not True or row["independent_review"] is not True or row["truth"] not in {"actionable", "routine"}:
            excluded.append({"event_id": row["event_id"], "reason": "development_unobservable_or_unverified"})
            continue
        if not isinstance(row["predicted"], bool):
            raise ValueError("predicted must be a boolean")
        eligible.append(row)
    tp = sum(r["predicted"] and r["truth"] == "actionable" for r in eligible)
    fp = sum(r["predicted"] and r["truth"] == "routine" for r in eligible)
    fn = sum(not r["predicted"] and r["truth"] == "actionable" for r in eligible)
    tn = sum(not r["predicted"] and r["truth"] == "routine" for r in eligible)
    return {"eligible_events": len(eligible), "excluded": excluded, "tp": tp, "fp": fp, "fn": fn, "tn": tn,
            "precision": tp/(tp+fp) if tp+fp else None, "precision_95ci": wilson(tp, tp+fp),
            "observable_event_recall": tp/(tp+fn) if tp+fn else None, "recall_95ci": wilson(tp, tp+fn),
            "limitation": "Metrics apply only to the independently reviewed supplied sample. Incident-only records cannot establish operational false-alarm rate or population precision."}


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    imp = sub.add_parser("import")
    imp.add_argument("workbook")
    imp.add_argument("--output", required=True)
    evaluation = sub.add_parser("evaluate")
    evaluation.add_argument("input")
    evaluation.add_argument("--output", required=True)
    args = parser.parse_args()
    if args.command == "import":
        records = import_workbook(args.workbook)
        folder = Path(args.workbook).parent
        images = []
        for p in sorted(folder.iterdir()):
            if p.suffix.lower() in {".jpg", ".jpeg", ".png"}:
                images.append({"path": str(p), "sha256": hashlib.sha256(p.read_bytes()).hexdigest(),
                               "capture_date": None, "event_id": None, "status": "unmatched_requires_visual_and_provenance_review"})
        output = {"generated_at": utcnow(), "records": records, "images": images,
                  "summary": {"events": len(records), "coordinate_exceptions": sum(r["coordinates"] is None for r in records),
                              "satellite_validated_events": 0, "precision": None, "recall": None}}
    else:
        output = evaluate(json.loads(Path(args.input).read_text(encoding="utf-8")))
    path = Path(args.output)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(output, indent=2), encoding="utf-8")
    print(json.dumps(output.get("summary", {k: v for k, v in output.items() if k != "excluded"})))


if __name__ == "__main__":
    main()
