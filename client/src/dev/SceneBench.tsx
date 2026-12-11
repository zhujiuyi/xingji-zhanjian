import { useEffect, useRef, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { CombatEvent, EntitySnapshot } from '@xj/shared/protocol/messages';
import { World } from '../state/world';
import { cacheStats } from '../scene/assetCache';
import { loadManifest, loadModel, loadTexture } from '../scene/assets';
import { CameraController } from '../scene/cameraController';
import { useGraphics } from '../scene/graphicsQuality';
import { Overlay } from '../scene/overlay';
import { SpaceScene } from '../scene/spaceScene';

/**
 * 开发用场景压测（不连服务器、不需要登录）：`/?bench=100&quality=low`
 *
 * - bench=N：在自己舰船周围 15 km 内生成 N 艘舰船（一半环绕、一半直线飞行）和 N/5 个残骸，
 *   每 0.1 秒随机开火、发射导弹、偶尔爆炸，镜头缓慢环绕，2D 标记层（选中、血条）照常绘制。
 * - quality=low|medium|high：临时指定画质（不保存）；不写时用当前设置。
 * - seconds=S：统计时长（默认 10 秒，先预热 3 秒）。
 * - dist=米：镜头距离（默认 9000，越近模型越精细）。
 * - preload=all：开始前先加载清单里的全部模型和贴图（测首次 / 再次进入的加载耗时）。
 *
 * 结果写在页面右上角，并放在 window.__bench（JSON），供浏览器自动化读取。
 */

const pack = loadConfigPack();

interface BenchResult {
  ships: number;
  quality: string;
  backend: string;
  pixelRatio: number;
  viewport: string;
  manifestMs: number;
  assetLoadMs: number;
  assetFiles: number;
  cacheHits: number;
  cacheMisses: number;
  mbFromCache: number;
  mbFromNetwork: number;
  avgFps?: number;
  p95FrameMs?: number;
  drawCalls?: number;
  triangles?: number;
  instancesDrawn?: number;
  iconOnly?: number;
  shipBatches?: number;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const motion = (id: number, pos: { x: number; y: number; z: number }, vel: { x: number; y: number; z: number }, cmd: EntitySnapshot['motion']['cmd'], state: EntitySnapshot['motion']['state']) => ({
  id,
  pos,
  vel,
  cmd,
  state,
  speedFrac: 1,
  maxSpeed: 350,
  tau: 4,
});

/** 生成压测世界：自己 + N 艘舰船 + N/5 个残骸 + 恒星。 */
function buildWorld(w: World, n: number, visuals: string[]): number[] {
  const rand = rng(20261211);
  const hp = { shield: 1000, armor: 1000, structure: 1000 };
  const base = { owner: null, motion: motion(0, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { kind: 'stop' }, 'idle') };
  w.myShipId = 1;
  w.spawn({ ...base, id: 1, kind: 'ship', name: '我的舰船', typeKey: 'bench', radius: 60, visual: visuals[0] ?? '', standing: 'self', owner: 1, hp, hpMax: hp });
  w.spawn({
    ...base,
    id: 2,
    kind: 'celestial',
    celestial: 'star',
    name: '恒星',
    typeKey: 'star',
    radius: 700_000,
    visual: '',
    standing: 'neutral',
    motion: motion(2, { x: 8e6, y: 2e6, z: -6e6 }, { x: 0, y: 0, z: 0 }, { kind: 'stop' }, 'idle'),
  });
  const ids: number[] = [1];
  for (let i = 0; i < n; i++) {
    const id = 100 + i;
    const r = 2_000 + rand() * 13_000;
    const a = rand() * Math.PI * 2;
    const y = (rand() - 0.5) * 3_000;
    const pos = { x: Math.cos(a) * r, y, z: Math.sin(a) * r };
    const orbit = i % 2 === 0;
    const vel = orbit ? { x: -Math.sin(a) * 300, y: 0, z: Math.cos(a) * 300 } : { x: (rand() - 0.5) * 400, y: 0, z: (rand() - 0.5) * 400 };
    const cmd: EntitySnapshot['motion']['cmd'] = orbit
      ? { kind: 'orbit', target: 1, radius: r }
      : { kind: 'direction', dir: { x: vel.x / 300, y: 0, z: vel.z / 300 } };
    w.spawn({
      id,
      kind: 'ship',
      name: `压测舰船 ${i + 1}`,
      typeKey: 'bench',
      radius: 30 + rand() * 220,
      visual: visuals[i % Math.max(1, visuals.length)] ?? '',
      owner: null,
      standing: i % 3 === 0 ? 'hostile' : i % 3 === 1 ? 'neutral' : 'player',
      motion: motion(id, pos, vel, cmd, orbit ? 'orbit' : 'direction'),
      hp,
      hpMax: hp,
    });
    ids.push(id);
  }
  for (let i = 0; i < Math.round(n / 5); i++) {
    const id = 5000 + i;
    const r = 1_500 + rand() * 10_000;
    const a = rand() * Math.PI * 2;
    w.spawn({
      ...base,
      id,
      kind: 'wreck',
      name: `残骸 ${i + 1}`,
      typeKey: 'wreck',
      radius: 40 + rand() * 80,
      visual: i % 2 ? '舰船残骸_小' : '舰船残骸_中',
      standing: 'neutral',
      motion: motion(id, { x: Math.cos(a) * r, y: (rand() - 0.5) * 2000, z: Math.sin(a) * r }, { x: 0, y: 0, z: 0 }, { kind: 'stop' }, 'idle'),
    });
  }
  return ids;
}

export function SceneBench() {
  const glRef = useRef<HTMLCanvasElement>(null);
  const uiRef = useRef<HTMLCanvasElement>(null);
  const [result, setResult] = useState<BenchResult | null>(null);
  const [phase, setPhase] = useState('加载资源…');

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const n = Math.max(0, Math.min(2000, Number(params.get('bench')) || 100));
    const seconds = Math.max(2, Number(params.get('seconds')) || 10);
    const gl = glRef.current!;
    const ov = uiRef.current!;
    let alive = true;
    let raf = 0;
    let scene: SpaceScene | null = null;
    let timer = 0;

    void (async () => {
      const tm = performance.now();
      const manifest = await loadManifest();
      const manifestMs = Math.round(performance.now() - tm);
      // 先初始化渲染器（KTX2 转码需要知道显卡能力），再加载模型
      const w = new World();
      scene = new SpaceScene(gl, w);
      const sc = scene;
      await sc.init();
      const visuals = Array.from(new Set(Object.values(pack.ships).flatMap((s) => [s.model, ...Object.values(s.skins ?? {})])))
        .filter((v) => manifest.models[v])
        .slice(0, 16);
      // 资源加载耗时：压测用到的模型（preload=all 时为清单里的全部模型和贴图）
      const t0 = performance.now();
      const names = params.get('preload') === 'all' ? Object.keys(manifest.models) : [...visuals, '舰船残骸_小', '舰船残骸_中'];
      await Promise.all(names.map((v) => loadModel(v)));
      if (params.get('preload') === 'all') {
        await Promise.all(
          Object.keys(manifest.textures).map(
            (t) =>
              new Promise<void>((resolve) => {
                const tex = loadTexture(t);
                const start = performance.now();
                const poll = () => (tex?.image || performance.now() - start > 60_000 ? resolve() : setTimeout(poll, 20));
                poll();
              }),
          ),
        );
      }
      const assetLoadMs = Math.round(performance.now() - t0);
      if (!alive) return;

      const ids = buildWorld(w, n, visuals);
      (window as unknown as { __benchScene?: SpaceScene }).__benchScene = sc;
      const overlay = new Overlay(ov);
      const camera = new CameraController();
      camera.setShipLength(120);
      camera.dist = Number(params.get('dist')) || 9_000;
      camera.pitch = 0.35;
      const resize = () => sc.resize(gl.clientWidth, gl.clientHeight);
      resize();
      window.addEventListener('resize', resize);

      // 战斗事件：每 0.1 秒随机开火、导弹，偶尔爆炸
      const rand = rng(7);
      const pick = () => ids[Math.floor(rand() * ids.length)];
      timer = window.setInterval(() => {
        const now = w.serverNow();
        const events: CombatEvent[] = [];
        for (let i = 0; i < Math.max(1, n / 10); i++) events.push({ kind: 'fire', src: pick(), dst: pick(), weapon: 'rapid_gun_m', hit: rand() < 0.6, dmg: 10 });
        for (let i = 0; i < Math.max(1, n / 50); i++) events.push({ kind: 'missileVolley', src: pick(), dst: pick(), count: 4, arriveAt: now + 2 + rand() * 2 });
        if (rand() < 0.05) events.push({ kind: 'explode', id: pick() });
        w.applyCombat(events, now);
      }, 100);

      const base: BenchResult = {
        ships: n,
        quality: useGraphics.getState().tier,
        backend: sc.backend,
        pixelRatio: sc.renderer.getPixelRatio(),
        viewport: `${gl.clientWidth}x${gl.clientHeight}`,
        manifestMs,
        assetLoadMs,
        assetFiles: names.length,
        cacheHits: cacheStats.hits,
        cacheMisses: cacheStats.misses,
        mbFromCache: Math.round(cacheStats.bytesFromCache / 1048576 * 10) / 10,
        mbFromNetwork: Math.round(cacheStats.bytesFromNetwork / 1048576 * 10) / 10,
      };
      (window as unknown as { __bench?: BenchResult }).__bench = base;
      setResult(base);
      setPhase('预热中…');

      const start = performance.now();
      let last = start;
      const frameTimes: number[] = [];
      let drawCalls = 0;
      let triangles = 0;
      let done = false;
      const frame = () => {
        if (!alive) return;
        const now = performance.now();
        const dt = Math.min(0.1, (now - last) / 1000);
        const elapsed = now - start;
        if (elapsed > 3000 && !done) frameTimes.push(now - last);
        last = now;
        w.frame(dt);
        camera.rotate(-dt * 40, 0);
        camera.update(dt);
        const pose = camera.pose({ x: 0, y: 0, z: 0 });
        sc.render(pose.pos, pose.look, pose.up, dt);
        const info = sc.renderer.info.render as unknown as { drawCalls?: number; calls?: number; triangles?: number };
        drawCalls = info.drawCalls ?? info.calls ?? 0;
        triangles = info.triangles ?? 0;
        overlay.draw(sc, w, {
          selectedId: 100,
          locks: [{ targetId: 101, progress: 1 }],
          activeTarget: 101,
          command: false,
          tactical: false,
          squadrons: [],
          cmdSelection: [],
          box: null,
          myCharId: 1,
        });
        if (elapsed > 3000 && !done) setPhase(`测量中… ${Math.ceil((3000 + seconds * 1000 - elapsed) / 1000)} 秒`);
        if (!done && elapsed >= 3000 + seconds * 1000) {
          done = true;
          const total = frameTimes.reduce((a, b) => a + b, 0);
          const sorted = [...frameTimes].sort((a, b) => a - b);
          const r: BenchResult = {
            ...base,
            avgFps: Math.round((frameTimes.length * 1000 * 10) / total) / 10,
            p95FrameMs: Math.round(sorted[Math.floor(sorted.length * 0.95)] * 10) / 10,
            drawCalls,
            triangles,
            instancesDrawn: sc.ships.stats.drawn,
            iconOnly: sc.ships.stats.icon,
            shipBatches: sc.ships.stats.batches,
          };
          (window as unknown as { __bench?: BenchResult }).__bench = r;
          setResult(r);
          setPhase('完成（画面继续运行）');
        }
        raf = requestAnimationFrame(frame);
      };
      raf = requestAnimationFrame(frame);
    })();

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      clearInterval(timer);
      scene?.dispose();
    };
  }, []);

  return (
    <div className="game-view" style={{ position: 'fixed', inset: 0 }}>
      <canvas ref={glRef} className="layer" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} />
      <canvas ref={uiRef} className="layer overlay" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} />
      <pre
        id="bench-result"
        style={{ position: 'absolute', right: 8, top: 8, margin: 0, padding: 8, background: 'rgba(0,0,0,.7)', color: '#cfe', font: '12px monospace', pointerEvents: 'none' }}
      >
        {phase + '\n' + (result ? JSON.stringify(result, null, 1) : '')}
      </pre>
    </div>
  );
}
