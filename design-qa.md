**Design QA — premium full-map workspace**

- Source visual truth: `C:\Users\GISDroneTrainer\OneDrive - Origin Automobile Works\Pictures\Screenshots\Screenshot (15).png`
- Implementation screenshot: `C:\oil-rig-monitor\tmp\design-qa\implementation-premium.png`
- Combined comparison: `C:\oil-rig-monitor\tmp\design-qa\comparison-premium.png`
- Viewport: 1270 × 714 CSS px, desktop, device scale factor 1
- Pixels/density: source 1920 × 1080; implementation 1270 × 714. Both normalized proportionally to 960 px comparison width.
- State: Nigeria extent, street/reference basemap, Layers and Assets collapsed, GEE not yet authenticated.

**Findings**

- No actionable P0/P1/P2 visual issues remain.
- Typography: compact Inter UI hierarchy closely matches the reference workbench density; product name is intentionally Nigeria-specific.
- Layout rhythm: the map now occupies the complete viewport below a 46 px toolbar, with slim persistent rails and overlay sidecars matching the reference structure.
- Colors/tokens: charcoal workbench chrome and a light cartographic canvas match the source balance. Alert and pipeline colors remain domain-specific.
- Image quality/assets: live OSM tiles and standard icon-library controls render sharply; no placeholder map artwork is used.
- Copy/content: labels are short, GIS-oriented, and expose GEE status without restoring the removed marketing/online header.

**Open Questions**

- Exact OML polygons remain unavailable in the cited tenure report. The UI exposes verified attributes only and does not fabricate lease boundaries.
- GEE cannot display authenticated tiles until the user authorizes a registered Google Cloud project.

**Full-view comparison evidence**

- Both views use a narrow top menu, a nearly edge-to-edge national map, vertical utility rails, floating map controls, and hidden-on-demand sidecars.
- The implementation intentionally retains operational pipeline, flare, and site layers on top of the reference basemap.

**Focused region comparison evidence**

- Toolbar and left rail were checked at full resolution. Labels, icon scale, spacing, and control affordances remain legible; no additional crop was required.

**Comparison history**

- Pass 1 found the initial site selection automatically zoomed to Bonny/Niger Delta, which was a P1 mismatch against the national source extent.
- Fixed by separating initial chart selection from map focus and fitting Nigeria after data load.
- Pass 2 shows the complete Nigeria extent with the full-screen toolbar/rail composition; no P0/P1/P2 issues remain.

**Primary interactions tested**

- Layers and Assets open/close from the top toolbar.
- Official OML registry opens and renders 20 sourced records.
- Rig registry continues to render 73 current NUPRC Q1 records.
- GEE status endpoint returns a safe disconnected state without exposing credentials.
- Console checked: no errors; one intentional warning identifies schematic pipeline geometry.

**Implementation Checklist**

- [x] Remove legacy OilWatch, online/uptime, summary and footer headers
- [x] Full-screen national map workspace
- [x] Premium GeoLibre-style toolbar and collapsible rails
- [x] Automatic GEE startup when credentials exist
- [x] Manual and unattended GEE setup guide
- [x] Official OML tenure dataset and current Acme Rig 5 record retained

**Follow-up Polish**

- P3: replace the temporary NG Energy Map wordmark after a permanent product name is selected.

final result: passed

---

**Design QA — unified oil blocks and enlarged branding**

- Source visual truth: `C:\Users\GISDroneTrainer\OneDrive - Origin Automobile Works\Pictures\Screenshots\Screenshot (20).png`
- Implementation screenshot: `C:\oil-rig-monitor\tmp\unified-oil-opl-enlarged-labels.png`
- State: combined oil-block control enabled at regional extent.

**Findings**

- No actionable P0/P1/P2 issues remain for the requested change.
- Operational Layers contains one combined “Oil blocks · verified + OPL exploration” control; the duplicate OPL row is removed.
- The map overlay control likewise exposes a single Oil concession blocks switch, loading 10 oil polygons and the purple OPL polygon together.
- Compact regional cards now render 28 px-wide logos, 8.5 px operator text, and 9 px OML/PML identifiers; expanded zoom cards are larger again.
- The approved operator-card/hanging-number structure is unchanged.

**Follow-up Polish**

- P3: dense labels overlap at country-scale zoom by design; zooming into the Niger Delta restores separation and secondary text.

final result: passed

---

**Design QA — stacked operator and OML labels**

- Source visual truth: `C:\Users\GISDroneTrainer\OneDrive - Origin Automobile Works\Pictures\Screenshots\Screenshot (20).png`
- Implementation screenshot: `C:\oil-rig-monitor\tmp\cartographic-stacked-operator-labels.png`
- State: Oil concession blocks and OPL exploration enabled; satellite basemap; full Niger Delta extent.

