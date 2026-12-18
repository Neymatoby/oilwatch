/**
 * OilWatch Nigeria — Dynamic Wind Streamline Particle Animation
 * Inspired by atmospheric flow dynamics (Windy / Earth Nullschool)
 * Renders glowing wind streamline particles and plume dispersal vectors.
 */

(function (window) {
    'use strict';

    let mapInstance = null;
    let canvas = null;
    let ctx = null;
    let animFrameId = null;
    let isRunning = false;
    let particles = [];
    const NUM_PARTICLES = 1200;
    
    // Default regional wind telemetry (Gulf of Guinea / Niger Delta Monsoon)
    let currentWind = {
        speedMps: 7.2,
        directionDeg: 220, // Wind blowing FROM 220° (South-West) TO 40° (North-East)
        gustMps: 10.5,
        source: 'Regional Monsoon Vector'
    };

    // Calculate velocity vector (vx, vy in screen pixels per frame)
    function getWindVector() {
        // In meteorology, direction is where wind comes FROM.
        // Plume/flow moves TOWARDS (direction + 180) mod 360.
        const flowAngleRad = ((currentWind.directionDeg + 180) % 360) * (Math.PI / 180);
        const speedScale = Math.max(1.2, currentWind.speedMps * 0.4);
        return {
            vx: Math.sin(flowAngleRad) * speedScale,
            vy: -Math.cos(flowAngleRad) * speedScale
        };
    }

    class Particle {
        constructor(width, height) {
            this.reset(width, height, true);
        }

        reset(width, height, randomAge = false) {
            this.x = Math.random() * width;
            this.y = Math.random() * height;
            this.maxAge = 60 + Math.random() * 80;
            this.age = randomAge ? Math.floor(Math.random() * this.maxAge) : 0;
            this.speedFactor = 0.7 + Math.random() * 0.6;
            this.length = 12 + Math.random() * 20;
            // Slight turbulence variance per particle
            this.turbAngle = (Math.random() - 0.5) * 0.35;
        }

        step(width, height, baseVx, baseVy) {
            this.age++;
            if (this.age >= this.maxAge) {
                this.reset(width, height);
                return;
            }

            // Apply slight turbulence curvature
            const cosT = Math.cos(this.turbAngle);
            const sinT = Math.sin(this.turbAngle);
            const pVx = (baseVx * cosT - baseVy * sinT) * this.speedFactor;
            const pVy = (baseVx * sinT + baseVy * cosT) * this.speedFactor;

            this.prevX = this.x;
            this.prevY = this.y;
            this.x += pVx;
            this.y += pVy;

            // Wrap around canvas edges
            if (this.x < -40) this.x = width + 40;
            if (this.x > width + 40) this.x = -40;
            if (this.y < -40) this.y = height + 40;
            if (this.y > height + 40) this.y = -40;
        }

        draw(ctx) {
            if (!this.prevX) return;
            const lifeRatio = this.age / this.maxAge;
            const alpha = lifeRatio < 0.2 
                ? (lifeRatio / 0.2) * 0.75 
                : (1 - (lifeRatio - 0.2) / 0.8) * 0.75;

            ctx.beginPath();
            ctx.moveTo(this.prevX, this.prevY);
            ctx.lineTo(this.x, this.y);
            
            // Color gradient matching Teal/Cyan/Emerald streamlines
            ctx.strokeStyle = `rgba(56, 189, 248, ${alpha.toFixed(3)})`;
            ctx.lineWidth = 1.6;
            ctx.lineCap = 'round';
            ctx.stroke();

            // Head bright dot
            if (this.age % 4 === 0) {
                ctx.fillStyle = `rgba(103, 232, 249, ${(alpha * 1.2).toFixed(3)})`;
                ctx.beginPath();
                ctx.arc(this.x, this.y, 1.2, 0, Math.PI * 2);
                ctx.fill();
            }
        }
    }

    function initCanvas() {
        if (!mapInstance) return;
        const pane = mapInstance.getPanes().overlayPane;
        if (!canvas) {
            canvas = document.createElement('canvas');
            canvas.id = 'oilwatchWindCanvas';
            canvas.style.position = 'absolute';
            canvas.style.pointerEvents = 'none';
            canvas.style.zIndex = '500';
            canvas.style.opacity = '0.9';
            pane.appendChild(canvas);
            ctx = canvas.getContext('2d');
        }
        resizeCanvas();
    }

    function resizeCanvas() {
        if (!canvas || !mapInstance) return;
        const size = mapInstance.getSize();
        const topLeft = mapInstance.containerPointToLayerPoint([0, 0]);
        L.DomUtil.setPosition(canvas, topLeft);
        
        canvas.width = size.x;
        canvas.height = size.y;
        
        // Re-initialize particles to fill viewport
        particles = [];
        for (let i = 0; i < NUM_PARTICLES; i++) {
            particles.push(new Particle(canvas.width, canvas.height));
        }
    }

    function renderLoop() {
        if (!isRunning || !ctx || !canvas) return;

        // Trail fade effect (soft dark overlay decay)
        ctx.save();
        ctx.globalCompositeOperation = 'destination-out';
        ctx.fillStyle = 'rgba(0, 0, 0, 0.085)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.restore();

        const { vx, vy } = getWindVector();

        for (let i = 0; i < particles.length; i++) {
            const p = particles[i];
            p.step(canvas.width, canvas.height, vx, vy);
            p.draw(ctx);
        }

        animFrameId = requestAnimationFrame(renderLoop);
    }

    async function fetchLiveWind() {
        try {
            // Center of Niger Delta energy corridor
            const res = await fetch('https://api.open-meteo.com/v1/forecast?latitude=5.35&longitude=6.55&current=wind_speed_10m,wind_direction_10m,wind_gusts_10m');
            if (res.ok) {
                const data = await res.json();
                if (data.current) {
                    currentWind.speedMps = (data.current.wind_speed_10m / 3.6) || 7.0; // km/h to m/s
                    currentWind.directionDeg = data.current.wind_direction_10m ?? 220;
                    currentWind.gustMps = (data.current.wind_gusts_10m / 3.6) || 10.0;
                    currentWind.source = 'Live Open-Meteo Telemetry';
                    console.log(`💨 OilWatch Wind Telemetry updated: ${currentWind.speedMps.toFixed(1)} m/s from ${currentWind.directionDeg}°`);
                    updateWindBadge();
                }
            }
        } catch (e) {
            console.warn('Using offline regional monsoon wind vectors:', e.message);
        }
    }

    function updateWindBadge() {
        const badge = document.getElementById('windStatusBadge');
        if (badge) {
            badge.innerHTML = `<span style="display:inline-block;transform:rotate(${currentWind.directionDeg}deg);">⬆</span> ${currentWind.speedMps.toFixed(1)} m/s · ${currentWind.directionDeg}°`;
        }
    }

    const WindEngine = {
        init(map) {
            mapInstance = map;
            initCanvas();

            map.on('move', () => {
                if (canvas && mapInstance) {
                    const topLeft = mapInstance.containerPointToLayerPoint([0, 0]);
                    L.DomUtil.setPosition(canvas, topLeft);
                }
            });

            map.on('zoomend resize', () => {
                if (isRunning) resizeCanvas();
            });

            // Fetch live wind data
            fetchLiveWind();
            setInterval(fetchLiveWind, 15 * 60 * 1000); // refresh every 15 min
        },

        start() {
            if (isRunning) return;
            isRunning = true;
            if (!canvas) initCanvas();
            canvas.style.display = 'block';
            resizeCanvas();
            renderLoop();
        },

        stop() {
            isRunning = false;
            if (animFrameId) cancelAnimationFrame(animFrameId);
            if (ctx && canvas) {
                ctx.clearRect(0, 0, canvas.width, canvas.height);
                canvas.style.display = 'none';
            }
        },

        toggle() {
            if (isRunning) {
                this.stop();
                return false;
            } else {
                this.start();
                return true;
            }
        },

        isActive() {
            return isRunning;
        },

        getCurrentWind() {
            return currentWind;
        }
    };

    window.OilWatchWind = WindEngine;

})(window);
