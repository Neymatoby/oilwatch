# Bornebit&Spatial System — OilWatch Nigeria

OilWatch Nigeria is a browser-based geospatial monitoring, incident-planning, and thermal-screening application for Nigerian oil and gas infrastructure. It combines satellite-derived information, public infrastructure references, live fire detections, project data imports, operational map tools, and downloadable map reports in a mission-control interface.

> The application is a decision-support system. A satellite heat signature, vegetation anomaly, or SAR dark return is not proof of flaring, leakage, bunkering, equipment failure, or an environmental incident. Findings require qualified human and field verification.

## Planned enhancements and Codex handoff

See [implementation status and next steps](project-briefs/IMPLEMENTATION_HANDOFF.md) for the research index and the initial globe-first implementation. The globe opens with illustrative satellite motion and an Explore Niger Delta control; full 3D pipe meshes and data-derived cloud volumes remain pending.

The [OilWatch enhancement brief](OILWATCH_ENHANCEMENT_BRIEF.md) preserves the consolidated voice-note requirements saved on 8 September 2026. It specifies the animated opening globe and satellites, terrain-following pipeline objects, separate 3D clouds and cloud-minimized 2D imagery, discoloration monitoring, 10/15/50/100 metre observation buffers, and buffer-focused AI comparison slider.

These are planned additions, not a statement of completed functionality. Developers and Codex should follow the brief's staged implementation and acceptance criteria while preserving the working application. The separate store, inventory, security, and clearance application is outside this project's scope.

## Current capabilities

- Interactive 2D Leaflet map and 3D Earth view.
- OpenStreetMap reference mapping and authenticated best-clear Sentinel-2 imagery.
- Live rolling seven-day VIIRS fire layer with recent-fire animation.
- Thermal Buffer analysis for circles, rights-of-way/corridors, rectangles, and freehand regions.
- All fires in an analyzed region remain visible; only the highest and lowest fire radiative power values receive permanent MW labels.
- Separate geometry and measurement Tools for circles, lines, rectangles, triangles, polygons, and freehand sketches.
- Adjustable multi-zone incident, escalation, caution, observation, and planned-safe buffers with configurable colors and opacity.
- Public-reference active pipelines, other corridors, oil concessions, OPL exploration areas, terminals, rigs, OML tenure records, and flare sites.
- KML, GeoJSON, JSON, zipped Shapefile, and multi-file Shapefile imports through **Project → Add Data**.
- Movable, resizable, dockable workspace panels with locally persisted layout preferences.
- Current-map PDF download, CSV thermal export, GeoJSON thermal export, and elevation-profile CSV export.
- Embeddable mode and a small browser API for approved host systems.
- Offline/fallback operation when Google Earth Engine is unavailable.
- Optional Planet Basemaps XYZ imagery through a server-side credential proxy.

## User interface

The top workspace bar provides:

- **Project:** import KML, GeoJSON, or Shapefile project data.
- **View:** collapse open panels and expose the largest available map area.
- **Layers:** open basemap and operational-layer controls.
- **Elevation:** draw a line and generate an elevation profile.
- **Thermal Buffer:** select a region and analyze fire-energy observations.
- **Tools:** draw and edit measurement or planning geometry.
- **3D Earth:** switch between 2D and 3D map presentation.
- **Download PDF:** capture the currently visible map, annotations, buffers, fires, and enabled operational layers.

The left rail provides Layers and Assets access. The right workspace places queued scans and alerts above the monitored-site and asset registry. Selecting a rig enables the flare-site layer; selecting an OML enables the oil-block layer and zooms to matching reference geometry when available.

## Thermal Buffer behavior

1. Open **Thermal Buffer**.
2. Select a radius, shape, period, and analysis zone.
3. Draw or edit the region on the 2D map.
4. Select **Analyze fires**.
5. The service queries available VIIRS and satellite context for the selected region.
6. Every returned fire remains visible as a map point.
7. Only the minimum and maximum FRP observations receive anchored labels such as `MIN 0.3 MW` and `MAX 5.6 MW`.
8. The evidence table retains the complete observation list.

When the minimum and maximum are the same observation, the map displays one combined `MIN / MAX` annotation. Labels are anchored to the observation coordinate and snap to a matching visible live VIIRS detection when possible.

## Data sources

The application currently uses or references:

- Google Earth Engine for Sentinel-2, Landsat 8/9, vegetation, temperature, and Sentinel-1 screening layers.
- NASA/NOAA VIIRS fire and thermal observations, including an ArcGIS-hosted rolling service used by browser workflows.
- OpenStreetMap and Nominatim for reference mapping and approximate named-location lookup.
- NUPRC publications for rig and OML tenure records.
- World Bank/NOAA flare references.
- Public operator and infrastructure publications documented in the local datasets.

Reference polygons and routes are not cadastral or surveyed boundaries unless explicitly identified as authoritative. Each dataset should retain its source, date, confidence, and limitations.

