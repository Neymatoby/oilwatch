# OilWatch evidence and monitoring update

Implemented 22 October 2026. The interface layout, popup/card structure, fire-marker styling, CSS, and globe source/assets are preserved. Scientific wording and displayed values follow the evidence. The reference-corridor layer alone gains a dark casing and metallic pipe body; route geometry is unchanged. These reference routes are not surveyed rights-of-way.

## What changed

- VIIRS screening runs on the server and keeps original coordinates, acquisition time, satellite, confidence encoding, FRP and source observation identity. Exact duplicate records are removed. Separate passes remain separate observations.
- Facility association does not establish legitimate activity. FRP does not identify production, pressure, bunkering, leakage or cause. Known flares are historical context rather than exclusion zones.
- Fire trends use local daily peak FRP within 750 m, not summed MW from unrelated observations within 10 km. Missing days are gaps, not observed zero. Repeated observations are not counted as independent incident outcomes.
- Near-simultaneous, same-sensor separated pixels can form review groups; they do not establish distinct physical fires. The grouping and search radii are provisional heuristics. No confidence score is a calibrated cause probability.
- Unignited plumes and ruptures are not diagnosed from ordinary surface warming. Missing fire detections never confirm an unignited blowout or safe conditions.
- Historical Alesa/Eleme material and six former hard-coded suspect clusters no longer generate synthetic current alerts. Original case files remain intact. Their satellite claims require acquisition provenance and independent review.
- Temperature, binary mask and index raster validation are separated. Generic tropical climatology cannot trigger incident status. Historical baselines require sufficient prior independent days from the same site/dataset and seasonal window.
- Optical screening rejects cloud, shadow, defective/no-data and unresolved classes. Scene selection uses local quality. Search polygons retain the detected footprint plus a provisional buffer instead of a falsely precise 10 m centroid circle.
- The thermal-buffer analysis uses the requested period, not an undisclosed 90/120-day context. Sensor scene IDs and coverage limits accompany results. NOAA-21 currently discloses its shorter, maximum-five-day FIRMS query window for longer requests.
- Report, acquisition, ingestion and serving times are separate. Missing reports produce unavailable states; stale snapshots do not become fresh measurements.

## Field evidence

The supplied workbook imported 36 populated incident records; 14 have ambiguous or invalid coordinate representations. Raw cell strings, workbook hash and row references are retained privately in `data/private/field_evidence.json`. No coordinate is silently converted from ambiguous notation.

The register distinguishes reported fires, liquid releases, gas releases, and security/other events. Theft, arrests, unrest, illegal connections without observed heat, and gas releases without combustion are not thermal-positive labels.

Pilot images are recognized as user-supplied spill/leak references. The drone display showing 24 August 2026 includes aircraft coordinates and separate target coordinates; neither is substituted for the other. Overlay reading, timezone, release footprint, and incident linkage still need corroboration. Older personnel and damaged-vehicle images are operational context, with the user's Port Harcourt surveillance explanation preserved. They are not treated as satellite positives. Screenshots 125, 126 and 132 are the current appearance references.

Zero validated satellite matches at import means the importer has not established a match, not that the field incidents are fictitious or that the project has no field data.

## Running

From the project root:

```powershell
.\.venv\Scripts\python.exe dashboard/server.py --port 8085
```

This starts the persistent VIIRS worker alongside the existing dashboard. It polls every five minutes by default, independently of open browser tabs. A process must remain running; no new Windows scheduled task or service is installed automatically. Existing `launch.ps1` starts the dashboard normally. `--offline` skips Earth Engine and automatic VIIRS polling, while allowing inspection of a clearly dated cached snapshot.

Alternatively, run the worker without a dashboard:

```powershell
.\.venv\Scripts\python.exe -m monitoring.service
```

Use a single worker per deployment. Database state survives restarts. Poll interval is controlled by `OILWATCH_POLL_SECONDS` (minimum 60); this is a feed check, not a satellite observation cadence.

## Incident handling without redesigning the dashboard

The existing map alerts remain the screening view. Durable incident operations are exposed through a local CLI and protected APIs:

```powershell
.\.venv\Scripts\python.exe -m monitoring.cli health
.\.venv\Scripts\python.exe -m monitoring.cli incidents
.\.venv\Scripts\python.exe -m monitoring.cli action OW-ID acknowledge --owner operator-name --actor operator-name
.\.venv\Scripts\python.exe -m monitoring.cli action OW-ID investigate --actor operator-name --hazard "Operator-provided hazard"
.\.venv\Scripts\python.exe -m monitoring.cli action OW-ID close --actor operator-name --findings "Verified findings" --disposition routine
```

