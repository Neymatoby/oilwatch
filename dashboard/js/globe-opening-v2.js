import * as THREE from '../vendor/three/three.module.js';
import { OrbitControls } from '../vendor/three/OrbitControls.js';

const stage = document.getElementById('orbitIntro');
const host = document.getElementById('globeV2');
if (!stage || !host) throw new Error('Opening globe host is missing');

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(42, innerWidth / innerHeight, .05, 100);
camera.position.set(0, .15, 4.25);
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.35));
renderer.setSize(innerWidth, innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.domElement.style.touchAction = 'none';
renderer.domElement.style.pointerEvents = 'auto';
host.appendChild(renderer.domElement);
const controls = new OrbitControls(camera, renderer.domElement);
Object.assign(controls, { enableDamping: true, dampingFactor: .05, rotateSpeed: .9, zoomSpeed: .85, enablePan: false, minDistance: 2.3, maxDistance: 7.0, autoRotate: true, autoRotateSpeed: 0.75 });
const world = new THREE.Group(); world.rotation.set(0, Math.PI, -.12); scene.add(world);
const texture = new THREE.TextureLoader().load('assets/earth-surface.jpg'); texture.colorSpace = THREE.SRGBColorSpace;
world.add(new THREE.Mesh(new THREE.SphereGeometry(1, 96, 64), new THREE.MeshPhongMaterial({ map: texture, color: 0x6f8f86, emissive: 0x152522, emissiveIntensity: .72, shininess: 2, specular: 0x173b35 })));
scene.add(new THREE.HemisphereLight(0x9edbdb, 0x020304, 1.7));
const rim = new THREE.DirectionalLight(0x41f4d2, 2.3); rim.position.set(-3, 1, 4); scene.add(rim);
const glow = new THREE.Mesh(new THREE.SphereGeometry(1.035, 48, 32), new THREE.MeshBasicMaterial({ color: 0x18d8b3, transparent: true, opacity: .11, side: THREE.BackSide, blending: THREE.AdditiveBlending })); world.add(glow);
function point(lat, lon, r = 1.01) { const p = (90 - lat) * Math.PI / 180, t = (lon + 180) * Math.PI / 180; return new THREE.Vector3(-r * Math.sin(p) * Math.cos(t), r * Math.cos(p), r * Math.sin(p) * Math.sin(t)); }
const dummy = new THREE.Object3D(), up = new THREE.Vector3(0, 1, 0);
function installTriangles(features) { const valid = features.filter(f => Array.isArray(f.geometry?.coordinates)); const vals = valid.map(f => Math.max(0, Number(f.properties?.flare_volume_2025_million_m3) || 0)); const max = Math.log1p(Math.max(...vals, 1)); const geo = new THREE.ConeGeometry(.008, .032, 3, 1); geo.translate(0, .016, 0); const mesh = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ transparent: true, opacity: .92, depthWrite: false }), valid.length); valid.forEach((f, i) => { const c = f.geometry.coordinates, n = point(c[1], c[0], 1).normalize(); dummy.position.copy(n.clone().multiplyScalar(1.018)); dummy.quaternion.setFromUnitVectors(up, n); dummy.scale.setScalar(.82 + Math.log1p(vals[i]) / max * .36); dummy.updateMatrix(); mesh.setMatrixAt(i, dummy.matrix); mesh.setColorAt(i, new THREE.Color().setHSL(.15 * (1 - Math.log1p(vals[i]) / max), 1, .5)); }); mesh.instanceColor.needsUpdate = true; world.add(mesh); }
const stars = []; for (let i = 0; i < 850; i++) { const p = new THREE.Vector3().randomDirection().multiplyScalar(12 + Math.random() * 18); stars.push(p.x, p.y, p.z); }
const sg = new THREE.BufferGeometry(); sg.setAttribute('position', new THREE.Float32BufferAttribute(stars, 3)); const galaxy = new THREE.Points(sg, new THREE.PointsMaterial({ color: 0xa7ecde, size: .027, transparent: true, opacity: .58, depthWrite: false })); scene.add(galaxy);
const bg = stage.querySelector('.orbit-intro__stars'); let last = performance.now(), elapsed = 0;
let mouseX = 0, mouseY = 0;
window.addEventListener('pointermove', (e) => {
    mouseX = (e.clientX / innerWidth - 0.5) * 2;
    mouseY = (e.clientY / innerHeight - 0.5) * 2;
}, { passive: true });
function render(now) {
    requestAnimationFrame(render);
    const dt = Math.min((now - last) / 1000, .05);
    last = now;
    elapsed += dt;
    controls.update(dt);
    galaxy.rotation.y += dt * .018;
    galaxy.rotation.x = Math.sin(elapsed * .11) * .08;
    if (bg) {
        const px = camera.position.x * 14 + mouseX * 18 + Math.sin(elapsed * .13) * 20;
        const py = -camera.position.y * 11 - mouseY * 14 + Math.cos(elapsed * .1) * 14;
        bg.style.transform = `translate3d(${px}px,${py}px,0) scale(${1.11 + Math.sin(elapsed * .09) * .035})`;
    }
    renderer.render(scene, camera);
}
function resize() { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); }
addEventListener('resize', resize, { passive: true }); requestAnimationFrame(render);
Promise.all([fetch('/data/world_bank_noaa_flares_nigeria_2025.geojson').then(r => r.json()), fetch('/api/latest').then(r => r.json())]).then(([f, l]) => { const a = document.getElementById('orbitAssetCount'), t = document.getElementById('orbitThermalCount'), s = document.getElementById('orbitDataStatus'); if (a) a.textContent = l.summary?.total_sites ?? l.sites?.length ?? '11'; if (t) t.textContent = f.features?.length ?? '476'; if (s) s.textContent = 'LIVE'; installTriangles(f.features || []); }).catch(console.warn);