**Findings**

- No actionable P0/P1/P2 issues remain.
- Each of the 10 concession labels now follows the reference hierarchy: white operator/logo card above, short vertical hanger, and a separate white OML/PML tag below.
- PML 2/3/4 retains its former OML 130 identification in the expanded label state.
- Compact zoom styling preserves the two-card hierarchy while hiding secondary field text at regional extents.
- Layer-panel and Leaflet overlay checkboxes remain synchronized.
- Browser console contains no errors.

**Follow-up Polish**

- P3: use collision-aware label displacement at very small regional scales if every operator must remain simultaneously readable without zooming.

final result: passed

---

**Design QA — vegetation, drawn buffers, and full-screen workspace**

- Source visual truth: `C:\Users\GISDroneTrainer\OneDrive - Origin Automobile Works\Pictures\Screenshots\Screenshot (18).png`
- Implementation screenshot: `C:\oil-rig-monitor\tmp\vegetation-buffer-fullscreen-final.png`
- Combined comparison: `C:\oil-rig-monitor\tmp\vegetation-layout-comparison-final.png`
- Viewport: 1920 × 1080 CSS px, desktop, device scale factor 1
- State: GEE online, satellite imagery and live VIIRS visible, Thermal Buffer open in line/corridor mode.

**Findings**

- No actionable P0/P1/P2 visual issues remain.
- The former 160 px desktop gutters are removed: `.main` measures exactly 1920 px from x=0 to x=1920.
- The left workspace rail begins at the viewport edge and the collapsed right data column terminates at x=1920.
- The thermal panel stays pinned to the extreme right without reducing the map canvas or reintroducing page overflow.
- Vegetation health and anomaly remain available as persistent layer controls without crowding the main map.

**Primary interactions tested**

- Confirmed Vegetation health (NDVI) and Vegetation anomaly controls are registered in Layers.
- Confirmed Point, Line / corridor, and Polygon / area drawing modes are present.
- Added five corridor vertices on the live map and confirmed the contextual drawing status updates.
- Verified the backend accepts a GeoJSON LineString, applies a 1 km GEE buffer, and returns a polygon buffer with live FIRMS assessment data.
- Confirmed `/api/tiles` reports GEE online with satellite, NDVI, vegetation anomaly, and thermal tiles available.

**Implementation Checklist**

- [x] Persistent Sentinel-2 vegetation health layer derived from the supplied vegetation specification
- [x] Three-year monthly NDVI baseline and latest-month anomaly layer
- [x] Point, line/corridor, and polygon free drawing modes
- [x] Existing 1 km, 5 km, and 10 km radius presets retained
- [x] Exact GEE geometry buffering and distance-to-shape fire screening
- [x] True edge-to-edge 1920 px desktop workspace

final result: passed

---

**Design QA — live VIIRS hotspot popup**

- Source visual truth: `C:\Users\GISDroneTrainer\OneDrive - Origin Automobile Works\Pictures\Screenshots\Screenshot (17).png` and `C:\Users\GISDroneTrainer\OneDrive - Origin Automobile Works\Pictures\WhatsApp Image 2026-08-15 at 21.10.09.jpeg`
- Implementation screenshot: `C:\oil-rig-monitor\tmp\viirs-hotspot-popup-implementation-final.png`
- Combined comparison: `C:\oil-rig-monitor\tmp\viirs-hotspot-design-comparison-final.png`
- Viewport: 1000 × 658 CSS px, desktop, device scale factor 1
- Pixels/density: ArcGIS source 1920 × 1080; glow reference 1080 × 810; implementation 1000 × 658. Popup regions were proportionally normalized in the combined comparison.
- State: live VIIRS layer enabled, one hotspot selected, seven-day FRP trend rendered.

**Findings**

- No actionable P0/P1/P2 visual issues remain.
- Fonts and typography: Inter hierarchy preserves the ArcGIS title-first reading order while using compact uppercase labels consistent with the existing OilWatch workbench.
- Spacing and layout rhythm: header, two-column metrics, observation details, trend chart, and provenance footer form a clear compact sequence without overflow.
- Colors and visual tokens: deep navy surfaces, amber FRP emphasis, orange edge glow, and red high-confidence pill match the luminous dark-map reference while preserving semantic contrast.
- Image quality and asset fidelity: the popup is native UI over live map imagery; the FRP visualization is drawn crisply at device pixel ratio and contains no placeholder imagery.
- Copy and content: “Hotspot detected,” satellite age/source, FRP, confidence, UTC/local timestamps, seven-day scope, nearby-observation count, and NASA VIIRS provenance are all present.

**Full-view comparison evidence**

