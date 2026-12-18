/* ═══════════════════════════════════════════════════════════
   OilWatch Nigeria — Dashboard Application v2
   ═══════════════════════════════════════════════════════════
   Main application controller: map, charts, data, interactions.
   Now with GEE Sentinel-2 tiles, NDVI overlay, pipeline layer,
   animated fire markers, and layer controls.
   ═══════════════════════════════════════════════════════════ */

(() => {
    'use strict';

    // ─── Configuration ──────────────────────────────────────
    const CONFIG = {
        mapCenter: [5.5, 6.0],
        mapZoom: 7,
        // Neutral imagery fallback. VIIRS is reserved for on-demand thermal analysis.
        fallbackTileUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        fallbackAttribution: 'Esri World Imagery',
        tilesEndpoint: '/api/tiles',
        geeStatusEndpoint: '/api/gee/status',
        planetStatusEndpoint: '/api/planet/status',
        amfatStatusEndpoint: '/api/sen2sr/status',
        apiEndpoint: '/api/latest',
        pipelinesUrl: '/data/nigeria_infrastructure.geojson',
        activePipelinesUrl: '/data/active_pipelines_2026.geojson',
        flareSitesUrl: '/data/world_bank_noaa_flares_nigeria_2025.geojson',
        oilBlocksUrl: '/data/niger_delta_oil_blocks_reference.geojson',
        oplExplorationUrl: '/data/niger_delta_opl_exploration_reference.geojson',
        refreshInterval: 60 * 1000,   // one-minute VIIRS corridor scan queue
        tileRefreshInterval: 5 * 60 * 1000, // refresh and health-check GEE every 5 minutes
        countUpDuration: 1200,
        startTime: Date.now(),
        nigerDeltaBounds: [[3.8, 4.2], [6.5, 8.8]],
        pipelineAlertBufferKm: 1,
        knownFlareExclusionKm: 1,
    };

    // ─── Mock Data (embedded fallback) ──────────────────────
    const MOCK_DATA = { timestamp:null, sites:[], summary:{ total:0, normal:0, warning:0, critical:0, fires:0 }, _source:'unavailable' };

    // Never synthesize measurements. Until the API supplies a time series,
    // chart only the dated observation that is actually present in the report.
    function generateTimeSeries(site) {
        const supplied = site.timeseries || site.thermal?.timeseries;
        if (Array.isArray(supplied) && supplied.length) {
            return supplied.map(row => ({
                date: row.date,
                temp: row.temp ?? row.mean_surface_temp_celsius ?? row.mean_lst_celsius,
            })).filter(row => row.temp != null && row.date && Number.isFinite(Number(row.temp)) && Number.isFinite(Date.parse(row.date)));
        }
        if (site.temp == null || !Number.isFinite(Number(site.temp)) || !site.observed_at || !Number.isFinite(Date.parse(site.observed_at))) return [];
        return [{ date: (site.observed_at || '').slice(0, 10), temp: Number(site.temp) }];
    }

    // Populated only from the current API response; never retain mock history.
    const SITE_TIME_SERIES = {};

    // ─── Generate Alert History ─────────────────────────────
    function generateAlertHistory() {
        // Demo alert synthesis is disabled. Live alerts are derived from the
        // current report in renderAlertsFeed().
        return [];
        /* legacy demo generator retained below for reference, unreachable */
        const alerts = [];
        const types = [
            { msg: 'Thermal anomaly detected', severity: 'warning' },
            { msg: 'Fire hotspot identified via VIIRS', severity: 'warning' },
            { msg: 'Temperature reading above baseline', severity: 'info' },
            { msg: 'Multiple MODIS fire detections', severity: 'warning' },
            { msg: 'Routine thermal scan completed', severity: 'info' },
            { msg: 'Sentinel-2 imagery processed', severity: 'info' },
            { msg: 'CRITICAL: Extreme thermal anomaly', severity: 'critical' },
            { msg: 'Multiple high-confidence fire detections', severity: 'critical' },
            { msg: 'Temperature 3.2σ above baseline', severity: 'critical' },
            { msg: 'Elevated thermal signature', severity: 'warning' },
            { msg: 'Landsat 8 pass captured', severity: 'info' },
            { msg: 'Gas flare intensity increase detected', severity: 'warning' },
        ];

        const now = new Date();
        const sitesWithAlerts = MOCK_DATA.sites.filter(s => s.status !== 'normal' || s.fires > 0);

        for (let i = 0; i < 20; i++) {
            const minutesAgo = i * 12 + Math.floor(Math.random() * 10);
            const time = new Date(now.getTime() - minutesAgo * 60000);
            const site = i < 5
                ? MOCK_DATA.sites.find(s => s.status === 'critical') || sitesWithAlerts[0]
                : sitesWithAlerts[Math.floor(Math.random() * sitesWithAlerts.length)] || MOCK_DATA.sites[0];

            let alertType;
            if (i < 3) {
                alertType = types.find(t => t.severity === 'critical');
            } else if (i < 8) {
                alertType = types.filter(t => t.severity === 'warning')[Math.floor(Math.random() * types.filter(t => t.severity === 'warning').length)];
            } else {
                alertType = types[Math.floor(Math.random() * types.length)];
            }

            alerts.push({
                time: time,
                site: site.name,
                message: alertType.msg,
                severity: alertType.severity,
            });
        }

        return alerts;
    }

    const ALERT_HISTORY = generateAlertHistory();

    // ─── State ──────────────────────────────────────────────
    const state = {
        map: null,
        map3d: null,
        googleMap: null,
        googleMapsPromise: null,
        googleSyncBound: false,
        is3d: false,
        chart: null,
        elevationChart: null,
        elevationDrawing: false,
        elevationPoints: [],
        elevationLine: null,
        elevationProfileData: [],
        rigRegistry: null,
        omlRegistry: null,
        showingRigs: false,
        showingOmls: false,
        markers: [],
        selectedSiteIndex: null,
        data: MOCK_DATA,
        refreshTimer: null,
        // Layer references
        baseLayers: {},
        overlayLayers: {},
        pipelineLayer: null,
        activePipelineLayer: null,
        ndviLayer: null,
        vegetationAnomalyLayer: null,
        thermalLayer: null,
        sarScreeningLayer: null,
        spillBufferLayer: null,
        fireLayer: null,
        refineryTerminalLayer: null,
        flowStationLayer: null,
        liveViirsLayer: null,
        layerControl: null,
        coordDisplay: null,
        geeTiles: null,
        geeRetryTimer: null,
        geeRetryAttempt: 0,
        loadedTileUrls: {},
        lastTileFetchTime: 0,
        spillBuffersLoaded: false,
        planetStatus: null,
        amfatStatus: null,
        amfatLayer: null,
        amfatActive: false,
        flareSitesLayer: null,
        oilBlocksLayer: null,
        oilBlocksGeojson: null,
        oplExplorationLayer: null,
        oplExplorationGeojson: null,
        thermalPlacement: false,
        thermalDrawMode: 'point',
        thermalVertices: [],
        thermalGeometry: null,
        thermalSketch: null,
        thermalBufferLayer: null,
        thermalRadiusKm: 5,
        thermalCentre: null,
        thermalCircle: null,
        thermalCrosshair: null,
        thermalResultLayer: null,
        thermalResult: null,
        importedPipeline: null,
        importedPipelineLayer: null,
        importedPipelineBuffer: null,
        coordinateMarker: null,
        pipelineNetworkGeojson: null,
        flareSitesGeojson: null,
        liveViirsGeojson: null,
        pipelineAlerts: [],
        pipelineAlertEvaluated: false,
        pipelineAnomalyLayer: null,
        allOilFires: [],
        viirsTimelineHours: 24,
        historicalSpillBuffers: [],
        historicalSpillBufferLayer: null,
        multiLayerAlertLayer: null,
        multiLayerAlerts: [],
        lastOpenedPipelineAlert: localStorage.getItem('oilwatch:last-anomaly-signature'),
        pipelineScanQueue: loadPipelineScanQueue(),
        initialViewportApplied: false,
        anomalyAudioContext: null,
        anomalyAlarmTimer: null,
        usingGeoman: false,
        bufferMode: 'single',
        missionSourceLayer: null,
        missionZoneLayer: null,
        importedDataset: null,
        embedOrigin: null,
        zoneStyles: {
            incident:{ color:'#7f1d1d', factor:1, label:'Incident area' },
            escalation:{ color:'#dc2626', factor:1.5, label:'Escalation buffer' },
            caution:{ color:'#facc15', factor:2, label:'Caution buffer' },
            observation:{ color:'#2563eb', factor:2.5, label:'Observation perimeter' },
            safe:{ color:'#16a34a', factor:3, label:'Planned safe zone' },
        },
        zoneOpacity: .14,
        // ── AOI Focus Box ────────────────────────────────────
        aoiFocusBounds: null,
        aoiFocusLayer: null,
        aoiDrawActive: false,
        aoiBoundaryLayer: null,       // User-imported KML/SHP boundary
        aoiBoundaryGeojson: null,
        // ── Adaptive Bandwidth ───────────────────────────────
        networkQuality: 'high',       // 'high' | 'medium' | 'low'
        networkMbps: null,
        tileQuality: 1.0,            // 1.0 = full, 0.5 = reduced
        // ── GPS Waypoint Capture & CSV Export ────────────────
        waypointCaptureActive: false,
        capturedWaypoints: [],
        waypointLayerGroup: null,
        // ── AOI Onboarding Gate (staged, not yet activated) ──
        FEATURE_AOI_ONBOARDING_GATE: false,
    };

    // ═════════════════════════════════════════════════════════
    // ADAPTIVE BANDWIDTH ENGINE
    // Detects connection speed and adjusts tile prefetch/quality
    // ═════════════════════════════════════════════════════════
    const BandwidthEngine = {
        _samples: [],
        _maxSamples: 8,
        _probeUrl: 'https://tile.openstreetmap.org/0/0/0.png',

        async probe() {
            try {
                // Use Navigation Timing API if available
                if (navigator.connection) {
                    const conn = navigator.connection;
                    const effectiveMbps = conn.downlink || 10;
                    this._applySamples(effectiveMbps);
                    return;
                }
                // Fallback: measure a small tile fetch
                const start = performance.now();
                const resp = await fetch(this._probeUrl, { cache: 'no-store', mode: 'cors' });
                if (!resp.ok) return;
                const blob = await resp.blob();
                const elapsed = (performance.now() - start) / 1000;
                const bits = blob.size * 8;
                const mbps = (bits / elapsed) / 1e6;
                this._applySamples(mbps);
            } catch (_) {
                // Offline or blocked; degrade gracefully
                this._applySamples(0.5);
            }
        },

        _applySamples(mbps) {
            this._samples.push(mbps);
            if (this._samples.length > this._maxSamples) this._samples.shift();
            const avg = this._samples.reduce((a, b) => a + b, 0) / this._samples.length;
            state.networkMbps = Math.round(avg * 10) / 10;

            if (avg >= 5) {
                state.networkQuality = 'high';
                state.tileQuality = 1.0;
            } else if (avg >= 1.5) {
                state.networkQuality = 'medium';
                state.tileQuality = 0.75;
            } else {
                state.networkQuality = 'low';
                state.tileQuality = 0.5;
            }
            this._applyToMap();
        },

        _applyToMap() {
            if (!state.map) return;
            const q = state.networkQuality;
            // Adjust tile layer keepBuffer and updateWhenIdle for performance
            state.map.eachLayer(layer => {
                if (layer.options && typeof layer.setUrl === 'function') {
                    if (q === 'low') {
                        layer.options.keepBuffer = 1;
                        layer.options.updateWhenIdle = true;
                        layer.options.updateWhenZooming = false;
                    } else if (q === 'medium') {
                        layer.options.keepBuffer = 2;
                        layer.options.updateWhenIdle = true;
                        layer.options.updateWhenZooming = false;
                    } else {
                        layer.options.keepBuffer = 3;
                        layer.options.updateWhenIdle = false;
                        layer.options.updateWhenZooming = true;
                    }
                }
            });
            // Update badge
            const badge = document.getElementById('networkBadge');
            if (badge) {
                const icon = q === 'high' ? '🟢' : q === 'medium' ? '🟡' : '🔴';
                badge.textContent = `${icon} ${state.networkMbps ?? '?'} Mbps`;
                badge.title = `Network: ${q} · Tile quality: ${Math.round(state.tileQuality * 100)}%`;
            }
        },

        start() {
            this.probe();
            setInterval(() => this.probe(), 60000); // Re-probe every 60s
            // Also listen for connection changes
            if (navigator.connection) {
                navigator.connection.addEventListener('change', () => this.probe());
            }
        }
    };

    // ═════════════════════════════════════════════════════════
    // DRAW BOX AOI FOCUS TOOL
    // ═════════════════════════════════════════════════════════
    function initAoiFocusTool() {
        const btn = document.getElementById('btnDrawAoiFocus');
        if (!btn) return;
        btn.addEventListener('click', toggleAoiDraw);
    }

    function toggleAoiDraw() {
        const btn = document.getElementById('btnDrawAoiFocus');
        // If AOI is already set, clicking clears it
        if (state.aoiFocusBounds) {
            clearAoiFocus();
            return;
        }
        if (state.aoiDrawActive) {
            cancelAoiDraw();
            return;
        }
        state.aoiDrawActive = true;
        if (btn) { btn.classList.add('workbench-menu--active'); btn.style.background = 'rgba(56,189,248,0.3)'; btn.style.borderColor = '#38bdf8'; }
        state.map.getContainer().style.cursor = 'crosshair';
        // Disable map dragging while drawing
        state.map.dragging.disable();
        state.map.on('mousedown', aoiBoxStart);
    }

    let _aoiBoxOrigin = null;
    let _aoiBoxRect = null;

    function aoiBoxStart(e) {
        _aoiBoxOrigin = e.latlng;
        _aoiBoxRect = L.rectangle([e.latlng, e.latlng], {
            color: '#38bdf8', weight: 2, fillColor: '#38bdf8', fillOpacity: 0.08,
            dashArray: '6,4', interactive: false,
        }).addTo(state.map);
        state.map.on('mousemove', aoiBoxDrag);
        state.map.on('mouseup', aoiBoxFinish);
    }

    function aoiBoxDrag(e) {
        if (_aoiBoxRect && _aoiBoxOrigin) {
            _aoiBoxRect.setBounds(L.latLngBounds(_aoiBoxOrigin, e.latlng));
        }
    }

    function aoiBoxFinish(e) {
        state.map.off('mousedown', aoiBoxStart);
        state.map.off('mousemove', aoiBoxDrag);
        state.map.off('mouseup', aoiBoxFinish);
        state.map.dragging.enable();
        state.map.getContainer().style.cursor = '';

        if (!_aoiBoxOrigin || !_aoiBoxRect) { cancelAoiDraw(); return; }

        const bounds = L.latLngBounds(_aoiBoxOrigin, e.latlng);
        // Reject tiny accidental clicks (< ~2 km box)
        const diagonalKm = bounds.getSouthWest().distanceTo(bounds.getNorthEast()) / 1000;
        if (diagonalKm < 1) {
            _aoiBoxRect.remove();
            cancelAoiDraw();
            return;
        }

        // Remove old focus
        if (state.aoiFocusLayer) state.aoiFocusLayer.remove();

        state.aoiFocusBounds = bounds;
        _aoiBoxRect.setStyle({ color: '#10b981', fillColor: '#10b981', fillOpacity: 0.06, dashArray: '8,4', weight: 2.5 });
        state.aoiFocusLayer = _aoiBoxRect;

        // Fit map to the drawn box
        state.map.fitBounds(bounds, { padding: [20, 20], animate: true });

        // Show clear button
        const btn = document.getElementById('btnDrawAoiFocus');
        if (btn) { btn.textContent = '✕ Clear AOI'; btn.style.background = 'rgba(16,185,129,0.25)'; btn.style.borderColor = '#10b981'; btn.style.color = '#34d399'; }
        state.aoiDrawActive = false;
        _aoiBoxOrigin = null;
        _aoiBoxRect = null;

        // Trigger re-render of VIIRS fires clipped to AOI bounds
        requestViirsRender();
        console.log(`📐 AOI Focus set: ${bounds.getSouth().toFixed(4)}°N, ${bounds.getWest().toFixed(4)}°E → ${bounds.getNorth().toFixed(4)}°N, ${bounds.getEast().toFixed(4)}°E (${diagonalKm.toFixed(1)} km diagonal)`);
    }

    function cancelAoiDraw() {
        state.aoiDrawActive = false;
        state.map.off('mousedown', aoiBoxStart);
        state.map.off('mousemove', aoiBoxDrag);
        state.map.off('mouseup', aoiBoxFinish);
        state.map.dragging.enable();
        state.map.getContainer().style.cursor = '';
        if (_aoiBoxRect) { _aoiBoxRect.remove(); _aoiBoxRect = null; }
        _aoiBoxOrigin = null;
        const btn = document.getElementById('btnDrawAoiFocus');
        if (btn) { btn.classList.remove('workbench-menu--active'); btn.innerHTML = '<i data-lucide="scan-line"></i>Focus AOI'; btn.style.background = ''; btn.style.borderColor = ''; btn.style.color = ''; }
        if (typeof lucide !== 'undefined') lucide.createIcons();
    }

    function clearAoiFocus() {
        if (state.aoiFocusLayer) { state.aoiFocusLayer.remove(); state.aoiFocusLayer = null; }
        state.aoiFocusBounds = null;
        cancelAoiDraw();
        // Re-render full viewport
        requestViirsRender();
        console.log('📐 AOI Focus cleared — full viewport restored');
    }

    function getEffectiveBounds() {
        // Returns the AOI focus box if set, otherwise the current map viewport
        if (state.aoiFocusBounds) return state.aoiFocusBounds;
        return state.map ? state.map.getBounds() : null;
    }

    // ═════════════════════════════════════════════════════════
    // INTERACTIVE GPS WAYPOINT CAPTURE & CSV EXPORT
    // ═════════════════════════════════════════════════════════
    function decimalToDms(deg, isLng) {
        const abs = Math.abs(deg);
        const d = Math.floor(abs);
        const m = Math.floor((abs - d) * 60);
        const s = ((abs - d - m / 60) * 3600).toFixed(2);
        const dir = isLng ? (deg >= 0 ? 'E' : 'W') : (deg >= 0 ? 'N' : 'S');
        return `${d}°${String(m).padStart(2, '0')}'${String(s).padStart(5, '0')}" ${dir}`;
    }

    function initWaypointCaptureTool() {
        const btnCapture = document.getElementById('btnCaptureWaypoints');
        const dock = document.getElementById('waypointCaptureDock');
        const btnClose = document.getElementById('btnCloseWaypointDock');
        const btnMin = document.getElementById('btnMinimizeWaypointDock');
        const btnCopy = document.getElementById('btnCopyAllWaypoints');
        const btnExport = document.getElementById('btnExportWaypointsCsv');
        const btnClear = document.getElementById('btnClearAllWaypoints');

        btnCapture?.addEventListener('click', () => toggleWaypointCapture());
        btnClose?.addEventListener('click', () => toggleWaypointCapture(false));
        btnMin?.addEventListener('click', () => {
            const body = document.getElementById('waypointDockBody');
            if (body) {
                const isHidden = body.style.display === 'none';
                body.style.display = isHidden ? 'flex' : 'none';
                btnMin.textContent = isHidden ? '−' : '+';
            }
        });

        btnCopy?.addEventListener('click', copyAllWaypoints);
        btnExport?.addEventListener('click', exportWaypointsCsv);
        btnClear?.addEventListener('click', clearAllWaypoints);
        if (typeof lucide !== 'undefined') lucide.createIcons();
    }

    function toggleWaypointCapture(forceState = null) {
        const nextState = forceState !== null ? forceState : !state.waypointCaptureActive;
        state.waypointCaptureActive = nextState;

        const btn = document.getElementById('btnCaptureWaypoints');
        const dock = document.getElementById('waypointCaptureDock');
        const container = state.map?.getContainer();

        if (state.waypointCaptureActive) {
            btn?.classList.add('workbench-menu--active');
            if (btn) {
                btn.style.background = 'rgba(56, 189, 248, 0.25)';
                btn.style.borderColor = '#38bdf8';
                btn.style.color = '#38bdf8';
            }
            if (dock) dock.style.display = 'flex';
            container?.classList.add('waypoint-capture-active');
            state.map?.on('click', handleWaypointMapClick);
        } else {
            btn?.classList.remove('workbench-menu--active');
            if (btn) {
                btn.style.background = '';
                btn.style.borderColor = 'rgba(56,189,248,0.35)';
                btn.style.color = '#7dd3fc';
            }
            container?.classList.remove('waypoint-capture-active');
            state.map?.off('click', handleWaypointMapClick);
            // Hide dock only if no waypoints exist
            if (dock && (state.capturedWaypoints || []).length === 0) {
                dock.style.display = 'none';
            }
        }
    }

    function handleWaypointMapClick(e) {
        if (!state.waypointCaptureActive || !e.latlng) return;
        const lat = Number(e.latlng.lat);
        const lng = Number(e.latlng.lng);
        const count = (state.capturedWaypoints || []).length + 1;
        const id = `WP-${String(count).padStart(2, '0')}`;
        const latDms = decimalToDms(lat, false);
        const lngDms = decimalToDms(lng, true);
        const nowIso = new Date().toISOString();

        // Create Leaflet visual pin
        const marker = L.marker([lat, lng], {
            icon: L.divIcon({
                className: 'waypoint-map-marker',
                html: `
                    <div class="waypoint-marker-pin">
                        <span class="waypoint-marker-label">${id}</span>
                    </div>
                `,
                iconSize: [24, 24],
                iconAnchor: [12, 12],
                popupAnchor: [0, -12]
            }),
            zIndexOffset: 1500
        });

        marker.bindPopup(`
            <div style="min-width:200px;font-size:11px;">
                <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;">
                    <strong style="color:#38bdf8;font-size:12px;">📍 ${id}</strong>
                    <span style="font-size:9px;color:#94a3b8;">${new Date().toLocaleTimeString()}</span>
                </div>
                <div><strong>Latitude:</strong> ${lat.toFixed(6)}° <small style="color:#94a3b8;">(${latDms})</small></div>
                <div><strong>Longitude:</strong> ${lng.toFixed(6)}° <small style="color:#94a3b8;">(${lngDms})</small></div>
                <div style="margin-top:6px;padding-top:4px;border-top:1px solid rgba(255,255,255,0.1);display:flex;gap:6px;">
                    <button onclick="navigator.clipboard?.writeText('${lat.toFixed(6)}, ${lng.toFixed(6)}');this.textContent='✓ Copied!';" style="flex:1;background:rgba(56,189,248,0.2);border:1px solid rgba(56,189,248,0.4);color:#38bdf8;padding:3px 6px;border-radius:4px;font-size:10px;cursor:pointer;">Copy Lat, Lon</button>
                </div>
            </div>
        `);

        if (state.waypointLayerGroup) {
            state.waypointLayerGroup.addLayer(marker);
        } else if (state.map) {
            marker.addTo(state.map);
        }

        const wp = {
            id,
            lat,
            lng,
            latDms,
            lngDms,
            timestamp: nowIso,
            marker
        };

        if (!state.capturedWaypoints) state.capturedWaypoints = [];
        state.capturedWaypoints.push(wp);

        updateWaypointUI();
    }

    function updateWaypointUI() {
        const list = document.getElementById('waypointListContainer');
        const badge = document.getElementById('waypointCountBadge');
        const dockCount = document.getElementById('waypointDockCount');
        const pts = state.capturedWaypoints || [];

        if (badge) {
            badge.textContent = pts.length;
            badge.style.display = pts.length > 0 ? 'inline-block' : 'none';
        }
        if (dockCount) {
            dockCount.textContent = `${pts.length} point${pts.length === 1 ? '' : 's'}`;
        }

        if (!list) return;
        if (pts.length === 0) {
            list.innerHTML = `<div class="waypoint-empty-state">No points captured yet.<br>Click any spot on the map to drop a coordinate pin.</div>`;
            return;
        }

        list.innerHTML = pts.map((p, idx) => `
            <div class="waypoint-item" data-wpid="${p.id}">
                <div class="waypoint-item-meta" onclick="state.map?.flyTo([${p.lat}, ${p.lng}], Math.max(state.map.getZoom(), 15), { duration: 0.8 });" style="cursor:pointer;" title="Click to zoom to point">
                    <span class="waypoint-item-badge">${p.id}</span>
                    <div class="waypoint-item-coords">
                        <div>${p.lat.toFixed(6)}°, ${p.lng.toFixed(6)}°</div>
                        <span>${p.latDms} · ${p.lngDms}</span>
                    </div>
                </div>
                <div class="waypoint-item-buttons">
                    <button class="waypoint-item-btn" title="Copy coordinate" onclick="navigator.clipboard?.writeText('${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}'); this.textContent='✓'; setTimeout(() => this.textContent='📋', 1200);">📋</button>
                    <button class="waypoint-item-btn waypoint-item-btn--delete" title="Remove point" onclick="removeSingleWaypoint('${p.id}')">✕</button>
                </div>
            </div>
        `).join('');

        // Auto-scroll to latest point
        list.scrollTop = list.scrollHeight;
    }

    window.removeSingleWaypoint = function(id) {
        if (!state.capturedWaypoints) return;
        const idx = state.capturedWaypoints.findIndex(w => w.id === id);
        if (idx !== -1) {
            const [removed] = state.capturedWaypoints.splice(idx, 1);
            if (removed.marker) {
                removed.marker.remove();
            }
            updateWaypointUI();
        }
    };

    function copyAllWaypoints() {
        const pts = state.capturedWaypoints || [];
        if (pts.length === 0) {
            alert('No coordinates captured to copy. Click spots on the map first.');
            return;
        }

        const lines = [
            `# NIGER DELTA CAPTURED COORDINATES`,
            `# Generated: ${new Date().toISOString()}`,
            `# Total Points: ${pts.length}`,
            ``,
            `# --- Decimal Coordinates (Latitude, Longitude) ---`,
            ...pts.map(p => `${p.id}: ${p.lat.toFixed(6)}, ${p.lng.toFixed(6)} (${p.latDms}, ${p.lngDms})`),
            ``,
            `# --- Raw CSV Format ---`,
            `Latitude,Longitude,Point_ID`,
            ...pts.map(p => `${p.lat.toFixed(6)},${p.lng.toFixed(6)},${p.id}`)
        ].join('\n');

        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(lines).then(() => {
                showCopyFeedback();
            }).catch(() => fallbackCopy(lines));
        } else {
            fallbackCopy(lines);
        }
    }

    function fallbackCopy(text) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
            document.execCommand('copy');
            showCopyFeedback();
        } catch (_) {}
        document.body.removeChild(ta);
    }

    function showCopyFeedback() {
        const btn = document.getElementById('btnCopyAllWaypoints');
        if (btn) {
            const orig = btn.innerHTML;
            btn.innerHTML = '<span>✓ Copied!</span>';
            btn.style.background = 'rgba(34, 197, 94, 0.25)';
            btn.style.color = '#4ade80';
            setTimeout(() => {
                btn.innerHTML = orig;
                btn.style.background = '';
                btn.style.color = '';
            }, 1800);
        }
    }

    function exportWaypointsCsv() {
        const pts = state.capturedWaypoints || [];
        if (pts.length === 0) {
            alert('No coordinates captured to export. Click spots on the map first.');
            return;
        }

        const header = ['Point_ID', 'Latitude', 'Longitude', 'Latitude_DMS', 'Longitude_DMS', 'Captured_UTC', 'Nearest_Infrastructure', 'Notes'];
        const rows = pts.map(p => {
            const nearest = typeof distanceToPipelineKm === 'function' ? `Corridor offset ~${distanceToPipelineKm([p.lng, p.lat]).toFixed(2)} km` : '';
            return [
                p.id,
                p.lat.toFixed(6),
                p.lng.toFixed(6),
                `"${p.latDms}"`,
                `"${p.lngDms}"`,
                p.timestamp,
                `"${nearest}"`,
                '""'
            ].join(',');
        });

        const csvContent = [header.join(','), ...rows].join('\r\n');
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const nowStr = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
        const filename = `niger_delta_waypoints_${nowStr}.csv`;

        const link = document.createElement('a');
        const url = URL.createObjectURL(blob);
        link.setAttribute('href', url);
        link.setAttribute('download', filename);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    }

    function clearAllWaypoints() {
        if (!state.capturedWaypoints || state.capturedWaypoints.length === 0) return;
        if (state.capturedWaypoints.length > 3 && !confirm('Are you sure you want to clear all captured coordinates?')) {
            return;
        }
        (state.capturedWaypoints || []).forEach(p => {
            if (p.marker) p.marker.remove();
        });
        state.capturedWaypoints = [];
        updateWaypointUI();
    }

    // ═════════════════════════════════════════════════════════
    // DAILY TACTICAL BRIEFING & SELF-AUDIT CONTROLLER
    // ═════════════════════════════════════════════════════════
    let _latestBriefingData = null;

    function initDailyBriefing() {
        const btnBriefing = document.getElementById('btnDailyBriefing');
        const btnAudit = document.getElementById('btnSelfAudit');
        const modal = document.getElementById('tacticalBriefingModal');
        const btnClose = document.getElementById('btnCloseBriefingModal');
        const btnDone = document.getElementById('btnDoneBriefingModal');
        const btnExport = document.getElementById('btnExportBriefingJson');

        const closeModal = () => { if (modal) modal.style.display = 'none'; };

        btnClose?.addEventListener('click', closeModal);
        btnDone?.addEventListener('click', closeModal);
        modal?.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });

        btnExport?.addEventListener('click', () => {
            if (!_latestBriefingData) return;
            const blob = new Blob([JSON.stringify(_latestBriefingData, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `oilwatch-tactical-briefing-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            URL.revokeObjectURL(url);
        });

        btnBriefing?.addEventListener('click', () => openDailyBriefing(false));
        btnAudit?.addEventListener('click', () => openDailyBriefing(true));
    }

    async function openDailyBriefing(focusOnAudit = false) {
        const modal = document.getElementById('tacticalBriefingModal');
        const body = document.getElementById('briefingModalBody');
        const genTime = document.getElementById('briefingGenTime');
        const auditBadge = document.getElementById('briefingAuditBadge');
        if (!modal || !body) return;

        modal.style.display = 'flex';
        body.innerHTML = `<div style="text-align:center; padding:50px; color:#94a3b8;"><div style="font-size:24px; margin-bottom:10px;">⏳</div>Compiling multi-sensor tactical briefing & self-audit query…</div>`;

        try {
            const resp = await fetch('/api/daily-briefing');
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            _latestBriefingData = data;

            if (genTime) genTime.textContent = new Date(data.generated_at).toLocaleTimeString();
            if (auditBadge) {
                const isPassed = data.audit_engine?.status === 'PASSED';
                auditBadge.textContent = `Audit: ${data.audit_engine?.status || 'VERIFIED'}`;
                auditBadge.style.background = isPassed ? 'rgba(16,185,129,0.2)' : 'rgba(245,158,11,0.2)';
                auditBadge.style.color = isPassed ? '#34d399' : '#fbbf24';
                auditBadge.style.borderColor = isPassed ? 'rgba(16,185,129,0.4)' : 'rgba(245,158,11,0.4)';
            }

            renderBriefingContent(body, data, focusOnAudit);
        } catch (err) {
            body.innerHTML = `<div style="padding:30px; color:#ef4444; text-align:center;">Failed to load tactical briefing: ${escapeHtml(err.message)}</div>`;
        }
    }

    function renderBriefingContent(container, data, focusOnAudit) {
        const audit = data.audit_engine || {};
        const stats = audit.statistics || {};
        const wind = data.wind_dynamics_24h || {};
        const targets = data.tactical_targets || [];

        let targetsHtml = '';
        if (targets.length === 0) {
            targetsHtml = `<tr><td colspan="6" style="padding:14px; text-align:center; color:#64748b;">No high-priority tactical anomalies within active 24h window.</td></tr>`;
        } else {
            targetsHtml = targets.map(t => {
                const isUrgent = t.priority === 'URGENT';
                const badgeColor = isUrgent ? '#ef4444' : '#f59e0b';
                const badgeBg = isUrgent ? 'rgba(239,68,68,0.15)' : 'rgba(245,158,11,0.15)';
                return `
                <tr style="border-bottom:1px solid rgba(255,255,255,0.05); font-size:11px;">
                    <td style="padding:8px 10px; font-weight:700; color:#38bdf8;">${escapeHtml(t.target_id)}</td>
                    <td style="padding:8px 10px; color:#e2e8f0;">
                        <div><strong>${escapeHtml(t.site)}</strong></div>
                        <small style="color:#64748b;">${escapeHtml(t.classification)}</small>
                    </td>
                    <td style="padding:8px 10px; color:#cbd5e1; font-family:monospace;">${t.coordinates.lat.toFixed(4)}°, ${t.coordinates.lon.toFixed(4)}°</td>
                    <td style="padding:8px 10px; color:#f8fafc; font-weight:600;">${t.frp_mw} MW</td>
                    <td style="padding:8px 10px;">
                        <span style="padding:2px 6px; border-radius:3px; background:${badgeBg}; color:${badgeColor}; font-weight:700; font-size:10px;">${t.priority}</span>
                    </td>
                    <td style="padding:8px 10px;">
                        <button class="briefing-fly-btn" data-lat="${t.coordinates.lat}" data-lon="${t.coordinates.lon}" style="background:#2563eb; border:none; color:#fff; border-radius:4px; padding:3px 8px; cursor:pointer; font-size:10px; font-weight:600;">Fly to</button>
                    </td>
                </tr>`;
            }).join('');
        }

        container.innerHTML = `
            <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:10px;">
                <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.06); border-radius:8px; padding:10px 12px;">
                    <div style="color:#94a3b8; font-size:10px; text-transform:uppercase;">Self-Audit Checked</div>
                    <div style="font-size:18px; font-weight:700; color:#38bdf8; margin-top:4px;">${audit.total_audited || 0}</div>
                    <small style="color:#10b981; font-size:10px;">${audit.violations_corrected || 0} misattributions corrected</small>
                </div>
                <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.06); border-radius:8px; padding:10px 12px;">
                    <div style="color:#94a3b8; font-size:10px; text-transform:uppercase;">Facility Flares (&le;1km)</div>
                    <div style="font-size:18px; font-weight:700; color:#10b981; margin-top:4px;">${stats.facility_operational_flares || 0}</div>
                    <small style="color:#64748b; font-size:10px;">Verified operational battery limits</small>
                </div>
                <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.06); border-radius:8px; padding:10px 12px;">
                    <div style="color:#94a3b8; font-size:10px; text-transform:uppercase;">Pipeline ROW Anomalies</div>
                    <div style="font-size:18px; font-weight:700; color:#f59e0b; margin-top:4px;">${stats.pipeline_corridor_anomalies || 0}</div>
                    <small style="color:#f59e0b; font-size:10px;">Corridor right-of-way alerts</small>
                </div>
                <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.06); border-radius:8px; padding:10px 12px;">
                    <div style="color:#94a3b8; font-size:10px; text-transform:uppercase;">Cawthorne Creek Watch</div>
                    <div style="font-size:18px; font-weight:700; color:#ef4444; margin-top:4px;">${stats.cawthorne_creek_detections || 0}</div>
                    <small style="color:#64748b; font-size:10px;">Creek water thermal surveillance</small>
                </div>
            </div>

            <div style="background:rgba(15,23,42,0.6); border:1px solid rgba(255,255,255,0.08); border-radius:8px; padding:14px;">
                <h4 style="margin:0 0 10px; font-size:12px; color:#38bdf8; display:flex; align-items:center; gap:6px;">
                    <span>💨 24-Hour Wind Dynamics & UAV Flight Operations</span>
                </h4>
                <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; font-size:11px;">
                    <div style="background:rgba(255,255,255,0.02); padding:10px; border-radius:6px; border:1px solid rgba(255,255,255,0.04);">
                        <strong style="color:#f8fafc;">Niger Delta Coastal Sector</strong>
                        <div style="margin-top:4px; color:#94a3b8;">Surface Flow: <span style="color:#cbd5e1;">${wind.niger_delta_coastal?.surface_flow || 'SW Monsoon'}</span></div>
                        <div style="color:#94a3b8;">Vector: <span style="color:#f59e0b; font-weight:600;">${wind.niger_delta_coastal?.direction_deg || 225}° (${wind.niger_delta_coastal?.cardinal || 'SW'}) @ ${wind.niger_delta_coastal?.speed_mps || 3.8} m/s</span> (Gusts ${wind.niger_delta_coastal?.gusts_mps || 6.2} m/s)</div>
                        <div style="color:#94a3b8;">Plume Dispersion: <span style="color:#cbd5e1;">Blowing toward ${wind.niger_delta_coastal?.plume_dispersion || 'North-East'}</span></div>
                        <div style="margin-top:4px; color:#10b981; font-weight:600;">Pilot Guidance: ${wind.niger_delta_coastal?.recommended_uav_azimuth || 'Ingress upwind'}</div>
                    </div>
                    <div style="background:rgba(255,255,255,0.02); padding:10px; border-radius:6px; border:1px solid rgba(255,255,255,0.04);">
                        <strong style="color:#f8fafc;">Northern AKK Pipeline Sector</strong>
                        <div style="margin-top:4px; color:#94a3b8;">Surface Flow: <span style="color:#cbd5e1;">${wind.northern_akk_corridor?.surface_flow || 'NE Harmattan'}</span></div>
                        <div style="color:#94a3b8;">Vector: <span style="color:#f59e0b; font-weight:600;">${wind.northern_akk_corridor?.direction_deg || 45}° (${wind.northern_akk_corridor?.cardinal || 'NE'}) @ ${wind.northern_akk_corridor?.speed_mps || 2.6} m/s</span></div>
                        <div style="color:#94a3b8;">Plume Dispersion: <span style="color:#cbd5e1;">Blowing toward ${wind.northern_akk_corridor?.plume_dispersion || 'South-West'}</span></div>
                        <div style="margin-top:4px; color:#10b981; font-weight:600;">Pilot Guidance: ${wind.northern_akk_corridor?.recommended_uav_azimuth || 'Ingress upwind'}</div>
                    </div>
                </div>
            </div>

            <div style="background:rgba(15,23,42,0.6); border:1px solid rgba(255,255,255,0.08); border-radius:8px; padding:14px;">
                <h4 style="margin:0 0 10px; font-size:12px; color:#f59e0b; display:flex; align-items:center; justify-content:space-between;">
                    <span>🎯 Tactical Action Triggers for Field Patrols & Pilots</span>
                    <small style="color:#94a3b8; font-weight:normal;">Strict 90th percentile verified · ${targets.length} targets active</small>
                </h4>
                <div style="overflow-x:auto;">
                    <table style="width:100%; border-collapse:collapse; text-align:left;">
                        <thead>
                            <tr style="border-bottom:1px solid rgba(255,255,255,0.1); color:#94a3b8; font-size:10px; text-transform:uppercase;">
                                <th style="padding:6px 10px;">ID</th>
                                <th style="padding:6px 10px;">Asset / Sector</th>
                                <th style="padding:6px 10px;">Coordinates</th>
                                <th style="padding:6px 10px;">FRP</th>
                                <th style="padding:6px 10px;">Priority</th>
                                <th style="padding:6px 10px;">Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${targetsHtml}
                        </tbody>
                    </table>
                </div>
            </div>
        `;

        container.querySelectorAll('.briefing-fly-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                const lat = parseFloat(btn.dataset.lat);
                const lon = parseFloat(btn.dataset.lon);
                if (Number.isFinite(lat) && Number.isFinite(lon) && state.map) {
                    const modal = document.getElementById('tacticalBriefingModal');
                    if (modal) modal.style.display = 'none';
                    state.map.setView([lat, lon], 14, { animate: true });
                }
            });
        });
    }

    const PIPELINE_SCAN_VERSION = 2;

    function loadPipelineScanQueue() {
        try {
            const rows = JSON.parse(localStorage.getItem('oilwatch:pipeline-scan-queue') || '[]');
            const cutoff = Date.now() - 24 * 60 * 60 * 1000;
            return Array.isArray(rows) ? rows.filter(row => row.schemaVersion === PIPELINE_SCAN_VERSION && new Date(row.time).getTime() >= cutoff).slice(0, 1440) : [];
        } catch (_) {
            return [];
        }
    }

    function queuePipelineScan(recentCandidates) {
        const scanMinute = Math.floor(Date.now() / 60000);
        const scanId = `corridor-${scanMinute}`;
        if (state.pipelineScanQueue.some(row => row.scanId === scanId)) return;
        const top = state.pipelineAlerts[0];
        if (!top) return;
        const row = {
            schemaVersion:PIPELINE_SCAN_VERSION,
            scanId,
            time:new Date().toISOString(),
            site:top.site,
            severity:top.severity,
            message:'Anomaly detected near pipeline corridor — review required',
            evidence:`${top.distanceKm.toFixed(2)} km from corridor · ${top.frp.toFixed(1)} MW FRP · ${top.confidence} confidence · ${top.repeatCount} nearby detections`,
        };
        state.pipelineScanQueue.unshift(row);
        state.pipelineScanQueue = state.pipelineScanQueue.filter(item => new Date(item.time).getTime() >= Date.now() - 86400000).slice(0, 1440);
        try { localStorage.setItem('oilwatch:pipeline-scan-queue', JSON.stringify(state.pipelineScanQueue)); } catch (_) {}
    }

    function queuePipelineScanFailure(message) {
        const scanMinute = Math.floor(Date.now() / 60000);
        const scanId = `corridor-${scanMinute}`;
        if (state.pipelineScanQueue.some(row => row.scanId === scanId)) return;
        state.pipelineScanQueue.unshift({
            schemaVersion:PIPELINE_SCAN_VERSION,
            scanId,
            time:new Date().toISOString(),
            site:'Nigeria pipeline corridor screen',
            severity:'warning',
            message:'VIIRS scan could not be completed',
            evidence:String(message || 'VIIRS service unavailable; the next one-minute scan will retry.'),
        });
        state.pipelineScanQueue = state.pipelineScanQueue.filter(item => new Date(item.time).getTime() >= Date.now() - 86400000).slice(0, 1440);
        try { localStorage.setItem('oilwatch:pipeline-scan-queue', JSON.stringify(state.pipelineScanQueue)); } catch (_) {}
        renderAlertsFeed();
    }

    // ─── Status Color Utilities ─────────────────────────────
    const STATUS_COLORS = {
        normal:   { fill: '#10b981', glow: 'rgba(16,185,129,0.5)', radius: 8 },
        warning:  { fill: '#f59e0b', glow: 'rgba(245,158,11,0.5)', radius: 10 },
        critical: { fill: '#ef4444', glow: 'rgba(239,68,68,0.6)',  radius: 12 },
        insufficient_data: { fill: '#64748b', glow: 'rgba(100,116,139,0.35)', radius: 7 },
    };

    // Pipeline style map (thicker and high visibility)
    const PIPELINE_STYLES = {
        crude_oil:        { color: '#e8792e', weight: 4.2, dashArray: null, opacity: 0.96 },
        natural_gas:      { color: '#168bd2', weight: 4.2, dashArray: null, opacity: 0.96 },
        refined_products: { color: '#2ead72', weight: 4.2, dashArray: null, opacity: 0.96 },
        pipeline_unspecified_liquid: { color: '#d94b68', weight: 4.2, dashArray: null, opacity: 0.94 },
    };

    // ─── Facility type classification ────────────────────────
    // Classifies each monitored site as refinery, oilwell, terminal, or fpso.
    // Keywords matched case-insensitively against site name.
    const FACILITY_TYPES = {
        refinery: {
            icon: 'assets/icon-refinery.jpg',
            label: 'Refinery',
            keywords: ['refinery', 'dangote', 'warri', 'kaduna', 'port harcourt'],
        },
        terminal: {
            icon: 'assets/icon-refinery.jpg',
            label: 'Export Terminal',
            keywords: ['terminal', 'lng', 'export', 'bonny', 'forcados', 'escravos', 'brass', 'qua iboe', 'eket'],
        },
        fpso: {
            icon: 'assets/icon-oilwell.jpg',
            label: 'FPSO / Offshore',
            keywords: ['fpso', 'offshore', 'bonga', 'agbami', 'egina', 'erha', 'usan'],
        },
        flowstation: {
            icon: 'assets/icon-oilwell.jpg',
            label: 'Flow Station & Gas Plant',
            keywords: ['flow station', 'flowstation', 'gas plant', 'integrated plant', 'processing', 'obagi', 'nembe', 'gbaran', 'bomu', 'utorogu', 'oben', 'ob-ob', 'jones creek', 'odidi', 'batan', 'soku', 'ekulama', 'awoba', 'belema', 'cawthorne', 'santa barbara'],
        },
        oilwell: {
            icon: 'assets/icon-oilwell.jpg',
            label: 'Oil Well / Wellhead',
            keywords: ['wellhead', 'well', 'tantita'],
        },
    };

    function classifyFacility(name) {
        const lower = (name || '').toLowerCase();
        for (const [type, info] of Object.entries(FACILITY_TYPES)) {
            if (info.keywords.some(kw => lower.includes(kw))) return { type, ...info };
        }
        return { type: 'oilwell', ...FACILITY_TYPES.oilwell };
    }

    // ═════════════════════════════════════════════════════════
    // INITIALIZATION
    // ═════════════════════════════════════════════════════════
    document.addEventListener('DOMContentLoaded', () => {
        initEmbedMode();
        initClock();
        initMap();
        initEmbedApi();
        initChart();
        loadData();
        initRefreshCycle();
        initMapControls();
        loadRigRegistry();
        loadOmlRegistry();
        initWorkbenchBar();
        initCopilot();
        initThermalTimelineWidget();
        initAnomalyAudio();
        initMissionPlanner();
        initPanelWorkspace();
        initAoiFocusTool();
        initWaypointCaptureTool();
        initDailyBriefing();
        BandwidthEngine.start();
        document.body.classList.add('data-collapsed');
        // Boot directly into 3D orbital globe landing
        activateOrbitIntro();

        // Mark loaded
        document.body.classList.add('loaded');
        emitHostEvent('bornebit:ready', { version:'1.1.0', capabilities:['embed','incident-zones','kml','shapefile','frp-extremes'] });
    });

    function initEmbedApi() {
        window.BornebitSpatial = Object.freeze({
            version:'1.1.0',
            setView:(lat, lon, zoom = 8) => state.map?.setView([Number(lat), Number(lon)], Number(zoom)),
            setBasemap:selectBasemap,
            openPlanner:openThermalBuffer,
            analyze:runThermalBuffer,
            getSelection:() => state.thermalGeometry ? { geometry:structuredClone(state.thermalGeometry), radiusKm:state.thermalRadiusKm } : null,
        });
    }

    function updateOrbitIntroStats() {
        const assets = document.getElementById('orbitAssetCount');
        const thermal = document.getElementById('orbitThermalCount');
        const status = document.getElementById('orbitDataStatus');
        if (assets) assets.textContent = state.data?.sites?.length ?? '—';
        if (thermal) thermal.textContent = state.liveViirsGeojson?.features?.length ?? '—';
        if (status) status.textContent = state.liveViirsGeojson ? 'LIVE' : 'LINKING';
    }

    function activateOrbitIntro() {
        const intro = document.getElementById('orbitIntro');
        if (!intro) return;
        document.body.classList.add('orbit-intro-active');
        intro.hidden = false;
        updateOrbitIntroStats();
        const button = document.getElementById('btnEnter2dOperations');
        if (button) {
            button.onclick = exitOrbitIntro;
        }
        window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' || e.key === ' ' || e.key === 'Enter') {
                if (document.body.classList.contains('orbit-intro-active')) exitOrbitIntro();
            }
        }, { once: false });
        const clock = document.getElementById('orbitClock');
        if (clock && !clock.dataset.bound) {
            clock.dataset.bound = 'true';
            const tick = () => { clock.textContent = new Date().toISOString().slice(11, 19); };
            tick();
            setInterval(tick, 1000);
        }
        setTimeout(() => {
            window.dispatchEvent(new Event('resize'));
        }, 50);
    }

    function exitOrbitIntro() {
        document.body.classList.remove('orbit-intro-active');
        const intro = document.getElementById('orbitIntro');
        if (intro) intro.hidden = true;
        if (state.is3d) toggle3dMap();
        state.map?.invalidateSize();
        // Enter operations at a useful street/asset context without changing
        // the current centre or triggering a data reload.
        if (state.map) {
            const deltaCentre = L.latLngBounds(CONFIG.nigerDeltaBounds).getCenter();
            state.map.setView(deltaCentre, 8, { animate: true });
        }
    }

    function initEmbedMode() {
        const params = new URLSearchParams(location.search);
        const embedded = params.get('embed') === '1' || location.pathname.startsWith('/embed');
        if (!embedded) return;
        document.body.classList.add('embed-mode');
        const requestedOrigin = params.get('parentOrigin');
        try { state.embedOrigin = requestedOrigin ? new URL(requestedOrigin).origin : '*'; } catch (_) { state.embedOrigin = '*'; }
        window.addEventListener('message', event => {
            if (state.embedOrigin !== '*' && event.origin !== state.embedOrigin) return;
            const message = event.data || {};
            if (message.type === 'bornebit:set-view' && Array.isArray(message.center)) state.map?.setView(message.center, Number(message.zoom) || 8);
            if (message.type === 'bornebit:set-basemap') selectBasemap(message.value);
            if (message.type === 'bornebit:open-planner') openThermalBuffer();
        });
    }

    function emitHostEvent(type, detail = {}) {
        if (!document.body.classList.contains('embed-mode') || window.parent === window) return;
        window.parent.postMessage({ source:'bornebit-spatial', type, detail }, state.embedOrigin || '*');
    }

    function initAnomalyAudio() {
        const unlock = () => {
            const AudioContextClass = window.AudioContext || window.webkitAudioContext;
            if (!AudioContextClass) return;
            state.anomalyAudioContext ||= new AudioContextClass();
            if (state.anomalyAudioContext.state === 'suspended') state.anomalyAudioContext.resume().catch(() => {});
        };
        document.addEventListener('pointerdown', unlock, { once:true, passive:true });
        document.addEventListener('keydown', unlock, { once:true });
    }

    function startAnomalyAlarm(statusElement) {
        clearTimeout(state.anomalyAlarmTimer);
        statusElement.classList.remove('map-alert-status--shaking');
        void statusElement.offsetWidth;
        statusElement.classList.add('map-alert-status--shaking');
        state.anomalyAlarmTimer = setTimeout(() => statusElement.classList.remove('map-alert-status--shaking'), 10000);

        const context = state.anomalyAudioContext;
        if (!context || context.state !== 'running') return;
        const alarmStart = context.currentTime;
        for (let second = 0; second < 10; second += 1) {
            const oscillator = context.createOscillator();
            const gain = context.createGain();
            oscillator.type = 'square';
            oscillator.frequency.setValueAtTime(second % 2 ? 740 : 880, alarmStart + second);
            gain.gain.setValueAtTime(0.0001, alarmStart + second);
            gain.gain.exponentialRampToValueAtTime(0.12, alarmStart + second + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, alarmStart + second + 0.42);
            oscillator.connect(gain).connect(context.destination);
            oscillator.start(alarmStart + second);
            oscillator.stop(alarmStart + second + 0.45);
        }
    }

    // ─── Clock ──────────────────────────────────────────────
    function initClock() {
        const clockEl = document.getElementById('clockTime');
        function tick() {
            const now = new Date();
            clockEl.textContent = now.toLocaleTimeString('en-GB', { hour12: false });
        }
        tick();
        setInterval(tick, 1000);
    }

    // ─── Map Controls ───────────────────────────────────────
    function initMapControls() {
        const refreshBtn = document.getElementById('btnMapRefresh');
        if (refreshBtn) {
            refreshBtn.addEventListener('click', () => {
                refreshBtn.style.transform = 'rotate(360deg)';
                refreshBtn.style.transition = 'transform 0.6s ease';
                setTimeout(() => {
                    refreshBtn.style.transform = '';
                    refreshBtn.style.transition = '';
                }, 600);
                loadData();
            });
        }

        const fullscreenBtn = document.getElementById('btnMapFullscreen');
        if (fullscreenBtn) {
            fullscreenBtn.addEventListener('click', () => {
                const panel = document.getElementById('mapPanel');
                if (!document.fullscreenElement) {
                    panel.requestFullscreen?.();
                } else {
                    document.exitFullscreen?.();
                }
            });
        }

        document.getElementById('btnMap3d')?.addEventListener('click', activateOrbitIntro);
        document.getElementById('btnGoogleStreetView')?.addEventListener('click', toggleGooglePegman);
        document.getElementById('btnExitStreetView')?.addEventListener('click', exitStreetView);
        document.getElementById('btnResetPanels')?.addEventListener('click', resetPanelWorkspace);
        document.getElementById('btnPrintMap')?.addEventListener('click', printCartographicMap);
        document.getElementById('btnElevation')?.addEventListener('click', toggleElevationDrawing);
        document.getElementById('btnAmfatCompare')?.addEventListener('click', toggleAmfatComparison);
        document.getElementById('btnAmfatClose')?.addEventListener('click', disableAmfatComparison);
        document.getElementById('amfatBlend')?.addEventListener('input', updateAmfatBlend);
        document.getElementById('btnElevationDraw')?.addEventListener('click', toggleElevationDrawing);
        document.getElementById('btnElevationClear')?.addEventListener('click', clearElevationLine);
        document.getElementById('btnElevationCsv')?.addEventListener('click', exportElevationCsv);
        document.getElementById('btnElevationClose')?.addEventListener('click', clearElevationProfile);
        document.getElementById('btnThermalClose')?.addEventListener('click', () => document.getElementById('thermalBuffer').hidden = true);
        document.getElementById('btnPlaceThermal')?.addEventListener('click', beginThermalPlacement);
        document.getElementById('btnRunThermal')?.addEventListener('click', runThermalBuffer);
        document.getElementById('btnThermalClear')?.addEventListener('click', clearThermalBuffer);
        document.getElementById('btnThermalCsv')?.addEventListener('click', () => exportThermal('csv'));
        document.getElementById('btnThermalGeojson')?.addEventListener('click', () => exportThermal('geojson'));
        document.getElementById('pipelineFile')?.addEventListener('change', importPipelineFile);
        document.querySelectorAll('[data-radius]').forEach(button => button.addEventListener('click', () => selectThermalRadius(button)));
        document.getElementById('coordinateSearch')?.addEventListener('submit', flyToCoordinate);
        document.getElementById('btnToggleLayers')?.addEventListener('click', () => {
            document.body.classList.remove('map-focus-mode');
            document.body.classList.toggle('layers-collapsed');
            setTimeout(() => state.map?.invalidateSize(), 280);
        });
        document.getElementById('btnLayersClose')?.addEventListener('click', () => {
            document.body.classList.add('layers-collapsed');
            setTimeout(() => state.map?.invalidateSize(), 280);
        });
        const toggleData = () => {
            document.body.classList.remove('map-focus-mode');
            document.body.classList.toggle('data-collapsed');
            setTimeout(() => state.map?.invalidateSize(), 280);
        };
        document.getElementById('btnToggleData')?.addEventListener('click', toggleData);
        document.getElementById('btnDataDrawer')?.addEventListener('click', toggleData);
        document.getElementById('mapFocus')?.addEventListener('change', event => focusMapArea(event.target.value));
        document.getElementById('basemapSelect')?.addEventListener('change', event => selectBasemap(event.target.value));
        document.querySelectorAll('[data-layer]').forEach(input => input.addEventListener('change', () => toggleWorkspaceLayer(input)));
        document.getElementById('btnRigRegistry')?.addEventListener('click', () => {
            state.showingRigs = !state.showingRigs;
            state.showingOmls = false;
            document.getElementById('btnOmlRegistry')?.classList.remove('map-mode-btn--active');
            document.getElementById('btnRigRegistry')?.classList.toggle('map-mode-btn--active', state.showingRigs);
            if (state.showingRigs) renderRigRegistry(); else renderSiteList(state.data.sites);
        });
        document.getElementById('btnOmlRegistry')?.addEventListener('click', () => {
            state.showingOmls = !state.showingOmls;
            state.showingRigs = false;
            document.getElementById('btnRigRegistry')?.classList.remove('map-mode-btn--active');
            document.getElementById('btnOmlRegistry')?.classList.toggle('map-mode-btn--active', state.showingOmls);
            if (state.showingOmls) renderOmlRegistry(); else renderSiteList(state.data.sites);
        });
        // Symbology Line Style & Font Scale Listeners
        const updateLineStyle = () => {
            if (state.thermalSketch) {
                const style = getSelectedLineStyle();
                state.thermalSketch.setStyle?.(style);
            }
        };
        document.getElementById('toolLinePattern')?.addEventListener('change', updateLineStyle);
        document.getElementById('toolLineWidth')?.addEventListener('change', updateLineStyle);
        document.getElementById('toolLineColor')?.addEventListener('input', updateLineStyle);

        const onFontScaleChange = (scale) => applySymbologyFontScale(scale);
        document.getElementById('sidecarFontScale')?.addEventListener('change', e => onFontScaleChange(e.target.value));
        document.getElementById('toolsFontScale')?.addEventListener('change', e => onFontScaleChange(e.target.value));

        let savedFontScale = 'normal';
        try { savedFontScale = localStorage.getItem('bornebit:symbologyFontScale') || 'normal'; } catch (_) {}
        applySymbologyFontScale(savedFontScale);

        document.querySelectorAll('[data-pane-target]').forEach(button => button.addEventListener('click', () => {
            document.getElementById(button.dataset.paneTarget).hidden = false;
            document.querySelectorAll('[data-pane-target]').forEach(item => item.classList.toggle('is-active', item === button));
            document.getElementById(button.dataset.paneTarget)?.scrollIntoView({ behavior:'smooth', block:'start' });
        }));
        ['alertsPanel', 'siteListPanel', 'chartPanel'].forEach(id => {
            const panel = document.getElementById(id);
            const close = document.createElement('button');
            close.type = 'button'; close.className = 'neon-panel-close';
            close.textContent = '×';
            close.setAttribute('aria-label', `Close ${id === 'alertsPanel' ? 'alerts' : id === 'siteListPanel' ? 'assets' : 'temperature chart'}`);
            close.onclick = () => { panel.hidden = true; };
            panel.querySelector('.panel__header').append(close);
        });
        document.getElementById('btnToggleData')?.addEventListener('click', () => {
            ['alertsPanel', 'siteListPanel', 'chartPanel'].forEach(id => { document.getElementById(id).hidden = false; });
        });
        window.lucide?.createIcons();
    }

    function applySymbologyFontScale(scaleKey) {
        const scaleMap = {
            compact: '0.85',
            normal: '1',
            large: '1.35',
            xlarge: '1.7'
        };
        const scale = scaleMap[scaleKey] || '1';
        document.documentElement.style.setProperty('--symbology-scale', scale);
        
        const sidecarSelect = document.getElementById('sidecarFontScale');
        const toolsSelect = document.getElementById('toolsFontScale');
        if (sidecarSelect && sidecarSelect.value !== scaleKey) sidecarSelect.value = scaleKey;
        if (toolsSelect && toolsSelect.value !== scaleKey) toolsSelect.value = scaleKey;
        try { localStorage.setItem('bornebit:symbologyFontScale', scaleKey); } catch (_) {}
    }

    function requestGoogleMapsKey(forcePrompt = false) {
        let key = '';
        try { key = localStorage.getItem('oilwatch:google-maps-browser-key') || ''; } catch (_) {}
        if (key && !forcePrompt) return Promise.resolve(key);
        return new Promise(resolve => {
            const dialog = document.getElementById('googleKeyDialog');
            const input = document.getElementById('googleKeyInput');
            const error = document.getElementById('googleKeyError');
            const save = document.getElementById('btnGoogleKeySave');
            const clear = document.getElementById('btnGoogleKeyClear');
            const cancel = document.getElementById('btnGoogleKeyCancel');
            
            if (!dialog) return resolve('');
            dialog.hidden = false;
            error.textContent = '';
            input.value = key || '';
            requestAnimationFrame(() => input.focus());

            const finish = value => {
                dialog.hidden = true;
                if (save) save.onclick = null;
                if (clear) clear.onclick = null;
                if (cancel) cancel.onclick = null;
                input.onkeydown = null;
                resolve(value);
            };

            const submit = () => {
                const value = input.value.trim();
                if (!value) {
                    error.textContent = 'Please enter a Google Maps JavaScript API key.';
                    return;
                }
                try { localStorage.setItem('oilwatch:google-maps-browser-key', value); } catch (_) {}
                finish(value);
            };

            if (save) save.onclick = submit;
            if (clear) clear.onclick = () => {
                try { localStorage.removeItem('oilwatch:google-maps-browser-key'); } catch (_) {}
                input.value = '';
                error.textContent = 'Stored API key removed.';
            };
            if (cancel) cancel.onclick = () => finish('');
            input.onkeydown = event => {
                if (event.key === 'Enter') submit();
                if (event.key === 'Escape') finish('');
            };
        });
    }

    async function loadGoogleMapsApi(forcePrompt = false) {
        if (window.google?.maps && !forcePrompt) return Promise.resolve(window.google.maps);
        if (state.googleMapsPromise && !forcePrompt) return state.googleMapsPromise;
        const key = await requestGoogleMapsKey(forcePrompt);
        if (!key) {
            state.googleMapsPromise = null;
            return Promise.reject(new Error('Google Maps API key is required to launch native Pegman & Street View.'));
        }
        state.googleMapsPromise = new Promise((resolve, reject) => {
            const callback = `oilwatchGoogleMapsReady_${Date.now()}`;
            window[callback] = () => {
                delete window[callback];
                resolve(window.google.maps);
            };
            const existingScript = document.getElementById('googleMapsApiScript');
            if (existingScript) existingScript.remove();

            const script = document.createElement('script');
            script.id = 'googleMapsApiScript';
            script.async = true;
            script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&callback=${callback}&v=weekly&loading=async`;
            script.onerror = () => {
                delete window[callback];
                state.googleMapsPromise = null;
                reject(new Error('Failed to load Google Maps. Please verify your API key and billing settings.'));
            };
            document.head.appendChild(script);
        });
        return state.googleMapsPromise;
    }

    async function showGoogleMap(options = {}) {
        const container = document.getElementById('googleMap');
        const status = document.getElementById('googleMapStatus');
        const select = document.getElementById('basemapSelect');
        if (status) {
            status.hidden = false;
            status.innerHTML = '<span>Loading Google Satellite & Pegman…</span>';
        }
        try {
            const maps = await loadGoogleMapsApi(options.forceKeyPrompt);
            const centre = state.map?.getCenter() || { lat:6.5, lng:7.5 };
            const zoom = Math.round(state.map?.getZoom() || 8);
            if (container) container.hidden = false;
            document.getElementById('mapContainer')?.classList.add('google-map-active');
            document.getElementById('btnGoogleStreetView')?.classList.add('map-mode-btn--active');
            if (select) select.value = 'google';

            if (!state.googleMap) {
                state.googleMap = new maps.Map(container, {
                    center: { lat:Number(centre.lat), lng:Number(centre.lng) },
                    zoom: zoom,
                    mapTypeId: 'hybrid',
                    streetViewControl: true,
                    mapTypeControl: true,
                    fullscreenControl: false,
                    scaleControl: true,
                    gestureHandling: 'greedy',
                    clickableIcons: true,
                    tilt: 0,
                });

                // Attach StreetView Panorama listeners
                const panorama = state.googleMap.getStreetView();
                if (panorama) {
                    panorama.addListener('visible_changed', () => {
                        const isVisible = panorama.getVisible();
                        const mapContainer = document.getElementById('mapContainer');
                        if (mapContainer) mapContainer.classList.toggle('google-streetview-active', isVisible);
                        const hud = document.getElementById('streetViewHud');
                        if (hud) hud.hidden = !isVisible;
                        if (isVisible) {
                            const pos = panorama.getPosition();
                            if (pos) {
                                const title = document.getElementById('streetViewTitle');
                                if (title) title.textContent = `Google Street View · ${pos.lat().toFixed(5)}, ${pos.lng().toFixed(5)}`;
                            }
                        } else {
                            // Resync Leaflet and Google map when exiting street view
                            const pos = panorama.getPosition();
                            if (pos) {
                                state.map?.setView([pos.lat(), pos.lng()], state.googleMap.getZoom() || 18, { animate:false });
                                state.googleMap.setCenter(pos);
                            }
                        }
                    });

                    panorama.addListener('position_changed', () => {
                        const pos = panorama.getPosition();
                        if (pos && panorama.getVisible()) {
                            const title = document.getElementById('streetViewTitle');
                            if (title) title.textContent = `Google Street View · ${pos.lat().toFixed(5)}, ${pos.lng().toFixed(5)}`;
                        }
                    });
                }
            } else {
                state.googleMap.setCenter({ lat:Number(centre.lat), lng:Number(centre.lng) });
                state.googleMap.setZoom(zoom);
                maps.event.trigger(state.googleMap, 'resize');
            }

            // Continuous two-way synchronization between Leaflet and Google Map
            if (!state.googleSyncBound && state.map) {
                state.googleSyncBound = true;
                let isSyncing = false;

                // Leaflet -> Google Map
                const syncLeafletToGoogle = () => {
                    if (isSyncing || !state.googleMap || !document.getElementById('mapContainer')?.classList.contains('google-map-active')) return;
                    isSyncing = true;
                    const center = state.map.getCenter();
                    state.googleMap.setCenter({ lat:center.lat, lng:center.lng });
                    state.googleMap.setZoom(Math.round(state.map.getZoom()));
                    isSyncing = false;
                };
                state.map.on('move', syncLeafletToGoogle);
                state.map.on('zoomend', syncLeafletToGoogle);

                // Google Map -> Leaflet
                state.googleMap.addListener('center_changed', () => {
                    if (isSyncing || !state.map || !document.getElementById('mapContainer')?.classList.contains('google-map-active')) return;
                    isSyncing = true;
                    const center = state.googleMap.getCenter();
                    if (center) state.map.setView([center.lat(), center.lng()], state.googleMap.getZoom(), { animate:false });
                    isSyncing = false;
                });

                state.googleMap.addListener('zoom_changed', () => {
                    if (isSyncing || !state.map || !document.getElementById('mapContainer')?.classList.contains('google-map-active')) return;
                    isSyncing = true;
                    state.map.setZoom(state.googleMap.getZoom(), { animate:false });
                    isSyncing = false;
                });

                // Clicking Leaflet map in Pegman mode drops StreetView at clicked coordinate
                state.map.on('click', (e) => {
                    const mapContainer = document.getElementById('mapContainer');
                    if (mapContainer?.classList.contains('google-pegman-mode') && state.googleMap) {
                        const svService = new maps.StreetViewService();
                        svService.getPanorama({ location: e.latlng, radius: 2500 }, (data, status) => {
                            if (status === 'OK' && data?.location?.latLng) {
                                const panorama = state.googleMap.getStreetView();
                                panorama.setPosition(data.location.latLng);
                                panorama.setVisible(true);
                            } else {
                                alert(`No Street View panorama available within 2.5 km of ${e.latlng.lat.toFixed(4)}, ${e.latlng.lng.toFixed(4)}.`);
                            }
                        });
                    }
                });
            }

            if (status) status.hidden = true;
            state.map?.invalidateSize();
            return state.googleMap;
        } catch (error) {
            if (status) {
                status.hidden = false;
                status.innerHTML = `<span>${error.message}</span> <button type="button" id="btnRetryGoogleKey" style="margin-left:8px;padding:4px 8px;background:#0284c7;color:#fff;border:none;border-radius:3px;cursor:pointer;font-size:10px;">Set Key</button>`;
                document.getElementById('btnRetryGoogleKey')?.addEventListener('click', () => {
                    state.googleMapsPromise = null;
                    showGoogleMap({ forceKeyPrompt: true });
                });
            }
            if (select) select.value = 'street';
            document.getElementById('btnGoogleStreetView')?.classList.remove('map-mode-btn--active');
            throw error;
        }
    }

    async function toggleGooglePegman() {
        const mapContainer = document.getElementById('mapContainer');
        const isGoogleActive = mapContainer?.classList.contains('google-map-active');
        const panorama = state.googleMap?.getStreetView();

        if (panorama?.getVisible()) {
            panorama.setVisible(false);
            return;
        }

        if (!isGoogleActive) {
            try {
                await showGoogleMap();
            } catch (err) {
                console.warn('Google Map activation:', err);
                return;
            }
        }

        if (!state.googleMap) return;
        const isPegmanMode = mapContainer.classList.toggle('google-pegman-mode');
        const button = document.getElementById('btnGoogleStreetView');
        if (button) {
            button.title = isPegmanMode ? 'Pegman Mode Active: Click map or drag Pegman to open Street View' : 'Open Google Satellite with native Pegman';
            button.classList.toggle('map-mode-btn--active', isPegmanMode || isGoogleActive);
        }
    }

    function exitStreetView() {
        const panorama = state.googleMap?.getStreetView();
        if (panorama) {
            panorama.setVisible(false);
        }
    }

    function hideGoogleMap() {
        const container = document.getElementById('googleMap');
        if (container) container.hidden = true;
        const status = document.getElementById('googleMapStatus');
        if (status) status.hidden = true;
        const hud = document.getElementById('streetViewHud');
        if (hud) hud.hidden = true;
        const mapContainer = document.getElementById('mapContainer');
        if (mapContainer) {
            mapContainer.classList.remove('google-map-active');
            mapContainer.classList.remove('google-pegman-mode');
            mapContainer.classList.remove('google-streetview-active');
        }
        document.getElementById('btnGoogleStreetView')?.classList.remove('map-mode-btn--active');
        state.googleMap?.getStreetView()?.setVisible(false);
        state.map?.invalidateSize();
    }

    function beginStreetLevelSelection() {
        if (!state.map) return;
        selectBasemap('street');
        state.map.off('click', handleStreetLevelClick);
        state.map.on('click', handleStreetLevelClick);
        document.body.classList.add('street-level-selecting');
        document.getElementById('btnStreetLevel')?.classList.add('map-mode-btn--active');
        const status = document.getElementById('streetLevelStatus');
        if (status) status.textContent = 'Click a road or facility on the map';
    }

    function handleStreetLevelClick(event) {
        state.map.off('click', handleStreetLevelClick);
        document.body.classList.remove('street-level-selecting');
        document.getElementById('btnStreetLevel')?.classList.remove('map-mode-btn--active');
        openStreetLevel(event.latlng.lat, event.latlng.lng);
    }

    function findStreetImage(value, key = '') {
        if (typeof value === 'string' && /^https:\/\//i.test(value) && (/\.(?:jpe?g|webp)(?:\?|$)/i.test(value) || /(image|photo|proc|thumb|lth|name)/i.test(key))) return value;
        if (Array.isArray(value)) {
            for (const item of value) { const found = findStreetImage(item, key); if (found) return found; }
        } else if (value && typeof value === 'object') {
            for (const [childKey, item] of Object.entries(value)) { const found = findStreetImage(item, childKey); if (found) return found; }
        }
        return null;
    }

    async function openStreetLevel(lat, lon) {
        const panel = document.getElementById('streetLevelPanel'), image = document.getElementById('streetLevelImage'), empty = document.getElementById('streetLevelEmpty'), status = document.getElementById('streetLevelStatus');
        panel.hidden = false; image.hidden = true; empty.hidden = false; empty.textContent = 'Searching community street imagery…'; status.textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
        selectBasemap('street');
        state.map.flyTo([lat, lon], 19, { duration: 1.25 });
        try {
            const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 7000);
            const response = await fetch(`/api/street-level?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`, { signal:controller.signal });
            clearTimeout(timeout);
            const data = await response.json(), source = findStreetImage(data);
            if (!source) throw new Error('No KartaView imagery was found within 2 km. OpenStreetMap street detail is still active.');
            image.onload = () => { empty.hidden = true; image.hidden = false; status.textContent = `Community view near ${lat.toFixed(5)}, ${lon.toFixed(5)}`; };
            image.onerror = () => { image.hidden = true; empty.hidden = false; empty.textContent = 'The community image could not be loaded. OpenStreetMap street detail remains active.'; };
            image.src = source;
        } catch (error) { empty.textContent = error.name === 'AbortError' ? 'KartaView did not respond quickly. OpenStreetMap street detail remains active.' : error.message; status.textContent = 'Street map · imagery unavailable here'; }
    }

    function closeStreetLevel() {
        state.map?.off('click', handleStreetLevelClick);
        document.body.classList.remove('street-level-selecting');
        document.getElementById('btnStreetLevel')?.classList.remove('map-mode-btn--active');
        document.getElementById('streetLevelPanel').hidden = true;
    }

    function initPanelWorkspace() {
        const panels = [
            ['thermalBuffer', '.thermal-buffer__header'],
            ['elevationProfile', '.elevation-profile__header'],
            ['layerSidecar', '.sidecar__header'],
            [null, '.data-column .panel__header'],
        ];
        panels.forEach(([id, handleSelector], index) => {
            const handle = document.querySelector(handleSelector);
            const panel = id ? document.getElementById(id) : document.querySelector('.data-column');
            if (!panel || !handle) return;
            const key = id || 'dataColumn';
            panel.dataset.workspacePanel = key;
            panel.classList.add('workspace-panel');
            let saved = null;
            try { saved = JSON.parse(localStorage.getItem(`bornebit:panel:${key}`) || 'null'); } catch (_) {}
            if (saved) applyPanelPosition(panel, saved);
            handle.classList.add('workspace-panel__handle');
            const dock = document.createElement('button');
            dock.type = 'button'; dock.className = 'workspace-panel__dock'; dock.title = 'Dock left, dock right or float'; dock.setAttribute('aria-label', 'Change panel dock position'); dock.textContent = '↔';
            dock.addEventListener('click', event => { event.stopPropagation(); cyclePanelDock(panel, key); });
            handle.appendChild(dock);
            handle.addEventListener('pointerdown', event => {
                if (event.button !== 0 || event.target.closest('button,input,select,a')) return;
                const rect = panel.getBoundingClientRect();
                panel.classList.add('workspace-panel--floating');
                Object.assign(panel.style, { left:`${rect.left}px`, top:`${rect.top}px`, width:`${rect.width}px`, height:`${rect.height}px`, right:'auto', bottom:'auto' });
                const origin = { x:event.clientX, y:event.clientY, left:rect.left, top:rect.top };
                handle.setPointerCapture(event.pointerId);
                const move = moveEvent => {
                    const maxLeft = Math.max(0, innerWidth - panel.offsetWidth);
                    const maxTop = Math.max(46, innerHeight - Math.min(panel.offsetHeight, innerHeight - 46));
                    panel.style.left = `${Math.max(0, Math.min(maxLeft, origin.left + moveEvent.clientX - origin.x))}px`;
                    panel.style.top = `${Math.max(46, Math.min(maxTop, origin.top + moveEvent.clientY - origin.y))}px`;
                    state.map?.invalidateSize();
                };
                const stop = () => {
                    handle.removeEventListener('pointermove', move);
                    handle.removeEventListener('pointerup', stop);
                    savePanelPosition(panel, key);
                };
                handle.addEventListener('pointermove', move);
                handle.addEventListener('pointerup', stop);
            });
        });
    }

    function applyPanelPosition(panel, saved) {
        if (saved.mode === 'left' || saved.mode === 'right') {
            panel.classList.add(`workspace-panel--docked-${saved.mode}`);
            return;
        }
        panel.classList.add('workspace-panel--floating');
        Object.assign(panel.style, { left:`${saved.left}px`, top:`${saved.top}px`, width:`${saved.width}px`, height:`${saved.height}px`, right:'auto', bottom:'auto' });
    }

    function savePanelPosition(panel, key) {
        const rect = panel.getBoundingClientRect();
        const mode = panel.classList.contains('workspace-panel--docked-left') ? 'left' : panel.classList.contains('workspace-panel--docked-right') ? 'right' : 'float';
        localStorage.setItem(`bornebit:panel:${key}`, JSON.stringify({ mode, left:Math.round(rect.left), top:Math.round(rect.top), width:Math.round(rect.width), height:Math.round(rect.height) }));
    }

    function cyclePanelDock(panel, key) {
        const next = panel.classList.contains('workspace-panel--docked-left') ? 'right' : panel.classList.contains('workspace-panel--docked-right') ? 'float' : 'left';
        panel.classList.remove('workspace-panel--floating', 'workspace-panel--docked-left', 'workspace-panel--docked-right');
        ['left', 'top', 'right', 'bottom', 'width', 'height'].forEach(property => panel.style.removeProperty(property));
        if (next === 'float') {
            const rect = panel.getBoundingClientRect();
            panel.classList.add('workspace-panel--floating');
            Object.assign(panel.style, { left:`${Math.max(54, rect.left)}px`, top:`${Math.max(54, rect.top)}px`, width:'390px', height:'520px', right:'auto', bottom:'auto' });
        } else panel.classList.add(`workspace-panel--docked-${next}`);
        savePanelPosition(panel, key); state.map?.invalidateSize();
    }

    function resetPanelWorkspace() {
        document.querySelectorAll('[data-workspace-panel]').forEach(panel => {
            localStorage.removeItem(`bornebit:panel:${panel.dataset.workspacePanel}`);
            panel.classList.remove('workspace-panel--floating', 'workspace-panel--docked-left', 'workspace-panel--docked-right');
            ['left', 'top', 'right', 'bottom', 'width', 'height'].forEach(property => panel.style.removeProperty(property));
        });
        state.map?.invalidateSize();
    }

    function initWorkbenchBar() {
        const actions = {
            project: toggleProjectMenu,
            view: exposeMapWorkspace,
            layers: () => document.getElementById('btnToggleLayers')?.click(),
            elevation: () => document.getElementById('btnElevation')?.click(),
            thermal: openThermalBuffer,
            tools: openMeasurementTools,
            earth: () => document.getElementById('btnMap3d')?.click(),
        };
        document.querySelectorAll('[data-workbench-action]').forEach(button => {
            button.addEventListener('click', () => actions[button.dataset.workbenchAction]?.());
        });
        document.getElementById('btnToggleTimeline')?.addEventListener('click', () => {
            const widget = document.getElementById('thermalTimelineWidget');
            if (widget) {
                widget.classList.toggle('is-collapsed');
            }
        });
        document.getElementById('btnGeeStatus')?.addEventListener('click', () => {
            document.body.classList.remove('layers-collapsed');
            document.getElementById('basemapSelect')?.focus();
        });
        document.addEventListener('click', event => {
            if (!event.target.closest('.project-menu-wrap')) {
                closeProjectMenu();
                closeCaseStudiesMenu();
            }
        });

        document.getElementById('btnCaseStudiesMenu')?.addEventListener('click', (e) => {
            e.stopPropagation();
            toggleCaseStudiesMenu();
        });

        document.getElementById('itemUzereCaseStudy')?.addEventListener('click', () => {
            closeCaseStudiesMenu();
            applyUzereCaseStudyToMap();
        });

        document.getElementById('itemOb3CaseStudy')?.addEventListener('click', () => {
            closeCaseStudiesMenu();
            applyOb3CaseStudyToMap();
        });

        document.getElementById('itemElemeCaseStudy')?.addEventListener('click', () => {
            closeCaseStudiesMenu();
            openCaseStudyModal('eleme_rupture_oct2026');
        });

        document.getElementById('btnCloseCaseStudyModal')?.addEventListener('click', closeCaseStudyModal);
        document.getElementById('caseStudyBackdrop')?.addEventListener('click', closeCaseStudyModal);

        document.getElementById('btnApplyCaseStudyToMap')?.addEventListener('click', () => {
            applyCaseStudyToMap('eleme_rupture_oct2026');
        });

        document.getElementById('btnExportCaseStudyPdf')?.addEventListener('click', () => {
            window.print();
        });
    }

    function exposeMapWorkspace() {
        document.body.classList.add('layers-collapsed', 'data-collapsed', 'map-focus-mode');
        document.getElementById('thermalBuffer').hidden = true;
        document.getElementById('elevationProfile').hidden = true;
        closeProjectMenu();
        closeCaseStudiesMenu();
        setTimeout(() => state.map?.invalidateSize(), 280);
    }

    function toggleProjectMenu() {
        const menu = document.getElementById('projectMenu');
        const button = document.getElementById('btnProjectMenu');
        if (!menu || !button) return;
        closeCaseStudiesMenu();
        menu.hidden = !menu.hidden;
        button.setAttribute('aria-expanded', String(!menu.hidden));
    }

    function closeProjectMenu() {
        const menu = document.getElementById('projectMenu');
        const button = document.getElementById('btnProjectMenu');
        if (menu) menu.hidden = true;
        button?.setAttribute('aria-expanded', 'false');
    }

    function toggleCaseStudiesMenu() {
        const menu = document.getElementById('caseStudiesMenu');
        const button = document.getElementById('btnCaseStudiesMenu');
        if (!menu || !button) return;
        closeProjectMenu();
        menu.hidden = !menu.hidden;
        button.setAttribute('aria-expanded', String(!menu.hidden));
    }

    function closeCaseStudiesMenu() {
        const menu = document.getElementById('caseStudiesMenu');
        const button = document.getElementById('btnCaseStudiesMenu');
        if (menu) menu.hidden = true;
        button?.setAttribute('aria-expanded', 'false');
    }

    function openCaseStudyModal(studyId) {
        const modal = document.getElementById('caseStudyModal');
        if (modal) modal.hidden = false;
        lucide.createIcons();
    }

    function closeCaseStudyModal() {
        const modal = document.getElementById('caseStudyModal');
        if (modal) modal.hidden = true;
    }

    function applyCaseStudyToMap(studyId) {
        closeCaseStudyModal();
        closeCaseStudiesMenu();
        const lat = 4.7825, lon = 7.1195; // Historical reported location, not a current alert.
        state.map?.setView([lat, lon], 15, { animate: true });

        // Ensure Landsat thermal layer is active
        if (state.map && state.thermalLayer && !state.map.hasLayer(state.thermalLayer)) {
            state.map.addLayer(state.thermalLayer);
        }
        // Ensure Multi-layer alerts layer is active
        if (state.map && state.multiLayerAlertLayer && !state.map.hasLayer(state.multiLayerAlertLayer)) {
            state.map.addLayer(state.multiLayerAlertLayer);
        }
        // Ensure Pipeline layer is active
        if (state.map && state.pipelineLayer && !state.map.hasLayer(state.pipelineLayer)) {
            state.map.addLayer(state.pipelineLayer);
        }

        // Open and configure Thermal Buffer panel with preserved snapshot
        openThermalBuffer();
        state.thermalGeometry = { type: 'Point', coordinates: [lon, lat] };
        state.thermalRadiusKm = 5.0;
        state.thermalCentre = L.latLng(lat, lon);
        drawThermalSelection();

        fetch(`/api/case-studies?id=${encodeURIComponent(studyId)}`).then(r => {
            if (!r.ok) throw new Error('Case study unavailable');
            return r.json();
        }).then(study => {
            const snapshot = study.validated_thermal_snapshot;
            if (snapshot?.observations && snapshot?.period) renderThermalResult(snapshot);
            else document.getElementById('thermalResults').textContent = 'Historical field report. Satellite metrics require acquisition provenance and independent validation.';
        }).catch(error => { document.getElementById('thermalResults').textContent = error.message; });

        const badge = document.getElementById('mapAlertStatus');
        if (badge) {
            badge.style.display = 'block';
            badge.innerHTML = `
                <div class="pipeline-alert-card" style="border-left: 4px solid #ef4444; background: rgba(15,23,42,0.95); box-shadow: 0 8px 24px rgba(0,0,0,0.6);">
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                        <strong style="color:#ef4444; font-size:0.75rem; letter-spacing:0.04em;">📁 PRESERVED CLIENT CASE STUDY</strong>
                        <span style="font-size:0.65rem; color:#f59e0b; font-weight:700;">16 OCT 2026</span>
                    </div>
                    <div style="margin-top:4px; font-size:0.78rem; color:#f8fafc; font-weight:700;">
                        Eleme Crude Pipeline Rupture (Alesa/Ogale)
                    </div>
                    <div style="font-size:0.7rem; color:#cbd5e1; margin-top:3px; line-height:1.35;">
                        Reported field incident · satellite measurements and exact corridor offset require validation.
                    </div>
                </div>`;
        }
    }

    function flyToCoordinate(event) {
        event.preventDefault();
        const match = document.getElementById('coordinateInput')?.value.trim().match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/);
        if (!match) return;
        const lat = Number(match[1]), lon = Number(match[2]);
        if (lat < 3 || lat > 15 || lon < 2 || lon > 15) return;
        state.map.setView([lat, lon], 14, { animate: true });
        state.map3d?.flyTo({ center: [lon, lat], zoom: 14, pitch: 68, duration: 2200 });
        state.coordinateMarker?.remove();
        state.coordinateMarker = L.marker([lat, lon]).addTo(state.map).bindPopup(`<strong>Coordinate</strong><br>${lat.toFixed(6)}, ${lon.toFixed(6)}`).openPopup();
    }

    function openThermalBuffer() {
        if (state.is3d) toggle3dMap();
        document.body.classList.remove('map-focus-mode');
        const panel = document.getElementById('thermalBuffer');
        panel.hidden = false;
        panel.dataset.mode = 'thermal';
        document.getElementById('thermalPanelTitle').textContent = 'Thermal Buffer';
        document.getElementById('thermalPanelSubtitle').textContent = 'All fires remain visible; only minimum and maximum FRP are labelled';
        document.getElementById('thermalHint').textContent = 'Draw a circle, right-of-way, rectangle or freehand region, then analyze its fires.';
    }

    function openMeasurementTools() {
        if (state.is3d) toggle3dMap();
        document.body.classList.remove('map-focus-mode');
        const panel = document.getElementById('thermalBuffer');
        panel.hidden = false;
        panel.dataset.mode = 'tools';
        document.getElementById('thermalPanelTitle').textContent = 'Area & Buffer Tools';
        document.getElementById('thermalPanelSubtitle').textContent = 'Adjustable circles, corridors, rectangles, triangles and sketches';
        document.getElementById('thermalHint').textContent = 'Choose a geometry and draw an editable measurement area on the map.';
    }

    function formatBufferDist(rKm) {
        if (!rKm && rKm !== 0) return '0 m';
        if (rKm < 0.999) {
            const m = Math.round(rKm * 1000);
            return `${m} m`;
        }
        return rKm >= 10 ? `${rKm.toFixed(0)} km` : `${rKm.toFixed(2).replace(/\.?0+$/, '')} km`;
    }

    function initMissionPlanner() {
        const btnSingle = document.getElementById('btnBufferModeSingle');
        const btnMulti = document.getElementById('btnBufferModeMulti');
        const zoneDetails = document.getElementById('missionZonesDetails');
        const zoneSelectLabel = document.getElementById('thermalZoneSelectLabel');

        function setBufferMode(mode) {
            state.bufferMode = mode;
            if (btnSingle) {
                btnSingle.classList.toggle('is-active', mode === 'single');
                btnSingle.style.background = mode === 'single' ? '#c2410c' : '#111c2e';
                btnSingle.style.color = mode === 'single' ? '#fff' : '#94a3b8';
            }
            if (btnMulti) {
                btnMulti.classList.toggle('is-active', mode === 'multi');
                btnMulti.style.background = mode === 'multi' ? '#c2410c' : '#111c2e';
                btnMulti.style.color = mode === 'multi' ? '#fff' : '#94a3b8';
            }
            if (zoneDetails) {
                zoneDetails.style.display = mode === 'multi' ? 'block' : 'none';
            }
            if (zoneSelectLabel) {
                zoneSelectLabel.style.display = mode === 'multi' ? 'grid' : 'none';
            }
            renderMissionZones();
            if (state.thermalGeometry) drawThermalSelection();
        }

        btnSingle?.addEventListener('click', () => setBufferMode('single'));
        btnMulti?.addEventListener('click', () => setBufferMode('multi'));

        const btnCustomApply = document.getElementById('btnCustomRadiusApply');
        btnCustomApply?.addEventListener('click', () => {
            const val = parseFloat(document.getElementById('customRadiusVal')?.value);
            const unit = document.getElementById('customRadiusUnit')?.value || 'km';
            if (!Number.isFinite(val) || val <= 0) return;
            state.thermalRadiusKm = unit === 'm' ? Math.max(0.001, val / 1000) : Math.max(0.001, val);
            document.querySelectorAll('[data-radius]').forEach(btn => {
                const r = Number(btn.dataset.radius);
                btn.classList.toggle('is-active', Math.abs(r - state.thermalRadiusKm) < 0.0001);
            });
            if (state.thermalGeometry) drawThermalSelection();
        });

        document.querySelectorAll('[data-zone-color]').forEach(input => input.addEventListener('input', () => {
            state.zoneStyles[input.dataset.zoneColor].color = input.value;
            renderMissionZones();
        }));
        document.querySelectorAll('[data-zone-radius]').forEach(input => input.addEventListener('input', () => {
            const value = Number(input.value);
            if (Number.isFinite(value) && value > 0) state.zoneStyles[input.dataset.zoneRadius].factor = value;
            renderMissionZones();
        }));
        document.getElementById('zoneOpacity')?.addEventListener('input', event => {
            state.zoneOpacity = Number(event.target.value);
            document.getElementById('zoneOpacityValue').textContent = `${Math.round(state.zoneOpacity * 100)}%`;
            renderMissionZones();
        });
        if (!state.map?.pm) return;
        state.map.pm.setGlobalOptions({ snappable:true, snapDistance:18, allowSelfIntersection:false, continueDrawing:false });
        state.map.on('pm:create', event => {
            if (!state.thermalPlacement) return;
            state.map.pm.disableDraw();
            acceptMissionLayer(event.layer, event.shape);
        });
    }

    function acceptMissionLayer(layer, shape) {
        state.missionSourceLayer?.clearLayers();
        state.thermalSketch = layer;
        state.missionSourceLayer?.addLayer(layer);
        state.usingGeoman = true;
        state.thermalPlacement = false;
        state.map.getContainer().classList.remove('thermal-crosshair-mode');
        if (shape === 'Circle' && Number.isFinite(layer.getRadius?.())) state.thermalRadiusKm = Math.max(0.001, layer.getRadius() / 1000);
        
        const customStyle = getSelectedLineStyle();
        layer.setStyle?.(customStyle);
        
        const sync = () => {
            const feature = layer.toGeoJSON();
            state.thermalGeometry = feature.geometry;
            if (layer.getLatLng) {
                const centre = layer.getLatLng();
                state.thermalCentre = centre;
                if (Number.isFinite(layer.getRadius?.())) state.thermalRadiusKm = Math.max(0.001, layer.getRadius() / 1000);
            } else if (layer.getBounds) state.thermalCentre = layer.getBounds().getCenter();
            renderMissionZones();
            document.getElementById('btnRunThermal').disabled = false;
            document.getElementById('thermalHint').textContent = `${geometryLabel()} selected · editable · ${formatBufferDist(state.thermalRadiusKm)} buffer · ready to analyze`;
            emitHostEvent('bornebit:geometry-change', { geometry:state.thermalGeometry, radiusKm:state.thermalRadiusKm });
        };
        ['pm:edit', 'pm:dragend', 'pm:change', 'pm:update'].forEach(name => layer.on(name, sync));
        layer.pm?.enable({ allowSelfIntersection:false });
        sync();
    }

    function getSelectedLineStyle() {
        const pattern = document.getElementById('toolLinePattern')?.value || 'solid';
        const weight = Number(document.getElementById('toolLineWidth')?.value || 4);
        const color = document.getElementById('toolLineColor')?.value || '#f59e0b';
        const dashPatterns = {
            solid: null,
            dashed: '10 6',
            dotted: '3 6',
            dashdot: '12 4 3 4'
        };
        return {
            color: color,
            weight: weight,
            dashArray: dashPatterns[pattern] || null,
            fillColor: color,
            fillOpacity: 0.12,
            lineCap: 'round',
            lineJoin: 'round'
        };
    }

    function renderMissionZones() {
        state.missionZoneLayer?.clearLayers();
        if (!state.thermalGeometry || !window.turf) return;
        const source = { type:'Feature', properties:{}, geometry:state.thermalGeometry };

        if (state.bufferMode === 'single') {
            try {
                const rKm = Math.max(0.001, state.thermalRadiusKm);
                const buffered = turf.buffer(source, rKm, { units:'kilometers', steps:64 });
                const rendered = L.geoJSON(buffered, {
                    pmIgnore: true,
                    style: {
                        color: '#f97316',
                        weight: 2.5,
                        opacity: 0.95,
                        fillColor: '#ea580c',
                        fillOpacity: state.zoneOpacity || 0.14
                    }
                });
                rendered.eachLayer(item => item.bindTooltip(`Buffer · ${formatBufferDist(rKm)}`, {
                    className: 'mission-zone-label mission-zone-label--incident',
                    sticky: true
                }));
                state.missionZoneLayer.addLayer(rendered);
            } catch (error) {
                console.warn('Unable to render single buffer:', error.message);
            }
            return;
        }

        // Multi-zone mode (retained for scenario planning)
        const ordered = Object.entries(state.zoneStyles).sort((a, b) => b[1].factor - a[1].factor);
        ordered.forEach(([key, zone]) => {
            try {
                const rKm = Math.max(0.001, state.thermalRadiusKm * zone.factor);
                const buffered = turf.buffer(source, rKm, { units:'kilometers', steps:48 });
                const rendered = L.geoJSON(buffered, {
                    pmIgnore: true,
                    style: {
                        color: zone.color,
                        weight: key === 'incident' ? 3 : 2,
                        opacity: 0.95,
                        fillColor: zone.color,
                        fillOpacity: state.zoneOpacity,
                        dashArray: key === 'observation' ? '10 7' : null
                    }
                });
                rendered.eachLayer(item => item.bindTooltip(`${zone.label} · ${formatBufferDist(rKm)}`, {
                    className: `mission-zone-label mission-zone-label--${key}`,
                    sticky: true
                }));
                state.missionZoneLayer.addLayer(rendered);
            } catch (error) { console.warn(`Unable to render ${key} zone:`, error.message); }
        });
    }

    function selectThermalRadius(button) {
        state.thermalRadiusKm = Number(button.dataset.radius);
        document.querySelectorAll('[data-radius]').forEach(item => item.classList.toggle('is-active', item === button));
        const customInput = document.getElementById('customRadiusVal');
        if (customInput) customInput.value = '';
        if (state.thermalGeometry) drawThermalSelection();
    }

    function beginThermalPlacement() {
        openThermalBuffer();
        clearThermalDrawing(false);
        state.thermalPlacement = true;
        state.thermalDrawMode = document.getElementById('thermalDrawMode').value;
        state.thermalVertices = [];
        state.map.getContainer().classList.add('thermal-crosshair-mode');
        state.map.doubleClickZoom.disable();
        document.getElementById('btnRunThermal').disabled = true;
        const instructions = {
            point: 'Click once to place a buffered point.',
            line: 'Click along the route; double-click to finish the buffered corridor.',
            rectangle: 'Drag across the mission area to create an editable rectangle.',
            triangle: 'Place three vertices and click the first point to close the triangle.',
            polygon: 'Click around the area; double-click to close and buffer the polygon.',
            freehand: 'Trace an area with vertices; close the shape to finish.',
        };
        document.getElementById('thermalHint').textContent = instructions[state.thermalDrawMode];
        if (state.thermalDrawMode === 'freehand') {
            state.usingGeoman = true;
            enableFreehandDrawing();
        } else if (state.thermalDrawMode === 'triangle') {
            state.usingGeoman = false;
        } else if (state.map.pm) {
            state.usingGeoman = true;
            const shape = ({ point:'Circle', line:'Line', rectangle:'Rectangle', polygon:'Polygon' })[state.thermalDrawMode];
            const options = { snappable:true, allowSelfIntersection:false };
            state.map.pm.enableDraw(shape, options);
        } else state.usingGeoman = false;
    }

    function enableFreehandDrawing() {
        const points = [];
        let drawing = false;
        state.map.dragging.disable();
        const down = event => { drawing = true; points.length = 0; points.push(event.latlng); };
        const move = event => {
            if (!drawing) return;
            if (points.length < 96 && (!points.length || points.at(-1).distanceTo(event.latlng) > 18)) points.push(event.latlng);
            state.thermalSketch?.setLatLngs(points);
        };
        const up = () => {
            if (!drawing) return;
            drawing = false; state.map.dragging.enable();
            state.map.off('mousedown', down); state.map.off('mousemove', move); state.map.off('mouseup', up);
            if (points.length < 3) { clearThermalDrawing(false); return; }
            const layer = L.polygon(points, { color:'#38bdf8', weight:3, fillColor:'#2563eb', fillOpacity:.08 }).addTo(state.map);
            state.thermalSketch?.remove();
            acceptMissionLayer(layer, 'Freehand');
        };
        state.thermalSketch = L.polyline([], { color:'#38bdf8', weight:3 }).addTo(state.map);
        state.map.on('mousedown', down); state.map.on('mousemove', move); state.map.on('mouseup', up);
    }

    function geometryLabel() {
        const labels = { Point:'point', LineString:'corridor', Polygon:'area' };
        return labels[state.thermalGeometry?.type] || 'selection';
    }

    function selectionAreaKm2() {
        const geometry = state.thermalGeometry;
        if (!geometry || geometry.type !== 'Polygon' || !window.turf?.area) return null;
        const area = turf.area(geometry) / 1e6;
        return Number.isFinite(area) ? area : null;
    }

    function drawThermalSelection() {
        if (state.usingGeoman && state.thermalSketch) {
            renderMissionZones();
            document.getElementById('btnRunThermal').disabled = false;
            return;
        }
        state.thermalCircle?.remove();
        state.thermalCrosshair?.remove();
        state.thermalSketch?.remove();
        state.thermalBufferLayer?.remove();
        const geometry = state.thermalGeometry;
        if (!geometry) return;
        if (geometry.type === 'Point') {
            const [lng, lat] = geometry.coordinates;
            const latlng = L.latLng(lat, lng);
            if (state.bufferMode === 'single') {
                state.missionZoneLayer?.clearLayers();
                state.thermalCircle = L.circle(latlng, { radius: state.thermalRadiusKm * 1000, color: '#fb6a2a', weight: 2, fillColor: '#f97316', fillOpacity: state.zoneOpacity || 0.12 }).addTo(state.map);
                state.thermalCircle.bindTooltip(`Buffer · ${formatBufferDist(state.thermalRadiusKm)}`, { className: 'mission-zone-label mission-zone-label--incident', sticky: true });
                state.map.fitBounds(state.thermalCircle.getBounds(), { padding: [55, 55] });
            } else {
                renderMissionZones();
                const radiusM = state.thermalRadiusKm * 1000 * 3;
                const bounds = latlng.toBounds(Math.max(10, radiusM));
                state.map.fitBounds(bounds, { padding: [55, 55] });
            }
            state.thermalCrosshair = L.marker(latlng, { icon: L.divIcon({ className: 'thermal-crosshair', html: '<span></span>', iconSize: [30, 30], iconAnchor: [15, 15] }) }).addTo(state.map);
        } else {
            const latlngs = (geometry.type === 'Polygon' ? geometry.coordinates[0] : geometry.coordinates).map(([lng, lat]) => [lat, lng]);
            state.thermalSketch = geometry.type === 'Polygon'
                ? L.polygon(latlngs, { color:'#fb923c', weight:2, fillColor:'#f97316', fillOpacity:.1, dashArray:'7 5' }).addTo(state.map)
                : L.polyline(latlngs, { color:'#fb923c', weight:5, opacity:.9, dashArray:'9 6' }).addTo(state.map);
            state.map.fitBounds(state.thermalSketch.getBounds(), { padding:[55,55] });
        }
        document.getElementById('btnRunThermal').disabled = false;
        const area = selectionAreaKm2();
        document.getElementById('thermalHint').textContent = `${geometryLabel()} selected${area == null ? '' : ` · ${area.toLocaleString(undefined, { maximumFractionDigits: 3 })} km²`} · ${formatBufferDist(state.thermalRadiusKm)} buffer (${state.bufferMode === 'single' ? 'Single' : 'Multi-Zone'}) · ready to analyze`;
    }

    function updateThermalSketch() {
        state.thermalSketch?.remove();
        if (!state.thermalVertices.length) return;
        state.thermalSketch = ['polygon', 'triangle'].includes(state.thermalDrawMode)
            ? L.polygon(state.thermalVertices, { color:'#fb923c', weight:2, fillColor:'#f97316', fillOpacity:.08, dashArray:'7 5' }).addTo(state.map)
            : L.polyline(state.thermalVertices, { color:'#fb923c', weight:4, dashArray:'9 6' }).addTo(state.map);
    }

    function finishThermalDrawing() {
        if (!state.thermalPlacement || state.thermalDrawMode === 'point') return false;
        const minimum = state.thermalDrawMode === 'line' ? 2 : 3;
        const vertices = state.thermalVertices.filter((point, index, items) => index === 0 || !point.equals(items[index - 1]));
        if (vertices.length < minimum) {
            document.getElementById('thermalHint').textContent = `Add at least ${minimum} distinct points before finishing.`;
            return true;
        }
        const coordinates = vertices.map(point => [point.lng, point.lat]);
        const isArea = ['polygon', 'triangle', 'freehand'].includes(state.thermalDrawMode);
        if (isArea) coordinates.push([...coordinates[0]]);
        state.thermalGeometry = {
            type: isArea ? 'Polygon' : 'LineString',
            coordinates: isArea ? [coordinates] : coordinates,
        };
        state.thermalCentre = vertices[Math.floor(vertices.length / 2)];
        state.thermalPlacement = false;
        state.map.getContainer().classList.remove('thermal-crosshair-mode');
        state.map.doubleClickZoom.enable();
        drawThermalSelection();
        return true;
    }

    async function runThermalBuffer() {
        if (!state.thermalGeometry) return;
        const button = document.getElementById('btnRunThermal');
        const results = document.getElementById('thermalResults');
        button.disabled = true;
        results.innerHTML = '<div class="thermal-loading">Querying VIIRS, Landsat and Sentinel-2…</div>';
        try {
            const days = document.getElementById('thermalDays').value;
            const zoneKey = document.getElementById('thermalAnalysisZone')?.value || 'incident';
            const analysisRadiusKm = state.bufferMode === 'single'
                ? state.thermalRadiusKm
                : state.thermalRadiusKm * (state.zoneStyles[zoneKey]?.factor || 1);
            const response = await fetch('/api/thermal-buffer', {
                method:'POST',
                headers:{ 'Content-Type':'application/json' },
                body:JSON.stringify({ geometry:state.thermalGeometry, radius_km:analysisRadiusKm, days:Number(days), zone:zoneKey }),
            });
            if (!response.ok) throw new Error(`Analysis failed (${response.status})`);
            state.thermalResult = await response.json();
            renderThermalResult(state.thermalResult);
        } catch (error) {
            results.innerHTML = `<div class="thermal-error">${error.message}</div>`;
        } finally { button.disabled = false; }
    }

    function renderThermalResult(data) {
        const lst = data.land_surface_temperature || {};
        const observations = Array.isArray(data.observations) ? data.observations : [];
        const ranked = observations.filter(row => row.frp_mw != null && Number.isFinite(Number(row.frp_mw))).sort((a, b) => Number(a.frp_mw) - Number(b.frp_mw));
        const lowest = ranked[0] || null;
        const highest = ranked.at(-1) || null;
        const sameExtreme = highest && lowest && highest === lowest;
        const counts = data.feeds.map(feed => `<div><strong>${feed.detections ?? '—'}</strong><span>${feed.name.replace(' VIIRS 375 m', '')}<small>${feed.status === 'live' ? 'observations' : feed.status.replaceAll('_',' ')}</small></span></div>`).join('');
        
        const isPlumeOrRupture = data.assessment?.has_thermal_anomaly === true;
        const assessmentLabel = data.assessment?.label || 'Screening assessment unavailable';
        const assessmentConf = ['high','medium','low'].includes(data.assessment?.confidence) ? data.assessment.confidence : 'low';

        const extremesHtml = observations.length ? `
            <div class="thermal-extremes">
                <div class="thermal-extreme thermal-extreme--max"><span>Highest fire energy</span><strong>${highest ? `${Number(highest.frp_mw).toFixed(1)} MW` : '—'}</strong></div>
                <div class="thermal-extreme thermal-extreme--min"><span>Lowest fire energy</span><strong>${lowest ? `${Number(lowest.frp_mw).toFixed(1)} MW` : '—'}</strong></div>
            </div>` : `
            <div class="thermal-extremes">
                <div class="thermal-extreme thermal-extreme--max"><span>Peak surface temp</span><strong>${lst.buffer_max_c != null ? `${Number(lst.buffer_max_c).toFixed(1)} °C` : '—'}</strong></div>
                <div class="thermal-extreme thermal-extreme--min"><span>Surface heat anomaly</span><strong>${(lst.max_delta_c ?? lst.delta_c) != null ? `${Number(lst.max_delta_c ?? lst.delta_c).toFixed(1)} °C` : '—'}</strong></div>
            </div>`;

        const diagnosticHtml = `
            <div class="thermal-event-diag ${isPlumeOrRupture ? 'thermal-event-diag--warning' : ''}">
                <div class="thermal-event-diag__title">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
                    <strong>${isPlumeOrRupture ? 'Surface temperature anomaly; cause unconfirmed' : (observations.length ? 'Thermal detections; source unconfirmed' : 'No detection in available data')}</strong>
                </div>
                <p>${isPlumeOrRupture 
                    ? 'Surface warming has several possible causes. Independent evidence is required to assess a release or equipment fault.' 
                    : (observations.length ? `${observations.length} thermal observations returned across VIIRS feeds; repeated observations may share a source.` : 'No detection in available observations; this does not establish absence of hazards.')}</p>
            </div>`;

        const lstStatus = lst.status === 'no_usable_observations'
            ? 'No usable Landsat 8/9 surface-temperature scenes in this requested window. Values are left blank; use a longer interval or another sensor.'
            : `Landsat acquisition date(s), UTC: ${(lst.acquisition_dates_utc || []).join(', ') || 'not returned'} · ${lst.scene_ids?.length || 0} scene(s) · cloud-masked median for the exact ${data.period.days}-day interval.`;
        document.getElementById('thermalResults').innerHTML = `
            <div class="thermal-assessment thermal-assessment--${assessmentConf}"><strong>${assessmentLabel}</strong><span>${assessmentConf} evidence confidence</span></div>
            <div class="thermal-feed-grid">${counts}</div>
            ${extremesHtml}
            ${diagnosticHtml}
            <div class="thermal-metrics">
                <div><span>Selected area</span><strong>${selectionAreaKm2() == null ? '—' : `${selectionAreaKm2().toLocaleString(undefined, { maximumFractionDigits: 3 })} km²`}</strong></div>
                <div><span>VIIRS detections</span><strong>${observations.length ? observations.length : '0 (no detection)'}</strong></div>
                <div><span>Mean surface temp.</span><strong>${lst.buffer_mean_c ?? '—'}${lst.buffer_mean_c == null ? '' : ' °C'}</strong></div>
                <div><span>Background delta</span><strong>${lst.delta_c ?? '—'}${lst.delta_c == null ? '' : ' °C'}</strong></div>
            </div>
            <div class="thermal-event-diag"><p>${lstStatus} Landsat revisit and cloud cover mean a weekly interval cannot guarantee a clear observation at every location; this result reports the scenes actually used.</p></div>
            <details class="thermal-evidence"><summary>${observations.length} observations in evidence table</summary><div>${observations.map(row => `<span>${row.observed_date || 'Unknown'} · ${row.sensor || 'Sensor'} · ${row.frp_mw ?? '—'} MW</span>`).join('')}</div></details>
            <div class="thermal-date">Observed ${data.period.start} to ${data.period.end} · generated ${new Date(data.generated_at).toLocaleString()}</div>`;
        state.thermalResultLayer?.clearLayers();
        state.thermalBufferLayer?.remove();
        if (data.buffer_geojson) {
            state.thermalBufferLayer = L.geoJSON(data.buffer_geojson, { style:{ color:'#fb6a2a', weight:2, fillColor:'#f97316', fillOpacity:.09 } }).addTo(state.map);
        }
        observations.forEach(row => {
            if (!Number.isFinite(Number(row.lat)) || !Number.isFinite(Number(row.lon))) return;
            L.circleMarker([row.lat, row.lon], { radius:6, color:'#fef08a', weight:1, fillColor:'#f97316', fillOpacity:.78 })
                .bindPopup(`<strong>Fire detection</strong><br>${Number(row.frp_mw).toFixed(1)} MW<br>${row.sensor || 'VIIRS'}<br>${row.observed_date || 'Unknown time'}`)
                .addTo(state.thermalResultLayer);
        });
        const extremes = sameExtreme ? [{ row:highest, label:'MIN / MAX', tone:'both' }] : [
            { row:highest, label:'MAX', tone:'max' }, { row:lowest, label:'MIN', tone:'min' },
        ];
        extremes.filter(item => item.row).forEach(({ row, label, tone }) => {
            const point = snapExtremeToVisibleFire(row);
            const value = Number(row.frp_mw).toFixed(1);
            L.marker(point, { zIndexOffset:1200, icon:L.divIcon({
                className:'fire-extreme-anchor',
                html:`<span class="fire-extreme-badge fire-extreme-badge--${tone}"><b>${label}</b><strong>${value} MW</strong><i></i></span>`,
                iconSize:[66,28], iconAnchor:[33,28], popupAnchor:[0,-29],
            }) }).bindPopup(`<strong>${label} fire energy · ${value} MW</strong><br>${row.sensor}<br>${row.observed_date}<br>${row.brightness_k ?? '—'} K<br>${row.distance_km} km from centre`).addTo(state.thermalResultLayer);
        });
        emitHostEvent('bornebit:analysis-complete', { highestMw:highest?.frp_mw ?? null, lowestMw:lowest?.frp_mw ?? null, observationCount:observations.length });
        document.getElementById('btnThermalCsv').disabled = false;
        document.getElementById('btnThermalGeojson').disabled = false;
    }

    function snapExtremeToVisibleFire(row) {
        const origin = { lat:Number(row.lat), lng:Number(row.lon) };
        const frp = Number(row.frp_mw);
        let nearest = null;
        (state.liveViirsGeojson?.features || []).forEach(feature => {
            if (feature.geometry?.type !== 'Point') return;
            const candidateFrp = Number(feature.properties?.frp);
            if (Number.isFinite(frp) && Number.isFinite(candidateFrp) && Math.abs(candidateFrp - frp) > .11) return;
            const candidate = { lat:Number(feature.geometry.coordinates[1]), lng:Number(feature.geometry.coordinates[0]) };
            const distance = haversineKm(origin, candidate);
            if (distance <= 1 && (!nearest || distance < nearest.distance)) nearest = { ...candidate, distance };
        });
        return nearest ? [nearest.lat, nearest.lng] : [origin.lat, origin.lng];
    }

    function exportThermal(format) {
        if (!state.thermalResult) return;
        const rows = state.thermalResult.observations;
        let body, type, extension;
        if (format === 'csv') {
            const fields = ['sensor', 'observed_date', 'lat', 'lon', 'distance_km', 'brightness_k', 'frp_mw', 'confidence', 'day_night'];
            body = [fields.join(','), ...rows.map(row => fields.map(field => row[field] ?? '').join(','))].join('\n'); type = 'text/csv'; extension = 'csv';
        } else {
            body = JSON.stringify({ type: 'FeatureCollection', features: rows.map(row => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [row.lon, row.lat] }, properties: row })) }, null, 2); type = 'application/geo+json'; extension = 'geojson';
        }
        const link = document.createElement('a'); link.href = URL.createObjectURL(new Blob([body], { type })); link.download = `thermal-buffer-${new Date().toISOString().slice(0, 10)}.${extension}`; link.click(); URL.revokeObjectURL(link.href);
    }

    function clearThermalDrawing(clearResults = true) {
        state.thermalCentre = null; state.thermalGeometry = null; state.thermalVertices = []; state.thermalPlacement = false;
        state.thermalCircle?.remove(); state.thermalCrosshair?.remove(); state.thermalSketch?.remove(); state.thermalBufferLayer?.remove();
        state.map?.pm?.disableDraw(); state.missionSourceLayer?.clearLayers(); state.missionZoneLayer?.clearLayers(); state.usingGeoman = false;
        state.map.getContainer().classList.remove('thermal-crosshair-mode');
        state.map.doubleClickZoom.enable();
        if (!clearResults) return;
        state.thermalResult = null; state.thermalResultLayer?.clearLayers();
        document.getElementById('thermalResults').innerHTML = '<div class="thermal-empty">No area selected.</div>';
        ['btnRunThermal', 'btnThermalCsv', 'btnThermalGeojson'].forEach(id => document.getElementById(id).disabled = true);
    }

    function clearThermalBuffer() { clearThermalDrawing(true); }

    function kmlToGeoJSON(text) {
        const xml = new DOMParser().parseFromString(text, 'application/xml');
        if (xml.querySelector('parsererror')) throw new Error('Invalid KML document.');
        const features = [];
        const parseCoordinates = node => (node?.textContent || '').trim().split(/\s+/).map(value => value.split(',').slice(0, 2).map(Number)).filter(pair => pair.length === 2 && pair.every(Number.isFinite));
        xml.querySelectorAll('Placemark').forEach((placemark, index) => {
            const name = placemark.querySelector('name')?.textContent?.trim() || `Feature ${index + 1}`;
            placemark.querySelectorAll('Point').forEach(point => {
                const coordinates = parseCoordinates(point.querySelector('coordinates'))[0];
                if (coordinates) features.push({ type:'Feature', properties:{ name }, geometry:{ type:'Point', coordinates } });
            });
            placemark.querySelectorAll('LineString').forEach(line => {
                const coordinates = parseCoordinates(line.querySelector('coordinates'));
                if (coordinates.length > 1) features.push({ type:'Feature', properties:{ name }, geometry:{ type:'LineString', coordinates } });
            });
            placemark.querySelectorAll('Polygon').forEach(polygon => {
                const outer = parseCoordinates(polygon.querySelector('outerBoundaryIs LinearRing coordinates'));
                if (outer.length >= 3) {
                    if (outer[0][0] !== outer.at(-1)[0] || outer[0][1] !== outer.at(-1)[1]) outer.push([...outer[0]]);
                    features.push({ type:'Feature', properties:{ name }, geometry:{ type:'Polygon', coordinates:[outer] } });
                }
            });
        });
        if (!features.length) throw new Error('No supported Point, LineString or Polygon was found in this KML.');
        return { type:'FeatureCollection', features };
    }

    function parseWKT(wkt) {
        if (!wkt) return null;
        const clean = String(wkt).trim().toUpperCase();
        if (clean.startsWith('POINT')) {
            const m = clean.match(/POINT\s*\(\s*([-\d.]+)\s+([-\d.]+)\s*\)/i);
            if (m) return { type:'Point', coordinates:[parseFloat(m[1]), parseFloat(m[2])] };
        } else if (clean.startsWith('LINESTRING')) {
            const inner = clean.replace(/^LINESTRING\s*\(/i, '').replace(/\)$/, '');
            const coords = inner.split(',').map(p => {
                const parts = p.trim().split(/\s+/).map(Number);
                return parts.length >= 2 && parts.every(Number.isFinite) ? [parts[0], parts[1]] : null;
            }).filter(Boolean);
            if (coords.length > 1) return { type:'LineString', coordinates:coords };
        } else if (clean.startsWith('POLYGON')) {
            const inner = clean.replace(/^POLYGON\s*\(\s*\(/i, '').replace(/\)\s*\)$/, '');
            const coords = inner.split(',').map(p => {
                const parts = p.trim().split(/\s+/).map(Number);
                return parts.length >= 2 && parts.every(Number.isFinite) ? [parts[0], parts[1]] : null;
            }).filter(Boolean);
            if (coords.length >= 3) return { type:'Polygon', coordinates:[coords] };
        }
        return null;
    }

    function tableRowsToGeoJSON(rows, sourceName = 'Table') {
        if (!Array.isArray(rows) || !rows.length) return [];
        const sample = rows[0];
        const keys = Object.keys(sample);

        const latPatterns = /^(lat|latitude|lat_dd|y|y_coord|northing|wgs84_lat|gps_lat|latitude_deg|lat_deg)$/i;
        const lonPatterns = /^(lon|long|lng|longitude|lon_dd|x|x_coord|easting|wgs84_lon|gps_lon|longitude_deg|lon_deg)$/i;
        const wktPatterns = /^(wkt|geom|geometry|the_geom|shape_wkt|wkt_geom)$/i;

        let latKey = keys.find(k => latPatterns.test(k.trim()));
        let lonKey = keys.find(k => lonPatterns.test(k.trim()));
        const wktKey = keys.find(k => wktPatterns.test(k.trim()));

        if (!latKey) latKey = keys.find(k => /lat/i.test(k) && !/plate/i.test(k) && !/relative/i.test(k));
        if (!lonKey) lonKey = keys.find(k => /(lon|lng|long)/i.test(k));

        const features = [];
        rows.forEach((row, idx) => {
            if (wktKey && row[wktKey]) {
                const geom = parseWKT(row[wktKey]);
                if (geom) {
                    features.push({
                        type:'Feature',
                        geometry:geom,
                        properties:{
                            name: row.name || row.Name || row.facility || row.site || row['Field name'] || row['field_name'] || `Row ${idx + 1}`,
                            ...row,
                            _row: idx + 1,
                            _source: sourceName,
                        }
                    });
                    return;
                }
            }

            if (latKey && lonKey) {
                const rawLat = String(row[latKey] ?? '').trim().replace(/,/g, '.');
                const rawLon = String(row[lonKey] ?? '').trim().replace(/,/g, '.');
                const lat = parseFloat(rawLat);
                const lon = parseFloat(rawLon);

                if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
                    features.push({
                        type:'Feature',
                        geometry:{ type:'Point', coordinates:[lon, lat] },
                        properties:{
                            name: row.name || row.Name || row.facility || row.site || row['Field name'] || row['field_name'] || row['Flare id'] || row.id || `Point ${idx + 1}`,
                            ...row,
                            _row: idx + 1,
                            _source: sourceName,
                        }
                    });
                }
            }
        });
        return features;
    }

    function excelToGeoJSON(arrayBuffer, fileName) {
        if (!window.XLSX) throw new Error('Excel reader (SheetJS) is not loaded. Please refresh the page.');
        const workbook = XLSX.read(arrayBuffer, { type:'array' });
        if (!workbook.SheetNames || !workbook.SheetNames.length) throw new Error('Excel workbook has no sheets.');

        const features = [];
        for (const sheetName of workbook.SheetNames) {
            const sheet = workbook.Sheets[sheetName];
            if (!sheet) continue;
            const rows = XLSX.utils.sheet_to_json(sheet, { defval:'' });
            const sheetFeatures = tableRowsToGeoJSON(rows, sheetName);
            if (sheetFeatures.length) features.push(...sheetFeatures);
        }

        if (!features.length) {
            throw new Error(`No geographic coordinate columns (Latitude/Longitude, Lat/Lon, or WKT) could be recognized in ${fileName}.`);
        }
        return { type:'FeatureCollection', features };
    }

    function csvToGeoJSON(text) {
        if (window.XLSX) {
            const workbook = XLSX.read(text, { type:'string' });
            const sheet = workbook.Sheets[workbook.SheetNames[0]];
            const rows = XLSX.utils.sheet_to_json(sheet, { defval:'' });
            const features = tableRowsToGeoJSON(rows, 'CSV');
            if (features.length) return { type:'FeatureCollection', features };
        }
        const lines = text.trim().split(/\r?\n/);
        if (lines.length < 2) throw new Error('Delimited file has no rows.');
        const delimiter = lines[0].includes('\t') ? '\t' : (lines[0].includes(';') && !lines[0].includes(',')) ? ';' : ',';
        const headers = lines[0].split(delimiter).map(h => h.trim().replace(/^["']|["']$/g, ''));
        const rows = lines.slice(1).map(line => {
            const vals = line.split(delimiter).map(v => v.trim().replace(/^["']|["']$/g, ''));
            return Object.fromEntries(headers.map((h, i) => [h, vals[i] ?? '']));
        });
        const features = tableRowsToGeoJSON(rows, 'CSV');
        if (!features.length) throw new Error('No geographic coordinates found in CSV.');
        return { type:'FeatureCollection', features };
    }

    function gpxToGeoJSON(text) {
        const xml = new DOMParser().parseFromString(text, 'application/xml');
        if (xml.querySelector('parsererror')) throw new Error('Invalid GPX document.');
        const features = [];

        xml.querySelectorAll('wpt').forEach((wpt, i) => {
            const lat = parseFloat(wpt.getAttribute('lat'));
            const lon = parseFloat(wpt.getAttribute('lon'));
            if (Number.isFinite(lat) && Number.isFinite(lon)) {
                features.push({
                    type:'Feature',
                    geometry:{ type:'Point', coordinates:[lon, lat] },
                    properties:{
                        name: wpt.querySelector('name')?.textContent?.trim() || `Waypoint ${i + 1}`,
                        desc: wpt.querySelector('desc')?.textContent?.trim() || '',
                        ele: parseFloat(wpt.querySelector('ele')?.textContent || 'NaN') || undefined,
                    }
                });
            }
        });

        xml.querySelectorAll('trk').forEach((trk, i) => {
            const name = trk.querySelector('name')?.textContent?.trim() || `Track ${i + 1}`;
            const coords = [];
            trk.querySelectorAll('trkpt').forEach(pt => {
                const lat = parseFloat(pt.getAttribute('lat'));
                const lon = parseFloat(pt.getAttribute('lon'));
                if (Number.isFinite(lat) && Number.isFinite(lon)) coords.push([lon, lat]);
            });
            if (coords.length > 1) {
                features.push({ type:'Feature', geometry:{ type:'LineString', coordinates:coords }, properties:{ name } });
            }
        });

        xml.querySelectorAll('rte').forEach((rte, i) => {
            const name = rte.querySelector('name')?.textContent?.trim() || `Route ${i + 1}`;
            const coords = [];
            rte.querySelectorAll('rtept').forEach(pt => {
                const lat = parseFloat(pt.getAttribute('lat'));
                const lon = parseFloat(pt.getAttribute('lon'));
                if (Number.isFinite(lat) && Number.isFinite(lon)) coords.push([lon, lat]);
            });
            if (coords.length > 1) {
                features.push({ type:'Feature', geometry:{ type:'LineString', coordinates:coords }, properties:{ name } });
            }
        });

        if (!features.length) throw new Error('No waypoints, tracks, or routes found in this GPX file.');
        return { type:'FeatureCollection', features };
    }

    function normalizeImportedGeoJSON(data) {
        const collections = Array.isArray(data) ? data : [data];
        const features = collections.flatMap(item => item?.type === 'FeatureCollection' ? item.features || [] : item?.type === 'Feature' ? [item] : []);
        if (!features.length) throw new Error('The file contains no GeoJSON features.');
        if (features.length > 50000) throw new Error('Import exceeds the 50,000-feature safety limit.');
        const supported = new Set(['Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon']);
        const validCoordinate = coordinate => Array.isArray(coordinate) && coordinate.length >= 2 && Number.isFinite(Number(coordinate[0])) && Number.isFinite(Number(coordinate[1])) && Math.abs(Number(coordinate[0])) <= 180 && Math.abs(Number(coordinate[1])) <= 90;
        const hasValidCoordinates = coordinates => Array.isArray(coordinates) && coordinates.length > 0 && (validCoordinate(coordinates) || coordinates.every(hasValidCoordinates));
        const accepted = features.filter(feature => supported.has(feature.geometry?.type) && hasValidCoordinates(feature.geometry.coordinates));
        if (!accepted.length) throw new Error('No valid WGS84 point, line or polygon geometry was found.');
        return { type:'FeatureCollection', features:accepted };
    }

    async function parseImportedFiles(files) {
        const list = [...files];
        const totalBytes = list.reduce((sum, file) => sum + Number(file.size || 0), 0);
        if (totalBytes > 100 * 1024 * 1024) throw new Error('Import exceeds the 100 MB safety limit. Split the dataset and try again.');
        const primary = list[0];
        const lower = primary.name.toLowerCase();

        // 1. Excel (.xlsx, .xls)
        if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
            return excelToGeoJSON(await primary.arrayBuffer(), primary.name);
        }

        // 2. CSV / TSV
        if (lower.endsWith('.csv') || lower.endsWith('.tsv')) {
            return csvToGeoJSON(await primary.text());
        }

        // 3. GPX
        if (lower.endsWith('.gpx')) {
            return gpxToGeoJSON(await primary.text());
        }

        // 4. KML
        if (lower.endsWith('.kml')) return kmlToGeoJSON(await primary.text());

        // 5. GeoJSON / JSON / TopoJSON
        if (lower.endsWith('.json') || lower.endsWith('.geojson') || lower.endsWith('.topojson')) {
            return JSON.parse(await primary.text());
        }

        // 6. Shapefile in ZIP
        if (lower.endsWith('.zip')) {
            if (!window.shp) throw new Error('Shapefile reader did not load. Refresh and try again.');
            return window.shp(await primary.arrayBuffer());
        }

        // 7. Unbundled Shapefile files (.shp, .dbf, .prj)
        const byExtension = Object.fromEntries(await Promise.all(list.map(async file => {
            const extension = file.name.split('.').pop().toLowerCase();
            return [extension, ['prj', 'cpg'].includes(extension) ? await file.text() : await file.arrayBuffer()];
        })));
        if (byExtension.shp) {
            if (!window.shp) throw new Error('Shapefile reader did not load. Refresh and try again.');
            return window.shp({ shp:byExtension.shp, dbf:byExtension.dbf, prj:byExtension.prj, cpg:byExtension.cpg });
        }

        // 8. Plain text containing WKT or table
        if (lower.endsWith('.txt') || lower.endsWith('.wkt')) {
            return csvToGeoJSON(await primary.text());
        }

        throw new Error('Unsupported format. Please upload Excel (.xlsx, .xls), CSV, KML, GPX, GeoJSON, or Shapefile (.zip).');
    }

    function lineFeatures(data) {
        const features = data.type === 'FeatureCollection' ? data.features : data.type === 'Feature' ? [data] : [];
        return features.flatMap(feature => feature.geometry?.type === 'LineString' ? [feature] : feature.geometry?.type === 'MultiLineString' ? feature.geometry.coordinates.map((coordinates, i) => ({ type:'Feature', properties:{ ...feature.properties, part:i + 1 }, geometry:{ type:'LineString', coordinates } })) : []);
    }

    async function importPipelineFile(event) {
        const files = event.target.files;
        const file = files?.[0];
        if (!file) return;
        const status = document.getElementById('pipelineImportStatus');
        try {
            status.textContent = 'Validating and converting import…';
            const parsed = normalizeImportedGeoJSON(await parseImportedFiles(files));
            const features = lineFeatures(parsed);
            state.importedDataset = parsed;
            state.importedPipeline = { type:'FeatureCollection', features };
            state.importedPipelineLayer?.remove();
            state.importedPipelineLayer = L.geoJSON(parsed, {
                pmIgnore:false,
                style:feature => ({ color:feature.geometry.type.includes('Polygon') ? '#facc15' : '#38bdf8', weight:4, opacity:.95, fillColor:'#2563eb', fillOpacity:.12, className:feature.geometry.type.includes('Line') ? 'pipeline-upload-line' : '' }),
                pointToLayer:(feature, latlng) => L.circleMarker(latlng, { radius:7, color:'#fff', weight:2, fillColor:'#ec4899', fillOpacity:.95 }),
                onEachFeature:(feature, layer) => {
                    const p = feature.properties || {};
                    // Intelligent GIS property resolution — scan standard DBF/GIS headers
                    const candidates = [
                        p.name, p.Name, p.NAME, p.PIPE_NAME, p.pipename, p.pipe_name,
                        p.FEATURE_NA, p.feature_name, p.FEATURE_NAME,
                        p.ASSET_NAME, p.asset_name, p.FAC_NAME, p.fac_name,
                        p.facility, p.Facility, p.FACILITY,
                        p.site, p.Site, p.SITE, p.LOCATION, p.location, p.Location,
                        p['Field name'], p.field_name, p.FIELD_NAME,
                        p.BLOCK_NAME, p.block_name, p.OML_NAME, p.oml_name, p.OML_ID,
                        p.OPERATOR, p.operator, p.Operator,
                        p.LINE_NAME, p.line_name, p.LABEL, p.label, p.Label,
                        p.DESCRIPTION, p.description, p.Description, p.DESCRIPTIO, p.DESCR,
                        p.STREAM, p.stream, p.TYPE, p.type, p.Type,
                    ];
                    const title = candidates.find(val => val != null && String(val).trim() !== '' && !/^\d+$/.test(String(val).trim()))
                                  || `${feature.geometry.type} #${p.OBJECTID || p.FID || p.id || 'unknown'}`;
                    // Show ALL properties from the attribute table, not just 10
                    const propRows = Object.entries(p)
                        .filter(([k]) => !k.startsWith('_') && k.toLowerCase() !== 'geometry' && k.toLowerCase() !== 'wkt')
                        .map(([k, v]) => {
                            const displayVal = v != null && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '');
                            return `<div style="display:flex;justify-content:space-between;padding:2px 0;border-bottom:1px solid rgba(255,255,255,0.05);"><span style="color:#94a3b8;margin-right:8px;white-space:nowrap;">${escapeHtml(k)}</span><span style="color:#e2e8f0;text-align:right;word-break:break-word;">${escapeHtml(displayVal.substring(0, 120))}</span></div>`;
                        })
                        .join('');
                    layer.bindPopup(`<div style="max-width:360px;max-height:400px;overflow-y:auto;font-size:11px;">
                        <h4 style="margin:0 0 4px;font-size:13px;color:#38bdf8;font-weight:700;">${escapeHtml(String(title))}</h4>
                        <span style="display:inline-block;padding:1px 5px;border-radius:3px;background:rgba(56,189,248,0.15);color:#38bdf8;font-size:10px;margin-bottom:6px;">${escapeHtml(feature.geometry.type)}</span>
                        <div style="margin-top:4px;">${propRows || '<div style="color:#64748b;">No attributes</div>'}</div>
                    </div>`, { maxWidth: 400, maxHeight: 420 });
                },
            }).addTo(state.map);
            state.map.fitBounds(state.importedPipelineLayer.getBounds(), { padding:[35,35] });
            status.textContent = `${[...files].map(item => item.name).join(', ')} · ${parsed.features.length} valid feature${parsed.features.length === 1 ? '' : 's'} · ${features.length} route${features.length === 1 ? '' : 's'}`;
            closeProjectMenu();
            emitHostEvent('bornebit:import-complete', { featureCount:parsed.features.length, routeCount:features.length });
        } catch (error) {
            state.importedPipeline = null; state.importedDataset = null;
            status.textContent = error.message;
        }
    }

    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>'"]/g, character => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' })[character]);
    }

    function pointSegmentKm(point, start, end) {
        const lat0 = point[1] * Math.PI / 180, kx = 111.32 * Math.cos(lat0), ky = 110.57;
        const px = point[0] * kx, py = point[1] * ky, ax = start[0] * kx, ay = start[1] * ky, bx = end[0] * kx, by = end[1] * ky;
        const dx = bx - ax, dy = by - ay, length2 = dx * dx + dy * dy;
        const t = length2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2)) : 0;
        return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    }

    function distanceToPipelineKm(point) {
        let nearest = Infinity;
        state.importedPipeline.features.forEach(feature => feature.geometry.coordinates.slice(1).forEach((end, i) => { nearest = Math.min(nearest, pointSegmentKm(point, feature.geometry.coordinates[i], end)); }));
        return nearest;
    }

    function geometryLines(geometry) {
        if (!geometry) return [];
        if (geometry.type === 'LineString') return [geometry.coordinates];
        if (geometry.type === 'MultiLineString') return geometry.coordinates;
        if (geometry.type === 'GeometryCollection') return (geometry.geometries || []).flatMap(geometryLines);
        return [];
    }

    function nearestPipeline(point) {
        let nearest = { distanceKm:Infinity, name:'Pipeline corridor', id:null };
        (state.pipelineNetworkGeojson?.features || []).forEach(feature => {
            geometryLines(feature.geometry).forEach(line => line.slice(1).forEach((end, index) => {
                const distanceKm = pointSegmentKm(point, line[index], end);
                if (distanceKm < nearest.distanceKm) nearest = {
                    distanceKm,
                    name:feature.properties?.name || 'Pipeline corridor',
                    id:feature.properties?.gem_project_id || feature.properties?.project_id || null,
                };
            }));
        });
        return nearest;
    }

    function nearestKnownFlare(point) {
        let nearestDist = Infinity;
        let nearestFeature = null;
        (state.flareSitesGeojson?.features || []).forEach(feature => {
            if (feature.geometry?.type !== 'Point') return;
            const d = haversineKm({ lat:point[1], lng:point[0] }, { lat:feature.geometry.coordinates[1], lng:feature.geometry.coordinates[0] });
            if (d < nearestDist) {
                nearestDist = d;
                nearestFeature = feature;
            }
        });
        return { distanceKm: nearestDist, feature: nearestFeature };
    }

    function distanceToKnownFlareKm(point) {
        return nearestKnownFlare(point).distanceKm;
    }

    function confidenceScore(value) {
        const confidence = String(value || '').toLowerCase();
        if (confidence === 'high' || Number(confidence) >= 80) return 2;
        if (confidence === 'nominal' || confidence === 'medium' || Number(confidence) >= 30) return 1;
        return 0;
    }

    function evaluatePipelineThermalAlerts() {
        if (!state.allOilFires) return;
        const now = Date.now();
        const candidates = (state.allOilFires || []).filter(f=>f.properties?.review_candidate && OilWatchViirs.inWindow(f,24)).map(feature => {
            const point = feature.geometry?.coordinates;
            if (!point || feature.geometry.type !== 'Point') return null;
            const association=feature.properties?.corridor_association;
            const nearest={distanceKm:association?.distance_km ?? Infinity,name:association?.name || 'Reference corridor'};
            const flareDistanceKm=Infinity;
            const observed = new Date(feature.properties?.acq_time);
            const ageHours = Number.isFinite(Number(feature.properties?.hours_old)) ? Number(feature.properties.hours_old) : (now - observed.getTime()) / 3600000;
            return { feature, point, nearest, flareDistanceKm, observed, ageHours, frp:Number(feature.properties?.frp || 0) };
        }).filter(candidate => candidate && candidate.nearest.distanceKm <= CONFIG.pipelineAlertBufferKm && candidate.ageHours >= 0 && candidate.ageHours <= 24 && candidate.feature.properties?.review_candidate && state.viirsFeedStatus === 'available');

        candidates.forEach(candidate => {
            candidate.repeatCount = 1;
            candidate.score = 5; // Review priority only, not a calibrated probability.
        });

        state.pipelineAlerts = candidates.filter(candidate => candidate.score >= 5).sort((a, b) => b.score - a.score || b.observed - a.observed).map(candidate => ({
            time:candidate.observed,
            site:candidate.nearest.name,
            severity:candidate.score >= 8 ? 'critical' : 'warning',
            message:'Possible pipeline thermal incident — field verification required',
            evidence:`${candidate.nearest.distanceKm.toFixed(2)} km from corridor · ${candidate.frp.toFixed(1)} MW FRP · ${candidate.feature.properties?.confidence || 'unknown'} confidence · ${candidate.repeatCount} nearby detection${candidate.repeatCount === 1 ? '' : 's'} · facility association does not establish cause`,
            point:candidate.point,
            distanceKm:candidate.nearest.distanceKm,
            frp:candidate.frp,
            confidence:candidate.feature.properties?.confidence || 'unknown',
            repeatCount:candidate.repeatCount,
        }));
        state.pipelineAlertEvaluated = true;
        queuePipelineScan(candidates);
        renderPipelineMapStatus(candidates);
        renderAlertsFeed();
    }

    function renderPipelineMapStatus(recentCandidates) {
        const status = document.getElementById('mapAlertStatus');
        if (!status || !state.pipelineAnomalyLayer) return;
        state.pipelineAnomalyLayer.clearLayers();
        if (!state.pipelineAlerts.length) {
            if (state.multiLayerAlerts && state.multiLayerAlerts.length > 0) {
                const top = state.multiLayerAlerts[0];
                status.style.display = 'flex';
                status.className = `map-alert-status map-alert-status--${top.severity || 'warning'}`;
                status.innerHTML = `<strong>${top.title || 'Multi-Layer Infrastructure Anomaly'}</strong><span>${top.site} · ${top.message}</span>`;
                return;
            }
            status.style.display = 'none';
            return;
        }
        status.style.display = 'flex';

        const top = state.pipelineAlerts[0];
        status.classList.add(`map-alert-status--${top.severity}`);
        status.innerHTML = `<strong>Thermal Activity Detected Near Corridor</strong><span>${top.site} · ${top.distanceKm.toFixed(2)} km · ${top.frp.toFixed(1)} MW FRP · operational review</span>`;
        state.pipelineAlerts.forEach(alert => {
            const marker = L.marker([alert.point[1], alert.point[0]], { icon:L.divIcon({
                className:'pipeline-anomaly-marker', html:'<span class="pipeline-anomaly-pulse"></span>',
                iconSize:[24,24], iconAnchor:[12,12], popupAnchor:[0,-14],
            }) });
            marker.bindPopup(`<div class="pipeline-popup"><h3>Activity Detected</h3><span class="pipeline-type pipeline-type--crude_oil">Corridor Proximity</span><div class="pipeline-detail"><strong>Corridor:</strong> ${alert.site}<br><strong>Observed:</strong> ${alert.time.toLocaleString()}<br><strong>Distance:</strong> ${alert.distanceKm.toFixed(2)} km<br><strong>FRP:</strong> ${alert.frp.toFixed(1)} MW<br><strong>Confidence:</strong> ${alert.confidence}<br><strong>Nearby detections:</strong> ${alert.repeatCount}<br><br><small>Thermal activity detected near infrastructure. Confirm on satellite map for gas plant/metering/wellhead proximity.</small></div></div>`, { maxWidth:300, className:'custom-popup' });
            marker.addTo(state.pipelineAnomalyLayer);
            const signature = `${alert.point.join(',')}:${alert.time.toISOString()}`;
            if (alert === top && signature !== state.lastOpenedPipelineAlert) {
                state.lastOpenedPipelineAlert = signature;
                try { localStorage.setItem('oilwatch:last-anomaly-signature', signature); } catch (_) {}
                marker.openPopup();
                startAnomalyAlarm(status);
            }
        });
    }

    async function analyzeImportedPipeline() {
        if (!state.importedPipeline) return;
        const button = document.getElementById('btnAnalyzePipeline'), results = document.getElementById('thermalResults');
        const radiusKm = Number(document.getElementById('pipelineBufferKm').value);
        button.disabled = true; results.innerHTML = '<div class="thermal-loading">Querying seven days of VIIRS observations along corridor…</div>';
        try {
            const bounds = state.importedPipelineLayer.getBounds().pad(radiusKm / 80);
            const envelope = `${bounds.getWest()},${bounds.getSouth()},${bounds.getEast()},${bounds.getNorth()}`;
            const params = new URLSearchParams({ where:'hours_old <= 168', geometry:envelope, geometryType:'esriGeometryEnvelope', inSR:'4326', spatialRel:'esriSpatialRelIntersects', outFields:'latitude,longitude,bright_ti4,bright_ti5,acq_time,satellite,confidence,frp,daynight,hours_old', returnGeometry:'true', outSR:'4326', f:'geojson', resultRecordCount:'16000' });
            const url = `https://services9.arcgis.com/RHVPKKiFTONKtxq3/arcgis/rest/services/Satellite_VIIRS_Thermal_Hotspots_and_Fire_Activity/FeatureServer/0/query?${params}`;
            const response = await fetch(url); if (!response.ok) throw new Error(`VIIRS service returned HTTP ${response.status}`);
            const data = await response.json(); if (data.error) throw new Error(data.error.message);
            const features = (data.features || []).map(feature => ({ ...feature, properties:{ ...feature.properties, corridor_distance_km:Number(distanceToPipelineKm(feature.geometry.coordinates).toFixed(2)) } })).filter(feature => feature.properties.corridor_distance_km <= radiusKm);
            state.thermalResultLayer.clearLayers();
            L.geoJSON({ type:'FeatureCollection', features }, { pointToLayer:(feature, latlng) => L.circleMarker(latlng, { radius:Math.max(4, Math.min(11, 4 + Math.sqrt(Number(feature.properties.frp || 0)))), color:'#fef08a', weight:1, fillColor:'#f97316', fillOpacity:.82 }), onEachFeature:(feature, layer) => { const p=feature.properties; layer.bindPopup(`<strong>VIIRS corridor hotspot</strong><br>${new Date(p.acq_time).toLocaleString()} UTC<br>${p.satellite} · ${p.confidence} confidence<br>${p.bright_ti4 ?? '—'} K · ${p.frp ?? '—'} MW FRP<br>${p.corridor_distance_km} km from pipeline`); } }).addTo(state.thermalResultLayer);
            const high = features.filter(f => String(f.properties.confidence).toLowerCase() === 'high').length;
            const maxFrp = features.length ? Math.max(...features.map(f => Number(f.properties.frp || 0))) : 0;
            results.innerHTML = `<div class="thermal-assessment thermal-assessment--${features.length ? 'medium' : 'low'}"><strong>${features.length} hotspot${features.length === 1 ? '' : 's'} within ${radiusKm} km</strong><span>VIIRS rolling seven-day service</span></div><div class="thermal-metrics"><div><span>High confidence</span><strong>${high}</strong></div><div><span>Maximum FRP</span><strong>${maxFrp.toFixed(1)} MW</strong></div><div><span>Satellites</span><strong>${new Set(features.map(f => f.properties.satellite)).size}</strong></div><div><span>Period</span><strong>168 h</strong></div></div><div class="thermal-date">Live ArcGIS VIIRS service · queried ${new Date().toLocaleString()}</div>`;
            state.thermalResult = { observations:features.map(f => ({ sensor:f.properties.satellite, observed_date:new Date(f.properties.acq_time).toISOString(), lon:f.geometry.coordinates[0], lat:f.geometry.coordinates[1], distance_km:f.properties.corridor_distance_km, brightness_k:f.properties.bright_ti4, frp_mw:f.properties.frp, confidence:f.properties.confidence, day_night:f.properties.daynight, hours_old:f.properties.hours_old })), geojson:{ type:'FeatureCollection', features } };
            document.getElementById('btnThermalCsv').disabled = false; document.getElementById('btnThermalGeojson').disabled = false;
        } catch (error) { results.innerHTML = `<div class="thermal-error">${error.message}</div>`; }
        finally { button.disabled = false; }
    }

    function focusMapArea(value) {
        const areas = {
            nigeria: [[4.0, 2.5], [13.9, 14.7]],
            delta: CONFIG.nigerDeltaBounds,
            akk: [[7.35, 6.25], [12.35, 9.0]],
            offshore: [[3.5, 3.2], [5.8, 8.8]],
        };
        state.map.fitBounds(areas[value] || areas.nigeria, { padding: [24, 24] });
    }

    function selectBasemap(value) {
        if (value === 'google') { showGoogleMap(); return; }
        if (state.amfatActive) disableAmfatComparison();
        hideGoogleMap();
        if (value === 'google_satellite') {
            activateBaseLayer(state.baseLayers['Google Satellite']);
            return;
        }
        if (value === 'streetlevel') {
            activateBaseLayer(state.baseLayers.OpenStreetMap);
            const select = document.getElementById('basemapSelect'); if (select) select.value = 'streetlevel';
            beginStreetLevelSelection();
            return;
        }
        const target = value === 'street' ? state.baseLayers['OpenStreetMap']
            : (value === 'google_satellite' || value === 'google') ? state.baseLayers['Google Satellite']
            : value === 'recent' ? state.baseLayers['Best clear Sentinel-2']
            : value === 'latest' ? state.baseLayers['Latest Sentinel-2']
            : value === 'planet' ? state.baseLayers['Planet latest mosaic']
            : state.baseLayers['OpenStreetMap'];
        if (value === 'planet' && !target) {
            const el = document.getElementById('imageryStatus');
            if (el) {
                el.innerHTML = `<strong>Planet:</strong> ${state.planetStatus?.message || 'checking server configuration…'}`;
                el.classList.add('imagery-status--warning');
            }
            return;
        }
        activateBaseLayer(target || state.baseLayers.OpenStreetMap);
    }

    function activateBaseLayer(target) {
        if (!target || !state.map) return;
        const isSentinel = target === state.baseLayers['Best clear Sentinel-2']
            || target === state.baseLayers['Latest Sentinel-2'];
        const satelliteUnderlay = state.baseLayers['Google Satellite'];
        Object.values(state.baseLayers).forEach(layer => {
            if (layer !== target && !(isSentinel && layer === satelliteUnderlay) && state.map.hasLayer(layer)) {
                state.map.removeLayer(layer);
            }
        });
        // Keep a geographic underlay beneath GEE. If an Earth Engine tile is
        // transparent or briefly unavailable, users see continuous context
        // instead of a dark rectangular hole.
        if (isSentinel && satelliteUnderlay && !state.map.hasLayer(satelliteUnderlay)) {
            satelliteUnderlay.addTo(state.map);
            satelliteUnderlay.setZIndex?.(0);
        }
        if (!state.map.hasLayer(target)) target.addTo(state.map);
        target.setZIndex?.(isSentinel ? 1 : 0);
        if (state.sarScreeningLayer && state.map.hasLayer(state.sarScreeningLayer)) {
            state.sarScreeningLayer.eachLayer(l => l.bringToFront?.());
        }
        const select = document.getElementById('basemapSelect');
        if (select) {
            const name = Object.entries(state.baseLayers).find(([, layer]) => layer === target)?.[0];
            select.value = name === 'Google Satellite' ? 'google_satellite' : name === 'Best clear Sentinel-2' ? 'recent' : name === 'Latest Sentinel-2' ? 'latest' : name === 'Planet latest mosaic' ? 'planet' : 'street';
            try { localStorage.setItem('bornebit:basemap', select.value); } catch (_) {}
        }
    }

    function toggleWorkspaceLayer(input) {
        const layer = state.overlayLayers[input.dataset.layer];
        if (!layer) return;
        if (input.checked) layer.addTo(state.map); else state.map.removeLayer(layer);
        if (input.checked && input.dataset.layer === 'Oil concession blocks') {
            const bounds = L.latLngBounds([]);
            if (state.oilBlocksGeojson) bounds.extend(state.oilBlocksGeojson.getBounds());
            if (state.oplExplorationGeojson) bounds.extend(state.oplExplorationGeojson.getBounds());
            if (bounds.isValid()) state.map.fitBounds(bounds, { padding:[64,64], maxZoom:7 });
        }
        if (input.dataset.layer === 'Oil concession blocks') {
            document.getElementById('oilBlockLegend').hidden = !state.map.hasLayer(state.oilBlocksLayer);
        }
        if (input.dataset.layer === 'Historical spill buffers') {
            renderHistoricalSpillBuffers(input.checked);
        }
        if (input.checked && (input.dataset.layer === 'SAR spill screening' || input.dataset.layer === 'Oil spill search buffers')) {
            loadSpillBuffers();
            if (input.dataset.layer === 'SAR spill screening') {
                if (state.sarScreeningLayer && !state.map.hasLayer(state.sarScreeningLayer)) {
                    state.sarScreeningLayer.addTo(state.map);
                }
                // Automatically ensure radar buzzing buffers overlay on top of the SAR spill screening
                if (state.spillBufferLayer && !state.map.hasLayer(state.spillBufferLayer)) {
                    state.spillBufferLayer.addTo(state.map);
                    const bufCheckbox = document.querySelector('input[data-layer="Oil spill search buffers"]');
                    if (bufCheckbox) bufCheckbox.checked = true;
                }
            }
            if (input.dataset.layer === 'Oil spill search buffers') {
                if (state.spillBufferLayer && !state.map.hasLayer(state.spillBufferLayer)) {
                    state.spillBufferLayer.addTo(state.map);
                }
            }
        }
    }

    async function loadRigRegistry() {
        try {
            const response = await fetch('/data/nuprc_rigs_2026_q1.json');
            if (!response.ok) return;
            state.rigRegistry = await response.json();
            const button = document.getElementById('btnRigRegistry');
            if (button) button.textContent = `${state.rigRegistry.published_summary.total} rigs`;
        } catch (_) { /* offline registry is optional */ }
    }

    async function loadOmlRegistry() {
        try {
            const response = await fetch('/data/nuprc_oml_tenures_2025.json');
            if (!response.ok) return;
            state.omlRegistry = await response.json();
            const button = document.getElementById('btnOmlRegistry');
            if (button) button.textContent = `${state.omlRegistry.records.length} OMLs`;
        } catch (_) { /* offline tenure registry is optional */ }
    }

    function renderOmlRegistry(filterOperator = null) {
        const list = document.getElementById('siteList');
        if (!list || !state.omlRegistry) return;
        document.getElementById('siteCount').textContent = `${state.omlRegistry.records.length} OMLs`;
        list.innerHTML = `
            <div style="display:flex;gap:6px;margin-bottom:8px;padding-bottom:6px;border-bottom:1px solid rgba(255,255,255,0.08);">
                <button type="button" id="btnFilterAllOml" class="map-mode-btn ${!filterOperator ? 'map-mode-btn--active' : ''}" style="font-size:11px;padding:3px 8px;">All (${state.omlRegistry.records.length})</button>
                <button type="button" id="btnFilterSaharaOml" class="map-mode-btn ${filterOperator === 'sahara' ? 'map-mode-btn--active' : ''}" style="font-size:11px;padding:3px 8px;border-color:#f97316;color:#fb923c;">🔥 Sahara Group (7)</button>
            </div>
        `;

        document.getElementById('btnFilterAllOml')?.addEventListener('click', () => renderOmlRegistry(null));
        document.getElementById('btnFilterSaharaOml')?.addEventListener('click', () => renderOmlRegistry('sahara'));

        const records = state.omlRegistry.records.filter(r => {
            if (!filterOperator) return true;
            const op = (r.operator || '').toLowerCase();
            const conc = (r.concession || '').toLowerCase();
            return op.includes('sahara') || op.includes('enageed') || op.includes('eroton') || conc.includes('260') || conc.includes('270') || conc.includes('271') || conc.includes('228');
        });

        records.forEach(record => {
            const isSahara = (record.operator || '').toLowerCase().includes('sahara') || (record.operator || '').toLowerCase().includes('enageed') || (record.operator || '').toLowerCase().includes('eroton');
            const item = document.createElement('div');
            item.className = 'rig-item' + (isSahara ? ' site-item--highlighted' : '');
            item.title = 'Official NUPRC tenure metadata; click to view concession on map';
            item.innerHTML = `
                <i data-lucide="map" class="rig-item__icon" style="${isSahara ? 'color:#f97316;' : ''}"></i>
                <div class="site-item__info">
                    <div class="site-item__name">
                        ${record.concession}
                        ${isSahara ? '<span style="background:rgba(249,115,22,0.18);color:#fb923c;border:1px solid rgba(249,115,22,0.4);padding:1px 6px;border-radius:4px;font-size:10px;font-weight:600;margin-left:6px;">Sahara Asset</span>' : ''}
                    </div>
                    <div class="site-item__detail">${record.terrain} · ${record.area_sq_km.toLocaleString()} km²</div>
                    <div class="site-item__detail" style="${isSahara ? 'color:#fdba74;' : ''}">${record.operator}</div>
                </div>
                <div class="rig-item__status">expires ${record.expiry}</div>
            `;
            item.addEventListener('click', () => focusOmlRecord(record, item));
            list.appendChild(item);
        });
        window.lucide?.createIcons();
    }

    function focusOmlRecord(record, item) {
        if (!state.map.hasLayer(state.oilBlocksLayer)) state.oilBlocksLayer.addTo(state.map);
        const checkbox = document.querySelector('[data-layer="Oil concession blocks"]');
        if (checkbox) checkbox.checked = true;
        document.getElementById('oilBlockLegend').hidden = false;
        let matched = null;
        state.oilBlocksGeojson?.eachLayer(layer => {
            const id = String(layer.feature?.properties?.id || '');
            const target = String(record.concession || '');
            if (id === target || id.includes(target) || target.includes(id) || id.includes(target.replace('OML ', ''))) matched = layer;
        });
        document.querySelectorAll('.rig-item').forEach(row => row.classList.toggle('site-item--active', row === item));
        if (matched) {
            state.map.fitBounds(matched.getBounds(), { padding:[70,70], maxZoom:9 });
            matched.openPopup();
        } else {
            const bounds = state.oilBlocksGeojson?.getBounds();
            if (bounds?.isValid()) state.map.fitBounds(bounds, { padding:[70,70], maxZoom:7 });
            L.popup().setLatLng(state.map.getCenter()).setContent(`<strong>${record.concession}</strong><br>${record.operator}<br>${record.area_sq_km.toLocaleString()} km²<br><small>Tenure record loaded. An authoritative boundary is not available, so mapped reference oil blocks are shown.</small>`).openOn(state.map);
        }
    }

    function renderRigRegistry() {
        const container = document.getElementById('siteList');
        if (!container || !state.rigRegistry) return;
        container.innerHTML = '';
        state.rigRegistry.records.forEach(rig => {
            const active = rig.operational_status?.toLowerCase().startsWith('active');
            const item = document.createElement('div');
            item.className = 'site-item rig-item';
            item.innerHTML = `
                <i data-lucide="triangle" class="rig-item__icon ${active ? 'rig-item__icon--active' : ''}"></i>
                <div class="site-item__info">
                    <div class="site-item__name">${rig.rig_name}</div>
                    <div class="site-item__detail">${rig.rig_type} · ${rig.location || 'Location not published'} · ${rig.operating_company || 'Operator not listed'}</div>
                </div>
                <span class="rig-item__status">${rig.operational_status}</span>`;
            item.title = `Locate ${rig.location || rig.rig_name} on the map`;
            item.addEventListener('click', () => locateRig(rig, item));
            container.appendChild(item);
        });
        const badge = document.getElementById('siteCount');
        const s = state.rigRegistry.published_summary;
        if (badge) badge.textContent = `${s.active} active · ${s.total - s.active} non-active`;
        window.lucide?.createIcons();
    }

    async function locateRig(rig, item) {
        if (!state.map.hasLayer(state.flareSitesLayer)) state.flareSitesLayer.addTo(state.map);
        const flareCheckbox = document.querySelector('[data-layer="Flare sites"]');
        if (flareCheckbox) flareCheckbox.checked = true;
        const cached = JSON.parse(localStorage.getItem('oilwatch-rig-geocodes') || '{}');
        const key = rig.location || rig.rig_name;
        let target = cached[key];
        item.classList.add('rig-item--locating');
        try {
            if (!target) {
                const query = encodeURIComponent(`${key} oil field Nigeria`);
                const response = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=ng&limit=1&q=${query}`);
                const matches = response.ok ? await response.json() : [];
                if (matches.length) {
                    target = { lat: Number(matches[0].lat), lon: Number(matches[0].lon), label: matches[0].display_name, accuracy: 'approximate_geocode' };
                    cached[key] = target;
                    localStorage.setItem('oilwatch-rig-geocodes', JSON.stringify(cached));
                }
            }
            if (!target) {
                item.title = 'NUPRC published the named well location but not coordinates; no reliable public geocode was found.';
                item.classList.add('rig-item--unlocated');
                return;
            }
            state.map.flyTo([target.lat, target.lon], 11, { duration: 0.9 });
            L.popup().setLatLng([target.lat, target.lon]).setContent(`
                <div class="pipeline-popup"><h3>${rig.rig_name}</h3>
                <div class="pipeline-detail"><strong>Reported location:</strong> ${rig.location}<br>
                <strong>Status:</strong> ${rig.operational_status}<br>
                <strong>Map position:</strong> Approximate OSM geocode; not a surveyed rig coordinate</div></div>`).openOn(state.map);
            document.body.classList.add('data-collapsed');
            setTimeout(() => state.map.invalidateSize(), 280);
        } catch (_) {
            item.title = 'Location lookup requires internet access.';
        } finally {
            item.classList.remove('rig-item--locating');
        }
    }

    function toggleElevationDrawing() {
        state.elevationDrawing = !state.elevationDrawing;
        state.elevationPoints = [];
        state.elevationLine?.remove();
        state.elevationLine = L.polyline([], { color: '#22d3ee', weight: 3 }).addTo(state.map);
        document.getElementById('elevationProfile').hidden = false;
        state.map.doubleClickZoom.disable();
        document.getElementById('btnElevation')?.classList.toggle('map-mode-btn--active', state.elevationDrawing);
        document.getElementById('btnElevationDraw')?.classList.toggle('map-mode-btn--active', state.elevationDrawing);
        const source = document.getElementById('elevationSource');
        if (source) source.textContent = state.elevationDrawing ? 'Click points on the map; double-click to finish' : 'Draw a line; double-click to finish';
    }

    function clearElevationProfile() {
        state.elevationDrawing = false;
        state.elevationPoints = [];
        state.elevationLine?.remove();
        state.elevationLine = null;
        state.map?.doubleClickZoom.enable();
        document.getElementById('btnElevation')?.classList.remove('map-mode-btn--active');
        document.getElementById('btnElevationDraw')?.classList.remove('map-mode-btn--active');
        document.getElementById('elevationProfile').hidden = true;
    }

    function clearElevationLine() {
        state.elevationPoints = [];
        state.elevationProfileData = [];
        state.elevationLine?.setLatLngs([]);
        state.elevationChart?.destroy();
        state.elevationChart = null;
        ['elevDistance', 'elevMin', 'elevMax', 'elevAscent', 'elevDescent'].forEach(id => document.getElementById(id).textContent = '--');
        document.getElementById('btnElevationCsv').disabled = true;
        if (!state.elevationDrawing) toggleElevationDrawing();
    }

    async function finishElevationProfile() {
        if (!state.elevationDrawing || state.elevationPoints.length < 2) return;
        state.elevationDrawing = false;
        state.map.doubleClickZoom.enable();
        document.getElementById('btnElevation')?.classList.remove('map-mode-btn--active');
        document.getElementById('btnElevationDraw')?.classList.remove('map-mode-btn--active');
        const panel = document.getElementById('elevationProfile');
        const source = document.getElementById('elevationSource');
        panel.hidden = false;
        source.textContent = 'Sampling 30 m SRTM terrain…';
        try {
            const profile = await sampleTerrariumProfile(state.elevationPoints);
            state.elevationProfileData = profile;
            source.textContent = 'AWS Terrarium / SRTM-derived terrain · approximately 30–40 m sampling';
            renderElevationChart(profile);
            updateElevationStats(profile);
            document.getElementById('btnElevationCsv').disabled = false;
        } catch (error) {
            source.textContent = `Profile unavailable: ${error.message}`;
        }
    }

    const terrainTileCache = new Map();

    function haversineKm(a, b) {
        const rad = value => value * Math.PI / 180;
        const dLat = rad(b.lat - a.lat), dLon = rad(b.lng - a.lng);
        const q = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
        return 6371.0088 * 2 * Math.asin(Math.sqrt(q));
    }

    function interpolateProfilePoints(vertices, maxPoints = 180) {
        const lengths = vertices.slice(1).map((point, index) => haversineKm(vertices[index], point));
        const total = lengths.reduce((sum, value) => sum + value, 0);
        const result = [];
        for (let i = 0; i < maxPoints; i++) {
            const target = total * i / (maxPoints - 1);
            let walked = 0, segment = 0;
            while (segment < lengths.length - 1 && walked + lengths[segment] < target) walked += lengths[segment++];
            const ratio = lengths[segment] ? (target - walked) / lengths[segment] : 0;
            const a = vertices[segment], b = vertices[segment + 1];
            result.push({ lat: a.lat + (b.lat - a.lat) * ratio, lng: a.lng + (b.lng - a.lng) * ratio, distance_km: target });
        }
        return result;
    }

    async function loadTerrainTile(z, x, y) {
        const key = `${z}/${x}/${y}`;
        if (terrainTileCache.has(key)) return terrainTileCache.get(key);
        const promise = new Promise((resolve, reject) => {
            const image = new Image();
            image.crossOrigin = 'anonymous';
            image.onload = () => {
                const canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
                const context = canvas.getContext('2d', { willReadFrequently: true });
                context.drawImage(image, 0, 0); resolve(context);
            };
            image.onerror = () => reject(new Error('Terrain tile could not be loaded'));
            image.src = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${key}.png`;
        });
        terrainTileCache.set(key, promise);
        return promise;
    }

    async function sampleTerrariumProfile(vertices) {
        const zoom = 12;
        const points = interpolateProfilePoints(vertices);
        return Promise.all(points.map(async point => {
            const n = 2 ** zoom;
            const xFloat = (point.lng + 180) / 360 * n;
            const latRad = point.lat * Math.PI / 180;
            const yFloat = (1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2 * n;
            const x = Math.floor(xFloat), y = Math.floor(yFloat);
            const context = await loadTerrainTile(zoom, x, y);
            const pixel = context.getImageData(Math.floor((xFloat - x) * 256), Math.floor((yFloat - y) * 256), 1, 1).data;
            return { distance_km: Number(point.distance_km.toFixed(2)), elevation_m: Number((pixel[0] * 256 + pixel[1] + pixel[2] / 256 - 32768).toFixed(1)) };
        }));
    }

    function updateElevationStats(profile) {
        const elevations = profile.map(row => row.elevation_m);
        let ascent = 0, descent = 0;
        elevations.slice(1).forEach((value, index) => { const delta = value - elevations[index]; if (delta > 0) ascent += delta; else descent -= delta; });
        document.getElementById('elevDistance').textContent = `${profile.at(-1).distance_km.toFixed(1)} km`;
        document.getElementById('elevMin').textContent = `${Math.round(Math.min(...elevations))} m`;
        document.getElementById('elevMax').textContent = `${Math.round(Math.max(...elevations))} m`;
        document.getElementById('elevAscent').textContent = `${Math.round(ascent)} m`;
        document.getElementById('elevDescent').textContent = `${Math.round(descent)} m`;
    }

    function exportElevationCsv() {
        if (!state.elevationProfileData.length) return;
        const csv = ['distance_km,elevation_m', ...state.elevationProfileData.map(row => `${row.distance_km},${row.elevation_m}`)].join('\n');
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
        link.download = `oilwatch-elevation-${new Date().toISOString().slice(0, 10)}.csv`;
        link.click(); URL.revokeObjectURL(link.href);
    }

    function renderElevationChart(profile) {
        const canvas = document.getElementById('elevationChart');
        state.elevationChart?.destroy();
        state.elevationChart = new Chart(canvas, {
            type: 'line',
            data: {
                labels: profile.map(row => row.distance_km),
                datasets: [{ data: profile.map(row => row.elevation_m), borderColor: '#22d3ee', backgroundColor: 'rgba(34,211,238,.15)', fill: true, pointRadius: 0, tension: .2 }],
            },
            options: {
                responsive: true, maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: {
                    x: { title: { display: true, text: 'Distance (km)', color: '#94a3b8' }, ticks: { color: '#94a3b8', maxTicksLimit: 8 } },
                    y: { title: { display: true, text: 'Elevation (m)', color: '#94a3b8' }, ticks: { color: '#94a3b8' } },
                },
            },
        });
    }

    async function toggle3dMap() {
        if (!state.is3d && !window.maplibregl) return;
        const flat = document.getElementById('map');
        const earth = document.getElementById('map3d');
        const btn = document.getElementById('btnMap3d');
        state.is3d = !state.is3d;
        flat.hidden = state.is3d;
        earth.hidden = !state.is3d;
        btn.textContent = state.is3d ? '2D Map' : '3D Earth';
        btn.classList.toggle('map-mode-btn--active', state.is3d);
        document.getElementById('mapZoomReadout').hidden = state.is3d;
        if (!state.is3d) {
            state.globeIntro?.setVisible(false);
            state.map.invalidateSize();
            if (state.map3d) {
                const center = state.map3d.getCenter();
                state.map.setView([center.lat, center.lng], Math.max(2, state.map3d.getZoom()), { animate: false });
            }
            return;
        }
        if (state.map3d) {
            state.map3d.resize();
            const center = state.map.getCenter();
            state.map3d.jumpTo({ center: [center.lng, center.lat], zoom: state.map.getZoom() });
            state.globeIntro?.setVisible(true);
            return;
        }
        if (!window.maplibregl) return;

        state.map3d = new maplibregl.Map({
            container: 'map3d',
            center: [8.5, 6.0],
            zoom: 1.45,
            pitch: 0,
            bearing: 0,
            maxPitch: 85,
            renderWorldCopies: false,
            style: {
                version: 8,
                sources: {
                    imagery: { type: 'raster', tiles: [CONFIG.fallbackTileUrl], tileSize: 256, attribution: CONFIG.fallbackAttribution + ' · reference imagery' },
                    terrain: { type: 'raster-dem', tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'], tileSize: 256, encoding: 'terrarium', maxzoom: 15 },
                },
                layers: [
                    {
                        id: 'imagery',
                        type: 'raster',
                        source: 'imagery',
                        paint: {
                            'raster-saturation': 0.15,
                            'raster-contrast': 0.25,
                            'raster-hue-rotate': 75,
                            'raster-brightness-max': 0.85,
                        }
                    },
                    {
                        id: 'hillshade',
                        type: 'hillshade',
                        source: 'terrain',
                        paint: {
                            'hillshade-shadow-color': '#010807',
                            'hillshade-highlight-color': '#34d399',
                            'hillshade-accent-color': '#059669',
                            'hillshade-exaggeration': 0.5
                        }
                    },
                ],
                terrain: { source: 'terrain', exaggeration: 1 },
            },
        });
        state.map3d.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-left');
        state.map3d.addControl(new maplibregl.FullscreenControl(), 'top-left');
        state.map3d.on('load', async () => {
            try { state.map3d.setProjection({ type: 'globe' }); } catch (_) { /* supported where available */ }
            state.map3d.setSky({ 'sky-color': '#010807', 'horizon-color': '#042f2e', 'fog-color': '#010807', 'sky-horizon-blend': 0.1, 'horizon-fog-blend': 0.1, 'atmosphere-blend': 0.6 });
            state.globeIntro = window.OilWatchGlobeIntro?.(state.map3d);
            state.globeIntro?.setVisible(state.is3d);
            state.globeIntro?.setFireData(state.liveViirsGeojson?.features || []);
            try { state.map3d.setFog({ color: '#042f2e', 'high-color': '#0d9488', 'space-color': '#010807', 'horizon-blend': 0.05 }); } catch (_) { /* optional */ }
            try {
                const pipelines = await fetch(CONFIG.pipelinesUrl).then(r => r.json());
                state.map3d.addSource('pipelines', { type: 'geojson', data: pipelines });
                const routeColor = ['match', ['get', 'type'], 'natural_gas', '#22d3ee', 'refined_products', '#fde047', 'pipeline_unspecified_liquid', '#fb7185', '#f59e0b'];
                state.map3d.addLayer({ id: 'pipeline-shadow', type: 'line', source: 'pipelines', filter: ['==', '$type', 'LineString'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#020617', 'line-width': 6, 'line-blur': 3, 'line-opacity': .28 } });
                state.map3d.addLayer({ id: 'pipeline-casing', type: 'line', source: 'pipelines', filter: ['==', '$type', 'LineString'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': routeColor, 'line-width': 3, 'line-opacity': .2 } });
                state.map3d.addLayer({ id: 'pipelines', type: 'line', source: 'pipelines', filter: ['==', '$type', 'LineString'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': routeColor, 'line-width': 1.5, 'line-opacity': .42 } });
                ['pipeline-casing', 'pipelines'].forEach(id => state.map3d.on('click', id, event => {
                    const p = event.features?.[0]?.properties || {};
                    new maplibregl.Popup().setLngLat(event.lngLat).setHTML(`<strong>${p.name || 'Pipeline corridor'}</strong><br>${(p.type || 'route').replaceAll('_', ' ')}<br>${p.status || 'Status not reported'}`).addTo(state.map3d);
                }));
            } catch (error) { console.warn('3D pipeline load failed:', error.message); }
            try {
                const active = await fetch(CONFIG.activePipelinesUrl).then(response => response.json());
                state.map3d.addSource('active-pipelines', { type: 'geojson', data: active });
                state.map3d.addLayer({ id: 'active-pipeline-glow', type: 'line', source: 'active-pipelines', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#22c55e', 'line-width': 11, 'line-blur': 7, 'line-opacity': .58 } });
                state.map3d.addLayer({ id: 'active-pipelines', type: 'line', source: 'active-pipelines', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#4ade80', 'line-width': 4.5, 'line-opacity': 1 } });
                state.map3d.on('click', 'active-pipelines', event => {
                    const p = event.features?.[0]?.properties || {};
                    new maplibregl.Popup().setLngLat(event.lngLat).setHTML(`<strong>${p.name}</strong><br><span style="color:#22c55e">Operationally confirmed</span><br>${p.operator}<br>Status evidence: ${p.status_as_of}<br><small>Not live SCADA throughput.</small>`).addTo(state.map3d);
                });
            } catch (error) { console.warn('3D active pipeline load failed:', error.message); }
        });
    }

    async function loadWorldBankFlares() {
        try {
            const data = await fetch(CONFIG.flareSitesUrl).then(response => response.json());
            state.flareSitesGeojson = data;
            L.geoJSON(data, {
                pointToLayer: (feature, latlng) => {
                    const p = feature.properties || {};
                    const volume = Number(p.flare_volume_2025_million_m3 || 0);
                    const fieldType = String(p.field_type || '').toUpperCase();
                    const name = String(p.field_name || '').toLowerCase();
                    const isRefineryOrGas = fieldType === 'LNG' || fieldType === 'GAS' || name.includes('refinery') || name.includes('grid');
                    const iconSrc = isRefineryOrGas ? 'assets/icon-refinery.jpg' : 'assets/icon-oilwell.jpg';
                    const iconType = isRefineryOrGas ? 'Refinery / Gas Plant' : 'Oil Well / Field';
                    const size = Math.max(18, Math.min(28, 18 + Math.sqrt(Math.max(volume, 0))));
                    const displayName = /^(na|n\/a|null|undefined|-)$/i.test(String(p.field_name || '').trim()) ? 'Flare site' : (p.field_name || 'Flare site');
                    return L.marker(latlng, { icon: L.divIcon({
                        className: 'flare-facility-marker',
                        html: `<img src="${iconSrc}" alt="${iconType}" title="${displayName} (${iconType})" style="width:100%;height:100%;${volume <= 0 ? 'opacity:0.55;filter:grayscale(60%);' : ''}">`,
                        iconSize: [size, size], iconAnchor: [size / 2, size / 2], popupAnchor: [0, -size / 2],
                    }) });
                },
                onEachFeature: (feature, layer) => {
                    const p = feature.properties;
                    const fieldType = String(p.field_type || '').toUpperCase();
                    const isRefinery = fieldType === 'LNG' || fieldType === 'GAS';
                    const typeBadge = isRefinery ? '<span class="facility-badge facility-badge--refinery">Refinery / Gas</span>' : '<span class="facility-badge facility-badge--oilwell">Oil Well / Field</span>';
                    const popupFieldName = /^(na|n\/a|null|undefined|-)$/i.test(String(p.field_name || '').trim()) ? 'Flare site' : (p.field_name || 'Flare site');
                    layer.bindPopup(`<div style="min-width:180px"><strong>${popupFieldName}</strong><br>${typeBadge}<br>${p.operator || 'Operator not identified'} · ${p.location || ''}<br>2025 estimate: <strong>${Number(p.flare_volume_2025_million_m3 || 0).toFixed(3)} million m³</strong><br><small>World Bank / GFMR / NOAA</small></div>`);
                },
            }).addTo(state.flareSitesLayer);
            evaluatePipelineThermalAlerts();
        } catch (error) { console.warn('Sites/NOAA flare layer failed:', error.message); }
    }

    function renderSingleSpillFeature(feat, targetLayer, isHistorical = false) {
        if (isHistorical) return; // Historical orange search rings disabled by operator preference
        const p = feat.properties || {};
        if (p.type !== 'sar_oil_spill') return; // Render SAR dark-return screening candidates.

        const geom = feat.geometry;
        if (!geom || !geom.coordinates) return;

        let lat, lng;
        let polygonLayer = null;

        if (geom.type === 'Polygon' && geom.coordinates[0]?.length >= 3) {
            const latlngs = geom.coordinates[0].map(pt => [pt[1], pt[0]]);
            polygonLayer = L.polygon(latlngs, {
                pane: 'spillVectorPane',
                className: 'spill-buffer-radar-buzzing',
                color: '#ec4899',
                weight: 2.5,
                fillColor: '#a855f7',
                fillOpacity: 0.24,
                dashArray: '6, 5',
            });
            if (Array.isArray(p.centroid) && p.centroid.length === 2) {
                [lat, lng] = p.centroid;
            } else {
                const center = polygonLayer.getBounds().getCenter();
                lat = center.lat;
                lng = center.lng;
            }
        } else if (geom.type === 'Point') {
            [lng, lat] = geom.coordinates;
            const bufferRadius = p.buffer_radius_m || 110;
            polygonLayer = L.circle([lat, lng], {
                pane: 'spillVectorPane',
                radius: bufferRadius,
                className: 'spill-buffer-radar-buzzing',
                color: '#ec4899',
                weight: 2.5,
                fillColor: '#a855f7',
                fillOpacity: 0.24,
                dashArray: '6, 5',
            });
        } else {
            return;
        }

        const facilityName = p.source_site || p.near_facility || 'Mapped Coastal / Creek Waterway';
        const pulsingMarker = L.marker([lat, lng], {
            icon: L.divIcon({
                className: 'spill-pulse-marker',
                html: `
                    <div class="radar-buzz-wrapper" title="SAR dark-return candidate · screening score ${p.confidence_percent ?? '—'} (not calibrated) · ${p.estimated_area_ha || '?'} ha">
                        <span class="radar-buzz-ring radar-buzz-ring--outer"></span>
                        <span class="radar-buzz-ring radar-buzz-ring--inner"></span>
                        <span class="radar-buzz-center"></span>
                        <span class="radar-buzz-label">⚠️ SAR SPILL (${p.estimated_area_ha || '?'} ha)</span>
                    </div>
                `,
                iconSize: [44, 44],
                iconAnchor: [22, 22],
                popupAnchor: [0, -22],
            }),
            zIndexOffset: 1200,
        });

        const popupHTML = `
            <div class="spill-popup" style="min-width:270px;">
                <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px;">
                    <span style="background:#9d174d;color:#fff;font-size:9px;font-weight:700;padding:2px 6px;border-radius:3px;text-transform:uppercase;">SAR dark-return candidate</span>
                    <span style="background:rgba(168,85,247,0.22);color:#f472b6;border:1px solid #ec4899;font-size:9px;padding:2px 5px;border-radius:3px;">Heuristic score ${p.confidence_percent ?? '—'} · not calibrated</span>
                </div>
                <strong style="color:#f472b6;font-size:13px;display:block;">${p.slick_classification || 'SAR dark-return candidate'}</strong>
                <div style="margin-top:6px;"><strong>Waterway / Zone:</strong> ${facilityName}</div>
                <div><strong>Centroid:</strong> ${lat.toFixed(5)}°N, ${lng.toFixed(5)}°E</div>
                <div><strong>Display-derived damping proxy:</strong> <span style="color:#ec4899;font-weight:700;">${p.vv_backscatter_drop_db ?? '—'}</span> (not a calibrated scene-measured dB value)</div>
                <div><strong>Mapped Slick Area:</strong> ${p.estimated_area_ha || '?'} ha (~${p.buffer_radius_m || '?'}m equiv. radius)</div>
                <div><strong>Screening window:</strong> ${p.screening_window_start || `recent ${p.screening_window_days || 24} days`} to ${p.screening_window_end_exclusive || 'unknown'}; baseline starts ${p.screening_baseline_start || 'unknown'}</div>
                <div><strong>Acquisition date:</strong> unavailable for this pixel-derived candidate</div>
                <div><strong>Generated:</strong> ${p.generated_at || 'unknown'}</div>
                <div style="margin-top:6px;padding:6px;background:rgba(236,72,153,0.12);border-left:2px solid #ec4899;font-size:10px;color:#fce7f3;line-height:1.4;">
                    <strong>Tactical Action:</strong> ${p.recommended_action || 'Deploy UAV visual confirmation and containment boom along slick perimeter.'}
                </div>
                <small style="display:block;margin-top:6px;color:#94a3b8;font-size:9px;">Sentinel-1 VV screening candidate. Dark returns can have other causes; verify scene dates, wind/sea state, vessel activity, and independent evidence before attributing oil or dispatching response.</small>
            </div>
        `;
        pulsingMarker.bindPopup(popupHTML, { maxWidth: 320 });
        polygonLayer.bindPopup(popupHTML, { maxWidth: 320 });

        if (targetLayer) {
            polygonLayer.addTo(targetLayer);
            pulsingMarker.addTo(targetLayer);
        }
    }

    let _sarPolygonFetchTimer = null;
    let _sarPolygonListenerBound = false;

    async function loadSpillBuffers(force = false) {
        try {
            if (!state.map) return;

            if (!_sarPolygonListenerBound) {
                _sarPolygonListenerBound = true;
                state.map.on('moveend', () => {
                    if (!state.map.hasLayer(state.spillBufferLayer)) return;
                    clearTimeout(_sarPolygonFetchTimer);
                    _sarPolygonFetchTimer = setTimeout(() => loadSpillBuffers(true), 350);
                });
                state.map.whenReady(() => {
                    setTimeout(() => loadSpillBuffers(true), 500);
                });
            }

            const zoom = state.map.getZoom();
            const b = state.map.getBounds();
            if (!b || b.getEast() <= b.getWest() || b.getNorth() <= b.getSouth()) {
                return;
            }
            const bbox = [
                b.getWest().toFixed(5),
                b.getSouth().toFixed(5),
                b.getEast().toFixed(5),
                b.getNorth().toFixed(5),
            ].join(',');

            const res = await fetch(`/api/sar-spill-polygons?bbox=${bbox}&z=${Math.round(zoom)}`);
            if (!res.ok) return;
            const geojson = await res.json();

            state.spillBufferLayer?.clearLayers();
            const features = geojson.features || [];
            features.forEach(feat => {
                renderSingleSpillFeature(feat, state.spillBufferLayer, false);
            });

            state.spillBuffersLoaded = true;
            console.log(`✓ SAR dynamic spill mask: ${features.length} thick slick polygon(s) in viewport (z=${Math.round(zoom)})`);
        } catch (err) {
            console.warn('Could not load dynamic SAR spill polygons:', err);
        }
    }

    function renderHistoricalSpillBuffers(show) {
        if (!state.historicalSpillBufferLayer) return;
        state.historicalSpillBufferLayer.clearLayers();
        if (state.map && state.map.hasLayer(state.historicalSpillBufferLayer)) {
            state.historicalSpillBufferLayer.remove();
        }
    }

    async function loadOilBlocks() {
        try {
            const response = await fetch(CONFIG.oilBlocksUrl);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            const blocks = data.features.filter(feature => feature.properties.kind === 'block');
            const legend = document.getElementById('oilBlockLegendItems');
            legend.innerHTML = blocks.map(feature => `<div class="oil-block-legend__item" title="${feature.properties.operator}"><span class="oil-block-swatch" style="background:${feature.properties.color}"></span>${feature.properties.id}</div>`).join('') + '<div class="oil-block-legend__item" title="Separate exploration layer"><span class="oil-block-swatch" style="background:#a855f7;border-style:dashed"></span>OPL exploration</div>';

            state.oilBlocksGeojson = L.geoJSON(data, {
                filter: feature => feature.properties.kind !== 'label',
                style: feature => {
                    const p = feature.properties;
                    if (p.kind === 'pipeline') return { color:p.color, weight:3, opacity:.85, dashArray:p.product === 'natural gas' ? '6,4' : null, lineCap:'round' };
                    if (p.kind === 'block') return { color:'#fff', weight:1.5, fillColor:p.color, fillOpacity:.48, className:'oil-concession-polygon' };
                    return {};
                },
                pointToLayer: (feature, latlng) => L.marker(latlng, { icon:L.divIcon({ className:'oil-terminal-icon', html:'', iconSize:[18,18], iconAnchor:[9,9] }) }),
                onEachFeature: (feature, layer) => {
                    const p = feature.properties;
                    if (p.kind === 'block') {
                        const brand = p.logo ? `<div class="oil-block-popup__brand"><img src="${p.logo}" alt="${p.operator} logo"><strong>${p.operator}</strong></div>` : `<div class="oil-block-popup__brand"><strong>${p.operator}</strong></div>`;
                        const labelBrand = p.logo ? `<span class="oil-block-label__brand"><img src="${p.logo}" alt=""><em>${p.operator}</em></span>` : `<span class="oil-block-label__brand oil-block-label__brand--text"><em>${p.operator}</em></span>`;
                        const formerNumber = p.former_id ? `<small>formerly ${p.former_id}</small>` : '';
                        const labelId = `<span class="oil-block-label__id"><strong>${p.id}</strong><small>${p.name}</small>${formerNumber}</span>`;
                        layer.bindPopup(`<div class="oil-block-popup">${brand}<div class="oil-zone">${p.zone}</div><h3>${p.id}${p.former_id ? ` · formerly ${p.former_id}` : ''} · ${p.name}</h3><div><strong>Facility:</strong> ${p.facility}</div><div class="oil-warning">${p.source_note}<br>Geometry is an approximate display envelope, not a cadastral boundary.</div></div>`);
                        layer.bindTooltip(`<div class="oil-block-label"><span class="oil-block-label__stack">${labelBrand}<i aria-hidden="true"></i>${labelId}</span></div>`, { permanent:true, direction:'center', className:'oil-block-label-wrap', opacity:1 });
                    } else if (p.kind === 'pipeline') {
                        layer.bindPopup(`<strong>${p.name}</strong><br>${p.product}<br><small>Schematic reference corridor</small>`);
                    } else if (p.kind === 'terminal') {
                        layer.bindTooltip(p.name, { direction:'right', offset:[10,0] });
                    }
                },
            });
            state.oilBlocksLayer.addLayer(state.oilBlocksGeojson);
            document.querySelectorAll('[data-oil-zone]').forEach(button => button.addEventListener('click', () => filterOilBlocks(button.dataset.oilZone, button)));
            console.warn('Oil block polygons are schematic reference envelopes:', data.metadata.warning);
        } catch (error) { console.warn('Oil block layer failed:', error.message); }
    }

    function filterOilBlocks(zone, activeButton) {
        document.querySelectorAll('[data-oil-zone]').forEach(button => button.classList.toggle('is-active', button === activeButton));
        state.oilBlocksGeojson?.eachLayer(layer => {
            const p = layer.feature?.properties;
            if (p?.kind !== 'block') return;
            const visible = zone === 'all' || p.zone === zone;
            layer.setStyle({ opacity:visible ? 1 : .12, fillOpacity:visible ? .48 : .05 });
            layer.getTooltip()?.getElement()?.style.setProperty('opacity', visible ? '1' : '.12');
        });
    }

    async function printCartographicMap() {
        const date = document.getElementById('printMapDate');
        if (date) date.textContent = `Prepared ${new Date().toLocaleString()}`;
        state.map?.invalidateSize();
        const button = document.getElementById('btnPrintMap');
        const original = button?.innerHTML;
        if (button) { button.disabled = true; button.textContent = 'Generating PDF…'; }
        try {
            if (!window.html2canvas || !window.jspdf?.jsPDF) throw new Error('PDF generator unavailable');
            document.body.classList.add('pdf-capture-mode');
            state.map?.invalidateSize({ pan:false });
            const target = state.map?.getContainer() || document.getElementById('map');
            const mapImages = [...target.querySelectorAll('img')];
            await Promise.race([
                Promise.all(mapImages.map(image => image.complete ? Promise.resolve() : new Promise(resolve => {
                    image.addEventListener('load', resolve, { once:true }); image.addEventListener('error', resolve, { once:true });
                }))),
                new Promise(resolve => setTimeout(resolve, 4000)),
            ]);
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const canvas = await window.html2canvas(target, { useCORS:true, allowTaint:false, imageTimeout:8000, backgroundColor:'#0b1320', scale:Math.min(2, window.devicePixelRatio || 1), logging:false, removeContainer:true });
            if (canvas.width < 100 || canvas.height < 100) throw new Error('Map capture returned an invalid image');
            const landscape = canvas.width >= canvas.height;
            const pdf = new window.jspdf.jsPDF({ orientation:landscape ? 'landscape' : 'portrait', unit:'mm', format:'a4', compress:true });
            const pageWidth = pdf.internal.pageSize.getWidth(), pageHeight = pdf.internal.pageSize.getHeight();
            const margin = 6, usableWidth = pageWidth - margin * 2, usableHeight = pageHeight - margin * 2;
            const ratio = Math.min(usableWidth / canvas.width, usableHeight / canvas.height);
            const width = canvas.width * ratio, height = canvas.height * ratio;
            pdf.addImage(canvas.toDataURL('image/jpeg', .92), 'JPEG', (pageWidth - width) / 2, (pageHeight - height) / 2, width, height, undefined, 'FAST');
            pdf.save(`bornebit-spatial-map-${new Date().toISOString().slice(0, 10)}.pdf`);
        } catch (error) {
            console.warn('Direct PDF generation failed; opening print fallback.', error);
            window.print();
        } finally {
            document.body.classList.remove('pdf-capture-mode');
            if (button) { button.disabled = false; button.innerHTML = original; window.lucide?.createIcons(); }
        }
    }

    async function loadOplExploration() {
        try {
            const response = await fetch(CONFIG.oplExplorationUrl);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            state.oplExplorationGeojson = L.geoJSON(data, {
                style: feature => ({ color:feature.properties.color || '#a855f7', weight:2, fillColor:feature.properties.color || '#a855f7', fillOpacity:.3, dashArray:'7,5', className:'opl-exploration-polygon' }),
                onEachFeature: (feature, layer) => {
                    const p = feature.properties;
                    layer.bindPopup(`<div class="oil-block-popup"><div class="oil-zone">Exploration licence</div><h3>${p.id} · ${p.name}</h3><div><strong>Operator/reference:</strong> ${p.operator}</div><div class="oil-warning">${p.source_note}<br>Approximate display envelope—not a cadastral boundary.</div></div>`);
                    layer.bindTooltip(`<div class="oil-block-label exploration-label">${p.id}<span>${p.name}</span></div>`, { permanent:true, direction:'center', className:'oil-block-label-wrap', opacity:1 });
                },
            });
            state.oplExplorationLayer.addLayer(state.oplExplorationGeojson);
        } catch (error) { console.warn('OPL exploration layer failed:', error.message); }
    }

    async function loadLiveViirsFires() {
        if (state.viirsLoading) return;
        state.viirsLoading=true;
        try {
            const response = await fetch('/api/observations',{headers:state.viirsEtag?{'If-None-Match':state.viirsEtag}:{}});
            if(response.status===304)return;
            state.viirsEtag=response.headers.get('ETag');
            if (!response.ok) throw new Error(`VIIRS unavailable (${response.status})`);
            const data = await response.json();
            const signature=`${data.fetched_at}:${data.feed_status}:${data.rule_version}`;
            state.viirsFeedStatus = data.feed_status;
            if (signature===state.viirsFeedSignature) return;
            state.viirsFeedSignature=signature;
            state.viirsDataVersion=(state.viirsDataVersion||0)+1;
            state.viirsFetchedAt = data.fetched_at;
            // Keep every valid observation in the region; no silent 24-point cap.
            state.allOilFires = (data.features || []).filter(f => f.properties?.oil_gas_scope?.in_scope === true);
            state.viirsIndex=new OilWatchViirs.Index(state.allOilFires);
            refreshObservedClusters();
            renderSuspectClustersWidget();
            requestViirsRender();
            if (data.feed_status !== 'available') {
                queuePipelineScanFailure(`VIIRS ${data.feed_status}; last fetched ${data.fetched_at || 'never'}`);
            }
        } catch (error) {
            state.viirsFeedStatus = 'unavailable';
            // Preserve the last observations for historical review on transport failure.
            state.viirsEtag=null;
            state.viirsFeedSignature=null;
            state.viirsDataVersion=(state.viirsDataVersion||0)+1;
            refreshObservedClusters();
            renderSuspectClustersWidget();
            requestViirsRender();
            queuePipelineScanFailure(error.message);
        } finally { state.viirsLoading=false; }
    }

    const INFRA_FACILITIES_10KM = [
        { name: 'Port Harcourt Refinery', lat: 4.7600, lon: 7.1055, type: 'refinery' },
        { name: 'Warri Refinery', lat: 5.5672, lon: 5.7158, type: 'refinery' },
        { name: 'Kaduna Refinery', lat: 10.4104, lon: 7.4905, type: 'refinery' },
        { name: 'Dangote Refinery', lat: 6.4587, lon: 4.0141, type: 'refinery' },
        { name: 'Bonny Export Terminal', lat: 4.4167, lon: 7.1500, type: 'terminal' },
        { name: 'Forcados Offshore Terminal', lat: 5.1667, lon: 5.1833, type: 'terminal' },
        { name: 'Escravos Terminal', lat: 5.6000, lon: 5.2000, type: 'terminal' },
        { name: 'Brass Terminal', lat: 4.0667, lon: 6.2833, type: 'terminal' },
        { name: 'Qua Iboe Terminal', lat: 4.5500, lon: 7.9833, type: 'terminal' },
        { name: 'Bonga FPSO (Offshore)', lat: 4.10, lon: 4.80, type: 'fpso' },
        { name: 'Agbami FPSO (Offshore)', lat: 4.28, lon: 4.65, type: 'fpso' },
        { name: 'Cawthorne Channel Flow Station & Gas Hub', lat: 4.5971, lon: 6.8554, type: 'flowstation' },
        { name: 'ANOH Gas Processing Plant & Treatment Facility', lat: 5.5135, lon: 6.9030, type: 'gas_plant' },
        { name: 'Omotosho Metering Station NGIC & Power Plant', lat: 6.7580, lon: 4.7140, type: 'metering_station' },
        { name: 'SuperTech Metering Station NGIC', lat: 6.7620, lon: 4.7210, type: 'metering_station' },
        { name: 'AEGL Gas Terminal', lat: 6.7450, lon: 4.7240, type: 'terminal' },
        { name: 'Obiafu-Obrikom (OB3) Gas Processing Plant', lat: 5.3789, lon: 6.6492, type: 'gas_plant' },
        { name: 'Gbarain-Ubie Integrated Oil & Gas Plant', lat: 4.9750, lon: 6.3250, type: 'gas_plant' },
        { name: 'Utorogu Gas Plant', lat: 5.5450, lon: 5.9680, type: 'gas_plant' },
        { name: 'Ibigwe Flow Station & Gas Plant', lat: 5.5480, lon: 6.9180, type: 'gas_plant' },
        { name: 'Ebocha Oil & Gas Center', lat: 5.4320, lon: 6.6980, type: 'gas_plant' },
        { name: 'Sapele Power Station & Gas Plant', lat: 5.9120, lon: 5.6880, type: 'power_station' },
        { name: 'Afam Power Plant & Gas Metering Hub', lat: 4.8560, lon: 7.2550, type: 'metering_station' },
        { name: 'Alakiri Flowstation & Gas Plant', lat: 4.6780, lon: 7.1850, type: 'flowstation' },
    ];

    function getFireInfraAlert(feature) {
        const p=feature.properties || {}, corridor=p.corridor_association, asset=p.association;
        const pipeDist=corridor?.distance_km ?? Infinity;
        const minFacDist=asset?.distance_km ?? Infinity;
        const distanceKm=Math.min(pipeDist,minFacDist);
        if (!Number.isFinite(distanceKm) || distanceKm>10) return null;
        const isNearPipe=pipeDist<=4 && pipeDist<=minFacDist;
        return { title:isNearPipe?'Pipeline Corridor Thermal Detection':'Facility Perimeter Thermal Hotspot',
            site:(isNearPipe?corridor.name:asset?.name)||'Energy infrastructure reference',
            distanceKm,pipeDist,minFacDist,isNearPipe,frp:Number(p.frp)||0,severity:'warning' };
    }

    function buildTrend(selectedFeature) {
        if (!state.viirsIndex || state.viirsIndex.features !== state.allOilFires) {
            state.viirsIndex = new OilWatchViirs.Index(state.allOilFires || []);
        }
        return state.viirsIndex.trend(selectedFeature);
    }

    function checkTrendAnomaly(feature) {
        return { isTrendAnomaly: feature.properties?._trendAnomaly === true,
            currentFrp: feature.properties?.frp,
            avgPastFrp: feature.properties?.baseline?.median_frp ?? null };
    }

    function requestViirsRender() {
        if (state.viirsRenderFrame) cancelAnimationFrame(state.viirsRenderFrame);
        state.viirsRenderFrame=requestAnimationFrame(() => {
            state.viirsRenderFrame=null;
            renderViirsFiresForTimeline();
        });
    }

    function renderViirsFiresForTimeline() {
        if (!state.liveViirsLayer || !state.map) return;
        const renderVersion=(state.viirsRenderVersion || 0)+1;
        state.viirsRenderVersion=renderVersion;
        const maxHours=state.viirsTimelineHours || 24;
        // Use AOI focus bounds if set, otherwise use the padded map viewport
        const aoiBounds = state.aoiFocusBounds;
        const bounds = aoiBounds ? aoiBounds.pad(.02) : state.map.getBounds().pad(.12);
        const selection=OilWatchViirs.viewport(state.allOilFires || [], maxHours,
            {west:bounds.getWest(),east:bounds.getEast(),south:bounds.getSouth(),north:bounds.getNorth()},
            state.map.getZoom(),state.map.getSize());
        const visibleFires=selection.visible;
        const selected=selection.selected;
        const badge=document.getElementById('timelineCountBadge');
        if (badge) {
            const freshnessLabel = state.viirsFeedStatus === 'available' ? '' : ` · ${state.viirsFeedStatus === 'stale' ? 'STALE CACHE' : 'FEED UNAVAILABLE'}`;
            badge.textContent=`${selected.length.toLocaleString()} observations · ${visibleFires.length.toLocaleString()} on map${freshnessLabel}`;
            badge.title=`${selection.grouped?'Overview markers represent nearby observations. Zoom in to resolve them. ':''}${state.viirsFeedStatus === 'available' ? 'Current provider refresh is available. ' : `Historical cached observations only; provider refresh is ${state.viirsFeedStatus}. Last successful fetch: ${state.viirsFetchedAt || 'unknown'}. `}All seven days remain loaded.`;
        }
        const sliderVal=document.getElementById('timelineSliderValue');
        if (sliderVal) sliderVal.textContent=maxHours<=24?`${maxHours} hours`:`${Math.round(maxHours/24)} days`;
        state.liveViirsGeojson={type:'FeatureCollection',features:selected};
        // The globe draws at most 120 points; avoid transforming a full country archive.
        state.globeIntro?.setFireData(selected.slice(0,120));
        updateOrbitIntroStats();
        const data={type:'FeatureCollection',features:visibleFires};
        const markers=state.viirsMarkers || (state.viirsMarkers=new Map());
        const wanted=new Set(visibleFires.map(OilWatchViirs.identity));
        for (const [key,marker] of markers) {
            if (!wanted.has(key) || marker._oilwatchDataVersion !== state.viirsDataVersion) {
                state.liveViirsLayer.removeLayer(marker); markers.delete(key);
            }
        }

        const drawFrpTrend = (canvas, trend) => {
            if (!canvas) return;
            const width = canvas.clientWidth || 332;
            const height = canvas.clientHeight || 116;
            const ratio = Math.min(window.devicePixelRatio || 1, 2);
            canvas.width = width * ratio;
            canvas.height = height * ratio;
            const ctx = canvas.getContext('2d');
            ctx.scale(ratio, ratio);
            const pad = { left:8, right:8, top:12, bottom:24 };
            const chartW = width - pad.left - pad.right;
            const chartH = height - pad.top - pad.bottom;
            const max = Math.max(...trend.map(day => day.frp ?? 0), 1);
            const points = trend.map((day, index) => ({
                x: pad.left + (chartW * index / (trend.length - 1)),
                y: pad.top + chartH - (day.frp / max * chartH),
                ...day,
            }));
            ctx.strokeStyle = 'rgba(148,163,184,.18)';
            ctx.lineWidth = 1;
            [0, .5, 1].forEach(step => {
                const y = pad.top + chartH * step;
                ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(width - pad.right, y); ctx.stroke();
            });
            const fill = ctx.createLinearGradient(0, pad.top, 0, pad.top + chartH);
            fill.addColorStop(0, 'rgba(249,115,22,.48)');
            fill.addColorStop(1, 'rgba(249,115,22,0)');
            ctx.beginPath(); ctx.moveTo(points[0].x, pad.top + chartH);
            points.forEach(point => ctx.lineTo(point.x, point.y));
            ctx.lineTo(points.at(-1).x, pad.top + chartH); ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
            ctx.beginPath();
            points.forEach((point, index) => { if (trend[index].frp == null) return; if (!index || trend[index-1].frp == null) ctx.moveTo(point.x, point.y); else ctx.lineTo(point.x, point.y); });
            ctx.strokeStyle = '#fb923c'; ctx.lineWidth = 2; ctx.shadowColor = '#f97316'; ctx.shadowBlur = 8; ctx.stroke(); ctx.shadowBlur = 0;
            points.forEach((point, index) => {
                if (trend[index].frp == null) return;
                ctx.beginPath(); ctx.arc(point.x, point.y, point.frp ? 3 : 2, 0, Math.PI * 2);
                ctx.fillStyle = point.frp ? '#fbbf24' : '#475569'; ctx.fill();
            });
            ctx.fillStyle = '#94a3b8'; ctx.font = '9px Inter, sans-serif';
            points.forEach((point, index) => {
                if (index % 2 !== 0 && index !== points.length - 1) return;
                ctx.textAlign = index === 0 ? 'left' : index === points.length - 1 ? 'right' : 'center';
                ctx.fillText(point.label, point.x, height - 6);
            });
        };


        const markerOptions = {
            pointToLayer: (feature, latlng) => {
                const frp = Number(feature.properties.frp || 0);
                const size = frp > 750 ? 31 : frp >= 300 ? 28 : frp >= 100 ? 25 : frp >= 10 ? 22 : 18;
                const ageHours = Number(feature.properties.hours_old);
                const isRecent = Number.isFinite(ageHours) ? ageHours <= 24 : true;
                const isSuspect = Boolean(feature.properties._isSuspectBunkering);

                const { isTrendAnomaly } = checkTrendAnomaly(feature);

                let fireLabel = '';
                let labelClass = '';

                if (isTrendAnomaly) {
                    fireLabel = `⚠️ Trend Anomaly · ${frp < 10 ? frp.toFixed(1) : Math.round(frp)} MW`;
                    labelClass = ' viirs-fire-annotation--trend';
                } else if (feature.properties._classification === 'facility_operational_flare' || feature.properties._classification === 'facility_low_thermal_hotspot' || feature.properties._facilityName) {
                    const rawName = feature.properties._facilityName || '';
                    const shortName = rawName.replace(/ flow station.*/i, '').replace(/ gas plant.*/i, '').replace(/ wellhead.*/i, '').split(' / ')[0].split(' · ')[0].trim();
                    const isValidName = shortName && !/^(na|n\/a|null|undefined|unknown|-|oil & gas field)$/i.test(shortName);
                    const clusterCount = feature.properties._clusterCount || 1;
                    const labelValue = `${frp < 10 ? frp.toFixed(1) : Math.round(frp)} MW`;
                    fireLabel = feature.properties.low_thermal_asset_candidate
                        ? `Low-FRP asset-area candidate · ${labelValue}`
                        : feature.properties._isCluster
                            ? `Asset-area thermal cluster (${clusterCount} pixels) · ${labelValue}`
                            : isValidName
                                ? `Thermal observation near ${shortName} · ${labelValue}`
                                : `Asset-area thermal observation · ${labelValue}`;
                } else if (feature.properties._classification === 'pipeline_corridor_thermal_anomaly') {
                    const corridorName = feature.properties.corridor_association?.name || 'Pipeline Corridor';
                    const offsetKm = feature.properties._pipelineDistKm;
                    const offsetLabel = offsetKm != null ? ` · ${offsetKm.toFixed(1)} km offset` : '';
                    fireLabel = `⚠️ ${corridorName} ROW Anomaly · ${frp < 10 ? frp.toFixed(1) : Math.round(frp)} MW${offsetLabel}`;
                    labelClass = ' viirs-fire-annotation--trend';
                } else if (isSuspect) {
                    const isCluster = Boolean(feature.properties._isCluster);
                    const clusterCount = feature.properties._clusterCount || 1;
                    fireLabel = isCluster
                        ? `Unverified thermal cluster (${clusterCount} pixels) · ${frp < 10 ? frp.toFixed(1) : Math.round(frp)} MW`
                        : `Unverified thermal hotspot · ${frp < 10 ? frp.toFixed(1) : Math.round(frp)} MW`;
                    labelClass = ' viirs-fire-annotation--bunkering';
                } else if (feature.properties.low_thermal_asset_candidate) {
                    fireLabel = `Low-FRP asset-area candidate · ${frp.toFixed(1)} MW`;
                    labelClass = ' viirs-fire-annotation--bunkering';
                } else if (frp > 0 && frp <= 6.0 && feature.properties._minInfraDistKm != null && feature.properties._minInfraDistKm > 1.0) {
                    fireLabel = `🔎 Low-Thermal Hotspot · ${frp.toFixed(1)} MW`;
                    labelClass = ' viirs-fire-annotation--bunkering';
                } else {
                    fireLabel = `VIIRS thermal observation · ${frp < 10 ? frp.toFixed(1) : Math.round(frp)} MW`;
                }

                const annotationText = state.viirsFeedStatus === 'available' ? fireLabel : `CACHED HISTORY · ${fireLabel}`;
                const annotation = isRecent ? `<em class="viirs-fire-annotation${labelClass}">${annotationText}</em>` : '';

                // Radar pulse ONLY for genuine trend anomalies (spikes/explosions) or suspect illegal bunkering
                const alertPulse = state.viirsFeedStatus !== 'available' ? '' : isTrendAnomaly
                    ? '<span class="viirs-pipeline-alert-pulse" title="7-day Trend Anomaly Spike"></span>'
                    : (isSuspect ? '<span class="viirs-bunkering-pulse" title="Thermal group near oil and gas infrastructure"></span>' : '');

                return L.marker(latlng, { icon: L.divIcon({
                    className: `viirs-flare-marker${isTrendAnomaly ? ' viirs-pipeline-marker' : ''}${isSuspect ? ' viirs-bunkering-marker' : ''}`,
                    html: `${alertPulse}<span class="viirs-flare${isRecent ? ' viirs-flare--recent' : ''}" style="--flare-size:${size}px"><i></i><b></b>${annotation}</span>`,
                    iconSize: [size + 10, size + 14], iconAnchor: [(size + 10) / 2, size + 12], popupAnchor: [0, -size],
                }) });
            },
            onEachFeature: (feature, layer) => {
                layer.bindPopup(() => {
                const p = feature.properties;
                const coords = feature.geometry?.coordinates || [0, 0];
                const fireLon = coords[0], fireLat = coords[1];
                const observed = p.acq_time ? new Date(p.acq_time) : null;
                const timeOptions = { month:'numeric', day:'numeric', hour:'numeric', minute:'2-digit', hour12:false };
                const utcTime = observed ? new Intl.DateTimeFormat('en-US', { ...timeOptions, timeZone:'UTC' }).format(observed) : 'unknown time';
                const localTime = observed ? new Intl.DateTimeFormat('en-US', timeOptions).format(observed) : 'unknown time';
                const confidence = ({ nominal:'medium', high:'high', low:'low' })[String(p.confidence || '').toLowerCase()] || String(p.confidence || 'unknown').toLowerCase();
                const frp = p.frp == null ? NaN : Number(p.frp);
                const ageHours = Number(p.hours_old);
                const ageLabel = Number.isFinite(ageHours) ? `${Math.max(0, Math.round(ageHours))} hour${Math.round(ageHours) === 1 ? '' : 's'} ago` : 'recently';
                const satelliteCode = String(p.satellite || 'VIIRS').toUpperCase();
                const satellite = ({ N21:'NOAA-21', N20:'NOAA-20', NPP:'Suomi NPP', SNPP:'Suomi NPP' })[satelliteCode] || satelliteCode.replace('_', '-');

                const { isTrendAnomaly } = checkTrendAnomaly(feature);
                const trend = buildTrend(feature);
                const trendTotal = Math.max(...trend.map(day => day.frp ?? 0));
                const chartId = `viirs-frp-${String(p.OBJECTID || p.objectid || `${feature.geometry.coordinates[0]}-${feature.geometry.coordinates[1]}-${p.acq_time}`).replace(/[^a-zA-Z0-9_-]/g, '')}`;

                const infraAlert = getFireInfraAlert(feature);
                const isSuspect = Boolean(p._isSuspectBunkering);

                let headerBadge = '';
                let headerEyebrow = '';
                let headerTitle = '';

                if (isTrendAnomaly) {
                    headerBadge = `<div class="trend-anomaly-badge">⚠️ Trend Anomaly (Elevated 7-Day FRP Spike)</div>`;
                    headerEyebrow = `7-DAY TREND SPIKE (${ageLabel})`;
                    headerTitle = 'Trend Anomaly';
                } else if (p._classification === 'facility_operational_flare' || p._classification === 'facility_low_thermal_hotspot' || p._facilityName) {
                    const facilityName = p._facilityName || '';
                    const shortName = facilityName.replace(/ flow station.*/i, '').replace(/ gas plant.*/i, '').replace(/ wellhead.*/i, '').split(' / ')[0].split(' · ')[0].trim();
                    const isValidName = shortName && !/^(na|n\/a|null|undefined|unknown|-|oil & gas field)$/i.test(shortName);
                    headerBadge = `<div class="routine-flare-badge" style="background:rgba(34,197,94,0.15);color:#4ade80;border:1px solid rgba(34,197,94,0.4);padding:4px 8px;border-radius:4px;font-weight:bold;font-size:11px;">Asset association · source unconfirmed</div>`;
                    headerEyebrow = `ASSET-AREA THERMAL OBSERVATION (${ageLabel})`;
                    headerTitle = p.low_thermal_asset_candidate
                        ? `Low-FRP observation${isValidName ? ` near ${shortName}` : ''}`
                        : isValidName ? `${shortName} thermal observation` : 'Asset-area thermal observation';
                } else if (p._classification === 'pipeline_corridor_thermal_anomaly') {
                    const corridorName = p.corridor_association?.name || 'Pipeline Corridor';
                    headerBadge = `<div class="pipeline-anomaly-badge" style="background:rgba(245,158,11,0.2);color:#fbbf24;border:1px solid rgba(245,158,11,0.5);padding:4px 8px;border-radius:4px;font-weight:bold;font-size:11px;">⚠️ Pipeline Right-of-Way Thermal Hotspot</div>`;
                    headerEyebrow = `PIPELINE CORRIDOR ROW (${ageLabel})`;
                    headerTitle = `${corridorName} Thermal Anomaly`;
                } else if (isSuspect) {
                    const isCluster = Boolean(p._isCluster);
                    const count = p._clusterCount || 1;
                    const offsetKm = p._minInfraDistKm ? p._minInfraDistKm.toFixed(1) : '3+';
                    headerBadge = `<div class="bunkering-badge" style="background:rgba(239,68,68,0.2);color:#fca5a5;border:1px solid rgba(239,68,68,0.55);padding:4px 8px;border-radius:4px;font-weight:bold;font-size:11px;">Unverified candidate · review required (${offsetKm} km from mapped references)</div>`;
                    headerEyebrow = isCluster ? `SAME-PASS THERMAL PIXEL GROUP (${ageLabel})` : `UNVERIFIED THERMAL OBSERVATION (${ageLabel})`;
                    headerTitle = isCluster ? `Thermal cluster candidate (${count} pixels)` : 'Thermal hotspot candidate';
                } else {
                    const facilityName = p._facilityName || '';
                    const shortName = facilityName.replace(/ flow station.*/i, '').replace(/ gas plant.*/i, '').replace(/ wellhead.*/i, '').split(' / ')[0].split(' · ')[0].trim();
                    const isValidName = shortName && !/^(na|n\/a|null|undefined|unknown|-|oil & gas field)$/i.test(shortName);
                    headerBadge = `<div class="routine-flare-badge" style="background:rgba(34,197,94,0.15);color:#4ade80;border:1px solid rgba(34,197,94,0.4);padding:4px 8px;border-radius:4px;font-weight:bold;font-size:11px;">Thermal observation · Source unconfirmed</div>`;
                    headerEyebrow = `SATELLITE THERMAL OBSERVATION (${ageLabel})`;
                    headerTitle = isValidName ? `${shortName} Thermal` : 'Thermal observation';
                }

                const assetTarget = p._assetTarget ? `<div style="font-size:11px;color:#38bdf8;margin:2px 0 6px;"><strong>Target:</strong> ${p._assetTarget}</div>` : '';
                const opticalMatchBadge = p._snappedToInfrastructure
                    ? `<div style="margin:4px 0 6px;padding:3px 7px;background:rgba(56,189,248,0.12);border:1px solid rgba(56,189,248,0.35);border-radius:4px;font-size:10px;color:#7dd3fc;display:flex;align-items:center;gap:5px;">
                        <span>🎯</span> <strong>Pinpoint 10m Verification:</strong> Flare aligned to registered facility stack.
                       </div>`
                    : '';
                const infraInfo = p._minInfraDistKm != null ? `<div><span>Distance to asset references</span><strong>${p._minInfraDistKm.toFixed(2)} km</strong></div>` : '';
                const landSourceCaution = `<div style="margin:6px 0;padding:6px 8px;background:rgba(148,163,184,0.08);border-left:3px solid #94a3b8;border-radius:3px;font-size:11px;color:#cbd5e1;"><strong>Interpretation:</strong> VIIRS identifies thermal pixels, not their cause. Flaring, vegetation burning, possible unlicensed combustion or bunkering, and sensor artefacts remain possible until checked against land cover and independent evidence.</div>${p.low_thermal_candidate_note ? `<small style="display:block;color:#94a3b8;margin:4px 0;">${p.low_thermal_candidate_note}</small>` : ''}`;
                const pipeInfo = p._pipelineDistKm != null ? `<div><span>Pipeline distance</span><strong>${p._pipelineDistKm.toFixed(2)} km</strong></div>` : '';
                const wellInfo = p._wellDistKm != null ? `<div><span>Nearest flare reference</span><strong>${p._wellDistKm.toFixed(1)} km</strong></div>` : '';
                const corridorInfo = infraAlert?.site ? `<div><span>Sector</span><strong>${infraAlert.site}</strong></div>` : '';

                return `<article class="hotspot-card">
                    <header class="hotspot-card__header">
                        ${headerBadge}
                        <span class="hotspot-card__eyebrow">${headerEyebrow}</span>
                        <h3>${headerTitle}</h3>
                        <p>${infraAlert?.site ? `<strong>${infraAlert.site}</strong> · ` : ''}${ageLabel} by ${satellite}</p>
                    </header>
                    ${assetTarget}
                    ${opticalMatchBadge}
                    ${landSourceCaution}
                    <div class="hotspot-card__metrics">
                        <div><span>FRP</span><strong>${Number.isFinite(frp) ? frp.toFixed(2) : '—'} <small>MW</small></strong></div>
                        <div><span>Confidence</span><strong class="hotspot-confidence hotspot-confidence--${confidence}">${confidence}</strong></div>
                    </div>
                    <div class="hotspot-card__details">
                        ${corridorInfo}
                        ${infraInfo}
                        ${pipeInfo}
                        ${wellInfo}
                        <span>Satellite passed over</span><strong>${utcTime} UTC</strong><small>${localTime} map-client local time</small>
                    </div>
                    ${p._isSuspectBunkering
                        ? `<div style="margin:6px 0;padding:6px 8px;background:rgba(239,68,68,0.1);border-left:3px solid #ef4444;border-radius:3px;font-size:11px;color:#fca5a5;">
                            ⚠️ <strong>Requires Field Questioning:</strong> Thermal detection is <strong>${p._minInfraDistKm ? p._minInfraDistKm.toFixed(1) : '3+'} km outside</strong> registered asset reference points. Location, source, land cover and legality require field verification; proximity alone does not identify bunkering.
                           </div>`
                        : `<div style="margin:6px 0;padding:6px 8px;background:rgba(34,197,94,0.08);border-left:3px solid #22c55e;border-radius:3px;font-size:11px;color:#86efac;">
                            <strong>Source unconfirmed:</strong> Facility association is contextual and does not confirm routine flaring.
                           </div>`
                    }
                    <div style="margin: 8px 0; padding: 6px 8px; background: rgba(56, 189, 248, 0.08); border: 1px dashed rgba(56, 189, 248, 0.35); border-radius: 4px; display: flex; justify-content: space-between; align-items: center;">
                        <span style="font-size: 10px; color: #94a3b8;">Missed plant on Google Maps?</span>
                        <button type="button" onclick="window.verifyLocationAsFacility(${fireLat}, ${fireLon})" style="background: #0284c7; color: #fff; border: none; padding: 3px 8px; border-radius: 3px; font-size: 10px; font-weight: bold; cursor: pointer;">
                            📍 Whitelist Plant
                        </button>
                    </div>
                    <section class="hotspot-trend"><div class="hotspot-trend__heading"><div><span>7-day peak FRP trend</span><small>Within 750 m · gaps are unobserved</small></div><strong>${trend.some(day => day.frp != null) ? trendTotal.toFixed(1)+' MW peak' : '—'}</strong></div><canvas id="${chartId}" class="hotspot-trend__canvas" role="img" aria-label="Seven-day fire radiative power trend"></canvas></section>
                    <footer><span>${trend.reduce((sum, day) => sum + day.count, 0)} nearby observations</span><span>NASA VIIRS · rolling 7 days</span></footer>
                </article>`;
                }, { maxWidth:390, minWidth:350, className:'hotspot-popup' });
                if (feature.properties._displayObservationCount>1) layer.bindTooltip(`${feature.properties._displayObservationCount} nearby observations represented; zoom in to resolve`, {direction:'top'});
                layer.on('popupopen', () => requestAnimationFrame(() => drawFrpTrend(layer.getPopup()?.getElement()?.querySelector('canvas'), buildTrend(feature))));
            },
        };
        let offset=0;
        function drawBatch() {
            if (renderVersion!==state.viirsRenderVersion) return;
            const batch=visibleFires.slice(offset,offset+60).filter(f=>!markers.has(OilWatchViirs.identity(f)));
            L.geoJSON({type:'FeatureCollection',features:batch},markerOptions).eachLayer(marker=>{
                marker._oilwatchDataVersion=state.viirsDataVersion;
                markers.set(OilWatchViirs.identity(marker.feature),marker);
                state.liveViirsLayer.addLayer(marker);
            });
            offset+=60;
            if(offset<visibleFires.length) requestAnimationFrame(drawBatch);
        }
        drawBatch();

        refreshObservedClusters();
        renderSuspectClustersWidget();
        // Alert screening is independent of the display slider and viewport.
        if (state.viirsAlertVersion !== state.viirsDataVersion) {
            evaluatePipelineThermalAlerts(); evaluateMultiLayerInfrastructureAlerts();
            state.viirsAlertVersion=state.viirsDataVersion;
        }
    }

    // ── Global Helper for Facility Whitelisting from Popup Card ──────────
    window.verifyLocationAsFacility = function(lat, lon) {
        const name = prompt(`Enter legitimate facility / plant name to whitelist at [${Number(lat).toFixed(4)}, ${Number(lon).toFixed(4)}]:\n(e.g., Gas Processing Plant, Metering Station, Flow Station)`, 'Verified Production Facility');
        if (!name || !name.trim()) return;
        try {
            const list = JSON.parse(localStorage.getItem('oilwatch_whitelisted_facilities') || '[]');
            list.push({
                name: name.trim(),
                lat: Number(lat),
                lon: Number(lon),
                radius: 6
            });
            localStorage.setItem('oilwatch_whitelisted_facilities', JSON.stringify(list));
            alert(`✓ "${name.trim()}" successfully added to facility registry.\nSaved as an unverified reference proposal. This does not suppress alerts or establish legitimate activity.`);
            loadLiveViirsFires();
        } catch (err) {
            console.error('Failed to whitelist facility:', err);
            alert('Failed to save whitelisted facility: ' + err.message);
        }
    };

    function initThermalTimelineWidget() {
        const widget = document.getElementById('thermalTimelineWidget');
        if (!widget) return;

        widget.querySelectorAll('.timeline-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                widget.querySelectorAll('.timeline-btn').forEach(b => b.classList.remove('is-active'));
                btn.classList.add('is-active');
                const hours = Number(btn.dataset.timelineHours) || 24;
                state.viirsTimelineHours = hours;
                const slider = document.getElementById('timelineHoursSlider');
                if (slider) slider.value = hours;
                requestViirsRender();
            });
        });

        const slider = document.getElementById('timelineHoursSlider');
        slider?.addEventListener('input', (e) => {
            const hours = Number(e.target.value) || 24;
            state.viirsTimelineHours = hours;
            widget.querySelectorAll('.timeline-btn').forEach(b => {
                b.classList.toggle('is-active', Number(b.dataset.timelineHours) === hours);
            });
            requestViirsRender();
        });
    }

    function evaluateMultiLayerInfrastructureAlerts() {
        if (!state.multiLayerAlertLayer) return;
        state.multiLayerAlertLayer.clearLayers();

        const alerts = [];
        const now = new Date();

        // Historical case studies never enter the current-alert feed.
        // 2. Scan active 24h VIIRS fires for statistical 7-day trend anomaly spikes
        const active24hFires = (state.allOilFires || []).filter(feat => {
            const h = Number(feat.properties?.hours_old);
            return Number.isFinite(h) && h >= 0 && h <= 24;
        });

        active24hFires.forEach(fire => {
            const alert = getFireInfraAlert(fire);
            if (!alert) return;
            const coords = fire.geometry?.coordinates;
            if (!coords || coords.length < 2) return;

            const { isTrendAnomaly } = checkTrendAnomaly(fire);
            if (!fire.properties?.review_candidate || state.viirsFeedStatus !== 'available') return;

            alerts.push({
                id: `viirs-infra-${coords[0]}-${coords[1]}`,
                time: new Date(fire.properties?.acq_time || now),
                site: alert.site,
                layer: 'VIIRS Active Fire (24h)',
                isViirsFire: true,
                severity: 'warning',
                title: isTrendAnomaly ? 'Trend Anomaly' : 'Thermal observation for review',
                point: coords,
                distanceKm: alert.distanceKm,
                frp: alert.frp,
                message: `${alert.frp.toFixed(1)} MW thermal detection within ${alert.distanceKm.toFixed(1)} km of ${alert.site}`,
                evidence: `Active VIIRS detection (${alert.frp.toFixed(1)} MW FRP) · ${alert.distanceKm.toFixed(2)} km from energy infrastructure · hours old: ${fire.properties?.hours_old ?? 'recent'}`,
            });
        });

        // 3. Surface active, unverified thermal pixel groups for analyst review.
        const reportedClusters = new Set();
        active24hFires.forEach(fire => {
            if (!fire.properties?._isSuspectBunkering || !fire.properties?.review_candidate || state.viirsFeedStatus !== 'available') return;
            const coords = fire.geometry?.coordinates;
            if (!coords || coords.length < 2) return;
            const frp = Number(fire.properties?.frp || 0);
            const clusterSize = fire.properties?._clusterCount || 1;
            const isCluster = Boolean(fire.properties?._isCluster);
            const isNight = fire.properties?.daynight === 'N';
            const offsetKm = fire.properties?._minInfraDistKm || 3;

            // Group by spatial bucket (~3.0km) so we present concise cluster summaries in the alerts feed
            const clusterKey = `${coords[0].toFixed(2)}_${coords[1].toFixed(2)}`;
            if (reportedClusters.has(clusterKey)) return;
            reportedClusters.add(clusterKey);

            alerts.push({
                id: `viirs-bunker-${clusterKey}`,
                time: new Date(fire.properties?.acq_time || now),
                site: isCluster ? `Thermal cluster candidate (${clusterSize} pixels)` : 'Thermal hotspot candidate',
                layer: 'VIIRS Active Fire (24h)',
                isViirsFire: true,
                severity: 'warning',
                title: isCluster ? 'Unverified thermal cluster' : 'Unverified thermal hotspot',
                point: coords,
                distanceKm: offsetKm,
                frp: frp,
                message: isCluster
                    ? `Same-pass group of ${clusterSize} VIIRS pixels (${frp.toFixed(1)} MW FRP) ${offsetKm.toFixed(1)} km from mapped asset references${isNight ? ' · night pass' : ''}`
                    : `Low-intensity VIIRS thermal observation (${frp.toFixed(1)} MW FRP) ${offsetKm.toFixed(1)} km from mapped asset references${isNight ? ' · night pass' : ''}`,
                evidence: `Screening candidate only. Possible sources include flaring, vegetation burning, unlicensed combustion or bunkering, and sensor artefacts. VIIRS alone does not establish land cover, source or legality.`
            });
        });

        state.multiLayerAlerts = alerts;

        // Render markers for multi-layer alerts on the map:
        // Unified rule (options 2 & 3):
        // - Active VIIRS fires are rendered as enriched flame markers on the Live VIIRS layer with threat pulse & popup.
        // - Pulsing orange dots are reserved EXCLUSIVELY for non-fire multi-sensor anomalies (Landsat LST, vegetation stress, crude blowouts).
        alerts.forEach(alert => {
            if (alert.isViirsFire || alert.layer === 'VIIRS Active Fire (24h)') {
                return; // Do NOT render duplicate orange circle on top of fire markers!
            }
            if (!alert.point || alert.point.length < 2) return;
            const lat = alert.point[1], lng = alert.point[0];
            const marker = L.marker([lat, lng], {
                icon: L.divIcon({
                    className: 'multi-layer-anomaly-marker',
                    html: '<span class="multi-layer-anomaly-pulse" title="Multi-layer non-fire anomaly"></span>',
                    iconSize: [28, 28],
                    iconAnchor: [14, 14],
                    popupAnchor: [0, -16],
                }),
                zIndexOffset: 950,
            });

            const popupHTML = `
                <div class="pipeline-popup">
                    <h3>⚠️ ${alert.title}</h3>
                    <span class="pipeline-type pipeline-type--natural_gas">${alert.layer}</span>
                    <div class="pipeline-detail">
                        <strong>Corridor:</strong> ${alert.site}<br>
                        <strong>Coordinates:</strong> ${lat.toFixed(5)}°N, ${lng.toFixed(5)}°E<br>
                        <strong>Distance to Infra:</strong> ${alert.distanceKm.toFixed(2)} km<br>
                        ${alert.temperatureC ? `<strong>Surface Temp:</strong> ${alert.temperatureC}°C (Δ +${alert.deltaC}°C)<br>` : ''}
                        ${alert.frp ? `<strong>Fire Energy:</strong> ${alert.frp.toFixed(1)} MW FRP<br>` : ''}
                        <strong>Observation:</strong> ${alert.time.toLocaleString()}<br>
                        <br>
                        <small>${alert.evidence}</small>
                    </div>
                </div>
            `;
            marker.bindPopup(popupHTML, { maxWidth: 320, className: 'custom-popup' });
            marker.addTo(state.multiLayerAlertLayer);
        });

        // Re-evaluate map status and alerts feed
        renderPipelineMapStatus([]);
        renderAlertsFeed();
    }

    async function loadActivePipelines() {
        try {
            const data = await fetch(CONFIG.activePipelinesUrl).then(response => response.json());
            L.geoJSON(data, {
                style: feature => ({ color: '#22a866', weight: 4.8, opacity: .98, lineCap: 'round', lineJoin: 'round', className: 'pipeline-active-flow pipeline-route' }),
                onEachFeature: (feature, layer) => {
                    const p = feature.properties;
                    layer.bindPopup(`<div class="pipeline-popup"><h3>${p.name}</h3><span class="pipeline-live-badge"><i></i> Operationally confirmed</span><div class="pipeline-detail"><strong>Operator:</strong> ${p.operator}<br><strong>Status as of:</strong> ${p.status_as_of}<br><strong>Evidence:</strong> ${p.status_evidence}<br><strong>Confidence:</strong> ${Math.round(p.operational_confidence * 100)}%<br><small>${p.flow_claim}. ${p.geometry_accuracy}.</small></div></div>`);
                },
            }).addTo(state.activePipelineLayer);
            console.log(`✓ ${data.features.length} operationally confirmed pipeline systems loaded`);
        } catch (error) { console.warn('Active pipeline layer failed:', error.message); }
    }

    // ═════════════════════════════════════════════════════════
    // MAP
    // ═════════════════════════════════════════════════════════
    function initMap() {
        state.map = L.map('map', {
            center: CONFIG.mapCenter,
            zoom: CONFIG.mapZoom,
            zoomControl: true,
            attributionControl: true,
            zoomAnimation: true,
            fadeAnimation: true,
            markerZoomAnimation: true,
            wheelDebounceTime: 40,
            wheelPxPerZoomLevel: 90,
        });

        // Dedicated permanent panes to ensure correct stacking order:
        // Basemaps (200) < Satellite (250) < Analytical Rasters (350) < Vectors & Spills (450) < Markers (600)
        state.map.createPane('basemapPane');
        state.map.getPane('basemapPane').style.zIndex = '200';

        state.map.createPane('satellitePane');
        state.map.getPane('satellitePane').style.zIndex = '250';

        state.map.createPane('analyticalRasterPane');
        state.map.getPane('analyticalRasterPane').style.zIndex = '350';

        state.map.createPane('spillVectorPane');
        state.map.getPane('spillVectorPane').style.zIndex = '450';

        // ── Base Layers ─────────────────────────────────────
        const streetMap = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            subdomains: ['a', 'b', 'c'],
            attribution: '&copy; OpenStreetMap contributors',
            maxZoom: 19,
            updateWhenIdle: true,
            keepBuffer: 2,
        });

        const googleSatellite = L.tileLayer('https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', {
            attribution: '&copy; Google Maps', maxZoom: 20, crossOrigin: true,
            updateWhenIdle: false, updateWhenZooming: true, keepBuffer: 3,
        });

        state.baseLayers['OpenStreetMap'] = streetMap;
        state.baseLayers['Google Satellite'] = googleSatellite;

        // Use OpenStreetMap only while authenticated best-clear imagery starts.
        // VIIRS is never registered as a basemap; Thermal Buffer invokes it on demand.
        streetMap.addTo(state.map);
        let initialBasemap = 'recent';
        try {
            initialBasemap = localStorage.getItem('bornebit:basemap') || 'recent';
            if (initialBasemap === 'dark') {
                initialBasemap = 'recent';
                localStorage.setItem('bornebit:basemap', 'recent');
            }
        } catch (_) {}
        if (initialBasemap === 'street') activateBaseLayer(streetMap);
        else if (initialBasemap === 'google_satellite') activateBaseLayer(googleSatellite);
        else if (initialBasemap === 'recent' || initialBasemap === 'latest') {
            state.map.removeLayer(streetMap);
            googleSatellite.addTo(state.map).setZIndex(0);
            document.getElementById('basemapSelect').value = initialBasemap;
        }
        else if (initialBasemap === 'planet') document.getElementById('basemapSelect').value = 'planet';
        else activateBaseLayer(streetMap);

        // ── Try to load GEE tiles ───────────────────────────
        loadGEETiles();
        loadPlanetTiles();
        loadAmfatStatus();

        // ── Overlay Layers ──────────────────────────────────
        // Monitored facilities / refineries / terminals / FPSOs
        state.fireLayer = L.layerGroup().addTo(state.map);
        state.refineryTerminalLayer = L.layerGroup().addTo(state.map);
        state.flowStationLayer = L.layerGroup().addTo(state.map);
        state.liveViirsLayer = L.layerGroup().addTo(state.map);

        // Pipeline layer group (populated later)
        state.pipelineLayer = L.layerGroup();
        state.activePipelineLayer = L.layerGroup().addTo(state.map);
        state.flareSitesLayer = L.layerGroup();
        state.oilBlocksLayer = L.layerGroup();
        state.oplExplorationLayer = L.layerGroup();
        state.oilBlocksLayer.addLayer(state.oplExplorationLayer);
        state.missionZoneLayer = L.layerGroup().addTo(state.map);
        state.waypointLayerGroup = L.layerGroup().addTo(state.map);
        state.missionSourceLayer = L.featureGroup().addTo(state.map);
        state.thermalResultLayer = L.layerGroup().addTo(state.map);

        // NDVI layer (placeholder — will be swapped when GEE tiles arrive)
        state.ndviLayer = L.layerGroup();
        state.vegetationAnomalyLayer = L.layerGroup();
        state.thermalLayer = L.layerGroup();
        state.sarScreeningLayer = L.layerGroup();
        state.spillBufferLayer = L.layerGroup().addTo(state.map);
        state.historicalSpillBufferLayer = L.layerGroup();
        state.pipelineAnomalyLayer = L.layerGroup().addTo(state.map);
        state.multiLayerAlertLayer = L.layerGroup().addTo(state.map);

        state.overlayLayers = {
            'Monitored facilities': state.fireLayer,
            'Refineries & terminals': state.refineryTerminalLayer,
            'Flow stations & gas plants': state.flowStationLayer,
            'NDVI': state.ndviLayer,
            'Vegetation anomaly': state.vegetationAnomalyLayer,
            'Landsat surface temperature': state.thermalLayer,
            'Multi-layer infrastructure alerts': state.multiLayerAlertLayer,
            'SAR spill screening': state.sarScreeningLayer,
            'Oil spill search buffers': state.spillBufferLayer,
            'Historical spill buffers': state.historicalSpillBufferLayer,
            'Confirmed active pipelines': state.activePipelineLayer,
            'Reference corridors': state.pipelineLayer,
            'Live VIIRS fires': state.liveViirsLayer,
            'Flare sites': state.flareSitesLayer,
            'Oil concession blocks': state.oilBlocksLayer,
        };

        // ── Layer Control ───────────────────────────────────
        state.layerControl = L.control.layers(state.baseLayers, state.overlayLayers, {
            position: 'topright',
            collapsed: true,
        }).addTo(state.map);
        state.map.on('baselayerchange', event => activateBaseLayer(event.layer));
        state.map.on('overlayadd overlayremove', event => {
            if (event.layer !== state.oilBlocksLayer) return;
            document.getElementById('oilBlockLegend').hidden = !state.map.hasLayer(state.oilBlocksLayer);
            const checkbox = document.querySelector('[data-layer="Oil concession blocks"]');
            if (checkbox) checkbox.checked = event.type === 'overlayadd';
        });

        // ── Scale Bar ───────────────────────────────────────
        L.control.scale({
            position: 'bottomleft',
            metric: true,
            imperial: false,
        }).addTo(state.map);

        // ── Coordinate Display ──────────────────────────────
        const coordDiv = document.createElement('div');
        coordDiv.className = 'coord-display';
        coordDiv.id = 'coordDisplay';
        coordDiv.textContent = 'Lat: --.-- Lon: --.--';
        document.getElementById('mapContainer').appendChild(coordDiv);

        state.map.on('mousemove', (e) => {
            coordDiv.textContent = `Lat: ${e.latlng.lat.toFixed(4)}  Lon: ${e.latlng.lng.toFixed(4)}`;
        });

        state.map.on('mouseout', () => {
            coordDiv.textContent = 'Lat: --.----  Lon: --.----';
        });
        const updateMapSymbolScale = () => {
            const zoom = state.map.getZoom();
            // Dynamic scale adapting smoothly with zoom ratio:
            // zoom 5: 0.65x | zoom 7: 0.86x | zoom 10: 1.28x | zoom 13: 1.70x | zoom 16: 2.25x
            const scale = Math.max(0.65, Math.min(2.35, 0.65 + ((zoom - 5) * 0.145)));
            const container = document.getElementById('mapContainer');
            container?.style.setProperty('--map-marker-scale', scale.toFixed(2));
            container?.classList.toggle('oil-labels-compact', zoom < 7);
            container?.classList.toggle('show-fire-annotations', zoom >= 8);
        };
        state.map.on('zoom zoomend', updateMapSymbolScale);
        state.map.on('zoom zoomend moveend', updateMapZoomReadout);
        state.map.on('moveend zoomend resize', requestViirsRender);
        state.map.on('move zoom resize', updateAmfatBlend);
        updateMapSymbolScale();
        updateMapZoomReadout();
        state.map.on('click', event => {
            if (state.usingGeoman) return;
            if (state.thermalPlacement) {
                if (state.thermalDrawMode === 'point') {
                    state.thermalCentre = event.latlng;
                    state.thermalGeometry = { type:'Point', coordinates:[event.latlng.lng, event.latlng.lat] };
                    state.thermalPlacement = false;
                    state.map.getContainer().classList.remove('thermal-crosshair-mode');
                    drawThermalSelection();
                } else {
                    state.thermalVertices.push(event.latlng);
                    updateThermalSketch();
                    if (state.thermalDrawMode === 'triangle' && state.thermalVertices.length === 3) {
                        finishThermalDrawing();
                        if (state.thermalSketch) acceptMissionLayer(state.thermalSketch, 'Triangle');
                        return;
                    }
                    document.getElementById('thermalHint').textContent = `${state.thermalVertices.length} point${state.thermalVertices.length === 1 ? '' : 's'} added · double-click to finish`;
                }
                return;
            }
            if (!state.elevationDrawing) return;
            state.elevationPoints.push(event.latlng);
            state.elevationLine.setLatLngs(state.elevationPoints);
        });
        state.map.on('dblclick', event => {
            if (finishThermalDrawing()) {
                L.DomEvent.stop(event);
                return;
            }
            finishElevationProfile();
        });

        // ── Zoom to Niger Delta Button ──────────────────────
        const ZoomDeltaControl = L.Control.extend({
            options: { position: 'topleft' },
            onAdd: function () {
                const btn = L.DomUtil.create('button', 'zoom-delta-btn');
                btn.innerHTML = '🛢️ Niger Delta';
                btn.title = 'Zoom to Niger Delta region';
                L.DomEvent.disableClickPropagation(btn);
                L.DomEvent.on(btn, 'click', () => {
                    state.map.fitBounds(CONFIG.nigerDeltaBounds, { padding: [20, 20], duration: 0.8 });
                });
                return btn;
            },
        });
        new ZoomDeltaControl().addTo(state.map);

        // ── Nigeria Outline ─────────────────────────────────
        const nigeriaOutline = [
            [4.27, 2.69], [6.30, 2.72], [7.10, 2.79], [7.97, 3.61],
            [8.50, 4.23], [8.68, 4.66], [9.69, 3.87], [11.20, 3.85],
            [12.00, 4.40], [11.82, 5.97], [12.43, 6.60], [12.70, 8.50],
            [13.70, 8.50], [13.90, 11.00], [13.60, 12.60], [13.15, 13.06],
            [12.30, 13.70], [11.40, 13.40], [10.40, 13.50], [9.60, 12.90],
            [7.80, 13.30], [6.50, 13.60], [5.50, 13.70], [4.25, 13.70],
            [3.60, 12.30], [3.60, 11.70], [3.35, 10.80], [3.10, 9.20],
            [2.72, 7.87], [2.69, 6.76], [2.75, 5.10], [3.22, 4.00],
            [4.27, 2.69],
        ].map(([lat, lon]) => [lat, lon]);

        L.polygon(nigeriaOutline, {
            color: 'rgba(59, 130, 246, 0.25)',
            weight: 1.5,
            fillColor: 'rgba(59, 130, 246, 0.03)',
            fillOpacity: 1,
            dashArray: '6, 4',
        }).addTo(state.map);

        // Niger Delta focus area
        const nigerDelta = [
            [4.0, 4.5], [4.0, 8.5], [6.0, 8.5], [6.0, 4.5], [4.0, 4.5],
        ];

        L.polygon(nigerDelta, {
            color: 'rgba(245, 158, 11, 0.15)',
            weight: 1,
            fillColor: 'rgba(245, 158, 11, 0.02)',
            fillOpacity: 1,
            dashArray: '4, 6',
        }).addTo(state.map);

        // ── Load Pipelines ──────────────────────────────────
        loadPipelines();
        loadActivePipelines();
        loadLiveViirsFires();
        loadWorldBankFlares();
        loadOilBlocks();
        loadOplExploration();
        loadSpillBuffers();

        // ── Atmospheric Wind Streamlines ────────────────────
        if (window.OilWatchWind) {
            window.OilWatchWind.init(state.map);
            const windToggleBtn = document.getElementById('btnToggleWindFlow');
            if (windToggleBtn) {
                windToggleBtn.addEventListener('click', () => {
                    const active = window.OilWatchWind.toggle();
                    windToggleBtn.classList.toggle('active', active);
                });
            }
        }

        // ── Unverified VIIRS thermal cluster review ─────────
        renderSuspectClustersWidget();
        setupSuspectClustersNavigation();

        // Handle resize
        window.addEventListener('resize', () => state.map.invalidateSize());
    }

    function createReliableGeeLayer(url, options) {
        return OilWatchRaster.createLayer(L,url,options,()=>{
            if(state.rasterReadoutFrame)return;
            state.rasterReadoutFrame=requestAnimationFrame(()=>{
                state.rasterReadoutFrame=null;updateMapZoomReadout();
            });
        });
    }

    // ─── GEE Tile Loading ───────────────────────────────────
    async function loadGEETiles() {
        if(state.geeTilesLoading)return;
        state.geeTilesLoading=true;
        try {
            state.lastTileFetchTime = Date.now();
            const response = await fetch(CONFIG.tilesEndpoint);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            state.geeTiles = data;

            if (data.fallback || !data.satellite_url) {
                console.log('GEE tiles unavailable — using fallback:', data.message || 'no satellite_url');
                updateImageryStatus(data);
                await reconcileGeeStatus(data.message || 'Imagery URLs are not ready.');
                scheduleGeeRetry();
                return;
            }

            clearTimeout(state.geeRetryTimer);
            state.geeRetryAttempt = 0;
            updateImageryStatus(data);
            updateGeeChip(true, data.metadata?.newest_scene_date);

            const prevUrls = state.loadedTileUrls || {};
            const urlsUnchanged = Boolean(
                prevUrls.satellite_url &&
                prevUrls.satellite_url === data.satellite_url &&
                prevUrls.latest_satellite_url === data.latest_satellite_url &&
                prevUrls.sar_screening_url === data.sar_screening_url &&
                prevUrls.ndvi_url === data.ndvi_url &&
                prevUrls.vegetation_anomaly_url === data.vegetation_anomaly_url &&
                prevUrls.thermal_url === data.thermal_url &&
                state.baseLayers['Best clear Sentinel-2']
            );

            if (urlsUnchanged) {
                if (data.sar_screening_url) {
                    updateSarStatus(true, `${data.metadata?.sar_recent_scene_count ?? '—'} recent Sentinel-1 scenes · candidate screening`);
                }
                // Ensure the active Sentinel layer maintains proper z-index above underlay
                const selectedMode = document.getElementById('basemapSelect')?.value;
                if (selectedMode === 'recent') {
                    const lyr = state.baseLayers['Best clear Sentinel-2'];
                    if (lyr && state.map.hasLayer(lyr)) lyr.setZIndex?.(1);
                } else if (selectedMode === 'latest') {
                    const lyr = state.baseLayers['Latest Sentinel-2'];
                    if (lyr && state.map.hasLayer(lyr)) lyr.setZIndex?.(1);
                }
                return;
            }

            // High-performance Leaflet tile options for GEE imagery
            const TILE_OPTS = {
                updateWhenIdle: false,
                updateInterval: 100,
                updateWhenZooming: false,
                keepBuffer: 2,
                tileSize: 256,
                maxNativeZoom: 14,
                maxZoom: 19,
                crossOrigin: true,
                bounds: L.latLngBounds([[2.0, 1.5], [14.5, 15.5]]),
                className: 'gee-tile-fade',
            };

            const selectedMode = document.getElementById('basemapSelect')?.value;
            let layersChanged = false;

            const installWithoutFlash = (next, previous) => {
                if (!next) return;
                if (!state.map.hasLayer(next)) next.addTo(state.map);
                const underlay=state.baseLayers['Google Satellite'];
                if(underlay && !state.map.hasLayer(underlay))underlay.addTo(state.map);
                underlay?.setZIndex?.(0);
                const street=state.baseLayers.OpenStreetMap;
                if(street && state.map.hasLayer(street))state.map.removeLayer(street);
                next.setZIndex?.(1);
                const finish = () => {
                    if (previous && previous !== next && state.map.hasLayer(previous)) {
                        state.map.removeLayer(previous);
                    }
                };
                next.once('load', finish);
                // Do not remove previous layer on timeout if tab is backgrounded/idle
                const timeoutRemoval = () => {
                    if (document.hidden) {
                        const onVisible = () => {
                            document.removeEventListener('visibilitychange', onVisible);
                            setTimeout(finish, 1500);
                        };
                        document.addEventListener('visibilitychange', onVisible);
                    } else {
                        finish();
                    }
                };
                setTimeout(timeoutRemoval, 4000);
            };

            // Add GEE Sentinel-2 Live as a base layer if changed or not yet loaded
            if (!state.baseLayers['Best clear Sentinel-2'] || data.satellite_url !== prevUrls.satellite_url) {
                const geeTileLayer = createReliableGeeLayer(data.satellite_url, {
                    ...TILE_OPTS,
                    pane: 'satellitePane',
                    attribution: '&copy; <a href="https://earthengine.google.com">Google Earth Engine</a> — Sentinel-2',
                });
                const previousGeeLayer = state.baseLayers['Best clear Sentinel-2'];
                const previousWasActive = previousGeeLayer && state.map.hasLayer(previousGeeLayer);
                state.baseLayers['Best clear Sentinel-2'] = geeTileLayer;
                layersChanged = true;

                if (previousWasActive || selectedMode === 'recent') {
                    installWithoutFlash(geeTileLayer, previousGeeLayer);
                }
            }

            if (data.latest_satellite_url && (!state.baseLayers['Latest Sentinel-2'] || data.latest_satellite_url !== prevUrls.latest_satellite_url)) {
                const latestGeeLayer = createReliableGeeLayer(data.latest_satellite_url, {
                    ...TILE_OPTS,
                    pane: 'satellitePane',
                    attribution: '&copy; <a href="https://earthengine.google.com">Google Earth Engine</a> — latest clear Sentinel-2, gap-filled',
                });
                const previousLatestLayer = state.baseLayers['Latest Sentinel-2'];
                const latestWasActive = previousLatestLayer && state.map.hasLayer(previousLatestLayer);
                state.baseLayers['Latest Sentinel-2'] = latestGeeLayer;
                layersChanged = true;

                if (latestWasActive || selectedMode === 'latest') {
                    installWithoutFlash(latestGeeLayer, previousLatestLayer);
                }
            }

            // Update layer control only if layer instances changed
            if (layersChanged && state.layerControl) {
                state.layerControl.remove();
                state.layerControl = L.control.layers(state.baseLayers, state.overlayLayers, {
                    position: 'topright',
                    collapsed: true,
                }).addTo(state.map);
            }

            // Add NDVI overlay if changed (always rendered on top of satellite imagery)
            if (data.ndvi_url && data.ndvi_url !== prevUrls.ndvi_url) {
                const ndviTileLayer = createReliableGeeLayer(data.ndvi_url, {
                    ...TILE_OPTS,
                    pane: 'analyticalRasterPane',
                    attribution: `Google Earth Engine · Sentinel-2 clear-pixel NDVI · ${data.vegetation_timestamp || 'latest'}`,
                    opacity: 0.78,
                });
                state.ndviLayer.clearLayers();
                state.ndviLayer.addLayer(ndviTileLayer);
            }

            if (data.vegetation_anomaly_url && data.vegetation_anomaly_url !== prevUrls.vegetation_anomaly_url) {
                const anomalyTileLayer = createReliableGeeLayer(data.vegetation_anomaly_url, {
                    ...TILE_OPTS,
                    pane: 'analyticalRasterPane',
                    attribution: `Google Earth Engine · vegetation anomaly against 365-day baseline · ${data.vegetation_timestamp || 'latest'}`,
                    opacity: 0.82,
                });
                state.vegetationAnomalyLayer.clearLayers();
                state.vegetationAnomalyLayer.addLayer(anomalyTileLayer);
            }

            if (data.thermal_url && data.thermal_url !== prevUrls.thermal_url) {
                const thermalTileLayer = createReliableGeeLayer(data.thermal_url, {
                    ...TILE_OPTS,
                    pane: 'analyticalRasterPane',
                    attribution: `Landsat 8/9 L2 surface-temperature context · ${data.metadata?.thermal_window_days || 30}-day cloud-masked composite (${data.metadata?.thermal_start || 'date unavailable'} to ${data.metadata?.date_end || 'latest'}) · newest scene ${data.metadata?.thermal_newest_scene_date || 'unknown'} · ${data.metadata?.thermal_scene_count ?? 'unknown'} scenes · ~100 m native; pixel dates vary`,
                    maxNativeZoom: 11,
                    opacity: 0.78,
                });
                state.thermalLayer.clearLayers();
                state.thermalLayer.addLayer(thermalTileLayer);
            }

            if (data.sar_screening_url) {
                if (data.sar_screening_url !== prevUrls.sar_screening_url || !prevUrls.sar_screening_url) {
                    const sarTileLayer = createReliableGeeLayer(data.sar_screening_url, {
                        ...TILE_OPTS,
                        pane: 'spillVectorPane',
                        maxNativeZoom: 16,
                        maxZoom: 20,
                        opacity: 0.88,
                        className: 'sar-spill-layer-crisp',
                        attribution: 'Google Earth Engine · Sentinel-1 VV dark-return screening · candidates only',
                    });
                    state.sarScreeningLayer.clearLayers();
                    state.sarScreeningLayer.addLayer(sarTileLayer);
                }
                updateSarStatus(true, `${data.metadata?.sar_recent_scene_count ?? '—'} recent Sentinel-1 scenes · candidate screening`);
            } else {
                updateSarStatus(false, 'No usable Sentinel-1 screening layer returned.');
            }

            state.loadedTileUrls = {
                satellite_url: data.satellite_url,
                latest_satellite_url: data.latest_satellite_url,
                sar_screening_url: data.sar_screening_url,
                ndvi_url: data.ndvi_url,
                vegetation_anomaly_url: data.vegetation_anomaly_url,
                thermal_url: data.thermal_url,
            };

            console.log('✓ GEE tile layers loaded successfully');

        } catch (e) {
            console.error('GEE layer refresh failed:', e);
            await reconcileGeeStatus(e.message);
            scheduleGeeRetry();
        } finally { state.geeTilesLoading=false; }
    }

    function scheduleGeeRetry() {
        clearTimeout(state.geeRetryTimer);
        const delays = [2000, 5000, 15000, 30000, 60000];
        const delay = delays[Math.min(state.geeRetryAttempt, delays.length - 1)];
        state.geeRetryAttempt += 1;
        state.geeRetryTimer = setTimeout(loadGEETiles, delay);
    }

    async function reconcileGeeStatus(layerError) {
        let connected = false;
        let credentialsPresent = false;
        try {
            const response = await fetch(CONFIG.geeStatusEndpoint, { cache: 'no-store' });
            if (response.ok) {
                const status = await response.json();
                connected = Boolean(status.connected);
                credentialsPresent = Boolean(status.credentials_present);
            }
        } catch (_) {}
        updateGeeChip(connected, connected ? 'connected' : undefined, credentialsPresent);
        const el = document.getElementById('imageryStatus');
        if (el) {
            el.innerHTML = connected
                ? `<strong>Earth Engine connected:</strong> imagery layer refresh is retrying automatically · ${layerError}`
                : credentialsPresent
                    ? '<strong>Earth Engine offline:</strong> credentials found, but Google OAuth is unreachable · fallback imagery active · retrying in the background'
                    : '<strong>Earth Engine:</strong> credentials are not configured · open the setup guide';
            el.classList.toggle('imagery-status--warning', !connected);
        }
        updateSarStatus(false, connected ? 'Layer refresh pending.' : 'Earth Engine offline; fallback mode active.');
    }

    function updateSarStatus(ready, message) {
        const el = document.getElementById('sarStatus');
        if (!el) return;
        el.className = `sar-status sar-status--${ready ? 'ready' : 'offline'}`;
        el.textContent = ready ? `SAR ready · ${message}` : `SAR unavailable · ${message}`;
    }

    async function loadPlanetTiles() {
        try {
            const response = await fetch(CONFIG.planetStatusEndpoint);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            state.planetStatus = data;
            if (!data.configured || !data.tile_url) return;
            const planetLayer = L.tileLayer(data.tile_url, {
                attribution: '&copy; Planet Labs PBC',
                maxZoom: 18,
                crossOrigin: true,
            });
            state.baseLayers['Planet latest mosaic'] = planetLayer;
            if (state.layerControl) state.layerControl.remove();
            state.layerControl = L.control.layers(state.baseLayers, state.overlayLayers, {
                position: 'topright',
                collapsed: true,
            }).addTo(state.map);
            if (document.getElementById('basemapSelect')?.value === 'planet') {
                activateBaseLayer(planetLayer);
                const el = document.getElementById('imageryStatus');
                if (el) {
                    el.innerHTML = `<strong>Planet mosaic:</strong> ${data.mosaic} · commercial imagery stream via secure server proxy`;
                    el.classList.remove('imagery-status--warning');
                }
            }
        } catch (error) {
            state.planetStatus = { configured: false, message: `Planet status unavailable: ${error.message}` };
        }
    }

    async function loadAmfatStatus() {
        const label=document.getElementById('amfatAvailability');
        if(label) label.textContent=state.geeTiles?.latest_satellite_url?'Native 10 m imagery ready':'Waiting for satellite imagery…';
    }

    async function toggleAmfatComparison() {
        if(state.amfatActive){disableAmfatComparison();return;}
        const panel=document.getElementById('amfatCompare');
        if(panel) panel.hidden=false;
        if(!state.geeTiles?.latest_satellite_url){
            await loadGEETiles();
            if(!state.geeTiles?.latest_satellite_url){
                const label=document.getElementById('amfatAvailability');
                if(label) label.textContent='Satellite imagery unavailable; retry when connected';
                return;
            }
        }
        hideGoogleMap();
        // Google tiles stay in the same Leaflet CRS/camera. No second map, forced
        // zoom or GPU inference is needed for a native-resolution swipe.
        activateBaseLayer(state.baseLayers['Google Satellite']);
        const pane=state.map.getPane('amfatPane') || state.map.createPane('amfatPane');
        pane.style.zIndex='250';pane.style.pointerEvents='none';
        if(state.amfatLayer) state.map.removeLayer(state.amfatLayer);
        state.amfatLayer=createReliableGeeLayer(state.geeTiles.latest_satellite_url,{
            pane:'amfatPane',maxNativeZoom:14,maxZoom:20,minZoom:5,keepBuffer:0,
            updateWhenIdle:false,updateInterval:100,updateWhenZooming:false,crossOrigin:true,
            attribution:'Native Sentinel-2 10 m · latest available clear pixels; acquisition dates vary',
        });
        state.amfatLayer.on('tileerror',()=>{
            const label=document.getElementById('amfatAvailability');
            if(label) label.textContent='Some satellite tiles are retrying; Google reference remains visible';
        });
        state.amfatLayer.on('loading',()=>{
            const label=document.getElementById('amfatAvailability');
            if(label) label.textContent='Loading latest available clear 10 m imagery…';
        });
        state.amfatLayer.on('load',()=>{
            const label=document.getElementById('amfatAvailability');
            const meta=state.geeTiles.metadata || {};
            if(label) label.textContent=`Native 10 m · newest catalog scene ${meta.newest_scene_date || 'unknown'} · ${meta.mosaic_window_days || 120}-day clear-pixel window`;
        });
        state.amfatActive=true;
        state.amfatLayer.addTo(state.map);
        document.getElementById('btnAmfatCompare')?.classList.add('map-mode-btn--active','workbench-menu--active');
        updateAmfatBlend();updateMapZoomReadout();
        const el=document.getElementById('imageryStatus');
        if(el){el.textContent='Compare: native Sentinel-2 10 m (left) / Google Satellite (right). Satellite acquisition dates vary; clear gaps show the reference map.';el.classList.remove('imagery-status--warning');}
    }

    function updateAmfatBlend() {
        if(!state.map)return;
        const slider=document.getElementById('amfatBlend');
        const position=Number(slider?.value ?? 50);
        const container=state.amfatLayer?.getContainer();
        if(container && state.amfatActive){
            const size=state.map.getSize();
            const nw=state.map.containerPointToLayerPoint([0,0]);
            const split=state.map.containerPointToLayerPoint([size.x*position/100,size.y]);
            // Leaflet's pane moves when panning. Clip in layer coordinates so
            // the divider stays pinned to the viewport, not the moving tile grid.
            container.style.clip=`rect(${nw.y}px, ${split.x}px, ${split.y}px, ${nw.x}px)`;
            container.style.clipPath='none';
        }
        const line=document.getElementById('amfatSwipeLine');
        if(line){line.hidden=!state.amfatActive;line.style.left=`${position}%`;}
        const output=document.getElementById('amfatBlendValue');
        if(output)output.textContent=`Sentinel-2 ${Math.round(position)}% · Google Satellite ${Math.round(100-position)}%`;
    }

    function disableAmfatComparison() {
        if (state.amfatLayer && state.map?.hasLayer(state.amfatLayer)) state.map.removeLayer(state.amfatLayer);
        state.amfatActive = false;
        updateMapZoomReadout();
        document.getElementById('btnAmfatCompare')?.classList.remove('map-mode-btn--active', 'workbench-menu--active');
        const panel = document.getElementById('amfatCompare');
        if (panel) panel.hidden = true;
        const line = document.getElementById('amfatSwipeLine');
        if (line) line.hidden = true;
        if (state.geeTiles) updateImageryStatus(state.geeTiles);
    }

    function updateGeeChip(connected, newestScene, credentialsPresent = false) {
        updateMapZoomReadout();
        const chip = document.getElementById('btnGeeStatus');
        const label = document.getElementById('geeChipText');
        chip?.classList.toggle('gee-chip--connected', connected);
        if (label) label.textContent = connected
            ? `GEE · ${newestScene || 'ready'}`
            : credentialsPresent ? 'GEE offline · retrying' : 'GEE setup required';
    }

    function updateMapZoomReadout() {
        const readout = document.getElementById('mapZoomReadout');
        if (!readout || !state.map) return;
        const zoom = state.map.getZoom();
        const latitude = state.map.getCenter().lat;
        const metresPerPixel = 156543.03392 * Math.cos(latitude * Math.PI / 180) / (2 ** zoom);
        const imagery = state.amfatActive
            ? 'Google / native Sentinel-2 10 m comparison'
            : 'Sentinel-2 source 10 m';
        readout.textContent = `Zoom ${zoom} · map ${metresPerPixel.toFixed(metresPerPixel < 10 ? 1 : 0)} m/px · ${imagery}`;
        const previews=document.querySelectorAll('.leaflet-tile[data-quality^="coarse_preview"]').length;
        const previewErrors=document.querySelectorAll('.leaflet-tile[data-quality="coarse_preview_error"]').length;
        if(previews)readout.textContent+=previewErrors?' · coarse preview; some detail unavailable':' · coarse preview; detail loading';
        readout.classList.remove('map-zoom-readout--warning');
    }

    function updateImageryStatus(data) {
        const el = document.getElementById('imageryStatus');
        if (!el) return;
        if (state.amfatActive) return;
        if (data.fallback || !data.metadata) {
            const configured = Boolean(data.gee_available);
            el.innerHTML = configured
                ? `<strong>Earth Engine connected:</strong> ${data.message || 'imagery is refreshing automatically'}`
                : `<strong>Satellite:</strong> ${data.message || 'Earth Engine is not connected'} · fallback reference map shown · rolling seven-day VIIRS fire overlay remains available`;
            el.classList.add('imagery-status--warning');
            return;
        }
        const m = data.metadata;
        el.title = `Sentinel-2 Best-Clear Mosaic | Newest: ${m.newest_scene_date || m.date_end} | Window: ${m.mosaic_window_days || 120} days (${m.scene_count} scenes) | ${m.quality_method || 'Cloud/shadow masked'} | newest scene is regional, not every pixel | 10m native`;
        el.innerHTML = `<strong>Sentinel-2:</strong> ${m.newest_scene_date || m.date_end} · native 10 m · ${m.mosaic_window_days || 120}-day clear-pixel mosaic`;
        el.classList.remove('imagery-status--warning');
    }

    // ─── Pipeline Loading ───────────────────────────────────
    async function loadPipelines() {
        try {
            const response = await fetch(CONFIG.pipelinesUrl);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const geojson = await response.json();
            state.pipelineNetworkGeojson = geojson;
            if (geojson.metadata?.verification_status !== 'verified') {
                console.warn('Pipeline layer is schematic:', geojson.metadata?.warning);
            }

            // A pale casing below each route keeps separate networks legible
            // over both satellite and street basemaps, like a transit map.
            L.geoJSON(geojson, {
                filter: feature => feature.properties?.category === 'pipeline',
                style: { color:'#18242c', weight:8, opacity:.9, lineCap:'round', lineJoin:'round', className:'pipeline-route-casing' },
                interactive:false,
            }).addTo(state.pipelineLayer);

            L.geoJSON(geojson, {
                filter: feature => feature.properties?.category === 'pipeline',
                style: { color:'#b8c4cb', weight:5.5, opacity:.88, lineCap:'round', lineJoin:'round' },
                interactive:false,
            }).addTo(state.pipelineLayer);

            L.geoJSON(geojson, {
                style: (feature) => {
                    const pType = feature.properties.type || 'crude_oil';
                    const style = PIPELINE_STYLES[pType] || PIPELINE_STYLES.crude_oil;
                    return {
                        color: style.color,
                        weight: 2.1,
                        dashArray: null,
                        opacity: style.opacity,
                        lineCap: 'round',
                        lineJoin: 'round',
                        className: 'pipeline-reference-pipe',
                    };
                },
                pointToLayer: (feature, latlng) => {
                    const category = feature.properties.category;
                    const colors = { terminal: '#a855f7', refinery: '#ec4899', depot: '#3b82f6' };
                    const radii = { terminal: 7, refinery: 8, depot: 5 };
                    const size = (radii[category] || 5) * 2 + 4;
                    return L.marker(latlng, {
                        icon: L.divIcon({
                            className: 'asset-triangle-icon',
                            html: `<i data-lucide="triangle" style="color:${colors[category] || '#94a3b8'}"></i>`,
                            iconSize: [size, size], iconAnchor: [size / 2, size / 2],
                        }),
                    });
                },
                onEachFeature: (feature, layer) => {
                    const p = feature.properties;
                    const typeLabel = (p.type || p.category || '').replace(/_/g, ' ');
                    const typeClass = `pipeline-type--${p.type}`;

                    layer.bindPopup(`
                        <div class="pipeline-popup">
                            <h3>${p.name}</h3>
                            <span class="pipeline-type ${typeClass}">${typeLabel}</span>
                            <div class="pipeline-detail">
                                ${p.operator ? `<strong>Operator:</strong> ${p.operator}<br>` : ''}
                                ${p.length_km ? `<strong>Length:</strong> ~${p.length_km} km<br>` : ''}
                                ${p.status ? `<strong>Status:</strong> ${p.status}<br>` : ''}<small>Reference alignment; not surveyed or live flow telemetry.</small><br>
                                ${p.capacity_bpd ? `<strong>Capacity:</strong> ${p.capacity_bpd.toLocaleString()} bpd<br>` : ''}
                                <strong>Geometry basis:</strong> ${p.geometry_accuracy || p.accuracy_tier || 'unverified reference'}<br>
                                ${p.gem_project_id ? `<strong>GEM ID:</strong> ${p.gem_project_id}<br>` : ''}
                                ${p.status_as_of ? `<strong>Status date:</strong> ${p.status_as_of}<br>` : ''}
                            </div>
                        </div>
                    `, {
                        maxWidth: 260,
                        className: 'custom-popup',
                    });

                    if (p.name) {
                        layer.bindTooltip(`<div class="reference-corridor-label"><strong>${p.name}</strong>${p.operator ? `<span> · ${p.operator}</span>` : ''}</div>`, {
                            className: 'reference-corridor-tooltip',
                            direction: 'auto',
                            sticky: true
                        });
                    }

                    // Hover highlight
                    layer.on('mouseover', function () {
                        if (!this.setStyle) return;
                        this.setStyle({
                            weight: this.options.weight + 2,
                            opacity: 1,
                        });
                        this.bringToFront();
                    });

                    layer.on('mouseout', function () {
                        if (!this.setStyle) return;
                        const pType = feature.properties.type || 'crude_oil';
                        const style = PIPELINE_STYLES[pType] || PIPELINE_STYLES.crude_oil;
                        this.setStyle({
                            weight: 2.1,
                            opacity: style.opacity,
                        });
                    });
                },
            }).addTo(state.pipelineLayer);

            window.lucide?.createIcons();

            console.log('✓ Pipeline layer loaded');
            evaluatePipelineThermalAlerts();

        } catch (e) {
            console.warn('Pipeline data load failed:', e.message);
        }
    }

    // ═════════════════════════════════════════════════════════
    // FIRE & SITE MARKERS
    // ═════════════════════════════════════════════════════════
    function createFireMarkerIcon(site) {
        const fireCount = site.fires || 0;
        const status = site.status || 'normal';
        const facility = classifyFacility(site.name);

        const isAlert = status === 'critical' || status === 'warning';
        const borderColor = status === 'critical' ? '#ef4444' : (status === 'warning' ? '#f59e0b' : 'rgba(255, 255, 255, 0.7)');
        const glowStyle = isAlert ? `box-shadow: 0 0 10px ${status === 'critical' ? 'rgba(239,68,68,0.7)' : 'rgba(245,158,11,0.6)'};` : '';

        // If site has active flaring or fire detections, show a sleek badge on the corner without overriding the facility identity
        const flareBadge = fireCount > 0
            ? `<span class="major-infra-flare-badge" title="${fireCount} active flare detection${fireCount > 1 ? 's' : ''}">🔥 ${fireCount}</span>`
            : '';

        const html = `
            <div class="major-infra-container" title="${site.name} (${facility.label})">
                <div style="position:relative; display:inline-block;">
                    <img class="major-infra-icon" src="${facility.icon}" alt="${facility.label}" style="border-color:${borderColor}; ${glowStyle}">
                    ${flareBadge}
                </div>
                <span class="major-infra-label">${site.name}</span>
            </div>
        `;

        return L.divIcon({
            className: 'major-infra-marker',
            html: html,
            iconSize: [120, 50],
            iconAnchor: [60, 13],
            popupAnchor: [0, -16],
        });
    }

    function addMarkers(sites) {
        // Clear existing markers from fire layer
        state.fireLayer.clearLayers();
        if (state.refineryTerminalLayer) state.refineryTerminalLayer.clearLayers();
        if (state.flowStationLayer) state.flowStationLayer.clearLayers();
        state.markers = [];

        sites.forEach((site, index) => {
            const icon = createFireMarkerIcon(site);

            const marker = L.marker([site.lat, site.lon], {
                icon: icon,
                zIndexOffset: site.status === 'critical' ? 1000 : site.status === 'warning' ? 500 : 0,
            });

            const facType = (site.facility_type || '').toLowerCase();
            const classified = classifyFacility(site.name);
            const isRefineryOrTerminal = facType === 'refinery' || facType === 'terminal' || facType === 'fpso' || classified.type === 'refinery' || classified.type === 'terminal' || classified.type === 'fpso';

            if (isRefineryOrTerminal) {
                if (state.refineryTerminalLayer) marker.addTo(state.refineryTerminalLayer);
            } else {
                if (state.flowStationLayer) marker.addTo(state.flowStationLayer);
            }
            marker.addTo(state.fireLayer);

            // Popup
            const popupContent = createPopupHTML(site);
            marker.bindPopup(popupContent, {
                maxWidth: 280,
                className: 'custom-popup',
            });

            marker.on('click', () => selectSite(index));

            marker.siteIndex = index;
            state.markers.push(marker);
        });
        window.lucide?.createIcons();
    }

    function createPopupHTML(site) {
        const statusClass = `popup-status--${site.status}`;
        const statusLabel = site.status.charAt(0).toUpperCase() + site.status.slice(1);
        const facility = classifyFacility(site.name);

        const avgTempText = (site.temp != null && Number.isFinite(Number(site.temp)))
            ? `${Number(site.temp).toFixed(1)}°C`
            : 'Cloud masked';
        const maxTempText = (site.maxTemp != null && Number.isFinite(Number(site.maxTemp)))
            ? `${Number(site.maxTemp).toFixed(1)}°C`
            : 'Surveillance active';

        const fireText = site.fires > 0
            ? `<span style="color:#f97316; font-weight:600;">🔥 ${site.fires} Active Flare${site.fires > 1 ? 's' : ''}</span>`
            : '<span style="color:var(--text-muted);">None detected</span>';

        let alertsHTML = '';
        if (site.alerts && site.alerts.length > 0) {
            alertsHTML = `
                <div style="margin-top:10px; padding-top:8px; border-top:1px solid rgba(148,163,184,0.1);">
                    <div style="font-size:0.65rem; color:var(--text-muted); text-transform:uppercase; letter-spacing:0.06em; margin-bottom:4px;">Operational Alerts</div>
                    ${site.alerts.map(a => `<div style="font-size:0.7rem; color:${site.status === 'critical' ? 'var(--accent-red)' : 'var(--accent-amber)'}; padding:2px 0;">⚠ ${a}</div>`).join('')}
                </div>`;
        }

        return `
            <div class="popup-content">
                <h3>${site.name}</h3>
                <div style="display:flex; gap:6px; align-items:center; margin:4px 0 8px;">
                    <span class="popup-status ${statusClass}">${statusLabel}</span>
                    <span class="facility-badge facility-badge--${facility.type}"><img src="${facility.icon}" alt="">${facility.label}</span>
                </div>
                <div class="popup-stats">
                    <div class="popup-stat">
                        <div class="popup-stat__label">Avg Temp</div>
                        <div class="popup-stat__value">${avgTempText}</div>
                    </div>
                    <div class="popup-stat">
                        <div class="popup-stat__label">Max Temp</div>
                        <div class="popup-stat__value">${maxTempText}</div>
                    </div>
                    <div class="popup-stat">
                        <div class="popup-stat__label">Gas Flares</div>
                        <div class="popup-stat__value">${fireText}</div>
                    </div>
                    <div class="popup-stat">
                        <div class="popup-stat__label">Coordinates</div>
                        <div class="popup-stat__value" style="font-size:0.7rem">${site.lat.toFixed(2)}°N ${site.lon.toFixed(2)}°E</div>
                    </div>
                </div>
                ${alertsHTML}
            </div>`;
    }

    // ═════════════════════════════════════════════════════════
    // CHART
    // ═════════════════════════════════════════════════════════
    function initChart() {
        const ctx = document.getElementById('tempChart').getContext('2d');

        // Gradient fill
        const gradient = ctx.createLinearGradient(0, 0, 0, 200);
        gradient.addColorStop(0, 'rgba(59, 130, 246, 0.25)');
        gradient.addColorStop(1, 'rgba(59, 130, 246, 0.0)');

        state.chart = new Chart(ctx, {
            type: 'line',
            data: {
                labels: [],
                datasets: [{
                    label: 'Temperature (°C)',
                    data: [],
                    borderColor: '#3b82f6',
                    backgroundColor: gradient,
                    borderWidth: 2,
                    fill: true,
                    tension: 0.35,
                    pointBackgroundColor: '#3b82f6',
                    pointBorderColor: 'rgba(59, 130, 246, 0.3)',
                    pointBorderWidth: 3,
                    // A non-zero radius keeps a real one-day observation visible.
                    pointRadius: 3,
                    pointHoverRadius: 6,
                    pointHoverBackgroundColor: '#3b82f6',
                    pointHoverBorderColor: '#ffffff',
                    pointHoverBorderWidth: 2,
                }],
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: {
                    mode: 'index',
                    intersect: false,
                },
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        backgroundColor: 'rgba(17, 24, 39, 0.95)',
                        borderColor: 'rgba(148, 163, 184, 0.15)',
                        borderWidth: 1,
                        titleColor: '#f1f5f9',
                        bodyColor: '#94a3b8',
                        titleFont: { family: 'Inter', size: 12, weight: '600' },
                        bodyFont: { family: 'Inter', size: 11 },
                        padding: { top: 8, right: 12, bottom: 8, left: 12 },
                        cornerRadius: 8,
                        displayColors: false,
                        callbacks: {
                            label: (ctx) => `${ctx.parsed.y.toFixed(1)}°C`,
                        },
                    },
                },
                scales: {
                    x: {
                        grid: {
                            color: 'rgba(148, 163, 184, 0.05)',
                            drawTicks: false,
                        },
                        ticks: {
                            color: '#64748b',
                            font: { family: 'Inter', size: 10 },
                            maxRotation: 0,
                            maxTicksLimit: 8,
                        },
                        border: { color: 'rgba(148, 163, 184, 0.1)' },
                    },
                    y: {
                        grid: {
                            color: 'rgba(148, 163, 184, 0.05)',
                            drawTicks: false,
                        },
                        ticks: {
                            color: '#64748b',
                            font: { family: 'Inter', size: 10 },
                            callback: (v) => `${v}°`,
                            padding: 8,
                        },
                        border: { display: false },
                    },
                },
                animation: {
                    duration: 800,
                    easing: 'easeOutQuart',
                },
            },
        });
    }

    async function updateChart(siteIndex) {
        const site = state.data.sites[siteIndex];
        const badge = document.getElementById('chartSiteName');
        const insight = document.getElementById('chartInsight');
        if (badge) badge.textContent = site.name;
        if (insight) insight.innerHTML = '<span class="chart-loading">Loading VIIRS heat observations…</span>';

        let timeSeries = SITE_TIME_SERIES[site.name] || [];
        let metric = 'Land surface temperature';
        let highest = null;
        try {
            const response = await fetch(`/api/site-thermal-trend?lat=${site.lat}&lon=${site.lon}&days=30&radius_km=5`);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const trend = await response.json();
            if (state.selectedSiteIndex !== siteIndex) return;
            if (trend.series?.length) {
                timeSeries = trend.series.map(row => ({ date: row.date, temp: row.brightness_c, sensor: row.sensor, frp: row.frp_mw }));
                SITE_TIME_SERIES[site.name] = timeSeries;
                metric = 'VIIRS I-4 heat signature';
                highest = trend.highest;
            }
        } catch (error) { console.warn('Site thermal trend unavailable:', error.message); }

        if (!timeSeries.length) {
            state.chart.data.labels = [];
            state.chart.data.datasets[0].data = [];
            state.chart.update('none');
            if (insight) insight.innerHTML = '<strong>No QA-valid heat observations</strong><span>No VIIRS fire pixel was recorded within 5 km during the last 30 days.</span>';
            return;
        }

        const ctx = document.getElementById('tempChart').getContext('2d');

        const colorMap = {
            normal: { r: 59, g: 130, b: 246 },
            warning: { r: 245, g: 158, b: 11 },
            critical: { r: 239, g: 68, b: 68 },
        };
        const c = colorMap[site.status] || colorMap.normal;

        const gradient = ctx.createLinearGradient(0, 0, 0, 200);
        gradient.addColorStop(0, `rgba(${c.r}, ${c.g}, ${c.b}, 0.25)`);
        gradient.addColorStop(1, `rgba(${c.r}, ${c.g}, ${c.b}, 0.0)`);

        state.chart.data.labels = timeSeries.map(d => {
            const date = new Date(d.date);
            return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
        });
        state.chart.data.datasets[0].data = timeSeries.map(d => d.temp);
        state.chart.data.datasets[0].label = `${metric} (°C)`;
        state.chart.data.datasets[0].borderColor = `rgb(${c.r}, ${c.g}, ${c.b})`;
        state.chart.data.datasets[0].backgroundColor = gradient;
        const maxIndex = timeSeries.reduce((best, row, index, rows) => Number(row.temp) > Number(rows[best].temp) ? index : best, 0);
        state.chart.data.datasets[0].pointBackgroundColor = timeSeries.map((_, index) => index === maxIndex ? '#ffffff' : `rgb(${c.r}, ${c.g}, ${c.b})`);
        state.chart.data.datasets[0].pointBorderColor = `rgba(${c.r}, ${c.g}, ${c.b}, 0.3)`;
        state.chart.data.datasets[0].pointRadius = timeSeries.map((_, index) => index === maxIndex ? 6 : 3);
        state.chart.data.datasets[0].pointHoverBackgroundColor = `rgb(${c.r}, ${c.g}, ${c.b})`;

        state.chart.update('default');

        const peak = timeSeries[maxIndex];
        if (insight) insight.innerHTML = `<strong>Highest: ${Number(peak.temp).toFixed(1)}°C</strong><span>${new Date(`${peak.date}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} · ${peak.sensor || 'thermal observation'}${peak.frp == null ? '' : ` · ${peak.frp} MW FRP`}</span><small>${highest ? 'VIIRS fire-pixel brightness temperature—not ambient temperature.' : 'Land-surface temperature observation.'}</small>`;
    }

    // ═════════════════════════════════════════════════════════
    // DATA LOADING
    // ═════════════════════════════════════════════════════════
    // Normalise the API response so deeply-nested fields match what
    // the UI expects: site.fires (number), site.temp, site.maxTemp,
    // summary.total, summary.fires.
    function normalizeApiData(data) {
        const sites = (data.sites || []).map(site => {
            // fires can be a plain number (mock) or an object (real report)
            let fireCount = 0;
            if (typeof site.fires === 'number') {
                fireCount = site.fires;
            } else if (site.fires && typeof site.fires === 'object') {
                fireCount = site.fires.active_count ?? 0;
            }

            // temp can be flat or nested under thermal
            const temp    = site.temp    ?? site.thermal?.mean_lst_celsius ?? null;
            const maxTemp = site.maxTemp ?? site.thermal?.max_lst_celsius   ?? null;

            return { ...site, fires: fireCount, temp, maxTemp };
        });

        // Normalise summary field names
        const raw = data.summary || {};
        const summary = {
            total:    raw.total    ?? raw.total_sites    ?? sites.length,
            normal:   raw.normal   ?? sites.filter(s => s.status === 'normal').length,
            warning:  raw.warning  ?? sites.filter(s => s.status === 'warning').length,
            critical: raw.critical ?? sites.filter(s => s.status === 'critical').length,
            fires:    raw.fires    ?? raw.total_active_fires ?? sites.reduce((n, s) => n + (s.fires || 0), 0),
        };

        return { ...data, sites, summary };
    }

    async function loadData() {
        try {
            const response = await fetch(CONFIG.apiEndpoint);
            if (!response.ok) throw new Error(`Report unavailable (${response.status})`);
            if (response.ok) {
                const raw = await response.json();
                if (raw && raw.sites) {
                    const data = normalizeApiData(raw);
                    state.data = data;
                    const stamp = document.getElementById('lastUpdated');
                    if (stamp) stamp.textContent = data.data_quality?.status === 'available' ? `Report ${data.timestamp}` : `Report ${data.data_quality?.status || 'unavailable'} · ${data.timestamp || 'no observation'}`;
                    data.sites.forEach(site => {
                        SITE_TIME_SERIES[site.name] = generateTimeSeries(site);
                    });
                }
            }
        } catch (e) {
            console.warn('Monitoring report unavailable:', e.message);
            state.data = MOCK_DATA;
        }

        renderDashboard(state.data);
    }

    function renderDashboard(data) {
        updateSummaryCards(data.summary || computeSummary(data.sites));
        addMarkers(data.sites);
        renderSiteList(data.sites);
        renderAlertsFeed();
        updateOrbitIntroStats();
        updateTimestamp(data.satellite_acquisition?.last_pulled_at || data.timestamp);

        // Apply the default camera only once. Subsequent manual and automatic
        // data refreshes must preserve the briefing viewport and zoom level.
        if (!state.initialViewportApplied) {
            const criticalIdx = data.sites.findIndex(s => s.status === 'critical');
            const initialIdx = criticalIdx >= 0 ? criticalIdx : 0;
            selectSite(initialIdx, false);
            focusMapArea('nigeria');
            state.initialViewportApplied = true;
        } else if (state.selectedSiteIndex != null && state.selectedSiteIndex < data.sites.length) {
            selectSite(state.selectedSiteIndex, false);
        }
    }

    function computeSummary(sites) {
        return {
            total: sites.length,
            normal: sites.filter(s => s.status === 'normal').length,
            warning: sites.filter(s => s.status === 'warning').length,
            critical: sites.filter(s => s.status === 'critical').length,
            fires: sites.reduce((sum, s) => sum + (s.fires || 0), 0),
        };
    }

    // ─── Auto-refresh ───────────────────────────────────────
    function initRefreshCycle() {
        // Queue a corridor scan every minute while preserving the map camera.
        setInterval(() => {
            if (document.hidden) return; // Skip background processing when user is away
            loadData();
            loadLiveViirsFires();
        }, CONFIG.refreshInterval);

        // GEE/SAR tile URL refresh and health check every five minutes.
        setInterval(() => {
            if (document.hidden) return; // Skip background tile reload when user is away
            loadGEETiles();
        }, CONFIG.tileRefreshInterval);

        // When user refocuses or wakes the tab, smoothly resync viewport and layers
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) {
                if (state.map) {
                    state.map.invalidateSize();
                }
                const now = Date.now();
                if (now - (state.lastTileFetchTime || 0) > CONFIG.tileRefreshInterval) {
                    loadGEETiles();
                }
                // Verify the selected basemap is properly mounted and maintained at zIndex 1
                const selectedMode = document.getElementById('basemapSelect')?.value;
                if (selectedMode === 'recent' || selectedMode === 'latest') {
                    const layerName = selectedMode === 'recent' ? 'Best clear Sentinel-2' : 'Latest Sentinel-2';
                    const target = state.baseLayers[layerName];
                    if (target) {
                        if (!state.map.hasLayer(target)) target.addTo(state.map);
                        target.setZIndex?.(1);
                    }
                }
            }
        });
    }

    // ═════════════════════════════════════════════════════════
    // SUMMARY CARDS
    // ═════════════════════════════════════════════════════════
    function updateSummaryCards(summary) {
        animateCountUp('statTotalSites', summary.total);
        animateCountUp('statAlerts', summary.warning + summary.critical);
        animateCountUp('statFires', summary.fires);
        updateUptime();
    }

    function animateCountUp(elementId, target) {
        const el = document.getElementById(elementId);
        if (!el) return;

        const start = parseInt(el.textContent) || 0;
        const duration = CONFIG.countUpDuration;
        const startTime = performance.now();

        el.classList.add('counting');

        function step(currentTime) {
            const elapsed = currentTime - startTime;
            const progress = Math.min(elapsed / duration, 1);

            // Ease out cubic
            const eased = 1 - Math.pow(1 - progress, 3);
            const current = Math.round(start + (target - start) * eased);

            el.textContent = current;

            if (progress < 1) {
                requestAnimationFrame(step);
            } else {
                el.textContent = target;
                el.classList.remove('counting');
            }
        }

        requestAnimationFrame(step);
    }

    function updateUptime() {
        const el = document.getElementById('statUptime');
        if (!el) return;

        function tick() {
            const elapsed = Date.now() - CONFIG.startTime;
            const hours = Math.floor(elapsed / 3600000);
            const minutes = Math.floor((elapsed % 3600000) / 60000);
            const seconds = Math.floor((elapsed % 60000) / 1000);
            el.textContent = `Uptime: ${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
        }

        tick();
        setInterval(tick, 1000);
    }

    function updateTimestamp(ts) {
        const el = document.getElementById('lastUpdated');
        if (!el) return;
        if (!ts) { el.textContent = 'Unavailable'; el.title = 'No monitoring report'; return; }
        const date = new Date(ts);
        if (Number.isNaN(date.getTime())) {
            el.textContent = 'Unavailable';
            el.title = `Invalid source timestamp: ${ts}`;
            return;
        }
        el.textContent = date.toLocaleString('en-GB', {
            day: '2-digit', month: 'short', year: 'numeric',
            hour: '2-digit', minute: '2-digit',
            hour12: false,
        });
        const status = state.data?.data_quality?.status || 'unavailable';
        if (status !== 'available') el.textContent = `${status} · ${el.textContent}`;
        el.title = `Report/pull timestamp ${date.toISOString()}; acquisition times are recorded separately.`;
    }

    // ═════════════════════════════════════════════════════════
    // SITE LIST
    // ═════════════════════════════════════════════════════════
    function renderSiteList(sites) {
        const container = document.getElementById('siteList');
        if (!container) return;

        container.innerHTML = '';
        state.showingRigs = false;
        state.showingOmls = false;
        document.getElementById('btnRigRegistry')?.classList.remove('map-mode-btn--active');
        document.getElementById('btnOmlRegistry')?.classList.remove('map-mode-btn--active');

        sites.forEach((site, index) => {
            const item = document.createElement('div');
            item.className = 'site-item';
            item.dataset.index = index;

            const alertCount = site.alerts ? site.alerts.length : 0;
            let alertClass = 'site-item__alerts--none';
            if (site.status === 'critical') alertClass = 'site-item__alerts--critical';
            else if (alertCount > 0) alertClass = 'site-item__alerts--has';

            const facility = classifyFacility(site.name);

            item.innerHTML = `
                <span class="site-item__dot site-item__dot--${site.status}"></span>
                <div class="site-item__info">
                    <div class="site-item__name">${site.name}</div>
                    <div class="site-item__facility"><img src="${facility.icon}" alt=""><span class="facility-badge facility-badge--${facility.type}">${facility.label}</span></div>
                    <div class="site-item__detail">${site.lat.toFixed(2)}°N, ${site.lon.toFixed(2)}°E · ${site.fires} fire${site.fires !== 1 ? 's' : ''}</div>
                </div>
                <span class="site-item__temp">${site.temp != null && Number.isFinite(Number(site.temp)) ? `${Number(site.temp).toFixed(1)}°C` : 'No data'}</span>
                <span class="site-item__alerts ${alertClass}">${alertCount}</span>
            `;

            item.addEventListener('click', () => selectSite(index));
            container.appendChild(item);
        });

        // Update site count badge
        const badge = document.getElementById('siteCount');
        if (badge) badge.textContent = `${sites.length} sites`;
    }

    // ═════════════════════════════════════════════════════════
    // SITE SELECTION
    // ═════════════════════════════════════════════════════════
    function selectSite(index, focusMap = true) {
        const sites = state.data.sites;
        if (index < 0 || index >= sites.length) return;

        state.selectedSiteIndex = index;
        const site = sites[index];

        // Update site list active state
        document.querySelectorAll('.site-item').forEach((el, i) => {
            el.classList.toggle('site-item--active', i === index);
        });

        // Pan map to site
        if (state.map && focusMap) {
            state.map.flyTo([site.lat, site.lon], Math.max(state.map.getZoom(), 8), {
                duration: 0.8,
            });
        }

        // Open popup on corresponding marker
        state.markers.forEach(m => {
            if (!focusMap) return;
            if (m.siteIndex === index && m.getPopup) {
                m.openPopup();
            }
        });

        // Update chart
        updateChart(index);

        // Scroll site into view in list
        const siteItems = document.querySelectorAll('.site-item');
        if (siteItems[index]) {
            siteItems[index].scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }

    // ═════════════════════════════════════════════════════════
    // VIIRS THERMAL CLUSTER REVIEW & ALERTS FEED
    // ═════════════════════════════════════════════════════════
    const SUSPECT_BUNKERING_CLUSTERS = [];
    function refreshObservedClusters() {
        const key=`${state.viirsDataVersion}:${state.viirsTimelineHours}:${state.viirsFeedStatus}:${Math.floor(Date.now()/60000)}`;
        if(state.clusterSelectionKey===key)return;
        state.clusterSelectionKey=key;
        SUSPECT_BUNKERING_CLUSTERS.length=0;
        if (state.viirsFeedStatus !== 'available') return;
        SUSPECT_BUNKERING_CLUSTERS.push(...OilWatchViirs.clusterCandidates(state.allOilFires || [],state.viirsTimelineHours || 24));
        currentClusterIdx=Math.min(currentClusterIdx, Math.max(0,SUSPECT_BUNKERING_CLUSTERS.length-1));
    }


    let currentClusterIdx = 0;
    function flyToSuspectCluster(cluster) {
        if (!state.map) return;

        state.map.flyTo([cluster.lat, cluster.lon], 14, { duration: 1.2 });

        // Ensure a visual fire marker with annotation exists at this cluster location
        if (state.liveViirsLayer) {
            if (!state._clusterNavMarkers) state._clusterNavMarkers = [];
            state._clusterNavMarkers.forEach(m => state.map.removeLayer(m));
            state._clusterNavMarkers = [];

            const clusterMarker = L.marker([cluster.lat, cluster.lon], {
                icon: L.divIcon({
                    className: 'viirs-flare-marker viirs-bunkering-marker',
                    html: `
                        <span class="viirs-bunkering-pulse" title="Thermal group near oil and gas infrastructure"></span>
                        <span class="viirs-flare viirs-flare--recent" style="--flare-size:24px">
                            <i></i><b></b>
                            <em class="viirs-fire-annotation viirs-fire-annotation--bunkering" style="display:block!important;">
                                Unverified thermal pixel group (${cluster.fires}) · ${cluster.peakFrp} MW
                            </em>
                        </span>
                    `,
                    iconSize: [34, 38],
                    iconAnchor: [17, 36],
                    popupAnchor: [0, -24],
                })
            }).addTo(state.map);
            state._clusterNavMarkers.push(clusterMarker);
        }

        setTimeout(() => {
            L.popup({ offset: [0, -10], className: 'custom-popup', maxWidth: 360 })
                .setLatLng([cluster.lat, cluster.lon])
                .setContent(`
                    <article class="hotspot-card" style="margin:0;padding:4px;">
                        <header class="hotspot-card__header">
                            <div class="bunkering-badge" style="background:rgba(239,68,68,0.2);color:#fca5a5;border:1px solid rgba(239,68,68,0.55);padding:4px 8px;border-radius:4px;font-weight:bold;font-size:11px;">
                                UNVERIFIED THERMAL PIXEL GROUP · SOURCE UNKNOWN
                            </div>
                            <span class="hotspot-card__eyebrow">REVIEW CANDIDATE · VERIFY BEFORE DISPATCH</span>
                            <h3>${cluster.name}</h3>
                            <p>${cluster.environment}</p>
                        </header>
                        <div class="hotspot-card__metrics">
                            <div><span>Observed pixels</span><strong style="color:#ef4444;">${cluster.fires} <small>pixels</small></strong></div>
                            <div><span>Peak FRP</span><strong>${cluster.peakFrp} <small>MW</small></strong></div>
                        </div>
                        <div class="hotspot-card__details" style="font-size:11px;margin:8px 0;line-height:1.4;">
                            <div><span>Satellite Pass</span><strong>${cluster.time}</strong></div>
                            <div><span>Offset to Facilities</span><strong>${cluster.distKm} km outside bases</strong></div>
                            <div><span>Coordinates</span><strong>${cluster.lat.toFixed(4)}°N, ${cluster.lon.toFixed(4)}°E</strong></div>
                        </div>
                        <div style="margin:6px 0;padding:6px 8px;background:rgba(239,68,68,0.1);border-left:3px solid #ef4444;border-radius:3px;font-size:11px;color:#fca5a5;">
                            ⚠️ <strong>Requires Field Verification:</strong> Grouped satellite pixel observations. Independent verification must establish the source, land cover and current conditions.
                        </div>
                    </article>
                `)
                .openOn(state.map);
        }, 1250);
    }

    function renderSuspectClustersWidget() {
        const container = document.getElementById('suspectClustersList');
        if (!container) return;
        if(container.dataset.selectionKey===state.clusterSelectionKey)return;
        container.dataset.selectionKey=state.clusterSelectionKey;
        container.innerHTML = '';

        SUSPECT_BUNKERING_CLUSTERS.forEach((cluster, idx) => {
            const card = document.createElement('div');
            card.className = 'suspect-cluster-card';
            card.style.cssText = 'background:rgba(15,23,42,0.7);border:1px solid rgba(239,68,68,0.35);border-radius:5px;padding:8px 10px;cursor:pointer;transition:all 0.2s ease;';
            card.innerHTML = `
                <div style="display:flex;justify-content:space-between;align-items:flex-start;">
                    <div style="font-weight:600;font-size:11px;color:#fca5a5;">📍 ${cluster.name}</div>
                    <span style="background:rgba(239,68,68,0.25);color:#fca5a5;padding:1px 5px;border-radius:3px;font-size:9px;font-weight:bold;white-space:nowrap;">${cluster.fires} Pixels · ${cluster.peakFrp} MW</span>
                </div>
                <div style="font-size:10px;color:#94a3b8;margin-top:3px;line-height:1.3;">
                    ${cluster.environment} · <span style="color:#fde047;">${cluster.time}</span>
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-top:5px;padding-top:4px;border-top:1px dashed rgba(255,255,255,0.08);font-size:9px;color:#38bdf8;">
                    <span>Coordinates: ${cluster.lat.toFixed(4)}°N, ${cluster.lon.toFixed(4)}°E</span>
                    <strong style="color:#ef4444;text-decoration:underline;">Fly to Area →</strong>
                </div>
            `;
            card.addEventListener('mouseenter', () => card.style.borderColor = '#ef4444');
            card.addEventListener('mouseleave', () => card.style.borderColor = 'rgba(239,68,68,0.35)');
            card.addEventListener('click', () => flyToSuspectCluster(cluster));
            container.appendChild(card);
        });

        const badge = document.getElementById('suspectClustersCount');
        if (badge) badge.textContent = `${SUSPECT_BUNKERING_CLUSTERS.length} Zones`;
    }

    function setupSuspectClustersNavigation() {
        const btn = document.getElementById('btnFlySuspectClusters');
        if (btn) {
            btn.addEventListener('click', () => {
                const cluster = SUSPECT_BUNKERING_CLUSTERS[currentClusterIdx];
                if (!cluster) {
                    const badge=document.getElementById('suspectClustersCount');
                    if(badge) badge.textContent=state.viirsLoading?'Loading…':'0 groups in selected period';
                    const status=document.getElementById('mapAlertStatus');
                    if(status){status.style.display='flex';status.innerHTML='<strong>No qualifying thermal groups</strong><span>Select 7 Days to inspect the full archive. No group is not proof of safe conditions.</span>';}
                    return;
                }
                flyToSuspectCluster(cluster);
                btn.innerHTML = `<i data-lucide="flame" style="color:#ef4444;"></i>Cluster ${currentClusterIdx + 1}/${SUSPECT_BUNKERING_CLUSTERS.length}`;
                window.lucide?.createIcons();
                currentClusterIdx = (currentClusterIdx + 1) % SUSPECT_BUNKERING_CLUSTERS.length;
            });
        }
    }

    function renderAlertsFeed() {
        const container = document.getElementById('alertsFeed');
        if (!container) return;

        renderSuspectClustersWidget();
        container.innerHTML = '';

        // Deduplicate repeated pipeline scan queue entries to keep feed high-signal
        const seenPipelineScans = new Set();
        const dedupedPipelineQueue = [];
        (state.pipelineScanQueue || []).forEach(row => {
            const key = row.message || row.site;
            if (!seenPipelineScans.has(key)) {
                seenPipelineScans.add(key);
                dedupedPipelineQueue.push({ ...row, time: new Date(row.time) });
            }
        });

        const liveAlerts = [...dedupedPipelineQueue];

        // Inject the Suspect Bunkering Clusters directly into the top alerts feed with clickable fly-to!
        SUSPECT_BUNKERING_CLUSTERS.filter(cluster=>Date.now()-Date.parse(cluster.observed_at)<=24*3600000 && state.viirsFeedStatus==='available').forEach(cluster => {
            liveAlerts.push({
                time: new Date(cluster.observed_at),
                site: cluster.name,
                message: `Group of ${cluster.fires} VIIRS thermal pixel observations (${cluster.peakFrp} MW) ${cluster.distKm} km from mapped asset references · ${cluster.time}`,
                severity: 'warning',
                evidence: `[VIIRS Thermal Intelligence] Spatially separated near-simultaneous satellite observations. Cause, land cover and number of physical sources require verification.`,
                point: [cluster.lon, cluster.lat],
            });
        });

        (state.data.sites || []).forEach(site => {
            if (state.data.data_quality?.status !== 'available') return;
            (site.alerts || []).forEach(message => liveAlerts.push({
                time: new Date(site.observed_at || state.data.timestamp),
                site: site.name,
                message,
                severity: site.status === 'critical' ? 'critical' : 'warning',
            }));
            if (site.fires > 0 && !(site.alerts || []).some(message => message.toLowerCase().includes('fire'))) {
                liveAlerts.push({
                    time: new Date(site.observed_at || state.data.timestamp),
                    site: site.name,
                    message: `${site.fires} QA-qualified VIIRS detections in the acquisition window`,
                    severity: 'warning',
                });
            }
        });

        // Inject multi-layer infrastructure alerts (Landsat LST, NDVI, 24h VIIRS)
        (state.multiLayerAlerts || []).forEach(alert => {
            liveAlerts.push({
                time: alert.time || new Date(),
                site: alert.site,
                message: alert.message,
                severity: alert.severity || 'warning',
                evidence: `[${alert.layer}] ${alert.evidence || ''}`,
                point: alert.point,
            });
        });

        const activeAlerts = liveAlerts.filter(a => a.severity !== 'info' && !a.message.toLowerCase().includes('no qualifying'));
        const alertCountBadge = document.getElementById('alertCount');
        const totalAlerts = activeAlerts.length;
        if (alertCountBadge) alertCountBadge.textContent = `${totalAlerts} active alerts`;
        animateCountUp('statAlerts', totalAlerts);

        if (!activeAlerts.length) {
            container.innerHTML = '<div class="site-item__detail" style="padding:16px">No report-backed alerts in the latest acquisition.</div>';
            return;
        }

        activeAlerts.sort((a, b) => b.time - a.time).slice(0, 200).forEach((alert, i) => {
            const item = document.createElement('div');
            item.className = `alert-item alert-item--${alert.severity}`;
            item.style.animationDelay = `${i * 50}ms`;
            if (alert.point && alert.point.length >= 2) {
                item.style.cursor = 'pointer';
                item.title = 'Click to focus anomaly on map';
                item.addEventListener('click', () => {
                    state.map.flyTo([alert.point[1], alert.point[0]], 14, { duration: 1.0 });
                });
            }

            const timeStr = formatAlertTime(alert.time);

            item.innerHTML = `
                <span class="alert-item__time">${timeStr}</span>
                <div class="alert-item__body">
                    <div class="alert-item__site">${alert.site}</div>
                    <div class="alert-item__message">${alert.message}</div>
                    ${alert.evidence ? `<small class="alert-item__evidence">${alert.evidence}</small>` : ''}
                </div>
                <span class="alert-badge alert-badge--${alert.severity}">${alert.severity}</span>
            `;

            container.appendChild(item);
        });
    }

    function formatAlertTime(date) {
        const now = new Date();
        const diffMs = now - date;
        const diffMin = Math.floor(diffMs / 60000);

        if (diffMin < 1) return 'Just now';
        if (diffMin < 60) return `${diffMin}m ago`;

        const diffHrs = Math.floor(diffMin / 60);
        if (diffHrs < 24) return `${diffHrs}h ago`;

        return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    }


    function applyOb3CaseStudyToMap() {
        closeCaseStudyModal();
        closeCaseStudiesMenu();
        
        // Centered over OB3 Corridor midpoint (between Oben and Obiafu)
        const lat = 5.7000, lon = 6.2600;
        state.map?.setView([lat, lon], 9, { animate: true });

        // Enable thermal layer, flare sites layer, and pipeline layer
        if (state.map && state.thermalLayer && !state.map.hasLayer(state.thermalLayer)) {
            state.map.addLayer(state.thermalLayer);
        }
        if (state.map && state.pipelineLayer && !state.map.hasLayer(state.pipelineLayer)) {
            state.map.addLayer(state.pipelineLayer);
        }

        // Configure corridor thermal buffer
        openThermalBuffer();
        state.thermalGeometry = {
            type: 'Polygon',
            coordinates: [[
                [5.7, 5.1], [7.1, 5.1], [7.1, 6.3], [5.7, 6.3], [5.7, 5.1]
            ]]
        };
        state.thermalRadiusKm = 10.0;
        state.thermalCentre = L.latLng(lat, lon);
        drawThermalSelection();

        // Add prominent corridor alert banner
        const badge = document.getElementById('mapAlertStatus');
        if (badge) {
            badge.style.display = 'block';
            badge.innerHTML = `
                <div class="pipeline-alert-card" style="border-left: 4px solid #10b981; background: rgba(15,23,42,0.95); box-shadow: 0 8px 24px rgba(0,0,0,0.6); max-width: 380px;">
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                        <strong style="color:#10b981; font-size:0.75rem; letter-spacing:0.04em;">OPERATIONAL CORRIDOR INTELLIGENCE</strong>
                        <span style="font-size:0.65rem; color:#f59e0b; font-weight:700;">ACTIVE PIPELINE</span>
                    </div>
                    <div style="margin-top:4px; font-size:0.82rem; color:#f8fafc; font-weight:700;">
                        130 km OB3 Gas Pipeline (Obiafu → Oben)
                    </div>
                    <div style="font-size:0.72rem; color:#cbd5e1; margin-top:4px; line-height:1.4;">
                        <strong>Key Hubs:</strong><br>
                        • <strong>Oben Gas Plant (SEPLAT):</strong> 20 VIIRS hits, peak 11.04 MW FRP (Western Hub)<br>
                        • <strong>Obiafu-Obrikom (Oando/NAOC):</strong> 13 VIIRS hits, peak 8.89 MW FRP (Eastern Origin)<br>
                        • <strong>ANOH Plant (Seplat/AGPC):</strong> Assa North commercial supply stream<br>
                        • <strong>River Niger HDD:</strong> Directional drill subterranean crossing
                    </div>
                    <div style="margin-top:6px; font-size:0.68rem; color:#94a3b8; border-top:1px solid rgba(255,255,255,0.1); padding-top:4px;">
                        Opportunity: Industrial Waste Heat Recovery (WHR) &amp; Combined Heat &amp; Power (CHP).
                    </div>
                </div>`;
        }

        // Draw custom markers for the key OB3 nodes
        if (state.map) {
            if (!state.ob3MarkerGroup) {
                state.ob3MarkerGroup = L.layerGroup().addTo(state.map);
            } else {
                state.ob3MarkerGroup.clearLayers();
            }

            const nodes = [
                { name: "Oben Gas Plant (SEPLAT)", role: "Western Injection Hub", lat: 6.0140, lon: 5.8656, frp: "11.04 MW Peak", color: "#ef4444" },
                { name: "Obiafu-Obrikom Gas Plant", role: "Eastern Origin Hub", lat: 5.3868, lon: 6.6573, frp: "8.89 MW Peak", color: "#f59e0b" },
                { name: "ANOH Gas Facility", role: "Supply Stream (Imo)", lat: 5.4600, lon: 6.8500, frp: "2.76 MW Peak", color: "#10b981" },
                { name: "River Niger Crossing (HDD)", role: "April 2026 Breakthrough", lat: 5.5500, lon: 6.6200, frp: "Pipeline Route", color: "#06b6d4" }
            ];

            nodes.forEach(n => {
                const marker = L.circleMarker([n.lat, n.lon], {
                    radius: 9,
                    color: '#ffffff',
                    weight: 2,
                    fillColor: n.color,
                    fillOpacity: 0.95
                }).bindPopup(`
                    <div style="font-family:sans-serif; font-size:12px; color:#1e293b;">
                        <strong style="color:${n.color}; font-size:13px;">${n.name}</strong><br>
                        <strong>Role:</strong> ${n.role}<br>
                        <strong>Thermal Signature:</strong> ${n.frp}<br>
                        <strong>Coordinates:</strong> ${n.lat.toFixed(4)}°N, ${n.lon.toFixed(4)}°E
                    </div>
                `);
                state.ob3MarkerGroup.addLayer(marker);
            });

            // Draw line connecting the hubs
            const routeCoords = [
                [5.4600, 6.8500], // ANOH
                [5.3868, 6.6573], // Obiafu
                [5.5500, 6.6200], // Niger Crossing
                [5.6600, 6.5166], // Kwale
                [6.0140, 5.8656]  // Oben
            ];
            const pipelinePoly = L.polyline(routeCoords, {
                color: '#10b981',
                weight: 4,
                dashArray: '6, 6',
                opacity: 0.85
            }).bindPopup("<strong>OB3 130 km Gas Pipeline Alignment</strong><br>Commercial capacity: 2.0 Bscf/d");
            state.ob3MarkerGroup.addLayer(pipelinePoly);
        }
    }
    

    function applyUzereCaseStudyToMap() {
        closeCaseStudyModal();
        closeCaseStudiesMenu();

        // Exact coordinates of Uzere Community / Well 14, Isoko South LGA, Delta State
        const lat = 5.3340, lon = 6.2380;
        state.map?.setView([lat, lon], 15, { animate: true });

        // Ensure operational layers active
        if (state.map && state.thermalLayer && !state.map.hasLayer(state.thermalLayer)) {
            state.map.addLayer(state.thermalLayer);
        }
        if (state.map && state.multiLayerAlertLayer && !state.map.hasLayer(state.multiLayerAlertLayer)) {
            state.map.addLayer(state.multiLayerAlertLayer);
        }

        // Draw precision 500m & 1500m Hazard Buffers around collapsed wellhead
        openThermalBuffer();
        state.thermalGeometry = { type: 'Point', coordinates: [lon, lat] };
        state.thermalRadiusKm = 1.5;
        state.thermalCentre = L.latLng(lat, lon);
        drawThermalSelection();

        // Prominent hazard alert card on the dashboard
        const badge = document.getElementById('mapAlertStatus');
        if (badge) {
            badge.style.display = 'block';
            badge.innerHTML = `
                <div class="pipeline-alert-card" style="border-left: 4px solid #ef4444; background: rgba(15,23,42,0.96); box-shadow: 0 8px 24px rgba(0,0,0,0.7); max-width: 390px;">
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                        <strong style="color:#ef4444; font-size:0.75rem; letter-spacing:0.04em;">ENVIRONMENTAL HAZARD ALERT</strong>
                        <span style="font-size:0.65rem; color:#f87171; font-weight:700;">FIELD VERIFIED</span>
                    </div>
                    <div style="margin-top:4px; font-size:0.84rem; color:#f8fafc; font-weight:700;">
                        Uzere Well 14 Collapse &amp; Unignited Gas Leak
                    </div>
                    <div style="font-size:0.72rem; color:#cbd5e1; margin-top:4px; line-height:1.4;">
                        • <strong>Location:</strong> Uzere Community, Isoko South LGA, Delta State (5.334°N, 6.238°E)<br>
                        • <strong>Incident Nature:</strong> Casing collapse, ground subsidence, cold gas bubbling into community wetland adjacent to residential homes.<br>
                        • <strong>Sensor Multi-Correlation:</strong> VIIRS thermal detects 0 MW (no open flame). Sentinel-1 SAR &amp; Sentinel-2 SWIR identify ground subsidence and surface hydrocarbon signatures.
                    </div>
                    <div style="margin-top:6px; font-size:0.68rem; color:#fca5a5; border-top:1px solid rgba(255,255,255,0.1); padding-top:4px;">
                        Immediate Recommended Action: Drone LiDAR (Matrice 350 RTK / L2) volumetric subsidence survey &amp; community evacuation buffer.
                    </div>
                </div>`;
        }

        // Draw incident markers and hazard zone on the map
        if (state.map) {
            if (!state.uzereMarkerGroup) {
                state.uzereMarkerGroup = L.layerGroup().addTo(state.map);
            } else {
                state.uzereMarkerGroup.clearLayers();
            }

            // Collapsed well marker
            const wellMarker = L.circleMarker([lat, lon], {
                radius: 12,
                color: '#ffffff',
                weight: 3,
                fillColor: '#ef4444',
                fillOpacity: 0.95
            }).bindPopup(`
                <div style="font-family:sans-serif; font-size:12px; color:#1e293b;">
                    <strong style="color:#ef4444; font-size:13px;">Collapsed Well 14 (Gas Leak)</strong><br>
                    <strong>Site:</strong> Uzere Community (Residential Proximity)<br>
                    <strong>Coordinates:</strong> 5.3340°N, 6.2380°E<br>
                    <strong>Status:</strong> Active Gas Venting &amp; Soil Fissure<br>
                    <strong>Ground Truth:</strong> ITV News Field Report
                </div>
            `).openPopup();
            state.uzereMarkerGroup.addLayer(wellMarker);

            // 500m Immediate Danger Perimeter
            const dangerCircle = L.circle([lat, lon], {
                radius: 500,
                color: '#ef4444',
                weight: 2,
                dashArray: '4, 4',
                fillColor: '#ef4444',
                fillOpacity: 0.18
            }).bindPopup("<strong>500m Immediate Infiltration Zone</strong><br>Residential homes & community farmlands at acute risk of gas saturation.");
            state.uzereMarkerGroup.addLayer(dangerCircle);

            // Nearby Uzere West Flare Reference
            const flareMarker = L.circleMarker([5.3277, 6.2418], {
                radius: 7,
                color: '#ffffff',
                weight: 1.5,
                fillColor: '#f59e0b',
                fillOpacity: 0.85
            }).bindPopup("<strong>Uzere West Flare Stack (s_3828)</strong><br>Distance: ~900m south of Well 14");
            state.uzereMarkerGroup.addLayer(flareMarker);
        }
    }


    // ── AI Incident Copilot Controller ──
    function initCopilot() {
        const btnOpen = document.getElementById('btnCopilotMenu');
        const modal = document.getElementById('copilotModal');
        const btnClose = document.getElementById('btnCloseCopilotModal');
        const btnCancel = document.getElementById('btnCancelCopilot');
        const backdrop = document.getElementById('copilotBackdrop');
        const btnRun = document.getElementById('btnRunCopilot');
        const input = document.getElementById('copilotInputText');
        const statusArea = document.getElementById('copilotStatusArea');

        function openModal() {
            if (modal) modal.hidden = false;
            if (statusArea) statusArea.style.display = 'none';
            if (input) {
                input.value = '';
                input.focus();
            }
            lucide.createIcons();
        }

        function closeModal() {
            if (modal) modal.hidden = true;
        }

        btnOpen?.addEventListener('click', openModal);
        btnClose?.addEventListener('click', closeModal);
        btnCancel?.addEventListener('click', closeModal);
        backdrop?.addEventListener('click', closeModal);

        // Sample buttons
        document.querySelectorAll('.copilot-sample-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                if (btn.textContent.includes('Uzere')) {
                    input.value = 'Well 14 in Uzere Community Isoko South Delta State collapsed and is leaking gas into community farmlands';
                } else if (btn.textContent.includes('Eleme')) {
                    input.value = 'Massive pipeline rupture and crude blowout along Alesa Ogale corridor in Eleme LGA Rivers State';
                } else if (btn.textContent.includes('Oben')) {
                    input.value = 'Flaring activity and high temperature gas compression at Oben Gas Plant in Edo State';
                }
            });
        });

        btnRun?.addEventListener('click', async () => {
            const rawText = input?.value.trim();
            if (!rawText) {
                alert('Please paste some text, news headline, or coordinates first.');
                return;
            }

            btnRun.disabled = true;
            btnRun.innerHTML = '<i data-lucide="loader-2" class="spin"></i> Analyzing...';
            lucide.createIcons();

            if (statusArea) {
                statusArea.style.display = 'block';
                statusArea.innerHTML = '<div style="font-size:0.78rem; color:#94a3b8; background:rgba(255,255,255,0.05); padding:8px; border-radius:6px;">Querying spatial indices & live satellites...</div>';
            }

            try {
                const resp = await fetch('/api/incident-copilot', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ text: rawText })
                });

                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const data = await resp.json();

                if (!data.success) {
                    if (statusArea) {
                        statusArea.innerHTML = `<div style="font-size:0.8rem; color:#ef4444; background:rgba(239,68,68,0.1); padding:10px; border-radius:6px; border:1px solid rgba(239,68,68,0.3);">
                            <strong>Location Unresolved:</strong> ${data.error}<br>
                            <small style="color:#fca5a5;">${data.suggestion || ''}</small>
                        </div>`;
                    }
                    btnRun.disabled = false;
                    btnRun.innerHTML = '<i data-lucide="crosshair"></i> Pinpoint &amp; Analyze';
                    lucide.createIcons();
                    return;
                }

                // Success! Close modal and plot on map
                closeModal();
                btnRun.disabled = false;
                btnRun.innerHTML = '<i data-lucide="crosshair"></i> Pinpoint &amp; Analyze';

                const lat = data.center.lat;
                const lon = data.center.lon;

                state.map?.setView([lat, lon], 14, { animate: true });

                // Open thermal buffer and draw circle
                openThermalBuffer();
                state.thermalGeometry = { type: 'Point', coordinates: [lon, lat] };
                state.thermalRadiusKm = data.recommended_buffer_km || 1.5;
                state.thermalCentre = L.latLng(lat, lon);
                drawThermalSelection();

                // Drop an animated target marker
                if (state.map) {
                    if (!state.copilotMarkerGroup) {
                        state.copilotMarkerGroup = L.layerGroup().addTo(state.map);
                    } else {
                        state.copilotMarkerGroup.clearLayers();
                    }

                    const marker = L.circleMarker([lat, lon], {
                        radius: 12,
                        color: '#ffffff',
                        weight: 3,
                        fillColor: '#ef4444',
                        fillOpacity: 0.95
                    }).bindPopup(`
                        <div style="font-family:sans-serif; font-size:12px; color:#1e293b;">
                            <strong style="color:#ef4444; font-size:13px;">${data.title}</strong><br>
                            <strong>Type:</strong> ${data.incident_type}<br>
                            <strong>Location:</strong> ${data.location}<br>
                            <strong>Nearest Asset:</strong> ${data.nearest_asset}<br>
                            <strong>Live VIIRS (5 km):</strong> ${data.viirs_detections_5km} hotspot(s)<br>
                            <strong>Matched Via:</strong> ${data.matched_via}
                        </div>
                    `).openPopup();
                    state.copilotMarkerGroup.addLayer(marker);

                    // 500m Hazard Circle
                    const hazardCircle = L.circle([lat, lon], {
                        radius: 500,
                        color: '#ef4444',
                        weight: 2,
                        dashArray: '4, 4',
                        fillColor: '#ef4444',
                        fillOpacity: 0.15
                    });
                    state.copilotMarkerGroup.addLayer(hazardCircle);
                }

                // Show top-right prominent incident alert badge
                const badge = document.getElementById('mapAlertStatus');
                if (badge) {
                    badge.style.display = 'block';
                    badge.innerHTML = `
                        <div class="pipeline-alert-card" style="border-left: 4px solid #10b981; background: rgba(15,23,42,0.96); box-shadow: 0 8px 24px rgba(0,0,0,0.7); max-width: 380px;">
                            <div style="display:flex; justify-content:space-between; align-items:center;">
                                <strong style="color:#10b981; font-size:0.75rem; letter-spacing:0.04em;">BORNE AI INCIDENT PINPOINT</strong>
                                <span style="font-size:0.65rem; color:#f59e0b; font-weight:700;">${data.matched_via}</span>
                            </div>
                            <div style="margin-top:4px; font-size:0.84rem; color:#f8fafc; font-weight:700;">
                                ${data.title}
                            </div>
                            <div style="font-size:0.72rem; color:#cbd5e1; margin-top:4px; line-height:1.4;">
                                • <strong>Location:</strong> ${data.location} (${lat.toFixed(4)}°N, ${lon.toFixed(4)}°E)<br>
                                • <strong>Classification:</strong> ${data.incident_type}<br>
                                • <strong>Nearest Known Asset:</strong> ${data.nearest_asset}<br>
                                • <strong>Satellite Status:</strong> ${data.sensor_guidance}
                            </div>
                        </div>`;
                }

            } catch (err) {
                if (statusArea) {
                    statusArea.innerHTML = `<div style="font-size:0.8rem; color:#ef4444; background:rgba(239,68,68,0.1); padding:8px; border-radius:6px;">Error processing incident: ${err.message}</div>`;
                }
                btnRun.disabled = false;
                btnRun.innerHTML = '<i data-lucide="crosshair"></i> Pinpoint &amp; Analyze';
                lucide.createIcons();
            }
        });
    }

    initCopilot();
})();
