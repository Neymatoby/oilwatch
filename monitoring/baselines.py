"""Matched historical temperature baselines from dated local observations."""
import json
from datetime import date
from statistics import median


def temperature_baseline(directory, observed_date, minimum_days=12):
    target = date.fromisoformat(observed_date)
    by_date = {}
    for path in sorted(directory.glob("*/timeseries.json")):
        try:
            rows = json.loads(path.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            continue
        for row in rows:
            try:
                acquired = date.fromisoformat(row["date"][:10])
                value = row.get("mean_surface_temp_celsius", row.get("mean_lst_celsius"))
                if value is None:
                    continue
                value = float(value)
                elapsed = (target-acquired).days
                seasonal = abs(target.timetuple().tm_yday-acquired.timetuple().tm_yday)
                if not 7 <= elapsed <= 365 or min(seasonal,366-seasonal) > 60 or not 5 <= value <= 90:
                    continue
                # A dated scene is counted once even if repeated in overlapping downloads.
                by_date[acquired] = value
            except (ValueError, TypeError, KeyError):
                continue
    if len(by_date) < minimum_days:
        return {"status": "insufficient_data", "samples": len(by_date), "required": minimum_days}
    values = list(by_date.values())
    center = median(values)
    scale = max(.5, 1.4826*median(abs(v-center) for v in values))
    return {"status": "available", "mean": center, "std": scale, "samples": len(values),
            "method": "sensor_dataset_season_matched_daily_median_MAD", "validation": "unvalidated_screening_baseline"}
