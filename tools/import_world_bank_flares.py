"""Convert the official World Bank individual-flare workbook to Nigeria GeoJSON."""

import json
from pathlib import Path

import openpyxl


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "dashboard" / "data" / "world_bank_flares_2012_2025.xlsx"
TARGET = ROOT / "dashboard" / "data" / "world_bank_noaa_flares_nigeria_2025.geojson"


def main():
    workbook = openpyxl.load_workbook(SOURCE, read_only=True, data_only=True)
    rows = workbook.active.iter_rows(values_only=True)
    headings = [str(value) for value in next(rows)]
    features = []
    for values in rows:
        row = dict(zip(headings, values))
        if str(row.get("Country", "")).strip().lower() != "nigeria":
            continue
        lat, lon = row.get("Latitude"), row.get("Longitude")
        if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
            continue
        yearly = {str(year): row.get(str(year), row.get(year)) for year in range(2012, 2026)}
        features.append({
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [lon, lat]},
            "properties": {
                "flare_id": row.get("Flare id"), "country": "Nigeria",
                "location": row.get("Location"), "field_type": row.get("Field Type"),
                "field_name": row.get("Field name"), "operator": row.get("Operator"),
                "flare_volume_2025_million_m3": yearly["2025"],
                "flare_volumes_million_m3": yearly,
                "source": "GFMR/NOAA",
                "source_year": 2025,
            },
        })
    TARGET.write_text(json.dumps({
        "type": "FeatureCollection",
        "name": "Nigeria individual flare locations 2012-2025",
        "source": "World Bank Global Gas Flaring Tracker, June 2026",
        "features": features,
    }, indent=2), encoding="utf-8")
    print(f"Wrote {len(features)} Nigeria flare locations to {TARGET}")


if __name__ == "__main__":
    main()
