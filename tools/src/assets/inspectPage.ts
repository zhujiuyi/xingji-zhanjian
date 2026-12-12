import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import type { AttachPoints, AttachSource, Vec3 } from './modelMath';

/**
 * 素材检查页（《技术方案》3.10）：assets/inspect.html + inspect.json，按清单列出每个模型的预览（three.js）、
 * 坐标轴、尺寸、面数（原始 / 减面后 / 各级低模）和挂点。three.js 及解码器复制到 assets/libs/three/，页面离线可用；
 * 需要经 HTTP 打开（npm run dev 后访问 /assets/inspect.html，或任意静态服务器指向 client/public/）。
 */

export interface InspectModel {
  livery?: import('@xj/shared/assetManifest').Livery;
  name: string;
  dir: string;
  tier: string;
  budget: number;
  targetLength: number | null;
  weaponSlots: number;
  trianglesSource: number;
  trianglesBase: number;
  trianglesLods: number[];
  size: Vec3;
  scale: number;
  textures: number;
  textureFormat: string;
  attachSource: { weapons: AttachSource; engines: AttachSource };
  attach: AttachPoints;
  srcBytes: number;
  outBytes: number;
  lodBytes: number[];
  model: string;
  lods: string[];
}

export interface InspectData {
  generatedAt: string;
  totals: Record<string, unknown>;
  models: InspectModel[];
  missing: string[];
  failures: string[];
}

/** 检查页用到的 three.js 文件（相对 three 包根目录）；其相对 import 会递归一并复制 */
const THREE_ENTRIES = [
  'build/three.module.js',
  'examples/jsm/loaders/GLTFLoader.js',
  'examples/jsm/loaders/KTX2Loader.js',
  'examples/jsm/libs/meshopt_decoder.module.js',
  'examples/jsm/libs/basis/basis_transcoder.js',
  'examples/jsm/libs/basis/basis_transcoder.wasm',
  'examples/jsm/controls/OrbitControls.js',
  'examples/jsm/environments/RoomEnvironment.js',
];

function copyThree(root: string, out: string): void {
  const three = [join(root, 'node_modules/three'), join(root, 'client/node_modules/three')].find((p) => existsSync(join(p, 'package.json')));
  if (!three) throw new Error('找不到 three 包（先在仓库根目录 npm install）');
  const seen = new Set<string>();
  const visit = (rel: string) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const from = join(three, rel);
    const to = join(out, 'libs/three', rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    if (!rel.endsWith('.js')) return;
    const code = readFileSync(from, 'utf8');
    for (const m of code.matchAll(/(?:from|import)\s*['"](\.{1,2}\/[^'"]+)['"]/g)) visit(posix.join(posix.dirname(rel), m[1]));
  };
  for (const e of THREE_ENTRIES) visit(e);
}

export function writeInspectPage(root: string, out: string, data: InspectData): void {
  copyThree(root, out);
  writeFileSync(join(out, 'inspect.json'), JSON.stringify(data));
  writeFileSync(join(out, 'inspect.html'), HTML);
}

