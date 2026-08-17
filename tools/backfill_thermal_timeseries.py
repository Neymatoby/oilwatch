"""Backfill QA-filtered MODIS daily LST trends for all configured sites."""
from __future__ import annotations

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import ee

import config
from auth import authenticate_gee
from datasets.modis_thermal import get_lst_timeseries


def main(days: int = 30) -> None:
    if not authenticate_gee():
        raise SystemExit("Earth Engine authentication failed")
    now = datetime.now(timezone.utc)
    start = (now - timedelta(days=days)).strftime("%Y-%m-%d")
    end = (now + timedelta(days=1)).strftime("%Y-%m-%d")
    dated = now.strftime("%Y-%m-%d")
    for key, site in config.SITES.items():
        roi = ee.Geometry.Point([site.lon, site.lat]).buffer(site.buffer_km * 1000)
        rows = get_lst_timeseries(roi, start, end, scale=1000)
        out = config.OUTPUT_DIR / key / "modis_thermal" / dated
        out.mkdir(parents=True, exist_ok=True)
        (out / "timeseries.json").write_text(json.dumps(rows, indent=2), encoding="utf-8")
        valid = sum(row.get("mean_lst_celsius") is not None for row in rows)
        print(f"{key}: {valid}/{len(rows)} valid daily observations")


if __name__ == "__main__":
    main()
