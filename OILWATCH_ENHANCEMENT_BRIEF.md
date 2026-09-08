# OilWatch Application Enhancement Instructions

> Saved on 8 September 2026 from the user-supplied transcription of the consolidated voice-note requirements. This document specifies planned additions to the existing OilWatch application; it is not a claim that these features are implemented. It does not cover the separate Store Inventory and Security Clearance project.

## Purpose and implementation status

Use this brief as the development handoff for Codex, developers, and student analysts. Preserve the working application and implement the additions in the stages below. Read README.md for current setup and operation. Verify existing functionality before changing it, and report completed requirements and remaining limitations against the acceptance criteria.

The referenced three WhatsApp images were supplied separately as visual references. They are not bundled with this document or automatically authorized training labels. Obtain the original reference assets from the project owner when needed; do not depend on the owner's local absolute image paths.


Project folder
C:\oil-rig-monitor

## Objective

Extend the existing oil and gas monitoring application with:
- An animated 3D globe as the opening view.
- Two or three orbiting satellite models.
- Smooth navigation into detailed terrain.
- Realistic terrain-following pipelines.
- Separate elevated clouds in 3D.
- Cloud-minimized imagery in 2D.
- Water-discoloration and thermal-anomaly monitoring.
- Observation buffers and a focused AI comparison slider.
- Accessible Google Maps and Pegman Street View.

Preserve the working application. These are additions, not a rebuild.

## 1. INSPECT AND PRESERVE THE EXISTING PROJECT

Relevant files include:
- dashboard/index.html
- dashboard/js/app.js
- dashboard/css/style.css
- dashboard/server.py
- datasets/sentinel_leak.py
- analysis/leak_analysis.py
- gee_pipeline_connector.py
- config.py
- run.py

Previous source inspection found:
- Leaflet 2D mapping.
- MapLibre 3D terrain and a top-panel mode toggle.
- Google Satellite and Google Satellite + Pegman options.
- Google Maps API loading and Street View controls.
- Water-discoloration, flare-anomaly, and vegetation-stress screening.
- Sentinel-1 water-darkening screening.
- An existing AI imagery comparison feature.

Verify the current implementation before adding anything. Reuse working components and avoid duplicate controls.

Preserve monitoring, alerts, data imports, drawing tools, analysis, attributes, symbology, exports, and saved user settings.

Create a recoverable baseline before implementation.

2. MAKE THE 3D GLOBE THE OPENING VIEW

When the application launches, display:
- A slowly rotating Earth.
- Two or three small satellite models with recognizable bodies and solar panels.
- Different orbital inclinations.
- A space background moving in coordination with the globe.
- Stationary navigation and operational panels.
- Visible 2D/3D and pause/resume controls.

Keep satellites outside Earth. Treat their orbits as illustrative unless actual orbital data is used.

Use coordinated animation timing, but control globe rotation, satellite movement, and background motion separately.

Pause automatic rotation when users interact with the map. Respect reduced-motion preferences.

## 3. TRANSITION FROM GLOBE TO LOCAL TERRAIN

Allow smooth zooming from the world view into the operational area.

Progressively load imagery and elevation. Reveal hills, valleys, slopes, and terrain relief without an abrupt scene reset.

Fade decorative satellites and space effects near the ground. Keep assets geographically aligned.

Provide a Home action returning to the globe overview.

Use actual terrain elevation. Make any vertical exaggeration adjustable, labelled, and consistent across terrain-dependent objects.

Use progressive detail and caching to keep navigation responsive.

4. PRESERVE FULL 2D FUNCTIONALITY

Keep the existing top-panel 2D/3D toggle.

Switching modes must preserve:
- Geographic focus.
- Selected assets and detections.
- Enabled layers.
- Observation points and buffers.
- Filters and time selections.
- Attributes and legend meanings.

Existing drawing, thermal analysis, imports, and exports must continue working.

If a tool requires 2D, provide an explicit transition without losing the user’s work.

## 5. HANDLE CLOUDS SEPARATELY FROM GROUND IMAGERY

Maintain separate:
- Original scientific imagery.
- Cloud and shadow masks.
- Display imagery.
- Elevated 3D cloud objects.

Use available quality bands and cloud/shadow products first. Add AI cloud detection only if evaluation demonstrates a need.

2D behavior
- Mask cloud-obscured and cloud-shadow pixels.
- Where available, fill display gaps with geographically aligned clear observations from other acquisition dates.
- Record replacement imagery sources and dates.
- Label the result as a multi-date cloud-minimized mosaic.
- Where no valid replacement exists, show transparent or clearly marked no-data areas.

Do not invent hidden ground using generative AI. Preserve original imagery.

3D behavior
- Use the cloud-minimized imagery on the terrain.
- Display clouds separately above the terrain.
- Provide visibility and opacity controls.
- Show cloud source and observation time.
- Use measured cloud heights when available; otherwise label height and volume as illustrative approximations.

Do not duplicate clouds on both the ground texture and elevated cloud layer.

Disclose when the ground mosaic and clouds represent different times.