Replace `OW-ID` with an actual returned incident ID. Valid dispositions are actionable, routine, false_positive, unobservable and unresolved. The CLI relies on operating-system access to the private directory. The shared API token identifies an operator role; it is not individual-user identity verification.

Investigation packages contain original observations, source/rule versions, associated infrastructure, provisional search polygons, alternatives, operator-provided hazards, ownership and findings. They do not authorize a flight or certify safe conditions.

Unacknowledged incidents escalate after six hours (`OILWATCH_ESCALATE_HOURS`). Exact observations are idempotent. Provisional spatial/24-hour incident grouping reduces repeated dispatch requests; grouping can combine nearby unrelated activity and must be reviewed. Linked observations remain retrievable in the private database.

## Notifications

`OILWATCH_NOTIFICATION_URL` configures an HTTP receiver. Without it, the outbox remains pending. `OILWATCH_NOTIFICATION_TOKEN` optionally supplies receiver authentication. Local loopback delivery supports verification; remote delivery requires HTTPS and explicit `OILWATCH_ENABLE_EXTERNAL_NOTIFICATIONS=1`. External notifications were not enabled or sent during implementation.

Requests include an idempotency key. Delivery retries use backoff with five attempts. `accepted` means a receiver returned 2xx, not that a human read the message. Actual human response is recorded by incident acknowledgment. A receiver should deduplicate by delivery ID.

## Access, separation and backups

The server binds to 127.0.0.1. Keep confidential evidence outside `dashboard/`. `data/private/` is ignored by Git. Configure `OILWATCH_OPERATOR_TOKEN` and optionally `OILWATCH_VIEWER_TOKEN` for authenticated deployment. Operators can mutate incidents; viewers cannot. Incident listing/package access requires an operator token. Browser deployment needs an authenticating TLS gateway; an HttpOnly `oilwatch_session` cookie may be checked against `OILWATCH_SESSION_TOKEN`. The application does not issue login sessions or implement MFA. The gateway must strip untrusted identity headers and enforce rate limits, MFA/SSO and session expiry.

Run separate instances, credentials and private directories for separate clients. This implementation is single tenant. It does not claim shared-database multi-tenant isolation.

```powershell
.\.venv\Scripts\python.exe -m monitoring.cli backup C:\approved-private-backup\oilwatch.sqlite3
```

Choose an approved private destination whose parent exists. Use operating-system encryption/access controls for originals and backups. To restore: stop the dashboard and worker, preserve the current private database and its WAL/SHM files together, restore a tested SQLite backup to `data/private/oilwatch.sqlite3`, and restart. A temporary-database backup/restore is covered by regression tests. Define retention with the client before deleting evidence; no evidence purge was introduced.

## Evaluation

Historical matching is explicit and bounded to five selected events per command:

```powershell
.\.venv\Scripts\python.exe -m monitoring.matching data/private/field_evidence.json --event-id FIELD-ID --output data/private/matches.json
```

It checks local optical-quality opportunities within three days and a configurable point buffer. It does not confirm spill chemistry, inspect the full affected footprint, or mark cloudy/nonexistent opportunities as negative detections. Original scenes need visual/spectral assessment and time/footprint matching before a positive validation label.

Adjudicated evaluation JSON consists of one independent event/investigation per row:

```json
[{"event_id":"example", "group_id":"incident-family", "partition":"evaluation", "truth":"actionable", "predicted":true, "observable":true, "independent_review":true}]
```

The example is a schema illustration, not a result. Use `development` for calibration records and `evaluation` for held-out records. The evaluator rejects duplicate IDs and group leakage across partitions. Unobservable/unverified cases are excluded with reasons. It reports event counts, confusion counts, precision, observable-event recall and Wilson intervals. Empty denominators stay unavailable.

```powershell
.\.venv\Scripts\python.exe -m monitoring.evidence evaluate data/private/adjudicated.json --output data/private/evaluation.json
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
```

## Pilot and commercial gate

Run a prospective 90-day pilot in a defined operating area, extending it if too few independent events occur. Agree what qualifies as actionable before collection. Include reviewed routine periods and independently recorded incidents, not only known positives. Report misses and false dispatches, all unobservable opportunities, latency from acquisition through verification, operator review hours and costs per verified investigation. Assess performance separately near facilities and remotely. A 75% actionable-alert target is provisional, not achieved by these software changes.

Before production: operator-verifiable asset alignments/boundaries, documented seasonal/operational baselines, approved notification recipients and runbooks, TLS/identity gateway, monitored hosting, incident retention, restoration practice and commercial data entitlements are required. Commercial Earth Engine, premium imagery, operator staffing and drone flights must be costed separately. Specialized flare characterization/methane sensing should undergo a separate capability/licensing review. AI enhancement remains display-only.

