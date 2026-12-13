// Фон дашборда: медленно плавающие стеклянные 3D-объекты в стиле креативов VidaCode
// (капли, капсула, лента, пузырьки — бирюза → зелёный → лаванда, перламутр).
// Лёгкий режим: 30 кадров/с, пауза во вкладке в фоне, меньше объектов на телефоне,
// при «уменьшить движение» — один статичный кадр. Выключается кнопкой в шапке.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const OFF_KEY = 'bg3d_off';
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const mobile = matchMedia('(max-width: 860px)').matches;
let off = false; try { off = localStorage.getItem(OFF_KEY) === '1'; } catch { /* приватный режим */ }

const canvas = document.createElement('canvas');
canvas.id = 'bg3d';
canvas.setAttribute('aria-hidden', 'true');
document.body.prepend(canvas);

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: !mobile, alpha: true, powerPreference: 'low-power' });
} catch { canvas.remove(); throw new Error('WebGL недоступен — фон без 3D'); }
renderer.setPixelRatio(Math.min(devicePixelRatio, mobile ? 1.25 : 1.5));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;

const scene = new THREE.Scene();
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
camera.position.set(0, 0, 14);

// цветные блики, как на креативах
const l1 = new THREE.PointLight(0x2fd3a0, 40, 30); l1.position.set(-6, 4, 6); scene.add(l1);
const l2 = new THREE.PointLight(0xa07cff, 70, 30); l2.position.set(6, -3, 5); scene.add(l2);
scene.add(new THREE.AmbientLight(0xffffff, 0.4));

// градиент по высоте объекта: бирюза → зелёный → лаванда
const C = [new THREE.Color('#0f8f9a'), new THREE.Color('#4cd39a'), new THREE.Color('#b08cff')];
function paint(geo) {
  geo.computeBoundingBox();
  const { min, max } = geo.boundingBox, pos = geo.attributes.position, col = [];
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const t = (pos.getY(i) - min.y) / (max.y - min.y || 1) * 0.75 + (pos.getX(i) - min.x) / (max.x - min.x || 1) * 0.25;
    if (t < 0.5) c.copy(C[0]).lerp(C[1], t * 2); else c.copy(C[1]).lerp(C[2], (t - 0.5) * 2);
    col.push(c.r, c.g, c.b);
  }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return geo;
}
const glass = (opacity = 0.85) => new THREE.MeshPhysicalMaterial({
  vertexColors: true, roughness: 0.06, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.05,
  iridescence: 1, iridescenceIOR: 1.35, iridescenceThicknessRange: [200, 600],
  transmission: mobile ? 0 : 0.55, thickness: 1.2, ior: 1.38, transparent: true, opacity, envMapIntensity: 1.3,
});

