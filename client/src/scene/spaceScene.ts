import * as THREE from 'three/webgpu';
import { len, norm, sub, type Vec3 } from '@xj/shared/math/vec3';
import type { World, WorldEntity } from '../state/world';
import { AsteroidField } from './asteroids';
import { instantiate, loadModel, loadTexture, setupLoaders } from './assets';
import { Effects } from './effects';
import { currentQuality, pixelRatioFor, useGraphics, TIER_SETTINGS, type QualitySettings } from './graphicsQuality';
import { ShipInstances } from './shipInstances';
import { structurePlaceholder } from './structures';

/** 相机近平面和远平面（m）。超过 IMPOSTOR_DIST 的天体按比例缩近，保持视角大小不变。 */
export const NEAR = 1;
export const FAR = 4e7;
const IMPOSTOR_DIST = 1.5e7;

interface SceneObj {
  root: THREE.Object3D;
  entity: WorldEntity;
  /** 天体的实际半径（缩放用） */
  radius: number;
  isCelestial: boolean;
}

/**
 * 3D 太空场景。采用“以相机为原点”的相对坐标（《技术方案》2 章 渲染要点）：
 * 相机固定在原点，每帧把世界坐标减去相机的双精度世界坐标再交给 Three.js。
 */
export class SpaceScene {
  readonly renderer: THREE.WebGPURenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(60, 1, NEAR, FAR);
  readonly objects = new Map<number, SceneObj>();
  readonly effects: Effects;
  /** 小行星（M2）：按模型 + 矿种合批的实例化渲染，不进 objects */
  readonly asteroids: AsteroidField;
  /** 舰船和残骸：按模型 + LOD 级别合批的实例化渲染，不进 objects */
  readonly ships: ShipInstances;
  private readonly starGlows: THREE.Mesh[] = [];
  private quality: QualitySettings = currentQuality();
  private stopQuality: () => void = () => {};
  private readonly sun = new THREE.DirectionalLight(0xfff2dd, 2.6);
  private readonly sphere = new THREE.SphereGeometry(1, 64, 32);
  private readonly interdictionMaterial = new THREE.MeshBasicMaterial({
    color: 0x618ccf, transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false,
  });
  /** 相机的世界坐标（双精度） */
  camWorld: Vec3 = { x: 0, y: 0, z: 0 };
  backend = '';