Scientific analysis
- Analyze original valid observations.
- Exclude cloud-obscured and invalid pixels.
- Do not treat historical replacement pixels as current observations.
- Do not use AI-generated or enhanced display detail as measurement evidence.

6. BUILD TERRAIN-FOLLOWING 3D PIPELINES

At close range, pipelines must appear as continuous cylindrical or tubular objects with visible depth.

Follow:
- Horizontal bends in the mapped route.
- Vertical rises and falls in the terrain.

The pipeline should descend into valleys, form U-shaped profiles where appropriate, and rise over slopes rather than forming long straight connections.

Geometry workflow
- Preserve original route geometry.
- Separate disconnected route sections.
- Densify each route along its geographic path.
- Sample terrain elevations.
- Add samples where slope or curvature changes.
- Build the tube along the resulting centerline.
- Check between vertices for terrain intersections and unsupported spans.
- Refine geometry when better terrain detail becomes available.

Use consistent coordinate systems, height units, and vertical datums.

For an illustrative surface pipe, offset its centerline by the pipe radius and a small display clearance.

Do not invent burial depth, supports, bridge crossings, or seabed elevations. Distinguish surface visualization from surveyed installation geometry.

Preserve schematic-route accuracy warnings.

Use simplified symbols at globe scale and detailed tubes at close range.

## 7. MATCH ATTRIBUTES AND SYMBOLOGY ACROSS MODES

Preserve feature identifiers, category colors, status meanings, and selection state.

Selecting a pipeline must show available:
- Name and product.
- Operator.
- Status and evidence date.
- Source.
- Confidence.
- Geometry limitations.

Preserve existing dotted and dashed meanings in the overview and legend.

Keep close-up tubes continuous. Represent uncertain or reference routes with an additional visual treatment rather than unexplained physical gaps.

Optional pipeline movement must be a subtle highlight along a stationary pipe.

Do not imply measured flow direction or rate without supporting data. Label illustrative animation accordingly.

## 8. VERIFY GOOGLE MAPS AND PEGMAN

Google/Pegman functionality was found in the source. Determine why it may not appear in the launched application.

Check:
- Which project copy and files are served.
- Selected and persisted basemap.
- Google API loading and configuration errors.
- Container size and overlapping controls.
- Startup restoration of native Google mode.
- Street View coverage.

Expose Google Maps and Pegman through the requested right-side basemap control while retaining existing access. Synchronize their state.

Use the supported Google Maps integration for native Pegman. Satellite tiles alone do not provide Street View.

Leaving Street View must restore the operational map context. Handle unavailable coverage clearly.

## 9. INTEGRATE WATER-DISCOLORATION AND ANOMALY SCREENING

Inspect and reuse existing:
- NDWI water masking.
- NDRGI and OSI discoloration thresholds.
- SWIR flare-anomaly screening.
- Vegetation-stress screening.
- Separate SAR water-darkening screening.

Verify the complete path from imagery acquisition through processing, stored results, dashboard APIs, and rendered layers.

Existing threshold algorithms do not establish that a trained AI classifier exists.

Reference images
Use the three supplied WhatsApp images as references for yellow, orange, and brown surface coloration and surrounding site context.

Do not treat them as confirmed oil-spill labels or georeferenced satellite data.

Verify capture time and location before associating them with an incident. Distinguish camera coordinates from target coordinates.

Display
Provide independently selectable layers for:
- Water-discoloration candidates.
- Possible flare or thermal anomalies.
- Vegetation-stress candidates.
- SAR water-darkening candidates.

Use matching detections and attributes in both map modes.

Place discoloration footprints on the water surface in 3D, below clouds.

Keep detected footprints separate from investigation buffers. A centroid buffer is a search area, not a measured spill boundary.

## 10. ADD OBSERVATION POINTS AND BUFFERS

Allow users to create, import, name, and select observation points around:
- Oil wells and facilities.
- Pipelines.
- Water-discoloration locations.
- Hotspots and thermal anomalies.

Store:
- Unique identifier.
- Coordinates and location accuracy.
- Notes.
- Linked asset.
- Reference images.
- Observation source and time.

Keep manual observations separate from automated detections.

Provide buffer radii of:
- 10 metres.
- 15 metres.
- 50 metres.
- 100 metres.

Measure ground distance from each observation point.

Allow one or multiple rings to be displayed.

Provide visibility controls for:
- Each radius.
- Each observation point.
- All buffers together.

Hiding buffers must not delete points or results.

Keep “Show buffer” separate from “Enable monitoring.”

Let users select which buffer defines the analysis area. Preserve settings across 2D and 3D.

In 3D, place rings on terrain or water surfaces with transparent fills and readable radius labels.

Deduplicate detections in overlapping buffers while retaining all point associations.

## 11. CONNECT THE EXISTING AI SLIDER TO BUFFERS

Reuse the existing AI imagery comparison slider and preserve its working behavior.

Allow comparison around selected:
- Water-discoloration points.
- Hotspot or thermal-anomaly indicators.
- Oil-well observation points.

