import * as THREE from 'three/webgpu';
import { dist, len, norm, sub, type Vec3 } from '@xj/shared/math/vec3';
import type { World, WorldEntity } from '../state/world';
import { AsteroidField } from './asteroids';
import { instantiate, loadModel, loadTextureReady, setupLoaders } from './assets';
import { Effects } from './effects';
import { buildMetallicEnv, createBloomRenderer, type BloomRenderer } from './environment';
import { currentQuality, pixelRatioFor, useGraphics, TIER_SETTINGS, type QualitySettings } from './graphicsQuality';
import { ShipInstances } from './shipInstances';
import { structurePlaceholder } from './structures';
import { radialLight, skyRadius } from './lightProfile';
import { WarpEffect } from './warpEffect';
import { createGameRenderer, renderingDevice } from './renderer';
import { renderPos } from '../net/prediction';
import type { WarpFlight } from '../game/warpFlight';
import { useDesktop } from '../state/desktop';

/** 相机近平面和远平面（m）。超过 IMPOSTOR_DIST 的天体按比例缩近，保持视角大小不变。 */
export const NEAR = 1;
export const FAR = 4e7;
const FORWARD = new THREE.Vector3(0,0,1);
const IMPOSTOR_DIST = 1.5e7;

/** Sparse pinpoints retain their contrast when the panoramic nebula is minified. */
function skyLights() {
  const coords=new Float32Array(2800*3),rgb=new Float32Array(coords.length);
  let state=713;
  const random=()=> (state=(Math.imul(state,1664525)+1013904223)>>>0)/4294967296;
  for(let i=0;i<coords.length;i+=3){
    const z=2*random()-1,a=2*Math.PI*random(),r=Math.sqrt(1-z*z);
    const dist=FAR*.58;
    coords[i]=dist*r*Math.cos(a);coords[i+1]=dist*z;coords[i+2]=dist*r*Math.sin(a);
    const intensity=.035+.75*random()**5;
    rgb[i]=intensity*.76;rgb[i+1]=intensity*.85;rgb[i+2]=intensity;
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.BufferAttribute(coords,3));
  geometry.setAttribute('color',new THREE.BufferAttribute(rgb,3));
  const stars=new THREE.Points(geometry,new THREE.PointsMaterial({
    size:1.2,sizeAttenuation:false,vertexColors:true,transparent:true,opacity:.8,depthWrite:false,blending:THREE.AdditiveBlending,
  }));
  stars.frustumCulled=false;
  return stars;
}