## Project structure

```text
oil-rig-monitor/
├── README.md                    Project overview and operating guide
├── SECURITY.md                  Security and privacy policy
├── run.py                       Main command-line entry point
├── config.py                    Sites, paths, thresholds, and runtime settings
├── auth.py                      Google Earth Engine authentication
├── downloader.py               Satellite-data acquisition
├── exporter.py                 Export utilities
├── scheduler.py                Recurring acquisition workflow
├── analysis/                    Thermal analysis and report generation
├── dashboard/
│   ├── index.html               Web application shell
│   ├── server.py                Local API and static-file server
│   ├── js/app.js                Map, UI, import, analysis, and export logic
│   ├── css/style.css            Application and print styling
│   ├── data/                    Browser-ready reference datasets
│   └── vendor/                  Locally bundled browser dependencies
├── data/                        Acquired or processed monitoring data
├── datasets/                    Source datasets
├── exports/                     Generated exports
├── logs/                        Runtime logs
├── output/                      Analysis and report output
└── requirements.txt             Python dependencies
```

## Requirements

- Windows, Linux, or macOS with Python 3.10 or newer.
- A modern browser.
- Internet access for live public layers and satellite services.
- Google Earth Engine credentials for authenticated best-clear and analytical imagery.
- Sufficient disk space for downloaded raster and time-series products.

Python dependencies are declared in `requirements.txt` and include Earth Engine, GeoPandas, Rasterio, Xarray, Pandas, NumPy, Rioxarray, Matplotlib, Folium, Requests, and scheduling utilities.

## Installation

From the project directory:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
```

On Linux or macOS, activate the environment with:

```bash
source .venv/bin/activate
```

Authenticate Google Earth Engine when required:

```powershell
python run.py auth
```

## Launching the web application

### One-Click Launch (Recommended)

Simply double-click **`launch.bat`** (or use the **OilWatch Nigeria** shortcut on your Desktop).

You can also run it from PowerShell:
```powershell
.\launch.ps1
```

The launcher will:
1. Detect and activate the `.venv` Python environment.
2. Load configuration and Google Earth Engine credentials from `.env`.
3. Connect to Google Earth Engine and start the token keep-alive thread.
4. Start the dashboard server on `http://localhost:8080`.
5. Automatically open the dashboard in your default web browser.

### Manual Launch

Start through the main command line:

```powershell
python run.py dashboard
```

Or start the dashboard server directly:

```powershell
python dashboard/server.py
```

The development server listens only on the local machine by default:

```text
http://localhost:8080/
```

Start without attempting Earth Engine initialization:

```powershell
python dashboard/server.py --offline
```

Use a different local port:

```powershell
python dashboard/server.py --port 8090
```

## Command-line workflows

```powershell
python run.py auth
python run.py download --sites all --days 30
python run.py download --sites bonny_island,forcados --days 7
python run.py analyze --date 2026-06-05
python run.py report --date 2026-06-05
python run.py schedule
python run.py dashboard
```

Use `python run.py --help` and the individual subcommand help options for the complete current argument list.

## Configuration and secrets

Keep secrets in the environment or a production secrets manager. Never commit `.env`, service-account keys, Earth Engine credentials, API tokens, or private keys. The repository `.gitignore` excludes common credential filenames and local runtime packages.

To enable an entitled Planet Basemaps mosaic, add these values to the local `.env` file and restart the dashboard:

```dotenv
PLANET_API_KEY=your_planet_api_key
PLANET_MOSAIC_NAME=your_entitled_mosaic_name
```

The browser receives only local `/api/planet/tiles/...` URLs; the dashboard server adds the Planet credential upstream. “Latest” means the acquisition cadence of the selected Planet mosaic, not a continuous live camera feed.

### Licensed SEN2SRLite enhancement

The map includes an **AI Compare** swipe control backed by ESAOpenSR's pretrained `SEN2SRLite NonReference_RGBN_x4` model. It consumes the best-clear Sentinel-2 L2A B04/B03/B02/B08 reflectance streams and reconstructs a ×4 display layer. The model and repository are CC0-1.0 licensed.

This feature is display-only: its nominal 2.5 m output pixel spacing does not constitute observed 2.5 m ground resolution. Measurements, alerts, and evidence continue to use the original 10 m Sentinel-2 data. Runtime details are in [`dashboard/AMFAT_SETUP.md`](dashboard/AMFAT_SETUP.md); the legacy API path remains `/api/amfat/...` for frontend compatibility.

Important deployment setting:

```text
EMBED_ALLOWED_ORIGINS=https://operations.customer.example,https://emergency.customer.example
```

Embedding is same-origin by default. Use a comma-separated HTTPS allowlist for approved customer portals. Do not use `*` in production.

## Embedding

The map can be opened in embed mode with:

```text
http://localhost:8080/embed?embed=1
```

The application exposes `window.BornebitSpatial` for supported host interactions and emits scoped `postMessage` events for geometry changes, completed imports, and thermal-analysis results. Production host applications must validate message origins, authenticate users, restrict iframe permissions, and use an explicit `EMBED_ALLOWED_ORIGINS` allowlist.

## Imports

Supported project formats:

- `.kml`
- `.geojson` or `.json`
- zipped Shapefile
- `.shp` with optional `.dbf`, `.shx`, `.prj`, and `.cpg` companions

Imports are processed in the browser and are not intentionally uploaded to the application server. Current safety limits are 25 MB per selection and 15,000 features. Coordinates must be valid WGS84 longitude/latitude values. Imported display text is HTML-escaped before map-popup rendering.

## PDF and data exports

**Download PDF** captures the Leaflet map at the moment of request, including the active basemap, visible operational layers, fire markers, MAX/MIN labels, drawn buffers, and annotations. Raster layers are loaded with cross-origin capture support, and generation waits for visible map images before rendering.

Thermal results can also be exported to CSV or GeoJSON. Elevation profiles can be exported to CSV.

## API overview

The local server exposes endpoints used by the dashboard, including:

- `GET /api/latest` — latest monitoring summary.
- `GET /api/tiles` — available Earth Engine tile metadata and URLs.
- `POST /api/thermal-buffer` — geometry-based thermal screening.
- `GET /api/site-thermal-trend` — dated site observations.
- `GET /api/datasets` — local extracted-dataset catalog.
- `GET /api/download` — allowlisted local dataset download.

Thermal POST bodies are limited to 64 KB. Production API access should additionally use authentication, authorization, HTTPS, rate limiting, audit logging, and a reverse proxy.

## Security and privacy

The server applies Content Security Policy, same-origin framing by default, restrictive browser permissions, MIME-sniffing protection, no-referrer browsing, import limits, geometry request limits, and explicit CORS/embedding allowlists.

The current application does not request camera, microphone, browser geolocation, payment, USB, serial, Bluetooth, or advertising-topic access. Browser-local storage is limited to interface preferences, short-lived scan state, panel layout, selected basemap, and approximate rig-geocode cache.

Read [SECURITY.md](SECURITY.md) before production deployment. It documents data classification, privacy principles, vulnerability reporting, secure embedding, incident response, retention, authentication requirements, and known scope limitations.

## Production deployment checklist

- Put the Python application behind an HTTPS reverse proxy or managed gateway.
- Use TLS 1.2 or newer and enable HSTS at the public edge.
- Add user authentication, MFA for administrators, role-based authorization, and tenant isolation.
- Store credentials in a secrets manager and rotate them regularly.
- Configure explicit embedding origins.
- Add API and login rate limiting.
- Centralize protected audit logs and security monitoring.
- Run dependency, secret, and vulnerability scans before releases.
- Encrypt backups and test restoration.
- Define customer-specific data retention and deletion schedules.
- Separate development, test, and production environments.
- Perform penetration and privacy testing before handling confidential customer project data.

## Testing and verification

At minimum, verify:

```powershell
node --check dashboard/js/app.js
python -m py_compile dashboard/server.py
```

Then test the active basemaps, layer switching, project imports, rig and OML synchronization, thermal MAX/MIN selection, buffer editing, PDF capture, panel responsiveness, embedding restrictions, and HTTP security headers in a supported browser.

## Limitations

- Satellite observations can be affected by cloud, revisit frequency, resolution, sensor quality, and service availability.
- FRP represents fire radiative power for a detected pixel; it is not a direct measurement of total facility output or incident severity.
- Public rig and tenure records may omit precise coordinates or authoritative polygons.
- Approximate geocodes and schematic boundaries must not be used as surveyed positions.
- SAR and vegetation layers are screening evidence, not confirmed spill or damage classifications.
- The built-in Python server is suitable for local operation and controlled development, not direct public production hosting.
- Authentication, tenant isolation, database permissions, and regulatory certification require additional production infrastructure.

## Organization

Developed by **Bornebit&Spatial System** for geospatial intelligence, satellite monitoring, operational planning, and oil-and-gas decision support.



## Evidence-preserving monitoring update — 22 October 2026

See [accuracy corrections and operating instructions](docs/ACCURACY_AND_OPERATIONS.md).
The server now provides `/api/observations`, durable incident records, local operator commands,
protected incident actions and an optional notification outbox. Current alerts use original
acquisition coordinates; facility association and radiative power do not establish cause.
Historical field material is preserved separately from live observations. Missing or stale feeds
are explicitly unavailable/stale. The supplied field-evidence workbook is imported privately,
with ambiguous coordinates and unresolved image matching retained for review.

Run `python -m unittest discover -s tests -v` for the focused regression suite.
No measured detection accuracy or completed field-validation score is claimed.