Use the same 10 m, 15 m, 50 m, and 100 m buffer options.

Slider behavior
- Show original imagery on one side and existing AI-enhanced imagery on the other.
- Limit enhanced imagery to selected buffer areas.
- Keep imagery outside those areas unchanged.
- Dragging the slider progressively reveals the comparison inside the selected areas.
- Keep both imagery versions aligned during slider movement, panning, and zooming.
- Do not move points, resize buffers, or change detection thresholds when the slider moves.

Keep observation markers, detection outlines, and labels visible above both images.

Support individual points and selected groups.

Treat overlapping buffers as one display mask while retaining individual point identities.

Keep three independent settings:
- Buffer-outline visibility.
- AI comparison selection.
- Monitoring activation.

The AI comparison is a visual inspection aid. It must not imply new measured spatial detail or confirm contamination.

Preserve cloud masks and no-data states.

## 12. PROVIDE A STUDENT AND ANALYST REVIEW WORKFLOW

Allow data students and analysts to inspect coloration candidates and record:
- Unreviewed.
- Under review.
- Dismissed.
- Confirmed with supporting evidence.

Compare original observations, detection overlays, and available reference imagery.

Evaluate alternative explanations such as sediment, muddy water, reflections, shadows, and other surface materials.

If AI classification or segmentation is needed:
- Build a reviewed labelled dataset.
- Include representative negative examples.
- Validate on independent sites and dates.
- Record model and dataset versions.
- Retain human review.

Do not claim model training, accuracy, or probability confidence without evidence.

Distinguish threshold scores from calibrated probabilities.

Pipeline or oil-well proximity is context, not proof of causation.

## 13. PROCESS NEW OBSERVATIONS AUTOMATICALLY

Check for newly available imagery at a configurable interval.

Process each scene once per analysis version and avoid duplicate alerts.

Distinguish:
- Newest usable observation.
- Cleanest historical reference.
- Multi-date display mosaic.

The existing least-cloudy-scene selection must not silently represent an older image as current.

Show:
- Sensor and scene identifier.
- Acquisition time.
- Processing time.
- Last successful source check.
- Cloud coverage.
- Usable coverage within the analysis area.
- Detection method or model version.
- Review status.

Use “latest available” or “near-real-time” according to actual source latency. Do not present satellite imagery as continuous live video.

Track new, persistent, expanding, or disappearing candidates only where comparable valid observations support the conclusion.

Cloud-obscured or missing observations must show “No usable observation,” not “No anomaly” or “Disappeared.”

Selecting an alert should focus the map and show its source imagery, time, method, and nearby assets.

## 14. RESPECT RESOLUTION AND LOCATION ACCURACY

Enable all requested buffer sizes, but assess whether available imagery supports meaningful analysis.

Report:
- Source resolution.
- Usable-pixel count.
- Observation-point accuracy.

Small buffers may contain too few usable pixels. Return “Insufficient imagery resolution or coverage” where appropriate.

Support suitably georeferenced higher-resolution or drone imagery for finer inspection.

Do not treat enlargement or AI enhancement as additional measured detail.

## 15. IMPLEMENT MODULARLY AND VERIFY

Suggested component responsibilities:
- Shared map state.
- Globe and local-scene transitions.
- Satellite and background animation.
- Terrain sampling.
- Pipeline geometry.
- Cloud rendering.
- Observation points and buffers.
- Detection processing and review.
- AI comparison masking.
- Google Maps and Street View integration.

Evaluate the installed 3D engine before adding dependencies. If another engine is required, isolate it and retain the working 2D application.

Implement in stages:
1. Preserve the baseline and verify existing behavior.
2. Establish shared state and reliable mode switching.
3. Add the opening globe and orbiting satellites.
4. Add smooth terrain navigation.
5. Add terrain-following pipelines.
6. Separate clouds and prepare cloud-minimized imagery.
7. Connect detection results and observation buffers.
8. Focus the AI slider on selected buffers.
9. Verify Google Maps and Pegman.
10. Complete regression and performance checks.

## Acceptance criteria

- Launch opens a rotating globe with two or three orbiting satellites.
- Background motion coordinates with the globe.
- User interaction pauses automatic rotation.
- Zoom smoothly reaches local terrain.
- 2D remains accessible and preserves operational context.
- Close-up pipelines follow geographic bends and terrain.
- Pipeline attributes and symbology remain consistent.
- 2D cloud gaps use only traceable valid replacement imagery.
- Unavailable ground observations remain visibly unavailable.
- 3D clouds are elevated, separate, and independently toggleable.
- Detection results match across 2D and 3D.
- All four buffer sizes work and can be hidden independently.
- Monitoring, comparison selection, and buffer visibility are independent.
- The AI slider reveals enhancement only inside selected buffers.
- Points and imagery remain aligned during navigation.
- New observations generate timestamped results without duplicate alerts.
- Google Maps and Pegman are accessible where configured and covered.
- Existing monitoring, analysis, imports, and exports continue working.

Report files changed, validation performed, configuration requirements, and remaining limitations.
