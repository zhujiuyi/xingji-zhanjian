import { useEffect, useRef, useState } from 'react';
import { createGameRenderer } from '../../scene/renderer';
import { useGraphics } from '../../scene/graphicsQuality';
import * as THREE from 'three/webgpu';
import { iconUrl, instantiate, loadModel } from '../../scene/assets';
import { buildMetallicEnv } from '../../scene/environment';
import { useDesktop } from '../../state/desktop';

const HOME = { yaw: 0.92, pitch: 0.43, zoom: 1 };

/** Isolated camera; the GLB buffers belong to the game cache, never to this window. */
export function ShipPreview({ visual, name }: { visual: string; name: string }) {
  const preference = useGraphics(s => s.preference);
  const root = useRef<HTMLDivElement>(null);
  const view = useRef({ ...HOME });
  const [loaded, setLoaded] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const host = root.current!;
    let alive = true,
      visible = true,
      frame = 0,
      dirty = true,
      ready = false;
    let renderer: THREE.WebGPURenderer | undefined;
    let env: THREE.Texture | null = null;
    let idle = performance.now() + 1700,
      last = performance.now();
    let grab: { x: number; y: number; id: number } | null = null;
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-label', name + ' · 3D 舰船预览');
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(31, 1, 0.01, 10);
    view.current = { ...HOME };
    setFailed(false);
    setLoaded('');
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const draw = (t: number) => {
      frame = 0;
      if (!alive || !visible || !renderer || !ready) return;
      if (t > idle && !grab && !reduced.matches && !useDesktop.getState().prefs.reducedMotion) {
        view.current.yaw += Math.min(50, t - last) * 0.000036;
        dirty = true;
      }
      last = t;
      if (dirty) {
        const v = view.current;
        const d = 2.04 / v.zoom;
        camera.position.set(
          Math.cos(v.pitch) * Math.sin(v.yaw) * d,
          Math.sin(v.pitch) * d,
          Math.cos(v.pitch) * Math.cos(v.yaw) * d,
        );
        camera.lookAt(0, 0, 0);
        renderer.render(scene, camera);
        dirty = false;
      }
      frame = requestAnimationFrame(draw);
    };
    const resize = () => {
      if (!renderer || !host.clientWidth || !host.clientHeight) return;
      const w = host.clientWidth,
        h = host.clientHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      dirty = true;
    };
    const ro = new ResizeObserver(resize);
    const io = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible && !frame) frame = requestAnimationFrame(draw);
    });
    const touch = () => {
      dirty = true;
      idle = performance.now() + 5500;
    };
    const zoom = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      view.current.zoom = THREE.MathUtils.clamp(view.current.zoom * Math.exp(-e.deltaY * 0.001), 0.73, 1.65);
      touch();
    };
    canvas.onpointerdown = (e) => {
      if (e.button !== 0) return;
      canvas.setPointerCapture(e.pointerId);
      grab = { x: e.clientX, y: e.clientY, id: e.pointerId };
    };
    canvas.onpointermove = (e) => {
      if (!grab || grab.id !== e.pointerId) return;
      view.current.yaw -= (e.clientX - grab.x) * 0.012;
      view.current.pitch = THREE.MathUtils.clamp(view.current.pitch + (e.clientY - grab.y) * 0.01, -1.45, 1.45);
      grab.x = e.clientX;
      grab.y = e.clientY;
      touch();
    };
    canvas.onlostpointercapture = () => {
      grab = null;
      touch();
    };
    canvas.ondblclick = () => {
      view.current = { ...HOME };
      touch();
    };
    canvas.addEventListener('wheel', zoom, { passive: false });
    async function mount() {
      const gltf = await loadModel(visual);
      if (!alive) return;
      if (!gltf) {
        setFailed(true);
        return;
      }
      const r = (renderer = createGameRenderer(canvas, true, true));
      await r.init();
      if (!alive) {
        r.dispose();
        return;
      }
      ready = true;
      r.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      r.toneMapping = THREE.ACESFilmicToneMapping;
      r.toneMappingExposure = 1.04;
      r.setClearColor(new THREE.Color(0), 0);
      env = buildMetallicEnv(r, 'hangar');
      if (env) scene.environment = env;
      const key = new THREE.DirectionalLight(0xfff1de, 2.6);
      key.position.set(2, 4, 1.3);
      const rim = new THREE.DirectionalLight(0x69bcff, 3.3);
      rim.position.set(-2, 1, -2.4);
      scene.add(key, rim, new THREE.HemisphereLight(0xb8d6ff, 0x283451, 0.75), instantiate(gltf, 1));
      host.appendChild(canvas);
      resize();
      ro.observe(host);
      io.observe(host);
      frame = requestAnimationFrame(draw);
      setLoaded(visual);
    }
    void mount().catch(() => {
      if (alive) setFailed(true);
    });
    return () => {
      alive = false;
      cancelAnimationFrame(frame);
      ro.disconnect();
      io.disconnect();
      canvas.removeEventListener('wheel', zoom);
      canvas.remove();
      env?.dispose();
      if (ready) renderer?.dispose();
    };
  }, [visual, name, preference]);
  const still = iconUrl(visual);
  return (
    <div className="fit-preview" ref={root} title="拖动旋转 · 滚轮缩放 · 双击复位">
      {loaded !== visual &&
        (still ? <img alt={name} src={still} draggable={false} /> : <span>{failed ? name : '载入舰船…'}</span>)}
      {failed && <small>静态预览</small>}
    </div>
  );
}