interface SceneObj {
  halo?: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  gateLights?: THREE.MeshStandardMaterial[];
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
  private readonly haloPlane = new THREE.PlaneGeometry(1,1);
  private readonly airMap = radialLight(r => Math.exp(-(((r - .8) / .053) ** 2)) + .18 * Math.exp(-(((r-.8)/.11)**2)),256);
  private readonly sunMap = radialLight(r => Math.exp(-3.6 * r) * (1-r) * 3);
  private readonly toCamera = new THREE.Vector3();
  private readonly _projV = new THREE.Vector3();
  private readonly _rayV = new THREE.Vector3();
  private quality: QualitySettings = currentQuality();
  private stopQuality: () => void = () => {};
  private stopEntities: () => void = () => {};
  private disposed = false;
  private readonly sun = new THREE.DirectionalLight(0xfff3df, 3.4);
  private readonly rim = new THREE.DirectionalLight(0x58b8ff, 1.65);
  private readonly shipFill = new THREE.PointLight(0xd8eeff, 2.2, 1800, 0.8);
  private readonly warpFx: WarpEffect;
  private bloomPipeline: BloomRenderer | null = null;
  private envTex: THREE.Texture | null = null;
  private readonly sphere = new THREE.SphereGeometry(1, 48, 32);
  private readonly skyLights=skyLights();
  private readonly sky=new THREE.Mesh(this.sphere,new THREE.MeshBasicMaterial({
    side:THREE.BackSide,depthWrite:false,depthTest:true,color:0x8595ad,toneMapped:false,
  }));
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
    this.renderer = createGameRenderer(canvas, this.quality.antialias);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.16;
    // Keep the panorama separate from the IBL reflection map. Draw before opaque geometry.
    this.scene.background = new THREE.Color(0x040912);
    this.sky.scale.setScalar(FAR*.78);
    this.sky.renderOrder=-1000;
    this.sky.visible=false;
    this.sky.frustumCulled=false;
    this.scene.add(this.sky,this.skyLights);
    this.scene.add(new THREE.HemisphereLight(0x9bcaff, 0x1a2638, 0.85));
    this.scene.add(this.sun);
    this.scene.add(this.sun.target);
    this.rim.position.set(-700, 320, -800);
    this.scene.add(this.rim);
    this.scene.add(this.rim.target);
    this.scene.add(this.shipFill);
    this.asteroids = new AsteroidField(this.scene, world);
    this.ships = new ShipInstances(this.scene);
    this.effects = new Effects(this.scene, world, this.ships);
    this.warpFx = new WarpEffect(this.scene);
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
    for (const o of this.objects.values()) if (o.halo && o.entity.snap.celestial === 'star') o.halo.visible = q.starGlow;
    if (this.canvas.clientWidth) this.resize(this.canvas.clientWidth, this.canvas.clientHeight);
  }

  dispose(): void {
    this.disposed = true;
    this.stopEntities();
    this.sphere.dispose();
    for (const o of this.objects.values()) o.halo?.material.dispose();
    this.haloPlane.dispose();
    this.airMap.dispose();
    this.sunMap.dispose();
    this.sky.material.dispose();
    this.skyLights.geometry.dispose();
    this.skyLights.material.dispose();
    this.ships.disposeTrails();
    this.effects.dispose();
    this.stopQuality();
    this.warpFx.dispose();
    this.bloomPipeline?.dispose();
    this.envTex?.dispose();
  }

  async init(): Promise<void> {
    await this.renderer.init();
    if (this.disposed) return;
    setupLoaders(this.renderer);
    this.envTex = buildMetallicEnv(this.renderer, 'space');
    if (this.envTex) this.scene.environment = this.envTex;
    this.bloomPipeline = createBloomRenderer(this.renderer, this.scene, this.camera, 0.36, 0.32, 0.92);
    const device = renderingDevice(this.renderer);
    this.backend = device.backend;
    useGraphics.getState().reportDevice(device.gpu, device.backend);
    this.canvas.dataset.renderer = this.backend;
    this.stopEntities = this.world.onEntity((kind, e) => {
      if (kind === 'spawn') this.add(e);
      else {
        this.effects.remember(e);
        this.remove(e.snap.id);
      }
    });
    for (const e of this.world.entities.values()) this.add(e);
  }

  private skyName = '';

  setSkybox(name: string): void {
    this.skyName = name;
    void loadTextureReady(name).then((t) => {
      if (t && this.skyName === name) {
        this.sky.material.map=t;
        this.sky.material.needsUpdate=true;
        this.sky.visible=true;
      }
    });
  }

  resize(w: number, h: number): void {
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private add(e: WorldEntity): void {
    if (this.objects.has(e.snap.id)) return;
    const s = e.snap;
    // 矿带的半径表示导航范围，真正的矿石由 AsteroidField 分别绘制。
    if (s.celestial === 'asteroidBelt') return;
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
      const mat =
        s.celestial === 'star'
          ? new THREE.MeshBasicMaterial({ color: 0xffe2a0 })
          : new THREE.MeshStandardMaterial({ color: 0x455364, roughness: 0.92, metalness: 0.04, envMapIntensity: 0.22 });
      const body = new THREE.Mesh(this.sphere, mat);
      root.add(body);
      void loadTextureReady(s.visual).then((tex) => {
        if (!tex || this.objects.get(s.id) !== obj) return;
        mat.map = tex;
        mat.color.setHex(0xffffff);
        mat.needsUpdate = true;
      });
      const star = s.celestial === 'star';
      const atmoColor =
          s.visual.includes('熔岩') ? 0xff7842 :
          s.visual.includes('荒漠') ? 0xd9a066 :
          s.visual.includes('冰封') ? 0x8ce2ff :
          s.visual.includes('奥瑟里亚') ? 0x9c7cff :
          s.visual.includes('气态') || s.visual.includes('风暴') ? 0x72bddb :
          s.visual.includes('海洋') || s.visual.includes('类地') ? 0x4db8ff :
          0x6f8fa8;
      obj.halo = new THREE.Mesh(this.haloPlane, new THREE.MeshBasicMaterial({
        color: star ? 0xffdcac : atmoColor, map: star ? this.sunMap : this.airMap,
        transparent: true, opacity: star ? .72 : .32, blending: THREE.AdditiveBlending, depthWrite: false,
      }));
      obj.halo.visible = !star || this.quality.starGlow;
      root.add(obj.halo);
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
        if (!g || this.objects.get(s.id) !== obj) return;
        root.remove(placeholder);
        const model = instantiate(g, length);
        if (s.celestial==='stargate') {
          const lights:THREE.MeshStandardMaterial[]=[];
          model.traverse(node=>{
            const part = node as THREE.Mesh;
            if(!part.isMesh || !(part.material instanceof THREE.MeshStandardMaterial) || part.material.name!=='flux') return;
            const light=part.material.clone();
            part.material=light;
            lights.push(light);
          });
          obj.gateLights=lights;
        }
        root.add(model);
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
    o.gateLights?.forEach(m=>m.dispose());
    this.objects.delete(id);
    o.halo?.material.dispose();
  }

  /** 每帧：按相机原点摆放物体、更新光照和特效，然后渲染。 */
  render(camWorld: Vec3, lookDir: Vec3, up: Vec3, frameDt: number, flight: WarpFlight | null = null, reduced = !!useDesktop.getState().prefs.reducedMotion): void {
    this.camWorld = camWorld;
    this.camera.position.set(0, 0, 0);
    this.camera.up.set(up.x, up.y, up.z);
    this.camera.lookAt(lookDir.x, lookDir.y, lookDir.z);
    this.camera.updateMatrixWorld();

    let starRel: Vec3 | null = null;
    const motion = !reduced;
    const speed = motion ? flight?.speed ?? 0 : 0;
    this.skyLights.material.opacity = .8 * (1 - .94 * speed);
    this.sky.material.color.setHex(0x8595ad).multiplyScalar(1 - .82 * speed);
    const gateGlow = motion && this.quality.starGlow ? 1.8 + .48*Math.sin(performance.now()*.0017) : 1.15;
    for (const o of this.objects.values()) {
      const s = o.entity.snap;
      const wp = s.motion.pos;
      const rel = sub(wp, camWorld);
      const d = len(rel);
      if (s.celestial === 'star') starRel = rel;
      if (o.isCelestial) {
        const star = s.celestial === 'star';
        o.root.visible = d > o.radius || !flight;
        const ratio = skyRadius(o.radius, d, star);
        // 大天体的深度精度不足时，星点和光晕会穿过表面。按相同比例缩近，保留视角大小。
        const depth = Math.min(d, IMPOSTOR_DIST / (1 + ratio * 94));
        const k = depth / Math.max(d, 1);
        o.root.position.set(rel.x * k, rel.y * k, rel.z * k);
        o.root.scale.setScalar(ratio * depth);
        o.root.children[0].rotation.y += frameDt * .002;
        if (o.halo) {
          // 光晕平面与视线垂直，按球体切线修正半径。镜头不会进入大气壳。
          o.halo.quaternion.setFromUnitVectors(FORWARD, this.toCamera.set(-rel.x, -rel.y, -rel.z).normalize());
          o.halo.position.copy(this.toCamera).multiplyScalar(-1.2);
          o.halo.scale.setScalar((star ? 5 : 2.5) * (1 + ratio * 1.2) / Math.sqrt(1 - ratio * ratio));
        }
        continue;
      }
      if (d > FAR * 0.9) {
        o.root.visible = false;
        continue;
      }
      o.root.visible = true;
      if (o.gateLights) for (const m of o.gateLights) m.emissiveIntensity=gateGlow;
      o.root.position.set(rel.x, rel.y, rel.z);
    }
    if (starRel) {
      const d = norm(starRel);
      this.sun.position.set(d.x * 1000, d.y * 1000, d.z * 1000);
      this.sun.target.position.set(0, 0, 0);
      // 暗面冷蓝轮廓光始终在恒星反方向，突出金属装甲剪影
      this.rim.position.set(-d.x * 900, Math.max(240, -d.y * 600), -d.z * 900);
      this.rim.target.position.set(0, 0, 0);
    }
    // 近景补光随玩家座舰移动，保证暗面战舰装甲依然轮廓清晰
    const me = this.world.me();
    const p = me && renderPos(me.pred);
    if (p) {
      this.shipFill.position.set(p.x - camWorld.x + 80, p.y - camWorld.y + 110, p.z - camWorld.z + 90);
      this.shipFill.visible = true;
    } else {
      this.shipFill.visible = false;
    }
    const fovBoost = this.warpFx.update(flight, p ? dist(p, camWorld) : 0, reduced, this.quality.starGlow);
    const targetFov = 60 + fovBoost;
    if (this.camera.fov !== targetFov) {
      this.camera.fov = targetFov;
      this.camera.updateProjectionMatrix();
    }
    const streaks=this.quality.starGlow && motion;
    this.ships.update(camWorld, this.camera, this.canvas.clientHeight || 1, frameDt, streaks, speed);
    this.asteroids.update(camWorld, performance.now() / 1000);
    this.effects.update(camWorld, frameDt, this.camera, this.canvas.clientHeight || 1, reduced);
    if (this.bloomPipeline) this.bloomPipeline.render(this.quality.bloom && this.backend === 'WebGPU');
    else this.renderer.render(this.scene, this.camera);
  }

  /** 零分配世界坐标 → 屏幕像素投影（看不见时返回 false）。 */
  projectInto(world: Vec3, w: number, h: number, out: { x: number; y: number; depth: number }): boolean {
    const v = this._projV.set(world.x - this.camWorld.x, world.y - this.camWorld.y, world.z - this.camWorld.z);
    const d = v.length();
    if (d > IMPOSTOR_DIST) v.multiplyScalar(IMPOSTOR_DIST / d);
    v.project(this.camera);
    if (v.z > 1 || v.z < -1) return false;
    out.x = ((v.x + 1) * 0.5) * w;
    out.y = ((1 - v.y) * 0.5) * h;
    out.depth = d;
    return true;
  }

  /** 世界坐标 → 屏幕像素（看不见时返回 null）。 */
  project(world: Vec3, w: number, h: number): { x: number; y: number; depth: number } | null {
    const out = { x: 0, y: 0, depth: 0 };
    return this.projectInto(world, w, h, out) ? out : null;
  }

  /** 屏幕像素 → 世界方向（单位向量）。 */
  rayDir(x: number, y: number, w: number, h: number): Vec3 {
    const v = this._rayV.set((x / w) * 2 - 1, 1 - (y / h) * 2, 0.5).unproject(this.camera).normalize();
    return { x: v.x, y: v.y, z: v.z };
  }
}