No measured detection accuracy or 7/10 certification is asserted. Client validation is still required.

## Primary technical references

- NASA VIIRS definitions, resolution, confidence, FRP and timing: https://firms.modaps.eosdis.nasa.gov/content/descriptions/FIRMS_VIIRS_Firehotspots.html
- Earth Engine VIIRS bands and acquisition units: https://developers.google.com/earth-engine/datasets/catalog/NASA_LANCE_SNPP_VIIRS_C2
- FIRMS query dates and limits: https://firms.modaps.eosdis.nasa.gov/api/area/
- SAR look-alikes and observation limitations: https://www.emsa.europa.eu/earth-observation-products/how-does-sar-detection-work.html
- Commercial compute/data costs: https://cloud.google.com/earth-engine/pricing


## Timeline and imagery reliability — 22 October 2026

The browser retains the entire rolling seven-day observation set. Timeline controls select acquisition-age windows; overview markers aggregate nearby observations only for drawing. Zoom resolves individual points. Markers are reused, added in animation-frame batches and culled to the viewport; popup charts are generated lazily through a spatial index. Conditional requests and gzip reduce repeated transfers. Failed client requests retain historical observations but disable current-alert status until recovery.

Suspect groups derive from same-sensor, same-pass spatially separated pixel observations. Historical groups can be reviewed in the selected seven-day period without becoming current alerts. Groups are screening candidates, not independent proof of multiple fires, leaks or bunkering.

AI Compare now swipes Google Satellite against the latest available clear Sentinel-2 pixels at native 10 m resolution in a shared map camera. It does not run super-resolution or force a zoom level. The newest scene date is regional; a 120-day cloud-masked mosaic can contain older pixels. Missing clear coverage reveals the Google reference. This is not continuous real-time imagery.

Earth Engine serves both PNG and JPEG tile payloads. The local proxy validates both and converts valid JPEG tiles to PNG for its consistent response format. Tile caches are date/policy versioned; failures are retryable HTTP 503 with no-store, never persistent blank success responses. Upstream concurrency is bounded and cached tile reads avoid network requests. Google is mounted beneath satellite imagery on initial installation as well as basemap changes.


## Strict oil and gas operational scope — corrected 22 October 2026

This section supersedes previous statements about retaining every regional/national fire. Only detections within 3 km of mapped oil/gas facilities, 1 km of mapped pipeline corridors, or 1 km of mapped historical flare reference points enter the operational feed, timeline, charts, clusters and alert candidates. Unrelated national fires, remote Niger Delta night fires, and high-FRP fires outside these buffers are excluded. Power-station-only proximity does not qualify. These are proximity buffers, not proof of a petroleum combustion source; vegetation burning within a buffer still requires verification.

Existing out-of-scope observations are excluded from operational history/default incident lists, their pending notifications are cancelled, and overdue escalation excludes them. Original private evidence and audit records remain recoverable. Future imports are filtered before operational ingestion. Acquisition times are preserved when existing cached observations are rescreened.


## Restart verification and archive quality

The 22 October restart verified the core data routes and sampled native satellite, NDVI, vegetation anomaly, surface temperature and SAR tiles. Cached tiles now bypass unrelated striped download locks; environmental overlays retry transient tile failures. Cold Earth Engine requests can still take tens of seconds.

The dataset catalogue includes CSV quality metadata. Empty/headerless files and rows without usable latitude/longitude are not counted as usable observations. Nineteen historical VIIRS CSV downloads were found unusable and were retained with explicit quality flags. These archives do not supply the current scoped operational VIIRS feed. Planet imagery remains unavailable until entitled credentials are configured.


## Progressive raster delivery

Satellite, NDVI, vegetation anomaly, thermal and SAR overlays share a three-request native tile queue. Queued tiles are cancelled when discarded; one separately bounded request can obtain a shared coarse overview for a first visit. Cached same-layer/date/policy ancestors are cropped for display previews only. Preview payloads use a separate endpoint, never populate the native tile cache, and never complete the native request or enter analysis. The zoom readout identifies coarse previews until detailed images replace them.

Detailed processing regions filter image collections by location before reductions without changing date windows, cloud masks or statistics. Regional map IDs are generated only for the requested layer and reused within the region. The current map manifest persists privately for at most one hour and only within its date/policy version. The HTTP server starts before Earth Engine authentication so cached data and local datasets remain immediately accessible. Cached metadata requests no longer wait for a health probe.

Landsat thermal display is capped near its approximately 100 m native thermal resolution rather than requesting redundant fine-scale tiles at every optical zoom. This changes delivery scale, not temperature measurements. Unvisited uncached areas can still take seconds to compute; previews do not establish native 10 m detail.
