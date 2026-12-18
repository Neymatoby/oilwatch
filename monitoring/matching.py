"""Bounded Earth Engine acquisition-opportunity assessment for field events.

This evaluates local optical quality, not confirmation of spill chemistry/cause.
Run explicitly; never automatically launch a historical backfill.
"""
from __future__ import annotations

import argparse
import json
from datetime import date, timedelta
from pathlib import Path

from monitoring.quality import utcnow


def match_event(event, radius_m=100, window_days=3):
    if not event.get("coordinates") or not event.get("incident_date"):
        return {"event_id": event["event_id"], "status": "unresolved_location_or_date", "satellite_confirmed": False}
    import ee
    incident = date.fromisoformat(event["incident_date"])
    start, end = (incident-timedelta(days=window_days)).isoformat(), (incident+timedelta(days=window_days+1)).isoformat()
    roi = ee.Geometry.Point(event["coordinates"]).buffer(radius_m)
    images = ee.ImageCollection("COPERNICUS/S2_SR_HARMONIZED").filterBounds(roi).filterDate(start,end)
    def quality(image):
        scl=image.select("SCL")
        valid=scl.eq(4).Or(scl.eq(5)).Or(scl.eq(6))
        fraction=valid.unmask(0).reduceRegion(ee.Reducer.mean(),roi,20,maxPixels=1e6).get("SCL")
        histogram=scl.reduceRegion(ee.Reducer.frequencyHistogram(),roi,20,maxPixels=1e6).get("SCL")
        return ee.Feature(None,{"scene_id":image.get("system:index"),"acquired_at":image.date().format("YYYY-MM-dd'T'HH:mm:ss'Z'"),
                                "local_valid_fraction":fraction,"scl_histogram":histogram})
    image_list=images.toList(50)
    opportunities=ee.FeatureCollection(image_list.map(lambda item:quality(ee.Image(item)))).getInfo().get("features",[])
    rows=[f["properties"] for f in opportunities]
    usable=[r for r in rows if r.get("local_valid_fraction") is not None and r["local_valid_fraction"] >= .5]
    return {"event_id":event["event_id"],"status":"clear_opportunity_requires_visual_spectral_review" if usable else "no_usable_optical_support_in_query",
            "satellite_confirmed":False,"roi_radius_m":radius_m,"window":{"start":start,"end_exclusive":end},
            "coordinate_provenance":event.get("coordinate_review"),"date_uncertainty":event.get("time_uncertainty"),
            "opportunities":rows,"limit":50,"caution":"A clear acquisition opportunity is not incident detection. A point ROI does not assess the full affected footprint."}


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("register")
    parser.add_argument("--event-id",action="append",required=True)
    parser.add_argument("--output",required=True)
    parser.add_argument("--radius-m",type=int,default=100)
    args=parser.parse_args()
    if not 20 <= args.radius_m <= 2000 or len(args.event_id)>5:
        parser.error("Use 20-2000 m radius and at most five explicitly selected events")
    import auth
    if not auth.authenticate_gee():
        raise SystemExit("Earth Engine unavailable; evidence preserved")
    register=json.loads(Path(args.register).read_text(encoding="utf-8"))
    selected=[r for r in register["records"] if r["event_id"] in args.event_id]
    if len(selected)!=len(set(args.event_id)):
        parser.error("Unknown event ID")
    results={"generated_at":utcnow(),"matches":[match_event(event,args.radius_m) for event in selected]}
    Path(args.output).write_text(json.dumps(results,indent=2),encoding="utf-8")
    print(json.dumps({"assessed":len(selected),"statuses":[r["status"] for r in results["matches"]]}))


if __name__=="__main__":
    main()
