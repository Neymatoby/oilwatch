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
    const MOCK_DATA = {
        timestamp: '2026-06-05T04:00:00Z',
        sites: [
            { name: 'Bonny Island LNG Terminal', lat: 4.43, lon: 7.15, status: 'normal', temp: 31.2, maxTemp: 38.7, fires: 2, alerts: [] },
            { name: 'Forcados Terminal', lat: 5.35, lon: 5.35, status: 'warning', temp: 34.8, maxTemp: 42.1, fires: 5, alerts: ['Elevated thermal signature detected'] },
            { name: 'Escravos Terminal', lat: 5.59, lon: 5.17, status: 'normal', temp: 30.5, maxTemp: 36.2, fires: 1, alerts: [] },
            { name: 'Brass Terminal', lat: 4.31, lon: 6.24, status: 'normal', temp: 29.8, maxTemp: 35.1, fires: 0, alerts: [] },
            { name: 'Qua Iboe Terminal', lat: 4.52, lon: 8.01, status: 'normal', temp: 30.1, maxTemp: 37.3, fires: 1, alerts: [] },
            { name: 'Port Harcourt Refinery', lat: 4.75, lon: 7.05, status: 'warning', temp: 35.6, maxTemp: 44.2, fires: 3, alerts: ['Thermal anomaly above baseline', 'Multiple fire detections'] },
            { name: 'Warri Refinery', lat: 5.52, lon: 5.73, status: 'normal', temp: 31.0, maxTemp: 37.8, fires: 1, alerts: [] },
            { name: 'Kaduna Refinery', lat: 10.52, lon: 7.43, status: 'normal', temp: 33.2, maxTemp: 39.5, fires: 0, alerts: [] },
            { name: 'Bonga FPSO (Offshore)', lat: 4.10, lon: 4.80, status: 'critical', temp: 41.3, maxTemp: 58.7, fires: 8, alerts: ['CRITICAL: Extreme thermal anomaly', 'Multiple high-confidence fire detections', 'Temperature 3.2σ above baseline'] },
            { name: 'Agbami FPSO (Offshore)', lat: 4.28, lon: 4.65, status: 'normal', temp: 29.5, maxTemp: 34.2, fires: 0, alerts: [] },
        ],
        summary: { total: 10, normal: 7, warning: 2, critical: 1, fires: 15 },
    };

    // Never synthesize measurements. Until the API supplies a time series,
    // chart only the dated observation that is actually present in the report.
    function generateTimeSeries(site) {
        const supplied = site.timeseries || site.thermal?.timeseries;
        if (Array.isArray(supplied) && supplied.length) {
            return supplied.map(row => ({
                date: row.date,
                temp: row.temp ?? row.mean_surface_temp_celsius ?? row.mean_lst_celsius,
            })).filter(row => Number.isFinite(Number(row.temp)));
        }
        if (site.temp == null || !Number.isFinite(Number(site.temp))) return [];
        return [{ date: (site.observed_at || MOCK_DATA.timestamp || new Date().toISOString()).slice(0, 10), temp: Number(site.temp) }];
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
        fireLayer: null,
        liveViirsLayer: null,
        layerControl: null,
        coordDisplay: null,
        geeTiles: null,
        geeRetryTimer: null,
        geeRetryAttempt: 0,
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
        lastOpenedPipelineAlert: localStorage.getItem('oilwatch:last-anomaly-signature'),
        pipelineScanQueue: loadPipelineScanQueue(),
        initialViewportApplied: false,
        anomalyAudioContext: null,
        anomalyAlarmTimer: null,
        usingGeoman: false,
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
    };

    function loadPipelineScanQueue() {
        try {
            const rows = JSON.parse(localStorage.getItem('oilwatch:pipeline-scan-queue') || '[]');
            const cutoff = Date.now() - 24 * 60 * 60 * 1000;
            return Array.isArray(rows) ? rows.filter(row => new Date(row.time).getTime() >= cutoff).slice(0, 1440) : [];
        } catch (_) {
            return [];
        }
    }

    function queuePipelineScan(recentCandidates) {
        const scanMinute = Math.floor(Date.now() / 60000);
        const scanId = `corridor-${scanMinute}`;
        if (state.pipelineScanQueue.some(row => row.scanId === scanId)) return;
        const top = state.pipelineAlerts[0];
        const row = top ? {
            scanId,
            time:new Date().toISOString(),
            site:top.site,
            severity:top.severity,
            message:'Anomaly detected near pipeline corridor — review required',
            evidence:`${top.distanceKm.toFixed(2)} km from corridor · ${top.frp.toFixed(1)} MW FRP · ${top.confidence} confidence · ${top.repeatCount} nearby detections`,
        } : {
            scanId,
            time:new Date().toISOString(),
            site:'Nigeria pipeline corridor screen',
            severity:'info',
            message:'No qualifying anomaly detected',
            evidence:recentCandidates.length
                ? `${recentCandidates.length} recent corridor observation${recentCandidates.length === 1 ? '' : 's'} reviewed; none reached score 5.`
                : 'No new corridor fire observation in the latest 24 hours; older seven-day observations remain visible.',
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
        crude_oil:        { color: '#f59e0b', weight: 4.5, dashArray: '8, 6',  opacity: 0.95 },
        natural_gas:      { color: '#06b6d4', weight: 4.5, dashArray: '10, 5', opacity: 0.95 },
        refined_products: { color: '#facc15', weight: 4.5, dashArray: null,    opacity: 0.90 },
        pipeline_unspecified_liquid: { color: '#fb7185', weight: 4.0, dashArray: '4, 5', opacity: 0.88 },
    };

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
        initAnomalyAudio();
        initMissionPlanner();
        initPanelWorkspace();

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

        document.getElementById('btnMap3d')?.addEventListener('click', toggle3dMap);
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
            document.querySelectorAll('[data-pane-target]').forEach(item => item.classList.toggle('is-active', item === button));
            document.getElementById(button.dataset.paneTarget)?.scrollIntoView({ behavior:'smooth', block:'start' });
        }));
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
        document.getElementById('btnGeeStatus')?.addEventListener('click', () => {
            document.body.classList.remove('layers-collapsed');
            document.getElementById('basemapSelect')?.focus();
        });
        document.addEventListener('click', event => {
            if (!event.target.closest('.project-menu-wrap')) closeProjectMenu();
        });
    }

    function exposeMapWorkspace() {
        document.body.classList.add('layers-collapsed', 'data-collapsed', 'map-focus-mode');
        document.getElementById('thermalBuffer').hidden = true;
        document.getElementById('elevationProfile').hidden = true;
        closeProjectMenu();
        setTimeout(() => state.map?.invalidateSize(), 280);
    }

    function toggleProjectMenu() {
        const menu = document.getElementById('projectMenu');
        const button = document.getElementById('btnProjectMenu');
        if (!menu || !button) return;
        menu.hidden = !menu.hidden;
        button.setAttribute('aria-expanded', String(!menu.hidden));
    }

    function closeProjectMenu() {
        const menu = document.getElementById('projectMenu');
        const button = document.getElementById('btnProjectMenu');
        if (menu) menu.hidden = true;
        button?.setAttribute('aria-expanded', 'false');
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

    function initMissionPlanner() {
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
        if (shape === 'Circle' && Number.isFinite(layer.getRadius?.())) state.thermalRadiusKm = Math.max(.1, layer.getRadius() / 1000);
        
        const customStyle = getSelectedLineStyle();
        layer.setStyle?.(customStyle);
        
        const sync = () => {
            const feature = layer.toGeoJSON();
            state.thermalGeometry = feature.geometry;
            if (layer.getLatLng) {
                const centre = layer.getLatLng();
                state.thermalCentre = centre;
                if (Number.isFinite(layer.getRadius?.())) state.thermalRadiusKm = Math.max(.1, layer.getRadius() / 1000);
            } else if (layer.getBounds) state.thermalCentre = layer.getBounds().getCenter();
            renderMissionZones();
            document.getElementById('btnRunThermal').disabled = false;
            document.getElementById('thermalHint').textContent = `${geometryLabel()} selected · editable · ready to analyze`;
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
        const ordered = Object.entries(state.zoneStyles).sort((a, b) => b[1].factor - a[1].factor);
        ordered.forEach(([key, zone]) => {
            try {
                const buffered = turf.buffer(source, Math.max(.05, state.thermalRadiusKm * zone.factor), { units:'kilometers', steps:48 });
                const rendered = L.geoJSON(buffered, { pmIgnore:true, style:{ color:zone.color, weight:key === 'incident' ? 3 : 2, opacity:.95, fillColor:zone.color, fillOpacity:state.zoneOpacity, dashArray:key === 'observation' ? '10 7' : null } });
                rendered.eachLayer(item => item.bindTooltip(`${zone.label} · ${(state.thermalRadiusKm * zone.factor).toFixed(1)} km`, { className:`mission-zone-label mission-zone-label--${key}`, sticky:true }));
                state.missionZoneLayer.addLayer(rendered);
            } catch (error) { console.warn(`Unable to render ${key} zone:`, error.message); }
        });
    }

    function selectThermalRadius(button) {
        state.thermalRadiusKm = Number(button.dataset.radius);
        document.querySelectorAll('[data-radius]').forEach(item => item.classList.toggle('is-active', item === button));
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
            state.thermalCircle = L.circle(latlng, { radius: state.thermalRadiusKm * 1000, color: '#fb6a2a', weight: 2, fillColor: '#f97316', fillOpacity: 0.09 }).addTo(state.map);
            state.thermalCrosshair = L.marker(latlng, { icon: L.divIcon({ className: 'thermal-crosshair', html: '<span></span>', iconSize: [30, 30], iconAnchor: [15, 15] }) }).addTo(state.map);
            state.map.fitBounds(state.thermalCircle.getBounds(), { padding: [55, 55] });
        } else {
            const latlngs = (geometry.type === 'Polygon' ? geometry.coordinates[0] : geometry.coordinates).map(([lng, lat]) => [lat, lng]);
            state.thermalSketch = geometry.type === 'Polygon'
                ? L.polygon(latlngs, { color:'#fb923c', weight:2, fillColor:'#f97316', fillOpacity:.1, dashArray:'7 5' }).addTo(state.map)
                : L.polyline(latlngs, { color:'#fb923c', weight:5, opacity:.9, dashArray:'9 6' }).addTo(state.map);
            state.map.fitBounds(state.thermalSketch.getBounds(), { padding:[55,55] });
        }
        document.getElementById('btnRunThermal').disabled = false;
        document.getElementById('thermalHint').textContent = `${geometryLabel()} selected · ${state.thermalRadiusKm} km buffer · ready to analyze`;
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
            const analysisRadiusKm = state.thermalRadiusKm * (state.zoneStyles[zoneKey]?.factor || 1);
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
        const lst = data.land_surface_temperature;
        const observations = Array.isArray(data.observations) ? data.observations : [];
        const ranked = observations.filter(row => Number.isFinite(Number(row.frp_mw))).sort((a, b) => Number(a.frp_mw) - Number(b.frp_mw));
        const lowest = ranked[0] || null;
        const highest = ranked.at(-1) || null;
        const sameExtreme = highest && lowest && highest === lowest;
        const counts = data.feeds.map(feed => `<div><strong>${feed.detections ?? '—'}</strong><span>${feed.name.replace(' VIIRS 375 m', '')}<small>${feed.status === 'live' ? 'live' : 'key required'}</small></span></div>`).join('');
        document.getElementById('thermalResults').innerHTML = `
            <div class="thermal-assessment thermal-assessment--${data.assessment.confidence}"><strong>${data.assessment.label}</strong><span>${data.assessment.confidence} evidence confidence</span></div>
            <div class="thermal-feed-grid">${counts}</div>
            <div class="thermal-extremes"><div class="thermal-extreme thermal-extreme--max"><span>Highest fire energy</span><strong>${highest ? `${Number(highest.frp_mw).toFixed(1)} MW` : '—'}</strong></div><div class="thermal-extreme thermal-extreme--min"><span>Lowest fire energy</span><strong>${lowest ? `${Number(lowest.frp_mw).toFixed(1)} MW` : '—'}</strong></div></div>
            <div class="thermal-metrics"><div><span>VIIRS detections</span><strong>${observations.length}</strong></div><div><span>Mean surface temp.</span><strong>${lst.buffer_mean_c ?? '—'}${lst.buffer_mean_c == null ? '' : ' °C'}</strong></div><div><span>Background delta</span><strong>${lst.delta_c ?? '—'}${lst.delta_c == null ? '' : ' °C'}</strong></div><div><span>Recurring</span><strong>${data.assessment.recurring_detection ? 'Yes' : 'No'}</strong></div></div>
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

    function normalizeImportedGeoJSON(data) {
        const collections = Array.isArray(data) ? data : [data];
        const features = collections.flatMap(item => item?.type === 'FeatureCollection' ? item.features || [] : item?.type === 'Feature' ? [item] : []);
        if (!features.length) throw new Error('The file contains no GeoJSON features.');
        if (features.length > 15000) throw new Error('Import exceeds the 15,000-feature safety limit.');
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
        if (totalBytes > 25 * 1024 * 1024) throw new Error('Import exceeds the 25 MB privacy and safety limit. Split the dataset and try again.');
        const primary = list[0];
        const lower = primary.name.toLowerCase();
        if (lower.endsWith('.kml')) return kmlToGeoJSON(await primary.text());
        if (lower.endsWith('.json') || lower.endsWith('.geojson')) return JSON.parse(await primary.text());
        if (!window.shp) throw new Error('Shapefile reader did not load. Refresh and try again.');
        if (lower.endsWith('.zip')) return window.shp(await primary.arrayBuffer());
        const byExtension = Object.fromEntries(await Promise.all(list.map(async file => {
            const extension = file.name.split('.').pop().toLowerCase();
            return [extension, ['prj', 'cpg'].includes(extension) ? await file.text() : await file.arrayBuffer()];
        })));
        if (!byExtension.shp) throw new Error('Select a .shp file, preferably with its .dbf and .prj companions, or upload a ZIP.');
        return window.shp({ shp:byExtension.shp, dbf:byExtension.dbf, prj:byExtension.prj, cpg:byExtension.cpg });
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
                onEachFeature:(feature, layer) => layer.bindPopup(`<strong>${escapeHtml(feature.properties?.name || feature.properties?.Name || 'Imported feature')}</strong><br>${escapeHtml(feature.geometry.type)}`),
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

    function distanceToKnownFlareKm(point) {
        let nearest = Infinity;
        (state.flareSitesGeojson?.features || []).forEach(feature => {
            if (feature.geometry?.type !== 'Point') return;
            nearest = Math.min(nearest, haversineKm({ lat:point[1], lng:point[0] }, { lat:feature.geometry.coordinates[1], lng:feature.geometry.coordinates[0] }));
        });
        return nearest;
    }

    function confidenceScore(value) {
        const confidence = String(value || '').toLowerCase();
        if (confidence === 'high' || Number(confidence) >= 80) return 2;
        if (confidence === 'nominal' || confidence === 'medium' || Number(confidence) >= 30) return 1;
        return 0;
    }

    function evaluatePipelineThermalAlerts() {
        if (!state.pipelineNetworkGeojson || !state.flareSitesGeojson || !state.liveViirsGeojson) return;
        const now = Date.now();
        const candidates = (state.liveViirsGeojson.features || []).map(feature => {
            const point = feature.geometry?.coordinates;
            if (!point || feature.geometry.type !== 'Point') return null;
            const nearest = nearestPipeline(point);
            const flareDistanceKm = distanceToKnownFlareKm(point);
            const observed = new Date(feature.properties?.acq_time);
            const ageHours = Number.isFinite(Number(feature.properties?.hours_old)) ? Number(feature.properties.hours_old) : (now - observed.getTime()) / 3600000;
            return { feature, point, nearest, flareDistanceKm, observed, ageHours, frp:Number(feature.properties?.frp || 0) };
        }).filter(candidate => candidate && candidate.nearest.distanceKm <= CONFIG.pipelineAlertBufferKm && candidate.flareDistanceKm > CONFIG.knownFlareExclusionKm && candidate.ageHours <= 24);

        candidates.forEach(candidate => {
            candidate.repeatCount = candidates.filter(other => haversineKm({ lat:candidate.point[1], lng:candidate.point[0] }, { lat:other.point[1], lng:other.point[0] }) <= 1).length;
            candidate.score = (candidate.nearest.distanceKm <= .5 ? 2 : 1)
                + confidenceScore(candidate.feature.properties?.confidence)
                + (candidate.ageHours <= 6 ? 2 : 1)
                + (candidate.frp >= 100 ? 2 : candidate.frp >= 10 ? 1 : 0)
                + (candidate.repeatCount >= 2 ? 2 : 0);
        });

        state.pipelineAlerts = candidates.filter(candidate => candidate.score >= 5).sort((a, b) => b.score - a.score || b.observed - a.observed).map(candidate => ({
            time:candidate.observed,
            site:candidate.nearest.name,
            severity:candidate.score >= 8 ? 'critical' : 'warning',
            message:'Possible pipeline thermal incident — field verification required',
            evidence:`${candidate.nearest.distanceKm.toFixed(2)} km from corridor · ${candidate.frp.toFixed(1)} MW FRP · ${candidate.feature.properties?.confidence || 'unknown'} confidence · ${candidate.repeatCount} nearby detection${candidate.repeatCount === 1 ? '' : 's'} · known flares excluded within ${CONFIG.knownFlareExclusionKm} km`,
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
        status.className = 'map-alert-status';

        if (!state.pipelineAlerts.length) {
            status.classList.add('map-alert-status--clear');
            const context = recentCandidates.length
                ? `${recentCandidates.length} recent corridor observation${recentCandidates.length === 1 ? '' : 's'} reviewed; none reached the alert threshold.`
                : 'No new thermal anomaly detected near a mapped pipeline in the last 24 hours. Older seven-day fire observations remain visible.';
            status.innerHTML = `<strong>No qualifying pipeline anomaly</strong><span>${context}</span>`;
            return;
        }

        const top = state.pipelineAlerts[0];
        status.classList.add(`map-alert-status--${top.severity}`);
        status.innerHTML = `<strong>Anomaly detected near pipeline corridor</strong><span>${top.site} · ${top.distanceKm.toFixed(2)} km · ${top.frp.toFixed(1)} MW FRP · review required</span>`;
        state.pipelineAlerts.forEach(alert => {
            const marker = L.marker([alert.point[1], alert.point[0]], { icon:L.divIcon({
                className:'pipeline-anomaly-marker', html:'<span class="pipeline-anomaly-pulse"></span>',
                iconSize:[24,24], iconAnchor:[12,12], popupAnchor:[0,-14],
            }) });
            marker.bindPopup(`<div class="pipeline-popup"><h3>Anomaly detected</h3><span class="pipeline-type pipeline-type--crude_oil">VIIRS corridor screen</span><div class="pipeline-detail"><strong>Corridor:</strong> ${alert.site}<br><strong>Observed:</strong> ${alert.time.toLocaleString()}<br><strong>Distance:</strong> ${alert.distanceKm.toFixed(2)} km<br><strong>FRP:</strong> ${alert.frp.toFixed(1)} MW<br><strong>Confidence:</strong> ${alert.confidence}<br><strong>Nearby detections:</strong> ${alert.repeatCount}<br><br><small>Possible thermal incident — not a confirmed leak or spill. Field/operator verification required.</small></div></div>`, { maxWidth:300, className:'custom-popup' });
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
        if (state.amfatActive && value !== 'recent') disableAmfatComparison();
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
        const target = value === 'street' ? state.baseLayers.OpenStreetMap
            : value === 'recent' ? state.baseLayers['Best clear Sentinel-2']
            : value === 'planet' ? state.baseLayers['Planet latest mosaic']
            : state.baseLayers.OpenStreetMap;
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
        Object.values(state.baseLayers).forEach(layer => {
            if (layer !== target && state.map.hasLayer(layer)) state.map.removeLayer(layer);
        });
        if (!state.map.hasLayer(target)) target.addTo(state.map);
        target.setZIndex?.(0);
        const select = document.getElementById('basemapSelect');
        if (select) {
            const name = Object.entries(state.baseLayers).find(([, layer]) => layer === target)?.[0];
            select.value = name === 'Google Satellite' ? 'google_satellite' : name === 'Best clear Sentinel-2' ? 'recent' : name === 'Planet latest mosaic' ? 'planet' : 'street';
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

    function renderOmlRegistry() {
        const list = document.getElementById('siteList');
        if (!list || !state.omlRegistry) return;
        document.getElementById('siteCount').textContent = `as of ${state.omlRegistry.as_of}`;
        list.innerHTML = '';
        state.omlRegistry.records.forEach(record => {
            const item = document.createElement('div');
            item.className = 'rig-item';
            item.title = 'Official tenure metadata; authoritative polygon not yet available';
            item.innerHTML = `<i data-lucide="map" class="rig-item__icon"></i><div class="site-item__info"><div class="site-item__name">${record.concession}</div><div class="site-item__detail">${record.terrain} · ${record.area_sq_km.toLocaleString()} km²</div><div class="site-item__detail">${record.operator}</div></div><div class="rig-item__status">expires ${record.expiry}</div>`;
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
            if (id === target || id.includes(target.replace('OML ', ''))) matched = layer;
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
        const flat = document.getElementById('map');
        const earth = document.getElementById('map3d');
        const btn = document.getElementById('btnMap3d');
        state.is3d = !state.is3d;
        flat.hidden = state.is3d;
        earth.hidden = !state.is3d;
        btn.textContent = state.is3d ? '2D Map' : '3D Earth';
        btn.classList.toggle('map-mode-btn--active', state.is3d);
        if (!state.is3d) {
            state.map.invalidateSize();
            return;
        }
        if (state.map3d) {
            state.map3d.resize();
            return;
        }
        if (!window.maplibregl) return;

        state.map3d = new maplibregl.Map({
            container: 'map3d',
            center: [6.0, 5.5],
            zoom: 6.2,
            pitch: 64,
            bearing: -16,
            maxPitch: 85,
            renderWorldCopies: false,
            style: {
                version: 8,
                sources: {
                    imagery: { type: 'raster', tiles: [state.geeTiles?.satellite_url || CONFIG.fallbackTileUrl], tileSize: 256, attribution: state.geeTiles?.satellite_url ? 'Google Earth Engine · Sentinel-2 best-clear' : CONFIG.fallbackAttribution },
                    terrain: { type: 'raster-dem', tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'], tileSize: 256, encoding: 'terrarium', maxzoom: 15 },
                },
                layers: [
                    { id: 'imagery', type: 'raster', source: 'imagery', paint: { 'raster-saturation': .08, 'raster-contrast': .1 } },
                    { id: 'hillshade', type: 'hillshade', source: 'terrain', paint: { 'hillshade-shadow-color': '#07111f', 'hillshade-highlight-color': '#dbeafe', 'hillshade-accent-color': '#334155', 'hillshade-exaggeration': 0.48 } },
                ],
                terrain: { source: 'terrain', exaggeration: 1.85 },
            },
        });
        state.map3d.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-left');
        state.map3d.addControl(new maplibregl.FullscreenControl(), 'top-left');
        state.map3d.on('load', async () => {
            try { state.map3d.setProjection({ type: 'globe' }); } catch (_) { /* supported where available */ }
            try { state.map3d.setFog({ color: '#dbeafe', 'high-color': '#93c5fd', 'space-color': '#020617', 'horizon-blend': 0.08 }); } catch (_) { /* optional */ }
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
            (state.data?.sites || []).forEach(site => {
                new maplibregl.Marker({ color: STATUS_COLORS[site.status]?.fill || '#10b981' })
                    .setLngLat([site.lon, site.lat])
                    .setPopup(new maplibregl.Popup().setHTML(`<strong>${site.name}</strong><br>${site.status}`))
                    .addTo(state.map3d);
            });
        });
    }

    async function loadWorldBankFlares() {
        try {
            const data = await fetch(CONFIG.flareSitesUrl).then(response => response.json());
            state.flareSitesGeojson = data;
            L.geoJSON(data, {
                pointToLayer: (feature, latlng) => {
                    const volume = Number(feature.properties.flare_volume_2025_million_m3 || 0);
                    const size = Math.max(14, Math.min(24, 14 + Math.sqrt(Math.max(volume, 0))));
                    return L.marker(latlng, { icon: L.divIcon({
                        className: 'sites-triangle-marker',
                        html: `<span class="sites-triangle" style="--site-size:${size}px;--site-color:${volume > 0 ? '#f59e0b' : '#64748b'}"></span>`,
                        iconSize: [size, size], iconAnchor: [size / 2, size / 2], popupAnchor: [0, -size / 2],
                    }) });
                },
                onEachFeature: (feature, layer) => {
                    const p = feature.properties;
                    layer.bindPopup(`<strong>${p.field_name || 'Flare site'}</strong><br>${p.operator || 'Operator not identified'} · ${p.location || ''}<br>2025 estimate: ${Number(p.flare_volume_2025_million_m3 || 0).toFixed(3)} million m³<br><small>GFMR/NOAA</small>`);
                },
            }).addTo(state.flareSitesLayer);
            evaluatePipelineThermalAlerts();
        } catch (error) { console.warn('Sites/NOAA flare layer failed:', error.message); }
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
        const endpoint = 'https://services9.arcgis.com/RHVPKKiFTONKtxq3/arcgis/rest/services/Satellite_VIIRS_Thermal_Hotspots_and_Fire_Activity/FeatureServer/0/query';
        const params = new URLSearchParams({
            where: 'hours_old <= 168', geometry: '2.6,3.8,14.8,14.2', geometryType: 'esriGeometryEnvelope',
            inSR: '4326', spatialRel: 'esriSpatialRelIntersects',
            outFields: 'latitude,longitude,bright_ti4,bright_ti5,acq_time,satellite,confidence,frp,daynight,hours_old',
            returnGeometry: 'true', outSR: '4326', f: 'geojson', resultRecordCount: '16000',
        });
        try {
            const response = await fetch(`${endpoint}?${params}`);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            if (data.error) throw new Error(data.error.message);
            state.liveViirsGeojson = data;
            state.liveViirsLayer.clearLayers();

            const buildTrend = (selectedFeature) => {
                const [selectedLon, selectedLat] = selectedFeature.geometry.coordinates;
                const end = new Date();
                const days = Array.from({ length: 7 }, (_, index) => {
                    const date = new Date(end);
                    date.setUTCHours(0, 0, 0, 0);
                    date.setUTCDate(date.getUTCDate() - (6 - index));
                    return { key: date.toISOString().slice(0, 10), label: date.toLocaleDateString('en-US', { month:'short', day:'numeric', timeZone:'UTC' }), frp:0, count:0 };
                });
                const byDate = new Map(days.map(day => [day.key, day]));
                (data.features || []).forEach(candidate => {
                    const [lon, lat] = candidate.geometry?.coordinates || [];
                    const observed = new Date(candidate.properties?.acq_time);
                    const frp = Number(candidate.properties?.frp || 0);
                    if (![lon, lat, frp].every(Number.isFinite) || Number.isNaN(observed.getTime())) return;
                    if (haversineKm({ lat:selectedLat, lng:selectedLon }, { lat, lng:lon }) > 10) return;
                    const bucket = byDate.get(observed.toISOString().slice(0, 10));
                    if (!bucket) return;
                    bucket.frp += frp;
                    bucket.count += 1;
                });
                return days;
            };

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
                const max = Math.max(...trend.map(day => day.frp), 1);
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
                points.forEach((point, index) => index ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y));
                ctx.strokeStyle = '#fb923c'; ctx.lineWidth = 2; ctx.shadowColor = '#f97316'; ctx.shadowBlur = 8; ctx.stroke(); ctx.shadowBlur = 0;
                points.forEach(point => {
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

            L.geoJSON(data, {
                pointToLayer: (feature, latlng) => {
                    const frp = Number(feature.properties.frp || 0);
                    const size = frp > 750 ? 31 : frp >= 300 ? 28 : frp >= 100 ? 25 : frp >= 10 ? 22 : 18;
                    const ageHours = Number(feature.properties.hours_old);
                    const isRecent = Number.isFinite(ageHours) ? ageHours <= 24 : (Date.now() - new Date(feature.properties.acq_time).getTime()) <= 86400000;
                    const fireLabel = Number.isFinite(frp) ? `FIRE · ${frp < 10 ? frp.toFixed(1) : Math.round(frp)} MW` : 'FIRE';
                    const annotation = isRecent && frp >= 10 ? `<em class="viirs-fire-annotation">${fireLabel}</em>` : '';
                    return L.marker(latlng, { icon: L.divIcon({
                        className: 'viirs-flare-marker',
                        html: `<span class="viirs-flare${isRecent ? ' viirs-flare--recent' : ''}" style="--flare-size:${size}px"><i></i><b></b>${annotation}</span>`,
                        iconSize: [size + 10, size + 14], iconAnchor: [(size + 10) / 2, size + 12], popupAnchor: [0, -size],
                    }) });
                },
                onEachFeature: (feature, layer) => {
                    const p = feature.properties;
                    const observed = p.acq_time ? new Date(p.acq_time) : null;
                    const timeOptions = { month:'numeric', day:'numeric', hour:'numeric', minute:'2-digit', hour12:false };
                    const utcTime = observed ? new Intl.DateTimeFormat('en-US', { ...timeOptions, timeZone:'UTC' }).format(observed) : 'unknown time';
                    const localTime = observed ? new Intl.DateTimeFormat('en-US', timeOptions).format(observed) : 'unknown time';
                    const confidence = ({ nominal:'medium', high:'high', low:'low' })[String(p.confidence || '').toLowerCase()] || String(p.confidence || 'unknown').toLowerCase();
                    const frp = Number(p.frp);
                    const ageHours = Number(p.hours_old);
                    const ageLabel = Number.isFinite(ageHours) ? `${Math.max(0, Math.round(ageHours))} hour${Math.round(ageHours) === 1 ? '' : 's'} ago` : 'recently';
                    const satelliteCode = String(p.satellite || 'VIIRS').toUpperCase();
                    const satellite = ({ N21:'NOAA-21', N20:'NOAA-20', NPP:'Suomi NPP', SNPP:'Suomi NPP' })[satelliteCode] || satelliteCode.replace('_', '-');
                    const trend = buildTrend(feature);
                    const trendTotal = trend.reduce((sum, day) => sum + day.frp, 0);
                    const chartId = `viirs-frp-${String(p.OBJECTID || p.objectid || `${feature.geometry.coordinates[0]}-${feature.geometry.coordinates[1]}-${p.acq_time}`).replace(/[^a-zA-Z0-9_-]/g, '')}`;
                    layer.bindPopup(`<article class="hotspot-card">
                        <header class="hotspot-card__header"><span class="hotspot-card__eyebrow">LIVE VIIRS DETECTION</span><h3>Hotspot detected</h3><p>${ageLabel} by ${satellite}</p></header>
                        <div class="hotspot-card__metrics"><div><span>FRP</span><strong>${Number.isFinite(frp) ? frp.toFixed(2) : '—'} <small>MW</small></strong></div><div><span>Confidence</span><strong class="hotspot-confidence hotspot-confidence--${confidence}">${confidence}</strong></div></div>
                        <div class="hotspot-card__details"><span>Satellite passed over</span><strong>${utcTime} UTC</strong><small>${localTime} map-client local time</small></div>
                        <section class="hotspot-trend"><div class="hotspot-trend__heading"><div><span>7-day FRP trend</span><small>Detections within 10 km</small></div><strong>${trendTotal.toFixed(1)} MW</strong></div><canvas id="${chartId}" class="hotspot-trend__canvas" role="img" aria-label="Seven-day fire radiative power trend"></canvas></section>
                        <footer><span>${trend.reduce((sum, day) => sum + day.count, 0)} nearby observations</span><span>NASA VIIRS · rolling 7 days</span></footer>
                    </article>`, { maxWidth:390, minWidth:350, className:'hotspot-popup' });
                    layer.on('popupopen', () => requestAnimationFrame(() => drawFrpTrend(document.getElementById(chartId), trend)));
                },
            }).addTo(state.liveViirsLayer);
            console.log(`✓ ${data.features?.length || 0} live VIIRS fire detections loaded`);
            evaluatePipelineThermalAlerts();
        } catch (error) {
            console.warn('Live VIIRS fire overlay failed:', error.message);
            queuePipelineScanFailure(error.message);
        }
    }

    async function loadActivePipelines() {
        try {
            const data = await fetch(CONFIG.activePipelinesUrl).then(response => response.json());
            L.geoJSON(data, {
                style: feature => ({ color: '#22c55e', weight: 5, opacity: .95, lineCap: 'round', lineJoin: 'round', className: 'pipeline-active-flow' }),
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
        });

        // ── Base Layers ─────────────────────────────────────
        const streetMap = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
            attribution: '&copy; OpenStreetMap contributors', maxZoom: 19, crossOrigin:true,
        });

        const googleSatellite = L.tileLayer('https://mt1.google.com/vt/lyrs=y&x={x}&y={y}&z={z}', {
            attribution: '&copy; Google Maps', maxZoom: 20, crossOrigin: true,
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
        else if (initialBasemap === 'recent') document.getElementById('basemapSelect').value = 'recent';
        else if (initialBasemap === 'planet') document.getElementById('basemapSelect').value = 'planet';
        else activateBaseLayer(streetMap);

        // ── Try to load GEE tiles ───────────────────────────
        loadGEETiles();
        loadPlanetTiles();
        loadAmfatStatus();

        // ── Overlay Layers ──────────────────────────────────
        // Fire layer group (populated later)
        // Asset-summary markers remain off-map; the authoritative live VIIRS overlay is separate.
        state.fireLayer = L.layerGroup();
        state.liveViirsLayer = L.layerGroup().addTo(state.map);

        // Pipeline layer group (populated later)
        state.pipelineLayer = L.layerGroup();
        state.activePipelineLayer = L.layerGroup().addTo(state.map);
        state.flareSitesLayer = L.layerGroup();
        state.oilBlocksLayer = L.layerGroup();
        state.oplExplorationLayer = L.layerGroup();
        state.oilBlocksLayer.addLayer(state.oplExplorationLayer);
        state.missionZoneLayer = L.layerGroup().addTo(state.map);
        state.missionSourceLayer = L.featureGroup().addTo(state.map);
        state.thermalResultLayer = L.layerGroup().addTo(state.map);

        // NDVI layer (placeholder — will be swapped when GEE tiles arrive)
        state.ndviLayer = L.layerGroup();
        state.vegetationAnomalyLayer = L.layerGroup();
        state.thermalLayer = L.layerGroup();
        state.sarScreeningLayer = L.layerGroup();
        state.pipelineAnomalyLayer = L.layerGroup().addTo(state.map);

        state.overlayLayers = {
            'NDVI': state.ndviLayer,
            'Vegetation anomaly': state.vegetationAnomalyLayer,
            'Landsat surface temperature': state.thermalLayer,
            'SAR spill screening': state.sarScreeningLayer,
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
            const scale = Math.max(0.78, Math.min(1.55, 0.78 + ((zoom - 5) * 0.11)));
            const container = document.getElementById('mapContainer');
            container?.style.setProperty('--map-marker-scale', scale.toFixed(2));
            container?.classList.toggle('oil-labels-compact', zoom < 7);
            container?.classList.toggle('show-fire-annotations', zoom >= 8);
        };
        state.map.on('zoom zoomend', updateMapSymbolScale);
        state.map.on('zoom zoomend moveend', updateMapZoomReadout);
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

        // Handle resize
        window.addEventListener('resize', () => state.map.invalidateSize());
    }

    // ─── GEE Tile Loading ───────────────────────────────────
    async function loadGEETiles() {
        try {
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
            // Authentication is proven by the server response. Optional layer
            // rendering below must never downgrade this to "setup required".
            updateImageryStatus(data);
            updateGeeChip(true, data.metadata?.newest_scene_date);

            // Add GEE Sentinel-2 Live as a base layer
            const geeTileLayer = L.tileLayer(data.satellite_url, {
                attribution: '&copy; <a href="https://earthengine.google.com">Google Earth Engine</a> — Sentinel-2',
                maxZoom: 18,
                crossOrigin: true,
            });

            const previousGeeLayer = state.baseLayers['Best clear Sentinel-2'];
            const previousWasActive = previousGeeLayer && state.map.hasLayer(previousGeeLayer);
            if (previousWasActive) state.map.removeLayer(previousGeeLayer);
            state.baseLayers['Best clear Sentinel-2'] = geeTileLayer;

            // Update layer control
            if (state.layerControl) {
                state.layerControl.remove();
            }
            state.layerControl = L.control.layers(state.baseLayers, state.overlayLayers, {
                position: 'topright',
                collapsed: true,
            }).addTo(state.map);

            // Register imagery without stacking it under the selected basemap.
            // If the user explicitly selected Sentinel-2 while it was loading, honour that choice.
            if (previousWasActive || document.getElementById('basemapSelect')?.value === 'recent') activateBaseLayer(geeTileLayer);

            // Add NDVI overlay
            if (data.ndvi_url) {
                const ndviTileLayer = L.tileLayer(data.ndvi_url, {
                    attribution: `Google Earth Engine · Sentinel-2 monthly NDVI · ${data.vegetation_timestamp || 'latest'}`,
                    maxZoom: 18,
                    opacity: 0.72,
                    crossOrigin: true,
                });
                // Replace the placeholder NDVI group
                state.ndviLayer.clearLayers();
                state.ndviLayer.addLayer(ndviTileLayer);
            }

            if (data.vegetation_anomaly_url) {
                const anomalyTileLayer = L.tileLayer(data.vegetation_anomaly_url, {
                    attribution: `Google Earth Engine · 3-year vegetation anomaly · ${data.vegetation_timestamp || 'latest'}`,
                    maxZoom:18,
                    opacity:.78,
                    crossOrigin:true,
                });
                state.vegetationAnomalyLayer.clearLayers();
                state.vegetationAnomalyLayer.addLayer(anomalyTileLayer);
            }

            if (data.thermal_url) {
                const thermalTileLayer = L.tileLayer(data.thermal_url, {
                    attribution: 'Landsat 8/9 Collection 2 Level 2 surface temperature',
                    maxZoom: 16,
                    opacity: 0.72,
                    crossOrigin:true,
                });
                state.thermalLayer.clearLayers();
                state.thermalLayer.addLayer(thermalTileLayer);
            }

            if (data.sar_screening_url) {
                const sarTileLayer = L.tileLayer(data.sar_screening_url, {
                    attribution: 'Google Earth Engine · Sentinel-1 VV dark-return screening · candidates only',
                    maxZoom: 18,
                    opacity: 0.78,
                    crossOrigin:true,
                });
                state.sarScreeningLayer.clearLayers();
                state.sarScreeningLayer.addLayer(sarTileLayer);
                updateSarStatus(true, `${data.metadata?.sar_recent_scene_count ?? '—'} recent Sentinel-1 scenes · candidate screening only`);
            } else {
                updateSarStatus(false, 'No usable Sentinel-1 screening layer returned.');
            }

            console.log('✓ GEE tile layers loaded successfully');

        } catch (e) {
            console.error('GEE layer refresh failed:', e);
            await reconcileGeeStatus(e.message);
            scheduleGeeRetry();
        }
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
                    ? '<strong>Earth Engine:</strong> credentials found · connection is starting and will retry automatically'
                    : '<strong>Earth Engine:</strong> credentials are not configured · open the setup guide';
            el.classList.toggle('imagery-status--warning', !connected);
        }
        updateSarStatus(false, connected ? 'Layer refresh pending.' : 'Earth Engine connection pending.');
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
        const label = document.getElementById('amfatAvailability');
        try {
            const response = await fetch(CONFIG.amfatStatusEndpoint);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            state.amfatStatus = await response.json();
            if (label) {
                label.textContent = state.amfatStatus.available
                    ? `Ready · ${state.amfatStatus.model} · 10 m → 2.5 m display spacing`
                    : `Not configured · ${state.amfatStatus.missing.join(', ')}`;
            }
        } catch (error) {
            state.amfatStatus = { available: false, warning: error.message, missing: ['status service'] };
            if (label) label.textContent = `Unavailable · ${error.message}`;
        }
    }

    function toggleAmfatComparison() {
        const panel = document.getElementById('amfatCompare');
        if (!state.amfatStatus?.available) {
            if (panel) panel.hidden = false;
            const el = document.getElementById('imageryStatus');
            if (el) {
                const missing = state.amfatStatus?.missing?.join(', ') || 'model configuration';
                el.innerHTML = `<strong>AI enhancement:</strong> waiting for ${missing}.`;
                el.classList.add('imagery-status--warning');
            }
            return;
        }
        if (state.amfatActive) {
            disableAmfatComparison();
            return;
        }
        const original = state.baseLayers['Best clear Sentinel-2'];
        if (!original) {
            const el = document.getElementById('imageryStatus');
            if (el) el.innerHTML = '<strong>AI enhancement:</strong> best-clear Sentinel-2 must be available before enhancement can run.';
            return;
        }
        activateBaseLayer(original);
        if (state.map.getZoom() !== 16) state.map.setZoom(16);
        if (!state.amfatLayer) {
            const pane = state.map.getPane('amfatPane') || state.map.createPane('amfatPane');
            pane.style.zIndex = '250';
            pane.style.pointerEvents = 'none';
            state.amfatLayer = L.tileLayer(state.amfatStatus.tile_url, {
                attribution: 'AI reconstruction: SEN2SRLite RGBN ×4 · display only · source Sentinel-2 10 m',
                pane: 'amfatPane',
                maxNativeZoom: 16,
                maxZoom: 20,
                minZoom: 16,
                opacity: 1,
                crossOrigin: true,
                errorTileUrl: '',
            });
            state.amfatLayer.on('loading', () => {
                const label = document.getElementById('amfatAvailability');
                if (label) label.textContent = 'Generating enhanced tiles… keep the map still';
            });
            state.amfatLayer.on('load', () => {
                const label = document.getElementById('amfatAvailability');
                if (label) label.textContent = 'Enhanced tiles ready · drag the divider';
            });
            state.amfatLayer.on('tileerror', () => {
                const label = document.getElementById('amfatAvailability');
                if (label) label.textContent = 'A tile failed; move slightly or retry AI Compare';
            });
        }
        state.amfatLayer.addTo(state.map);
        state.amfatLayer.setZIndex?.(50);
        state.amfatActive = true;
        updateMapZoomReadout();
        document.getElementById('btnAmfatCompare')?.classList.add('map-mode-btn--active', 'workbench-menu--active');
        if (panel) panel.hidden = false;
        updateAmfatBlend();
        const el = document.getElementById('imageryStatus');
        if (el) {
            el.innerHTML = '<strong>AI-enhanced comparison:</strong> SEN2SRLite RGBN ×4 over original Sentinel-2 10 m · visualization only · analysis remains source-resolution.';
            el.classList.add('imagery-status--warning');
        }
    }

    function updateAmfatBlend() {
        const slider = document.getElementById('amfatBlend');
        const position = Number(slider?.value || 50);
        const pane = state.map?.getPane('amfatPane');
        if (pane) pane.style.clipPath = `inset(0 ${100 - position}% 0 0)`;
        const line = document.getElementById('amfatSwipeLine');
        if (line) {
            line.hidden = !state.amfatActive;
            line.style.left = `${position}%`;
        }
        const output = document.getElementById('amfatBlendValue');
        if (output) output.textContent = `Swipe divider · ${Math.round(position)}%`;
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
            : credentialsPresent ? 'GEE connecting…' : 'GEE setup required';
    }

    function updateMapZoomReadout() {
        const readout = document.getElementById('mapZoomReadout');
        if (!readout || !state.map) return;
        const zoom = state.map.getZoom();
        const latitude = state.map.getCenter().lat;
        const metresPerPixel = 156543.03392 * Math.cos(latitude * Math.PI / 180) / (2 ** zoom);
        const imagery = state.amfatActive
            ? (zoom === 16 ? 'AI grid ≈2.5 m · source 10 m' : zoom > 16 ? `AI overzoom ×${2 ** (zoom - 16)} · source 10 m` : 'AI hidden below zoom 16')
            : 'Sentinel-2 source 10 m';
        readout.textContent = `Zoom ${zoom} · map ${metresPerPixel.toFixed(metresPerPixel < 10 ? 1 : 0)} m/px · ${imagery}`;
        readout.classList.toggle('map-zoom-readout--warning', state.amfatActive && zoom > 16);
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
        el.innerHTML = `<strong>Best-clear mosaic:</strong> newest catalog scene ${m.newest_scene_date || m.date_end} · pixels selected across ${m.mosaic_window_days || 90} days · ${m.scene_count} Sentinel-2 scenes · Cloud Score+ ≥ ${m.clear_threshold} · masked gaps median-filled · 10 m native`;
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

            L.geoJSON(geojson, {
                style: (feature) => {
                    const pType = feature.properties.type || 'crude_oil';
                    const style = PIPELINE_STYLES[pType] || PIPELINE_STYLES.crude_oil;
                    return {
                        color: style.color,
                        weight: style.weight,
                        dashArray: style.dashArray,
                        opacity: style.opacity,
                        lineCap: 'round',
                        lineJoin: 'round',
                        className: 'pipeline-flow',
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
                                ${p.status ? `<strong>Status:</strong> ${p.status}<br>` : ''}
                                ${p.capacity_bpd ? `<strong>Capacity:</strong> ${p.capacity_bpd.toLocaleString()} bpd<br>` : ''}
                                <strong>Confidence:</strong> ${p.confidence_score ? `${Math.round(p.confidence_score * 100)}%` : (p.accuracy_tier || 'unclassified')}<br>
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
                            weight: style.weight,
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

        // A compact triangle is the standard site/rig glyph.
        if (fireCount === 0 && (status === 'normal' || status === 'insufficient_data')) {
            const fill = STATUS_COLORS[status]?.fill || STATUS_COLORS.normal.fill;
            return L.divIcon({
                className: 'asset-triangle-icon',
                html: `<i data-lucide="triangle" style="color:${fill}"></i>`,
                iconSize: [16, 16],
                iconAnchor: [8, 8],
                popupAnchor: [0, -10],
            });
        }

        // No fires but warning/critical — emphasized triangle.
        if (fireCount === 0) {
            const fill = STATUS_COLORS[status]?.fill || STATUS_COLORS.warning.fill;
            return L.divIcon({
                className: 'asset-triangle-icon asset-triangle-icon--alert',
                html: `<i data-lucide="triangle-alert" style="color:${fill}"></i>`,
                iconSize: [18, 18],
                iconAnchor: [9, 9],
                popupAnchor: [0, -10],
            });
        }

        // Has fires — animated fire marker
        const baseSize = 28;
        const sizeBoost = Math.min(fireCount * 3, 20);
        const fireSize = baseSize + sizeBoost;

        const statusClass = status === 'critical' ? 'fire-marker--critical'
                          : status === 'warning'  ? 'fire-marker--warning'
                          : '';

        const html = `
            <div class="fire-marker ${statusClass}" style="--fire-size: ${fireSize}px;">
                <div class="fire-marker__glow"></div>
                <div class="fire-marker__flame flame-1"></div>
                <div class="fire-marker__flame flame-2"></div>
                <div class="fire-marker__flame flame-3"></div>
                <div class="fire-marker__base"></div>
                <span class="fire-marker__label">${fireCount}</span>
            </div>
        `;

        return L.divIcon({
            className: 'leaflet-div-icon',
            html: html,
            iconSize: [fireSize, fireSize],
            iconAnchor: [fireSize / 2, fireSize / 2],
            popupAnchor: [0, -fireSize / 2],
        });
    }

    function addMarkers(sites) {
        // Clear existing markers from fire layer
        state.fireLayer.clearLayers();
        state.markers = [];

        sites.forEach((site, index) => {
            const icon = createFireMarkerIcon(site);

            const marker = L.marker([site.lat, site.lon], {
                icon: icon,
                zIndexOffset: site.status === 'critical' ? 1000 : site.status === 'warning' ? 500 : 0,
            }).addTo(state.fireLayer);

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
        const fireIcon = site.fires > 0 ? '🔥' : '—';

        let alertsHTML = '';
        if (site.alerts.length > 0) {
            alertsHTML = `
                <div style="margin-top:10px; padding-top:8px; border-top:1px solid rgba(148,163,184,0.1);">
                    <div style="font-size:0.65rem; color:var(--text-muted); text-transform:uppercase; letter-spacing:0.06em; margin-bottom:4px;">Active Alerts</div>
                    ${site.alerts.map(a => `<div style="font-size:0.7rem; color:${site.status === 'critical' ? 'var(--accent-red)' : 'var(--accent-amber)'}; padding:2px 0;">⚠ ${a}</div>`).join('')}
                </div>`;
        }

        return `
            <div class="popup-content">
                <h3>${site.name}</h3>
                <span class="popup-status ${statusClass}">${statusLabel}</span>
                <div class="popup-stats">
                    <div class="popup-stat">
                        <div class="popup-stat__label">Avg Temp</div>
                        <div class="popup-stat__value">${site.temp != null && Number.isFinite(Number(site.temp)) ? `${Number(site.temp).toFixed(1)}°C` : 'No valid observation'}</div>
                    </div>
                    <div class="popup-stat">
                        <div class="popup-stat__label">Max Temp</div>
                        <div class="popup-stat__value">${site.maxTemp != null && Number.isFinite(Number(site.maxTemp)) ? `${Number(site.maxTemp).toFixed(1)}°C` : 'No valid observation'}</div>
                    </div>
                    <div class="popup-stat">
                        <div class="popup-stat__label">Fires</div>
                        <div class="popup-stat__value">${fireIcon} ${site.fires}</div>
                    </div>
                    <div class="popup-stat">
                        <div class="popup-stat__label">Coords</div>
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
            if (response.ok) {
                const raw = await response.json();
                if (raw && raw.sites) {
                    const data = normalizeApiData(raw);
                    state.data = data;
                    data.sites.forEach(site => {
                        SITE_TIME_SERIES[site.name] = generateTimeSeries(site);
                    });
                }
            }
        } catch (e) {
            console.log('Using embedded mock data:', e.message);
            state.data = MOCK_DATA;
        }

        renderDashboard(state.data);
    }

    function renderDashboard(data) {
        updateSummaryCards(data.summary || computeSummary(data.sites));
        addMarkers(data.sites);
        renderSiteList(data.sites);
        renderAlertsFeed();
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
            loadData();
            loadLiveViirsFires();
        }, CONFIG.refreshInterval);

        // GEE/SAR tile URL refresh and health check every five minutes.
        setInterval(() => {
            loadGEETiles();
        }, CONFIG.tileRefreshInterval);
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
        if (!el || !ts) return;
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
        el.title = `Last satellite pull: ${date.toISOString()}`;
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

            item.innerHTML = `
                <span class="site-item__dot site-item__dot--${site.status}"></span>
                <div class="site-item__info">
                    <div class="site-item__name">${site.name}</div>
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
    // ALERTS FEED
    // ═════════════════════════════════════════════════════════
    function renderAlertsFeed() {
        const container = document.getElementById('alertsFeed');
        if (!container) return;

        container.innerHTML = '';

        const liveAlerts = (state.pipelineScanQueue || []).map(row => ({ ...row, time:new Date(row.time) }));
        (state.data.sites || []).forEach(site => {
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

        const alertCountBadge = document.getElementById('alertCount');
        const totalAlerts = liveAlerts.filter(a => a.severity !== 'info').length;
        if (alertCountBadge) alertCountBadge.textContent = `${state.pipelineScanQueue.length} scans · ${totalAlerts} alerts`;

        if (!liveAlerts.length) {
            container.innerHTML = '<div class="site-item__detail" style="padding:16px">No report-backed alerts in the latest acquisition.</div>';
            return;
        }

        liveAlerts.sort((a, b) => b.time - a.time).slice(0, 200).forEach((alert, i) => {
            const item = document.createElement('div');
            item.className = `alert-item alert-item--${alert.severity}`;
            item.style.animationDelay = `${i * 50}ms`;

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

})();
