/* OilWatch Nigeria — Cyberpunk Orbital Intelligence Globe Intro */
window.OilWatchGlobeIntro = function (map) {
    const host = map.getContainer();
    host.style.background = '#010807';

    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2';
    canvas.setAttribute('aria-hidden', 'true');
    host.append(canvas);
    const context = canvas.getContext('2d');

    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    let paused = reduced.matches;
    let visible = true;
    let frame = 0;
    let previous = 0;
    let phase = 0;

    // Rich star field with emerald, cyan, and gold stars
    const stars = Array.from({ length: 320 }, (_, i) => ({
        x: ((i * 137.508) % 360) / 360,
        y: ((i * 79.13) % 100) / 100,
        size: 0.8 + ((i % 5) * 0.35),
        color: ['#34d399', '#22d3ee', '#8debd2', '#6ee7b7', '#fde047'][i % 5],
        a: (i * 0.62) % (Math.PI * 2)
    }));

    // Nigerian energy infrastructure & monitoring coordinates to illuminate
    const nigerianSites = [
        { lat: 4.43, lon: 7.15 },
        { lat: 5.35, lon: 5.35 },
        { lat: 5.55, lon: 5.15 },
        { lat: 4.35, lon: 6.25 },
        { lat: 4.55, lon: 7.95 },
        { lat: 4.547, lon: 7.046 },
        { lat: 4.675, lon: 7.060 },
        { lat: 4.75, lon: 7.00 },
        { lat: 5.52, lon: 5.75 },
        { lat: 6.45, lon: 3.40 },
        { lat: 4.55, lon: 4.45 },
        { lat: 3.90, lon: 5.35 },
        { lat: 4.80, lon: 6.90 },
        { lat: 5.10, lon: 6.40 },
        { lat: 4.95, lon: 6.70 }
    ];

    let liveFires = [];

    const stopOnInput = (e) => {
        if (!paused) {
            paused = true;
            setTimeout(() => { if (!reduced.matches) paused = false; }, 8000);
        }
    };
    host.addEventListener('pointerdown', stopOnInput, { passive: true });
    host.addEventListener('wheel', stopOnInput, { passive: true });

    function draw(now) {
        frame = 0;
        if (!visible || document.hidden) return;
        const dt = previous ? Math.min((now - previous) / 1000, 0.1) : 0;
        previous = now;

        const world = map.getZoom() < 3.2;
        canvas.hidden = !world;

        if (world && !paused && !map.isMoving()) {
            phase += dt * 0.95;
            const center = map.getCenter();
            map.jumpTo({ center: [center.lng + dt * 4.5, center.lat] });
        }

        if (world && context) {
            const w = host.clientWidth;
            const h = host.clientHeight;
            const ratio = Math.min(devicePixelRatio || 1, 2);
            if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
                canvas.width = Math.round(w * ratio);
                canvas.height = Math.round(h * ratio);
            }
            context.setTransform(ratio, 0, 0, ratio, 0, 0);
            context.clearRect(0, 0, w, h);

            const center = map.getCenter();
            const pCenter = map.project(center);
            const cx = pCenter.x;
            const cy = pCenter.y;

            // Measure exact visual radius of the MapLibre 3D globe on screen
            const pEdge = map.project([center.lng + 90, center.lat]);
            const measuredR = Math.hypot(pEdge.x - pCenter.x, pEdge.y - pCenter.y);
            const fallbackR = (512 * Math.pow(2, map.getZoom())) / (2 * Math.PI);
            const globeRadius = Math.round(Number.isFinite(measuredR) && measuredR > 40 ? measuredR : fallbackR);

            // Coordinated celestial movement linked directly to the globe's rotation & user drag
            const lngRad = (center.lng * Math.PI) / 180;
            const latRad = (center.lat * Math.PI) / 180;
            const celestialAngle = lngRad * 0.35 + (phase * 0.015);
            const celestialShiftX = Math.sin(lngRad) * globeRadius * 0.18;
            const celestialShiftY = -Math.sin(latRad) * globeRadius * 0.18;

            // ── 1. Cosmic Emerald Nebula Background (starts right at globe perimeter) ──
            context.save();
            context.beginPath();
            context.rect(0, 0, w, h);
            context.arc(cx, cy, Math.max(10, globeRadius - 1), 0, Math.PI * 2, true);
            context.clip('evenodd');

            // Rich ambient emerald radial glow that shifts with globe position
            const nebulaCenterX = cx + celestialShiftX;
            const nebulaCenterY = cy + celestialShiftY;
            const nebulaGrad = context.createRadialGradient(
                nebulaCenterX, nebulaCenterY, globeRadius * 0.75,
                nebulaCenterX, nebulaCenterY, globeRadius * 2.3
            );
            nebulaGrad.addColorStop(0, 'rgba(0, 229, 163, 0.32)');
            nebulaGrad.addColorStop(0.22, 'rgba(16, 185, 129, 0.20)');
            nebulaGrad.addColorStop(0.5, 'rgba(5, 150, 105, 0.10)');
            nebulaGrad.addColorStop(0.78, 'rgba(4, 120, 87, 0.04)');
            nebulaGrad.addColorStop(1, 'rgba(1, 8, 7, 0)');
            context.fillStyle = nebulaGrad;
            context.fillRect(0, 0, w, h);

            // Stardust cloud blooms orbiting with globe rotation
            for (let c = 0; c < 10; c++) {
                const angle = (c * 0.63) + celestialAngle;
                const dist = globeRadius * (1.15 + ((c % 4) * 0.22));
                const nx = cx + Math.cos(angle) * dist * 1.1 + celestialShiftX * 0.5;
                const ny = cy + Math.sin(angle) * dist * 0.85 + celestialShiftY * 0.5;
                const cloudGrad = context.createRadialGradient(nx, ny, 0, nx, ny, globeRadius * 0.55);
                cloudGrad.addColorStop(0, 'rgba(16, 185, 129, 0.15)');
                cloudGrad.addColorStop(0.45, 'rgba(4, 120, 87, 0.06)');
                cloudGrad.addColorStop(1, 'transparent');
                context.fillStyle = cloudGrad;
                context.fillRect(0, 0, w, h);
            }

            // Twinkling stars in the cosmic void shifting with globe motion
            for (const star of stars) {
                const theta = celestialAngle + star.a;
                const sx = (star.x - 0.5) * w * 1.5;
                const sy = (star.y - 0.5) * h * 1.5;
                const px = cx + sx * Math.cos(theta) - sy * Math.sin(theta) + celestialShiftX;
                const py = cy + sx * Math.sin(theta) + sy * Math.cos(theta) + celestialShiftY;
                if (Math.hypot(px - cx, py - cy) > globeRadius + 3) {
                    context.save();
                    context.fillStyle = star.color;
                    context.shadowColor = star.color;
                    context.shadowBlur = 4;
                    context.beginPath();
                    context.arc(px, py, star.size, 0, Math.PI * 2);
                    context.fill();
                    context.restore();
                }
            }
            context.restore();

            // ── 2. Golden Yellow Cluster Over Nigeria ──
            context.save();
            for (let i = 0; i < nigerianSites.length; i++) {
                const site = nigerianSites[i];
                const pt = map.project([site.lon, site.lat]);
                const dist = Math.hypot(pt.x - cx, pt.y - cy);
                // Check if site coordinate is facing front and within the globe circle
                if (dist < globeRadius * 0.96 && Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
                    const pulse = 0.85 + Math.sin(phase * 3.5 + i * 0.7) * 0.25;
                    context.save();
                    context.fillStyle = '#ffbe2e';
                    context.shadowColor = '#fbbf24';
                    context.shadowBlur = 16 * pulse;
                    context.beginPath();
                    context.arc(pt.x, pt.y, 3.2 * pulse, 0, Math.PI * 2);
                    context.fill();

                    // Hot white-gold center
                    context.fillStyle = '#fffdf2';
                    context.beginPath();
                    context.arc(pt.x, pt.y, 1.4, 0, Math.PI * 2);
                    context.fill();
                    context.restore();
                }
            }

            // Also render live VIIRS fire observations in gold/orange when visible
            for (let index = 0; index < Math.min(liveFires.length, 120); index++) {
                const fire = liveFires[index];
                const point = map.project([fire.lon, fire.lat]);
                const distance = Math.hypot(point.x - cx, point.y - cy);
                if (distance < globeRadius * 0.96 && Number.isFinite(point.x) && Number.isFinite(point.y)) {
                    const strength = Math.max(0.4, Math.min(1, Math.log10(Math.max(1, fire.frp) + 1) / 3));
                    const pulse = 0.75 + Math.sin(phase * 4 + index * 0.6) * 0.25;
                    context.save();
                    context.fillStyle = fire.frp >= 100 ? '#ff4d6d' : '#f59e0b';
                    context.shadowColor = context.fillStyle;
                    context.shadowBlur = 14 * strength;
                    context.beginPath();
                    context.arc(point.x, point.y, 2.5 * pulse, 0, Math.PI * 2);
                    context.fill();
                    context.restore();
                }
            }
            context.restore();
        }

        frame = requestAnimationFrame(draw);
    }

    function schedule() {
        previous = 0;
        if (!frame && visible && !document.hidden) frame = requestAnimationFrame(draw);
    }

    document.addEventListener('visibilitychange', schedule);
    schedule();

    map.on('remove', () => {
        cancelAnimationFrame(frame);
        document.removeEventListener('visibilitychange', schedule);
        host.removeEventListener('pointerdown', stopOnInput);
        host.removeEventListener('wheel', stopOnInput);
        canvas.remove();
    });

    return {
        setVisible(value) {
            visible = value;
            canvas.hidden = !value;
            cancelAnimationFrame(frame);
            frame = 0;
            schedule();
        },
        setFireData(features) {
            liveFires = (features || []).map(feature => {
                const coordinates = feature.geometry?.coordinates || [];
                return {
                    lon: Number(coordinates[0]),
                    lat: Number(coordinates[1]),
                    frp: Number(feature.properties?.frp || 0)
                };
            }).filter(fire => Number.isFinite(fire.lon) && Number.isFinite(fire.lat));
        },
    };
};
