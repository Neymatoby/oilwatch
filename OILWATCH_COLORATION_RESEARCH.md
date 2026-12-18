# OilWatch coloration detection research and change assessment

## Sensor-specific equation correction — 9 September 2026

This addendum supersedes any earlier conversational universal band-number equations or illustrative orange-score weights. It changes the proposed design only, not application behavior.

Use physical band names after sensor/product-specific decoding:

| Sensor | Blue | Green | Red | NIR | SWIR1 | SWIR2 | Standard vegetation false-colour RGB |
|---|---|---|---|---|---|---|---|
| Landsat 7 ETM+ | B1 | B2 | B3 | B4 | B5 | B7 | 4,3,2 |
| Landsat 8/9 OLI | B2 | B3 | B4 | B5 | B6 | B7 | 5,4,3 |
| Sentinel-2 MSI | B2 | B3 | B4 | B8 | B11 | B12 | 8,4,3 |

Earth Engine Landsat Collection 2 Level 2 optical fields use SR_B prefixes; surface reflectance = DN * 0.0000275 - 0.2. Earth Engine COPERNICUS/S2_SR_HARMONIZED reflectance = DN * 0.0001. Other providers/products require their own metadata, offsets and quality masks. Apply offsets before ratios. Sentinel-1 is radar: VV/VH or HH/HV backscatter, not optical colour bands.

Proposed optical features on valid calibrated reflectance (B=blue, G=green, R=red, N=near infrared, S=SWIR1):
- Red-blue contrast: (R-B)/(R+B).
- Green-blue contrast: (G-B)/(G+B).
- Red-green contrast: (R-G)/(R+G).
- Water context: NDWI=(G-N)/(G+N); MNDWI=(G-S)/(G+S).
- Vegetation context: NDVI=(N-R)/(N+R).

Reject unstable near-zero denominators using a sensor noise floor. These are candidate features, not a validated chemical identifier or universal orange-spill index. Withdraw the previously suggested weighted OB expression and arbitrary fusion weights. Learn/calibrate thresholds or a classifier per sensor and surface context using reviewed positive and negative satellite samples. A strict red-green threshold can miss yellow targets. A water-only gate can miss wet mud. Do not count correlated ratios as independent corroboration.

For each feature f, historical change z=(f-current historical median)/max(1.4826*MAD, noise_floor), with the numerator implemented as current f minus the median of previous valid comparable observations. Use sensor-specific, seasonally appropriate baselines; do not use future dates. Retain an absolute appearance pathway for persistent anomalies already present in the baseline. Quality masking, AOI scope and reviewed roof/ordinary-clay negatives reduce false alarms without treating all persistent colour as benign.

Independent alert rule: valid optical observation AND in focus area AND calibrated coloration evidence above its review threshold. VIIRS, SAR and visible fire are not required. SAR change is a separate supporting channel using comparable orbit/pass/polarization observations; it does not measure orange colour. Preserve candidate footprints and separate metric 10/15/50/100 m investigation buffers. Daily checks report observation age and missing/cloud-obscured coverage. Resampling or image enhancement cannot guarantee subpixel detection.

Sources:
- https://www.usgs.gov/faqs/what-are-band-designations-landsat-satellites
- https://developers.google.com/earth-engine/datasets/catalog/LANDSAT_LC08_C02_T1_L2
- https://developers.google.com/earth-engine/datasets/catalog/COPERNICUS_S2_SR_HARMONIZED
- https://developers.google.com/earth-engine/datasets/catalog/COPERNICUS_S1_GRD

Date: 8 September 2026. Scope: review of supplied engineering brief v2.4, three reference images, current source, and primary technical sources. This is an implementation assessment, not a validated detector release. No application behavior was changed for this assessment.

## Decision

Make yellow, orange, amber and brown surface-color change an independent observation channel. A coloration candidate must be able to appear without a VIIRS fire and without SAR darkening. Preserve fire and SAR as separate supporting evidence. Detect appearance change first; establish contamination through reviewed evidence rather than color alone.

The supplied images show bright yellow/orange regions on wet-looking ground/water and, in the third image, a pale plume-like feature beside parallel linear structures. The screenshot does not independently establish chemical identity, gas composition, pressure, rupture cause, radiometric temperature, UTC time or AGL altitude. Treat its displayed coordinates as unverified camera/target metadata until original flight records resolve their meaning. Do not automatically create an incident or mission at those coordinates.

