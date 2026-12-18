# Pipeline thermal screening method

Updated 22 October 2026. See docs/ACCURACY_AND_OPERATIONS.md for deployment and validation.

## Interpretation

Satellite thermal observations identify candidate heat-producing activity. They do not establish a leak, equipment condition, pressure, legality, or bunkering. Non-burning releases and activity between observations may be missed.

## Implemented rules

The server polls the public VIIRS feed every five minutes, pages the provider response, validates coordinates and timezone-aware acquisition times, and retains all valid seven-day observations. Exact source duplicates are removed. Separate passes keep their original coordinates and FRP.

Candidate investigation priority uses nominal/high-confidence detections in the latest 24 hours with infrastructure proximity, provisional matched historical baseline exceedance, remote-night context within the Niger Delta operating region, or high radiative power as context. All classifications remain screening hypotheses.

Known flare references are associations, not automatic exclusions. No facility radius certifies legitimate activity. FRP is never converted to a production-flare, explosion or leak cause class.

Same-sensor observations within ten minutes may be grouped only when provisional footprints are separated. Groups are not a count of proven physical fires. Historical repeats are not concurrent sources.

Baselines require independent historical dates and sensor/day-night/season matching. Missing history is insufficient data. Pixel-centre observations and provisional search polygons remain separate from facilities and reference corridors. Corridor matching is limited to 25 km and never implies surveyed alignment.

## Operations

Feed failures retain explicitly stale snapshots. Missing data never become simulated measurements. Server-side incidents, observation links, acknowledgment, ownership, escalation, closure findings and notification delivery attempts persist privately in SQLite. No flight is automatically authorized.

The existing browser scan queue is a display convenience. The private server incident store is the operational record. Historical field reports and case studies remain distinct from current alerts.

## Evidence

The supplied field workbook and pilot images are recognized and preserved. Ambiguous coordinates, missing timezones, unclear footprints and cloud-covered opportunities are recorded as unresolved/unobservable. Field-confirmed incidents do not automatically establish satellite detection accuracy.

## References

- https://firms.modaps.eosdis.nasa.gov/content/descriptions/FIRMS_VIIRS_Firehotspots.html
- https://developers.google.com/earth-engine/datasets/catalog/NASA_LANCE_SNPP_VIIRS_C2
- https://firms.modaps.eosdis.nasa.gov/api/area/
- https://www.emsa.europa.eu/earth-observation-products/how-does-sar-detection-work.html
