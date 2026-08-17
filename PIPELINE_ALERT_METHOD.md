# Pipeline Thermal Alert Method

## Operational conclusion

VIIRS can screen for **possible burning pipeline incidents or heat-producing activity near a mapped corridor**. It cannot confirm a pipeline leak, attribute a hotspot to bunkering, or detect most non-ignited liquid releases. Every alert requires corroboration and field/operator verification.

## Why the supplied FRP matrix is not used as a leak classifier

NASA defines Fire Radiative Power (FRP) as pixel-integrated radiative power in megawatts. It is affected by sensor resolution, saturation, view angle, observation time, and the mixture of burning area inside a pixel. NASA FIRMS does not attribute near-real-time thermal anomalies to pipeline ruptures, illegal refining, agriculture, flares, or other causes. Therefore, fixed claims such as “FRP above 750 MW equals a major pipeline explosion” are not evidence-based classifications.

## Implemented screening rule

The application refreshes the live VIIRS feed every five minutes and evaluates detections from the latest 24 hours.

1. Find the nearest segment in the public-reference Nigeria pipeline network.
2. Retain detections within 1 km of a mapped corridor.
3. Exclude detections within 1 km of a known GFMR/NOAA flare site.
4. Score corridor proximity, VIIRS confidence, recency, FRP as intensity context, and repeat detections within 1 km.
5. Show candidates scoring at least 5 as “Possible pipeline thermal incident — field verification required.”
6. Use critical presentation only at score 8 or above; this is urgency, not leak confirmation.
7. When no candidate qualifies, show a completed-screen informational status.

The 1 km corridor is intentionally wider than a legal right-of-way because VIIRS pixels are 375 m and the project pipeline geometry is public-reference rather than surveyed alignment.

## Required interpretation

- FRP changes urgency, not cause attribution.
- A detection can be an agricultural fire, industrial heat source, flare, wildfire, or geolocation artifact.
- Cloud and satellite overpass timing can cause missed detections.
- VIIRS does not provide continuous coverage and generally cannot detect a cold/non-burning oil leak.
- Known-flare exclusion reduces false alarms but can also mask a genuine incident near an industrial flare; operators should audit the exclusion list.
- SAR dark features can support spill investigation over water, but low wind, natural films, rain cells, currents, and other look-alikes require expert validation.

## Primary references

- NASA FIRMS VIIRS fire description: https://firms.modaps.eosdis.nasa.gov/content/descriptions/FIRMS_VIIRS_Firehotspots.html
- NASA VIIRS Active Fire User Guide: https://www.earthdata.nasa.gov/s3fs-public/imported/VIIRS_activefire_User_Guide.pdf
- NASA FIRMS caveats: https://forum.earthdata.nasa.gov/viewtopic.php?t=5188
- ESA oil-spill SAR training material: https://eo4society.esa.int/wp-content/uploads/2022/01/OCEA03_OilSpill_Kuwait.pdf

## Production upgrades

- Replace public-reference routes with surveyed/licensed right-of-way geometry.
- Add persistent server-side polling and durable alert storage; browser-only refresh is not a 24/7 service.
- Add operator SCADA/CPM pressure-flow alarms as the primary leak signal.
- Add Sentinel-1 or commercial SAR candidate screening for non-burning spills, with look-alike rejection.
- Add Sentinel-2 vegetation/water change evidence and incident case management.
- Deliver notifications through an authenticated webhook/SMS/email service with acknowledgement and escalation rules.