// формы
function dropGeo() {
  const pts = [];
  for (let i = 0; i <= 40; i++) {
    const t = i / 40, y = 1.6 - t * 3.0;
    const r = t < 0.35 ? Math.pow(t / 0.35, 1.6) * 0.62 : Math.sqrt(Math.max(0, 1 - Math.pow((t - 0.62) / 0.38, 2))) * 0.95;
    pts.push(new THREE.Vector2(Math.max(r, 0.001), y));
  }
  return paint(new THREE.LatheGeometry(pts, mobile ? 32 : 48));
}
function ribbonGeo() {
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-3, -0.6, 0), new THREE.Vector3(-1.2, 0.5, 0.4), new THREE.Vector3(0.4, -0.4, -0.3),
    new THREE.Vector3(1.8, 0.6, 0.2), new THREE.Vector3(3.2, 0, -0.2),
  ]);
  const g = new THREE.TubeGeometry(curve, mobile ? 80 : 140, 0.22, 12, false);
  g.scale(1, 1, 0.35);
  return paint(g);
}
const objs = [];
function add(geo, pos, scale, spin, opacity, upright = false) {
  const m = new THREE.Mesh(geo, glass(opacity));
  m.position.set(...pos); m.scale.setScalar(scale);
  m.rotation.set(upright ? 0.08 : Math.random() * 0.6, Math.random() * Math.PI, upright ? -0.12 : Math.random() * 0.4);
  m.userData = { base: new THREE.Vector3(...pos), spin, ph: Math.random() * Math.PI * 2, amp: 0.25 + Math.random() * 0.25 };
  scene.add(m); objs.push(m);
}
// размещение по краям — центр остаётся под таблицы
add(dropGeo(), [6.2, 2.2, -1], 1.0, [0, 0.25, 0], 0.85, true);
add(paint(new THREE.CapsuleGeometry(0.42, 2.4, 10, 24)), [-6.4, -2.4, -2], 1.0, [0.1, 0.2, 0.15], 0.85);
add(ribbonGeo(), [4.8, -3.6, -3], 0.9, [0.05, 0.12, 0.02], 0.8);
if (!mobile) {
  add(dropGeo(), [-5.6, 3.4, -4], 0.6, [0, -0.3, 0], 0.8, true);
  add(paint(new THREE.SphereGeometry(0.7, 40, 28)), [-2.8, 4.6, -6], 1.0, [0.1, 0.1, 0], 0.7);
  add(paint(new THREE.TorusGeometry(0.8, 0.18, 20, 64)), [7.6, -0.4, -5], 1.0, [0.2, 0.3, 0.1], 0.75);
}
for (let i = 0; i < (mobile ? 4 : 9); i++) {
  add(paint(new THREE.SphereGeometry(0.16 + Math.random() * 0.18, 20, 14)),
    [(Math.random() - 0.5) * 18, (Math.random() - 0.5) * 10, -2 - Math.random() * 6], 1, [0, 0.2, 0], 0.6);
}

function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  // на узком экране отодвигаем камеру, чтобы объекты остались по краям
  camera.position.z = w < 860 ? 20 : 14;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize); resize();

let px = 0, py = 0;
addEventListener('pointermove', (e) => { px = e.clientX / innerWidth - 0.5; py = e.clientY / innerHeight - 0.5; }, { passive: true });

const clock = new THREE.Clock();
let last = 0, raf = 0;
function frame(now) {
  raf = requestAnimationFrame(frame);
  if (now - last < 33) return; // ~30 кадров/с
  last = now;
  const t = clock.getElapsedTime(), sy = scrollY / Math.max(1, document.body.scrollHeight - innerHeight);
  for (const m of objs) {
    const u = m.userData;
    m.position.y = u.base.y + Math.sin(t * 0.5 + u.ph) * u.amp - sy * 2 * (1 + u.base.z * -0.1);
    m.position.x = u.base.x + Math.cos(t * 0.35 + u.ph) * u.amp * 0.6;
    m.rotation.x += u.spin[0] * 0.01; m.rotation.y += u.spin[1] * 0.01; m.rotation.z += u.spin[2] * 0.01;
  }
  camera.position.x += (px * 1.2 - camera.position.x) * 0.04;
  camera.position.y += (-py * 0.8 - camera.position.y) * 0.04;
  camera.lookAt(0, 0, 0);
  renderer.render(scene, camera);
}
const start = () => { if (!raf && !off) { if (reduce) { renderer.render(scene, camera); } else raf = requestAnimationFrame(frame); } };
const stop = () => { cancelAnimationFrame(raf); raf = 0; };
document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));

// кнопка «3D фон» вкл/выкл
function applyOff() {
  canvas.style.display = off ? 'none' : '';
  document.querySelectorAll('.bg3d-btn').forEach((b) => { b.textContent = off ? '◌ 3D фон' : '◉ 3D фон'; b.title = off ? 'Включить 3D-фон' : 'Выключить 3D-фон'; });
  off ? stop() : start();
}
window.bg3dToggle = () => { off = !off; try { localStorage.setItem(OFF_KEY, off ? '1' : '0'); } catch { /* */ } applyOff(); };
applyOff();
if (reduce && !off) renderer.render(scene, camera);