## What exists in the project

- datasets/sentinel_leak.py:197-219 computes NDWI > 0, NDRGI > 0.12 and (green + red) / blue > 1.5. This is a rule-based screening implementation, not learned classification.
- The .And(water_mask) condition excludes every pixel failing the water test, including potentially relevant stained mud or exposed soil.
- Line 184 chooses the least-cloudy scene over the lookback period, not the newest usable observation at the point.
- Lines 243-246 convert connected regions to centroids and permit bestEffort scale changes; results are buffered search areas rather than detected footprint boundaries.
- config.py stores fixed screening thresholds and one default 10 m search radius.
- downloader.py:184 and :284 include this detector in acquisition. scheduler.py invokes download_latest, so screening can run through that route. Its explicit analysis/report stage remains thermal-focused; do not describe discoloration as completely unscheduled.
- dashboard/js/app.js:1472 onward builds pipeline alerts from VIIRS features. I found no direct water_discoloration integration in that alert path or a dedicated discoloration endpoint in dashboard/server.py.
- analysis/leak_analysis.py:111 makes any flare count critical. That is not a calibrated incident severity model.
- dashboard/server.py:359 onward combines SAR VV imagery without matching relative orbit/pass in the inspected block. Its comments correctly call darkening candidate evidence.
- The inspected models folder contains SEN2SRLite enhancement weights; tools/sen2sr_infer.py produces display imagery. No discoloration training pipeline, labelled training inventory, evaluation report or dedicated classifier checkpoint was found in the inspected project. Previous threshold configuration may be what was called training; external training assets remain possible.

## Add or change first

1. Add independent water, wet-bank/exposed-soil, and vegetation context branches. Do not simply remove the water mask globally: that would admit roads, roofs and ordinary bare soil. Use configurable observation areas, mapped context, original bands, and local baseline change. Allow amber/yellow as well as red-brown candidates. Equal red and green gives NDRGI approximately zero, so a yellow patch can fail the existing positive red-green cutoff.
2. Retain NDRGI and the blue-denominator ratio as candidate features; calibrate them by surface type and site. For equal positive blue, green and red, the current ratio is 2, already above 1.5. Thus that threshold alone is not oil-specific. Reject near-zero/invalid denominators and record band scaling and feature definitions.
3. Process new usable scenes individually. Measure valid coverage inside each observation area, reject saturated/defective pixels and clouds/shadows, and handle all-masked regions and null statistics. Separate insufficient coverage from a valid negative result.
4. Compare with several pre-event observations matched as far as possible for season, tide/water level and viewing conditions. Report spectral change, usable area and observation dates. Never count repeated processing of one scene as persistence.
5. Keep actual candidate polygons, search buffers and original source imagery as different products. Record effective processing scale; chunk large jobs instead of silently changing measurement scale. Area estimates must use an appropriate metric/equal-area calculation and remain resolution-limited.
6. Add persistent observation/detection records and a read-only dashboard endpoint, map layer and independent alert category. Include scene ID, acquired/processed time, footprint, surface class, method/version, evidence scores, valid fraction and review status. A missing fire/SAR channel must be unknown or absent evidence, not a veto.
7. Add 10/15/50/100 m ground-distance buffers with independent outline visibility, monitoring activation and AI-comparison selection. Report usable pixel support. Ideal area equivalents at 10 m pixels are approximately 3, 7, 79 and 314 pixels respectively; these are not guaranteed fully observed or independent samples.
8. Keep the enhancement slider display-only and buffer-masked. Add a separately labelled temporal before/after mode for original acquisitions. AI-versus-original and before-versus-after answer different questions.
9. Use drone originals/orthomosaics for fine-scale review. Screenshots are references, not georeferenced training truth. Request image footprints, timestamps/time zones, camera calibration, flight altitude reference and field labels. Optical RGB and thermal products require separate calibration and handling.
10. Build a labelled pilot dataset with clean water, muddy/sediment-rich water, ordinary wet soil, orange staining, vegetation, shadows/glint, and independently confirmed contamination where available. Split by incident/site/date, not adjacent video frames. Report precision, recall, footprint IoU, false alerts per site-day and abstention coverage before promoting a classifier. Evaluate against current rules, including yellow low-NDRGI cases.

## Remove or correct in the supplied brief

