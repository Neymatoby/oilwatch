"""Extract the official NUPRC 2026 Q1 rig table into an offline registry."""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PDF = ROOT / "data/sources/nuprc_rig_disposition_2026_q1.pdf"
OUTPUT = ROOT / "dashboard/data/nuprc_rigs_2026_q1.json"

try:
    import pdfplumber
except ImportError as exc:
    raise SystemExit("Run with the bundled PDF Python runtime") from exc


def clean(value):
    return " ".join((value or "").replace("\n", " ").split()) or None


def main() -> None:
    with pdfplumber.open(PDF) as pdf:
        tables = pdf.pages[0].extract_tables()
    records = []
    for table in tables[2:]:
        for row in table:
            serial = clean(row[2]) if len(row) > 2 else None
            match = re.match(r"^(\d+)(.*)$", serial or "")
            if not match:
                continue
            number = int(match.group(1))
            if records and number <= records[-1]["serial"]:
                continue
            if number > 73:
                continue
            records.append({
                "serial": number,
                "rig_company": clean(row[3]) or clean(match.group(2)),
                "rig_name": clean(row[4]),
                "rig_type": clean(row[5]),
                "location": clean(row[6]),
                "operating_company": clean(row[7]),
                "operational_status": clean(row[8]),
                "licence_status_2026": clean(row[9]),
                "has_verified_coordinates": False,
            })
            if number == 73:
                break
        if records and records[-1]["serial"] == 73:
            break
    if len(records) != 73:
        raise ValueError(f"Expected 73 rigs, extracted {len(records)}")
    payload = {
        "schema_version": "1.0",
        "reporting_period": "2026-Q1",
        "source": "NUPRC Rig Disposition Report Jan-Mar 2026",
        "source_url": "https://www.nuprc.gov.ng/upload/nuprc_reports/2026_Rig_Disposition_Jan-Mar_Report_47033575e5dfd99f59cfcf9a.pdf",
        "source_file": "data/sources/nuprc_rig_disposition_2026_q1.pdf",
        "published_summary": {"active": 31, "standby": 22, "warm_stacked": 4, "cold_stacked": 4, "rig_move": 12, "total": 73},
        "spatial_policy": "NUPRC publishes named locations but not coordinates in this report. Records are not placed on the map until coordinates are independently verified.",
        "records": records,
    }
    OUTPUT.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"Wrote {len(records)} verified rows to {OUTPUT}")


if __name__ == "__main__":
    main()
