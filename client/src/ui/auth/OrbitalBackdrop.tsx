import { useEffect, useRef } from 'react';
import { createGameRenderer } from '../../scene/renderer';
import * as THREE from 'three/webgpu';
import { instantiate, loadModel, loadTextureReady, setupLoaders } from '../../scene/assets';
import { buildMetallicEnv } from '../../scene/environment';

/** The login view is a still render. Only asset arrival and viewport changes
 * invalidate it, so leaving the login form open doesn't run a second game loop. */
export function OrbitalBackdrop() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 30);
    camera.position.set(0, 0, 8);
    const earth = new THREE.Group(),
      fleet = new THREE.Group();
    const orb = new THREE.SphereGeometry(1, 112, 64);
    const surface = new THREE.MeshStandardMaterial({ roughness: 0.84, metalness: 0.04, color: 0x8fadcb });
    const planet = new THREE.Mesh(orb, surface);
    planet.rotation.set(0.26, -1.93, -0.51);
    earth.add(planet);
    const sky = new THREE.MeshBasicMaterial({ color: 0x6884a2, depthWrite: false });
    const field = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), sky);
    field.position.z = -12;
    field.renderOrder = -10;

    // A shaded atmospheric rim with a bright sunward edge.
    const size = 512,
      pixels = new Uint8Array(size * size * 4);
    for (let i = 0; i < size * size; i++) {
      const x = (((i % size) + 0.5) / size) * 2 - 1,
        y = ((Math.floor(i / size) + 0.5) / size) * 2 - 1;
      const d = Math.hypot(x, y) * 1.32 - 1;
      const daylight = Math.max(0, 0.68 * x + 0.98 * y);
      const halo = Math.exp(-Math.abs(d) * 17) * 0.26 + Math.exp(-Math.abs(d) * 110) * 0.64;
      const v = (0.11 + 1.2 * daylight) * halo;
      pixels.set([Math.min(255, 100 * v), Math.min(255, 193 * v), Math.min(255, 255 * v), 255], 4 * i);
    }
    const air = new THREE.DataTexture(pixels, size, size);
    air.magFilter = THREE.LinearFilter;
    air.needsUpdate = true;
    const rim = new THREE.Mesh(
      new THREE.PlaneGeometry(2.64, 2.64),
      new THREE.MeshBasicMaterial({
        map: air,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    rim.position.z = 1.01;
    earth.add(rim);

    const key = new THREE.DirectionalLight(0xcfeaff, 3);
    key.position.set(5, 6, -4.4);
    const fill = new THREE.DirectionalLight(0xe7b993, 0.83);
    fill.position.set(-2, 0.75, 1.3);
    const stars = new Float32Array(2800 * 3);
    let seed = 31;
    for (let i = 0; i < stars.length; i += 3) {
      seed = Math.imul(seed, 48271) >>> 0;
      stars[i] = (seed / 4294967296) * 7 - 3.5;
      seed = Math.imul(seed, 48271) >>> 0;
      stars[i + 1] = (seed / 4294967296) * 2 - 1;
      stars[i + 2] = -8;
    }
    const points = new THREE.BufferGeometry();
    points.setAttribute('position', new THREE.BufferAttribute(stars, 3));
    const dust = new THREE.PointsMaterial({
      size: 1.05,
      sizeAttenuation: false,
      transparent: true,
      opacity: 0.45,
      color: 0xa8d9ff,
    });
    scene.add(
      earth,
      fleet,
      field,
      key,
      fill,
      new THREE.Points(points, dust),
      new THREE.HemisphereLight(0x89b0de, 0x101726, 0.18),
    );
    let alive = true,
      initialized = false,
      renderer: THREE.WebGPURenderer | undefined;
    let env: THREE.Texture | null = null;
    function draw() {
      if (!alive || !initialized || !renderer) return;
      const w = canvas.clientWidth,
        h = canvas.clientHeight;
      if (!w || !h) return;
      const ratio = w / h;
      camera.left = -ratio;
      camera.right = ratio;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      earth.position.set(-ratio * 0.96, -0.75, -2);
      earth.scale.setScalar(Math.min(1.28, ratio * 0.78));
      field.scale.set(Math.max(4, 2 * ratio), Math.max(2, ratio), 1);
      fleet.position.set(ratio * 0.655, 0.062, 1);
      fleet.scale.setScalar(Math.min(1, Math.max(0.1, ratio - 0.7)));
      fleet.visible = ratio > 1.22;
      renderer.render(scene, camera);
    }
    const observer = new ResizeObserver(draw);
    async function mount() {
      const r = (renderer = createGameRenderer(canvas, true));
      await r.init();
      if (!alive) {
        r.dispose();
        return;
      }
      initialized = true;
      setupLoaders(r);
      r.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1));
      r.toneMapping = THREE.ACESFilmicToneMapping;
      r.toneMappingExposure = 0.9;
      env = buildMetallicEnv(r, 'space');
      const [bg, albedo, flagship, escort] = await Promise.all([
        loadTextureReady('天空盒_曜光象限'),
        loadTextureReady('行星_类地_2'),
        loadModel('照壁'),
        loadModel('启程_曜光'),
      ]);
      if (!alive) return;
      if (bg) {
        sky.map = bg;
        sky.needsUpdate = true;
      }
      if (albedo) {
        surface.map = albedo;
        surface.needsUpdate = true;
      }
      scene.environment = env;
      surface.envMapIntensity = 0.08;
      for (const [model, x, y, z, len] of [
        [flagship, 0, 0.04, 0.2, 0.87],
        [escort, 0.17, 0.38, -0.5, 0.25],
        [escort, 0.29, -0.26, -0.7, 0.15],
      ] as const) {
        if (!model) continue;
        const ship = instantiate(model, len);
        ship.rotation.set(0.35, -1.09, 0.27, 'ZXY');
        ship.position.set(x, y, z);
        fleet.add(ship);
      }
      observer.observe(canvas);
      draw();
    }
    void mount().catch(() => {
      if (alive) canvas.hidden = true;
    });
    return () => {
      alive = false;
      observer.disconnect();
      env?.dispose();
      air.dispose();
      rim.geometry.dispose();
      rim.material.dispose();
      orb.dispose();
      surface.dispose();
      sky.dispose();
      field.geometry.dispose();
      points.dispose();
      dust.dispose();
      if (initialized) renderer?.dispose();
    };
  }, []);
  return <canvas ref={ref} aria-hidden="true" className="orbital-backdrop" />;
}