const HTML = /* html */ `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>素材检查页</title>
<link rel="icon" href="data:,">
<style>
  :root { color-scheme: dark; --bg:#0d1117; --card:#161b22; --line:#30363d; --fg:#e6edf3; --dim:#8b949e; --acc:#58a6ff; }
  * { box-sizing: border-box; }
  body { margin:0; font:13px/1.5 system-ui, "Microsoft YaHei", sans-serif; background:var(--bg); color:var(--fg); }
  header { position:sticky; top:0; z-index:5; background:#0d1117ee; border-bottom:1px solid var(--line); padding:10px 16px; }
  h1 { font-size:16px; margin:0 0 4px; }
  .totals { color:var(--dim); }
  .totals b { color:var(--fg); font-weight:600; }
  .bar { display:flex; gap:8px; margin-top:8px; flex-wrap:wrap; align-items:center; }
  input, select, button { background:var(--card); color:var(--fg); border:1px solid var(--line); border-radius:6px; padding:4px 8px; font:inherit; }
  button { cursor:pointer; } button.on { border-color:var(--acc); color:var(--acc); }
  details { margin-top:6px; color:var(--dim); } details pre { max-height:200px; overflow:auto; background:var(--card); padding:8px; }
  main { display:grid; grid-template-columns:repeat(auto-fill, minmax(260px, 1fr)); gap:12px; padding:16px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:8px; overflow:hidden; cursor:pointer; }
  .card:hover { border-color:var(--acc); }
  .card canvas { display:block; width:100%; aspect-ratio:4/3; background:#05070a; }
  .info { padding:6px 10px 8px; }
  .name { font-weight:600; font-size:14px; }
  .meta { color:var(--dim); font-size:12px; }
  .warn { color:#f0883e; }
  #viewer { position:fixed; inset:0; z-index:10; background:#000c; display:none; }
  #viewer.open { display:flex; }
  #view3d { flex:1; position:relative; }
  #view3d canvas { width:100%; height:100%; display:block; }
  #side { width:340px; background:var(--card); border-left:1px solid var(--line); padding:14px; overflow:auto; }
  #side table { width:100%; border-collapse:collapse; } #side td { padding:2px 4px; border-bottom:1px solid var(--line); vertical-align:top; }
  #side td:first-child { color:var(--dim); white-space:nowrap; }
  .legend span { display:inline-block; width:10px; height:10px; border-radius:50%; margin:0 4px 0 10px; }
  #hint { position:absolute; left:12px; bottom:10px; color:var(--dim); pointer-events:none; }
</style>
<script type="importmap">
{ "imports": { "three": "./libs/three/build/three.module.js", "three/addons/": "./libs/three/examples/jsm/" } }
</script>
</head>
<body>
<header>
  <h1>素材检查页 <span class="totals" id="generated"></span></h1>
  <div class="totals" id="totals"></div>
  <div class="bar">
    <input id="filter" placeholder="按名称筛选…" size="24">
    <select id="dir"><option value="">全部目录</option><option>舰船</option><option>场景物体</option></select>
    <select id="tier"><option value="">全部档位</option></select>
    <span class="totals" id="count"></span>
    <span class="legend totals">挂点：<span style="background:#ff5050"></span>武器开火点<span style="background:#40d0ff"></span>引擎尾焰点 · 坐标轴：<b style="color:#ff5050">X</b> <b style="color:#40e040">Y 上</b> <b style="color:#5080ff">Z 舰首/正面</b></span>
  </div>
  <details id="missingBox"><summary></summary><pre id="missing"></pre></details>
</header>
<main id="grid"></main>
<div id="viewer">
  <div id="view3d"><div id="hint">左键旋转 · 右键平移 · 滚轮缩放 · Esc 关闭</div></div>
  <div id="side"></div>
</div>
<script type="module">
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const data = await (await fetch('inspect.json')).json();
const $ = (id) => document.getElementById(id);
const fmt = (n) => n.toLocaleString('zh-CN');
const kb = (b) => b >= 1048576 ? (b / 1048576).toFixed(2) + ' MB' : (b / 1024).toFixed(0) + ' KB';
const url = (rel) => rel.split('/').map(encodeURIComponent).join('/');
const t = data.totals;
$('generated').textContent = '生成于 ' + new Date(data.generatedAt).toLocaleString('zh-CN');
$('totals').innerHTML = \`模型 <b>\${t.models}</b> · 三角面 原始 <b>\${fmt(t.trianglesSource)}</b> → 减面后 <b>\${fmt(t.trianglesBase)}</b>（一级低模 \${fmt(t.trianglesLods[0])}，二级低模 \${fmt(t.trianglesLods[1])}）
  · 曲面外观 <b>\${t.procedural}</b> · 独立模型 <b>\${t.uniqueModels}</b> · 重绘图标 <b>\${t.renderedIcons}</b>
  · 去重后主模型 <b>\${kb(t.outBytes)}</b>，低模 \${kb(t.lodBytes[0])} + \${kb(t.lodBytes[1])}
  · 贴图 <b>\${t.ktx2 ? 'KTX2' : t.ktx2Failure ? 'WebP（KTX2 失败）' : '未压缩'}</b> · 几何 <b>\${t.meshopt ? 'Meshopt' : '未压缩'}</b> · 用时 \${t.seconds} s\`;
const missing = [...data.failures.map((f) => '处理失败：' + f), ...data.missing];
$('missingBox').querySelector('summary').textContent = \`缺失清单 \${data.missing.length} 项\${data.failures.length ? '，处理失败 ' + data.failures.length + ' 项' : ''}\`;
$('missing').textContent = missing.join('\\n') || '（无）';
for (const tier of [...new Set(data.models.map((m) => m.tier))]) $('tier').append(new Option(tier, tier));

// —— 渲染公共部分 ——
const thumbRenderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
thumbRenderer.setSize(400, 300, false);
thumbRenderer.toneMapping = THREE.ACESFilmicToneMapping;
const ktx2 = new KTX2Loader().setTranscoderPath('./libs/three/examples/jsm/libs/basis/').detectSupport(thumbRenderer);
const loader = new GLTFLoader().setKTX2Loader(ktx2).setMeshoptDecoder(MeshoptDecoder);
const envFor = (renderer) => new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
const thumbEnv = envFor(thumbRenderer);

function label(text, color, size) {
  const c = document.createElement('canvas'); c.width = 128; c.height = 64;
  const g = c.getContext('2d'); g.font = 'bold 40px sans-serif'; g.fillStyle = color; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, 64, 32);
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false }));
  s.scale.set(size, size / 2, 1); s.renderOrder = 10;
  return s;
}

/** 搭一个检查场景：模型 + 坐标轴（带标签）+ 包围盒 + 挂点 */
function buildScene(gltf, m, env) {
  if (m.livery) gltf.scene.traverse((o) => {
    if (!o.isMesh) return;
    for (const mat of [o.material].flat()) {
      const color = m.livery[mat.name];
      if (color === undefined) continue;
      mat.color.setHex(color);
      if (mat.name === 'flux' || mat.name === 'lamp') mat.emissive.setHex(color);
    }
  });
  const scene = new THREE.Scene();
  scene.environment = env;
  scene.background = new THREE.Color(0x05070a);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x223344, 1.2));
  const sun = new THREE.DirectionalLight(0xffffff, 2); sun.position.set(1, 2, 1.5); scene.add(sun);
  scene.add(gltf.scene);
  const box = new THREE.Box3().setFromObject(gltf.scene);
  const size = box.getSize(new THREE.Vector3());
  const r = Math.max(size.x, size.y, size.z) || 1;
  const clean = new URLSearchParams(location.search).has('clean');
  if (!clean) {
  const axes = new THREE.AxesHelper(r * 0.75); axes.material.depthTest = false; axes.renderOrder = 9; scene.add(axes);
  for (const [txt, col, pos] of [['X', '#ff5050', [1, 0, 0]], ['Y', '#40e040', [0, 1, 0]], ['Z 前', '#5080ff', [0, 0, 1]]]) {
    const s = label(txt, col, r * 0.18); s.position.set(...pos).multiplyScalar(r * 0.82); scene.add(s);
  }
  scene.add(new THREE.Box3Helper(box, 0x3a4450));
  const dot = new THREE.SphereGeometry(r * 0.018, 12, 8);
  const mark = (p, color) => {
    const s = new THREE.Mesh(dot, new THREE.MeshBasicMaterial({ color, depthTest: false })); s.renderOrder = 11; s.position.set(...p); scene.add(s);
  };
  for (const p of m.attach.weapons) mark(p, 0xff5050);
  for (const p of m.attach.engines) mark(p, 0x40d0ff);
  }
  const camera = new THREE.PerspectiveCamera(clean ? 25 : 35, 4 / 3, r * 0.01, r * 50);
  if (clean) camera.position.set(r * 1.57, r * 1.03, r * 1.08);
  else camera.position.set(r * 1.25, r * 0.8, r * 1.55);
  camera.lookAt(0, 0, 0);
  return { scene, camera, r };
}

function disposeScene(scene) {
  scene.traverse((o) => {
    o.geometry?.dispose();
    for (const mat of [o.material].flat().filter(Boolean)) { for (const v of Object.values(mat)) if (v?.isTexture) v.dispose(); mat.dispose(); }
  });
}

// —— 缩略图（共享一个 WebGL 上下文，进入视口才渲染）——
const queue = [];
let busy = false;
async function pump() {
  if (busy) return; busy = true;
  while (queue.length) {
    const { m, canvas } = queue.shift();
    try {
      const gltf = await loader.loadAsync(url(m.model));
      const { scene, camera } = buildScene(gltf, m, thumbEnv);
      thumbRenderer.render(scene, camera);
      const g = canvas.getContext('2d'); canvas.width = 400; canvas.height = 300;
      g.drawImage(thumbRenderer.domElement, 0, 0);
      disposeScene(scene);
    } catch (e) {
      const g = canvas.getContext('2d'); g.fillStyle = '#f0883e'; g.font = '14px sans-serif'; g.fillText('加载失败：' + e.message, 8, 20);
      console.error(m.name, e);
    }
  }
  busy = false;
}
const observer = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) {
    observer.unobserve(e.target);
    queue.push({ m: e.target._model, canvas: e.target.querySelector('canvas') }); pump();
  }
}, { rootMargin: '200px' });

const attachText = (m) => \`武器 \${m.attach.weapons.length}（\${src(m.attachSource.weapons)}）· 尾焰 \${m.attach.engines.length}（\${src(m.attachSource.engines)}）\`;
const src = (s) => ({ yaml: '挂点.yaml', geometry: '喷口位置', auto: '自动', none: '无' })[s];
const cards = data.models.map((m) => {
  const el = document.createElement('div'); el.className = 'card'; el._model = m;
  const over = m.trianglesSource > m.budget;
  el.innerHTML = \`<canvas width="400" height="300"></canvas><div class="info">
    <div class="name">\${m.name}</div>
    <div class="meta">\${m.dir} · \${m.tier}（上限 \${fmt(m.budget)}）</div>
    <div class="meta">尺寸 \${m.size.map((v) => v.toFixed(1)).join(' × ')} m\${m.targetLength ? '（最长边 ' + Number(m.targetLength.toFixed(2)) + ' m）' : ''}</div>
    <div class="meta \${over ? 'warn' : ''}">面数 \${fmt(m.trianglesSource)} → \${fmt(m.trianglesBase)} · L1 \${fmt(m.trianglesLods[0])} · L2 \${fmt(m.trianglesLods[1])}</div>
    <div class="meta">\${m.livery ? '曲面生成' : kb(m.srcBytes)} → \${kb(m.outBytes)}（L1 \${kb(m.lodBytes[0])}，L2 \${kb(m.lodBytes[1])}）</div>
    <div class="meta">\${attachText(m)}</div></div>\`;
  el.onclick = () => openViewer(m);
  $('grid').append(el); observer.observe(el);
  return el;
});
function applyFilter() {
  const q = $('filter').value.trim(), d = $('dir').value, tier = $('tier').value;
  let n = 0;
  for (const el of cards) {
    const m = el._model;
    const ok = (!q || m.name.includes(q)) && (!d || m.dir === d) && (!tier || m.tier === tier);
    el.style.display = ok ? '' : 'none'; if (ok) n++;
  }
  $('count').textContent = \`显示 \${n} / \${cards.length}\`;
}
for (const id of ['filter', 'dir', 'tier']) $(id).addEventListener('input', applyFilter);
applyFilter();

// —— 大图查看器 ——
const viewRenderer = new THREE.WebGLRenderer({ antialias: true });
viewRenderer.toneMapping = THREE.ACESFilmicToneMapping;
$('view3d').prepend(viewRenderer.domElement);
const viewEnv = envFor(viewRenderer);
let view = null, controls = null, current = null, level = 0, wire = false;
async function openViewer(m) {
  current = m; level = 0; wire = false;
  $('viewer').classList.add('open');
  await showLevel();
}
async function showLevel() {
  const m = current;
  const rel = level === 0 ? m.model : m.lods[level - 1];
  const gltf = await loader.loadAsync(url(rel));
  if (view) disposeScene(view.scene);
  view = buildScene(gltf, m, viewEnv);
  gltf.scene.traverse((o) => { for (const mat of [o.material].flat().filter(Boolean)) mat.wireframe = wire; });
  controls?.dispose();
  controls = new OrbitControls(view.camera, viewRenderer.domElement);
  resize();
  const tris = [m.trianglesBase, ...m.trianglesLods][level];
  const bytes = [m.outBytes, ...m.lodBytes][level];
  const pts = (list) => list.map((p) => '(' + p.join(', ') + ')').join('<br>') || '—';
  $('side').innerHTML = \`<h3 style="margin:0 0 8px">\${m.name}</h3>
    <div class="bar" style="margin-bottom:10px">\${['原模型', '一级低模', '二级低模'].map((txt, i) => \`<button data-l="\${i}" class="\${i === level ? 'on' : ''}">\${txt}</button>\`).join('')}
      <button id="wire" class="\${wire ? 'on' : ''}">线框</button><button id="close">关闭</button></div>
    <table>
      <tr><td>文件</td><td>\${rel}</td></tr>
      <tr><td>当前面数</td><td>\${fmt(tris)}（\${kb(bytes)}）</td></tr>
      <tr><td>面数</td><td>原始 \${fmt(m.trianglesSource)} → 减面后 \${fmt(m.trianglesBase)}<br>一级低模 \${fmt(m.trianglesLods[0])} · 二级低模 \${fmt(m.trianglesLods[1])}</td></tr>
      <tr><td>档位</td><td>\${m.tier}，上限 \${fmt(m.budget)}</td></tr>
      <tr><td>尺寸</td><td>X \${m.size[0]} · Y \${m.size[1]} · Z \${m.size[2]} m</td></tr>
      <tr><td>缩放</td><td>×\${m.scale}\${m.targetLength ? '（最长边 → ' + Number(m.targetLength.toFixed(2)) + ' m）' : '（只居中）'}</td></tr>
      <tr><td>贴图</td><td>\${m.textures} 张，\${m.textureFormat}</td></tr>
      <tr><td>体积</td><td>\${m.livery ? '曲面生成' : kb(m.srcBytes)} → \${kb(m.outBytes)}<br>L1 \${kb(m.lodBytes[0])} · L2 \${kb(m.lodBytes[1])}</td></tr>
      <tr><td>武器槽</td><td>\${m.weaponSlots}</td></tr>
      <tr><td>开火点</td><td>\${src(m.attachSource.weapons)}<br>\${pts(m.attach.weapons)}</td></tr>
      <tr><td>尾焰点</td><td>\${src(m.attachSource.engines)}<br>\${pts(m.attach.engines)}</td></tr>
    </table>\`;
  for (const b of $('side').querySelectorAll('button[data-l]')) b.onclick = () => { level = +b.dataset.l; showLevel(); };
  $('wire').onclick = () => { wire = !wire; showLevel(); };
  $('close').onclick = closeViewer;
}
function closeViewer() { $('viewer').classList.remove('open'); current = null; }
addEventListener('keydown', (e) => { if (e.key === 'Escape') closeViewer(); });
function resize() {
  const el = $('view3d');
  viewRenderer.setSize(el.clientWidth, el.clientHeight, false);
  if (view) { view.camera.aspect = el.clientWidth / Math.max(1, el.clientHeight); view.camera.updateProjectionMatrix(); }
}
addEventListener('resize', resize);
viewRenderer.setAnimationLoop(() => { if (current && view) { controls?.update(); viewRenderer.render(view.scene, view.camera); } });
</script>
</body>
</html>
`;