  constructor(
    readonly canvas: HTMLCanvasElement,
    private readonly world: World,
  ) {
    // 抗锯齿只能在创建渲染器时指定：画质切换后下次进入游戏生效
    this.renderer = new THREE.WebGPURenderer({ canvas, antialias: this.quality.antialias });
    this.scene.add(new THREE.AmbientLight(0x8090a8, 0.6));
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);
    this.effects = new Effects(this.scene, world);
    this.asteroids = new AsteroidField(this.scene, world);
    this.ships = new ShipInstances(this.scene);
    this.applyQuality(this.quality);
    this.stopQuality = useGraphics.subscribe((s, prev) => {
      if (s.tier !== prev.tier) this.applyQuality(TIER_SETTINGS[s.tier]);
    });
  }

  /** 应用画质档位：像素比、LOD 阈值、绘制距离、特效数量、恒星光晕。 */
  applyQuality(q: QualitySettings): void {
    this.quality = q;
    this.renderer.setPixelRatio(pixelRatioFor(useGraphics.getState().tier, window.devicePixelRatio));
    this.ships.options = { lodScale: q.lodScale, drawDist: q.shipDrawDist };
    this.asteroids.drawDist = q.asteroidDrawDist;
    this.effects.quality = q;
    for (const g of this.starGlows) g.visible = q.starGlow;
    if (this.canvas.clientWidth) this.resize(this.canvas.clientWidth, this.canvas.clientHeight);
  }

  dispose(): void {
    this.stopQuality();
  }

  async init(): Promise<void> {
    await this.renderer.init();
    setupLoaders(this.renderer);
    const b = (this.renderer as unknown as { backend?: { isWebGPUBackend?: boolean } }).backend;
    this.backend = b?.isWebGPUBackend ? 'WebGPU' : 'WebGL2';
    this.canvas.dataset.renderer = this.backend;
    this.world.onEntity((kind, e) => (kind === 'spawn' ? this.add(e) : this.remove(e.snap.id)));
    for (const e of this.world.entities.values()) this.add(e);
  }

  setSkybox(name: string): void {
    const t = loadTexture(name, true);
    if (t) this.scene.background = t;
    else this.scene.background = new THREE.Color(0x05070b);
  }

  resize(w: number, h: number): void {
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private add(e: WorldEntity): void {
    if (this.objects.has(e.snap.id)) return;
    const s = e.snap;
    if (s.kind === 'asteroid') {
      this.asteroids.add(e);
      return;
    }
    if (s.kind === 'ship' || s.kind === 'wreck') {
      this.ships.add(e);
      return;
    }
    const root = new THREE.Group();
    const obj: SceneObj = { root, entity: e, radius: s.radius, isCelestial: false };
    if (s.kind === 'celestial' && (s.celestial === 'star' || s.celestial === 'planet')) {
      obj.isCelestial = true;
      const tex = loadTexture(s.visual);
      const mat =
        s.celestial === 'star'
          ? new THREE.MeshBasicMaterial({ map: tex ?? undefined, color: tex ? 0xffffff : 0xffe2a0 })
          : new THREE.MeshStandardMaterial({ map: tex ?? undefined, color: tex ? 0xffffff : 0x667788, roughness: 0.95 });
      root.add(new THREE.Mesh(this.sphere, mat));
      if (s.celestial === 'star') {
        const glow = new THREE.Mesh(
          this.sphere,
          new THREE.MeshBasicMaterial({ color: 0xffd89a, transparent: true, opacity: 0.25, blending: THREE.AdditiveBlending, depthWrite: false }),
        );
        glow.scale.setScalar(1.6);
        glow.visible = this.quality.starGlow;
        this.starGlows.push(glow);
        root.add(glow);
      }
    } else if (s.typeKey === 'interdictionField') {
      const field = new THREE.Mesh(this.sphere, this.interdictionMaterial);
      field.scale.setScalar(s.radius);
      root.add(field);
    } else {
      // 场景物体：加载模型，缺失时用占位几何体
      const length = s.radius * 2;
      // M5：玩家建筑（模型 <model>_<势力中文名>，缺失时用建筑占位几何体）
      const placeholder: THREE.Object3D =
        s.kind === 'structure'
          ? structurePlaceholder(s)
          : new THREE.Mesh(new THREE.OctahedronGeometry(length / 2), new THREE.MeshStandardMaterial({ color: 0x8a96a8, metalness: 0.3, roughness: 0.6 }));
      root.add(placeholder);
      void loadModel(s.visual).then((g) => {
        if (!g || !this.objects.has(s.id)) return;
        root.remove(placeholder);
        root.add(instantiate(g, length));
      });
    }
    this.scene.add(root);
    this.objects.set(s.id, obj);
  }

  private remove(id: number): void {
    if (this.asteroids.has(id)) {
      this.asteroids.remove(id);
      return;
    }
    if (this.ships.has(id)) {
      this.ships.remove(id);
      return;
    }
    const o = this.objects.get(id);
    if (!o) return;
    this.scene.remove(o.root);
    this.objects.delete(id);
    const glow = this.starGlows.findIndex((g) => g.parent === o.root);
    if (glow >= 0) this.starGlows.splice(glow, 1);
  }

  /** 每帧：按相机原点摆放物体、更新光照和特效，然后渲染。 */
  render(camWorld: Vec3, lookDir: Vec3, up: Vec3, frameDt: number): void {
    this.camWorld = camWorld;
    this.camera.position.set(0, 0, 0);
    this.camera.up.set(up.x, up.y, up.z);
    this.camera.lookAt(lookDir.x, lookDir.y, lookDir.z);
    this.camera.updateMatrixWorld();

    let starRel: Vec3 | null = null;
    for (const o of this.objects.values()) {
      const s = o.entity.snap;
      const wp = s.motion.pos;
      const rel = sub(wp, camWorld);
      const d = len(rel);
      if (s.celestial === 'star') starRel = rel;
      if (o.isCelestial) {
        const k = d > IMPOSTOR_DIST ? IMPOSTOR_DIST / d : 1;
        o.root.position.set(rel.x * k, rel.y * k, rel.z * k);
        o.root.scale.setScalar(o.radius * k);
        o.root.rotation.y += frameDt * 0.002;
        continue;
      }
      if (d > FAR * 0.9) {
        o.root.visible = false;
        continue;
      }
      o.root.visible = true;
      o.root.position.set(rel.x, rel.y, rel.z);
    }
    if (starRel) {
      const d = norm(starRel);
      this.sun.position.set(d.x * 1000, d.y * 1000, d.z * 1000);
      this.sun.target.position.set(0, 0, 0);
    }
    this.ships.update(camWorld, this.camera, this.canvas.clientHeight || 1, frameDt);
    this.asteroids.update(camWorld, performance.now() / 1000);
    this.effects.update(camWorld, frameDt);
    this.renderer.render(this.scene, this.camera);
  }

  /** 世界坐标 → 屏幕像素（看不见时返回 null）。 */
  project(world: Vec3, w: number, h: number): { x: number; y: number; depth: number } | null {
    const rel = sub(world, this.camWorld);
    const v = new THREE.Vector3(rel.x, rel.y, rel.z);
    const d = v.length();
    // 远处物体先缩近，避免超出远平面
    if (d > IMPOSTOR_DIST) v.multiplyScalar(IMPOSTOR_DIST / d);
    v.project(this.camera);
    if (v.z > 1 || v.z < -1) return null;
    return { x: ((v.x + 1) / 2) * w, y: ((1 - v.y) / 2) * h, depth: d };
  }

  /** 屏幕像素 → 世界方向（单位向量）。 */
  rayDir(x: number, y: number, w: number, h: number): Vec3 {
    const v = new THREE.Vector3((x / w) * 2 - 1, 1 - (y / h) * 2, 0.5).unproject(this.camera).normalize();
    return { x: v.x, y: v.y, z: v.z };
  }
}