- Replace “verified rupture/ground truth” with “user-supplied incident reference pending metadata and field verification.” A rendered screenshot is not proof of photogrammetry or radiometric capture.
- Replace “Oil Spill Confirmation Index” with the exact ratio formula and “candidate feature.” Published optical oil studies are case-specific, not validation of these fixed Niger Delta thresholds [1,2].
- Remove fire-first or mandatory optical-plus-thermal confirmation. VIIRS is active-fire/hotspot evidence, not a general non-burning gas-release detector [3].
- Replace guaranteed satellite revisit/clear observations with actual scene availability and latency. HLS provides 30 m complementary observations, shares Sentinel-2 inputs, and cannot double independent observations merely by adding S30. Cloud-free availability varies [4].
- Replace “100% all-weather oil detection” with cloud-tolerant SAR screening. Low wind and natural films create look-alikes; match orbit geometry and consider sea state [5].
- Remove universal 1–5 cm thermal guarantees. H30T has 12 micrometre detector pitch and 24 mm focal length: nominal nadir sample spacing is height times 0.0005, approximately 1.5–3 cm at 30–60 m, but about 16.2 cm at 323.88 m IF that were AGL. This calculation is sampling, not guaranteed resolved detail or temperature accuracy [6]. RGB requires its own calculation.
- Do not call 10/15/50/100 m rings rupture, containment or exclusion boundaries. They are selectable analysis/search distances, not established hazard zones.
- Defer autonomous drone launch. Keep future plans as operator-reviewed drafts. A 30 m elevation surface and incomplete OSM obstacles do not establish safe low-level clearance. Remove universal 15-degree climb, 25–50 m turn-radius and +30 m clearance defaults; use validated aircraft, payload, obstacle and mission constraints.
- Replace universal mission exports with versioned, tested adapters. DJI uses KMZ packaging and WPML structures; QGroundControl uses a specific JSON plan schema. GIS KML/GeoJSON is not inherently an executable flight mission [7,8].

## Delivery sequence and verification

Phase 1: data provenance, independent alert schema, local clear-pixel selection and footprint preservation.
Phase 2: water/soil context and temporal coloration features; original-image review and observation buffers.
Phase 3: labelled pilot, held-out evaluation and optional trained model; buffer-focused comparison.
Phase 4: optional drone ingestion and separately validated mission planning. Retain the earlier globe/3D brief as a separate visualization workstream.

Regression cases: coloration without fire/SAR must produce a candidate when optical criteria are met; fire alone must not fabricate discoloration; ordinary yellow sediment must be evaluated as a negative/look-alike; clouds and invalid denominators must abstain; old clean scenes must not masquerade as new; identical scenes must deduplicate; search-buffer area must never become spill area. Check tide/illumination shifts and small-buffer insufficient support. No accuracy percentage is claimed until evaluated against reviewed data.

## Primary research sources

[1] Optical oil-spill case study, Sentinel-2 image transformations, Wakashio: https://pmc.ncbi.nlm.nih.gov/articles/PMC8374399/ (search abstract inspected; full-text retrieval encountered a browser challenge).
[2] Sentinel-2 surface reflectance band resolutions, scaling and quality classes: https://developers.google.com/earth-engine/datasets/catalog/COPERNICUS_S2_SR_HARMONIZED
[3] NASA FIRMS active-fire products: https://firms.modaps.eosdis.nasa.gov/active_fire
[4] NASA HLS data products and latency: https://hls.gsfc.nasa.gov/data-products/
[5] Primary SAR oil-slick/look-alike dataset and interpretation: https://essd.copernicus.org/articles/17/6807/2025/
[6] DJI H30T sensor specifications: https://www.dji.com/support/product/zenmuse-h30-series
[7] DJI WPML structures and compatibility: https://developer.dji.com/doc/cloud-api-tutorial/en/api-reference/dji-wpml/waylines-wpml.html
[8] QGroundControl plan schema: https://docs.qgroundcontrol.com/master/en/qgc-dev-guide/file_formats/plan.html
[9] Copernicus elevation catalog, including surface-model limitations and current catalog status: https://developers.google.com/earth-engine/datasets/catalog/COPERNICUS_DEM_GLO30
[10] NASA optical appearance and illumination explanation: https://science.nasa.gov/earth/earth-observatory/gulf-of-mexico-oil-slick-images-frequently-asked-questions/

Sources checked 8 September 2026. Technical recommendations above are engineering proposals derived from source inspection and these references, not experimental validation on the supplied incident.