- The implementation preserves the ArcGIS popup’s detection title and concise observation hierarchy while adopting the second reference’s dark luminous card treatment.
- The card remains legible over both light basemap and satellite imagery through a dark surface, warm border, and restrained glow.

**Focused region comparison evidence**

- The combined popup comparison confirms title hierarchy, close control, observation metadata, prominent FRP value, confidence state, and the added trend region at readable scale.

**Comparison history**

- Pass 1 found the final chart date clipped and raw satellite code `N21`; both were P2 polish issues.
- Fixed by edge-aligning first/last canvas labels and mapping platform codes to `NOAA-21`, `NOAA-20`, and `Suomi NPP`.
- Pass 2 confirms complete date labels, human-readable satellite naming, rendered chart, and no browser console errors.

**Primary interactions tested**

- Selected a live animated VIIRS marker and opened its popup.
- Confirmed the popup title and dynamic metrics render.
- Confirmed the seven-day FRP canvas renders from nearby observations within 10 km.
- Checked browser console: no errors.

**Implementation Checklist**

- [x] ArcGIS-inspired “Hotspot detected” information hierarchy
- [x] Dark luminous popup treatment
- [x] FRP and confidence summary
- [x] UTC and map-client local timestamps
- [x] Seven-day nearby FRP trend chart
- [x] Responsive popup width and accessible chart label

**Follow-up Polish**

- P3: add keyboard-driven next/previous hotspot navigation if operators need to inspect dense clusters sequentially.

final result: passed

---

**Design QA — oil-block reference layer**

- Source visual truth: `C:\Users\GISDroneTrainer\.codex\attachments\6c8c5cd1-6ad5-42f6-9821-6496f5a0345f\pasted-text.txt`
- Intended implementation URL: `http://localhost:8080/`
- Implementation screenshot: unavailable because the in-app browser security policy blocked reopening the local URL after the server restart.
- State: GEE authenticated and online; oil-block layer registered but not browser-rendered for this pass.

**Findings**

- [P1] Browser-rendered comparison is unavailable.
  Evidence: the server, GeoJSON, JavaScript, SVG logo, layer markup, legend markup, and GEE endpoints pass local checks, but the required rendered screenshot could not be captured.
  Impact: visual placement, label collision, legend density, and popup rendering cannot be signed off from source inspection alone.
  Fix: refresh the existing in-app browser tab, then capture and compare the oil-block layer enabled at a Niger Delta extent.

**Implementation Checklist**

- [x] Nine supplied oil-block references included
- [x] Three schematic corridors and two terminal references included
- [x] Terrain filters and concession legend included
- [x] External SVG application logo included
- [x] Official-source corrections and approximate-geometry warning included
- [x] GEE automatic startup and live tile endpoints verified
- [ ] Browser-rendered visual comparison

final result: blocked

---

**Design QA — cartographic print and vetted concessions**

- Source visual truth: `C:\Users\GISDroneTrainer\OneDrive - Origin Automobile Works\Pictures\Screenshots\Screenshot (19).png`
- Implementation screenshot: `C:\oil-rig-monitor\tmp\cartographic-oil-blocks-polished.png`
- Viewport: 1260 × 900 CSS px, desktop
- State: Oil blocks and OPL exploration enabled together; Layers panel open; GEE online; print control visible.

**Findings**

- No actionable P0/P1/P2 visual issues remain.
- The verified production/concession references and OPL exploration are independent layer controls and use distinct solid versus dashed cartography.
- Operator labels use the supplied real brand assets where licensed/available; Seplat remains a clearly labelled wordmark fallback pending permission to redistribute its official mark.
- Compact labels preserve identification at the full Niger Delta extent; users can zoom for expanded former-number/operator context.
- The legend, north indicator, scale, title, date, sources, and approximation warning are included in the A3 landscape print composition.

**Primary interactions tested**

- Enabled Oil blocks and OPL exploration independently and together.
- Confirmed both Layers-panel and map overlay checkboxes remain synchronized.
- Confirmed 10 concession polygons and one separate OPL exploration polygon load.
- Confirmed the operator image assets resolve and the legend renders.
- Confirmed the Print Map handler and print-only stylesheet are present.
- Checked browser console: no errors.

**Comparison history**

- Pass 1 found operator badges overlapping heavily at the full-region extent.
- Fixed with compact zoom-density labels, narrower badges, transparent tooltip wrappers, and automatic combined-bounds fitting.
- Pass 2 confirms readable block IDs, separate exploration symbology, complete legend, and usable map coverage.

**Follow-up Polish**

- P3: replace the Seplat text fallback only after logo redistribution permission is available.
- P3: replace schematic envelopes with licensed/cadastral NUPRC boundary geometry when supplied.

final result: passed
