import * as THREE from 'three/webgpu';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { len, type Vec3 } from '@xj/shared/math/vec3';
import { renderPos } from '../net/prediction';
import type { WorldEntity } from '../state/world';
import { engineColor, enginePorts, loadModelLevel, modelLevels, weaponPorts } from './assets';
import { LightRibbons } from './lightRibbons';
import { DynamicInstances } from './dynamicInstances';
import { angleDiff } from './cameraController';
import { enhanceShipMaterials } from './environment';
import { lodLevel, nearestLoaded } from './lod';

/** 模型的一个网格：几何体、材质，以及“包围盒中心为原点、最长边 = 1”的局部变换。 */
interface Part {
  modelLength?: number;
  geometry: THREE.BufferGeometry;
  material: THREE.Material | THREE.Material[];
  local: THREE.Matrix4;
}

/** 同一模型同一级别的一批实例：每个网格一个 InstancedMesh。 */
interface Batch {
  parts: Part[];
  meshes: DynamicInstances[];
  capacity: number;
  n: number;
}

interface Entry {
  entity: WorldEntity;
  heading: THREE.Quaternion;
  yaw: number;
  pitch: number;
  oriented: boolean;
  /** 正在显示的级别（-1 = 只显示图标），调试和测量用 */
  level: number;
}

/** 一个模型的各级网格：undefined = 还没请求，null = 加载失败或不存在，'loading' = 加载中。 */
type LevelState = Part[] | null | 'loading' | undefined;

export interface ShipLodOptions {
  /** 阈值倍数：画质越低越大 */
  lodScale: number;
  /** 超过这个距离（m）的舰船不画模型 */
  drawDist: number;
}

const WARP_TINT = new THREE.Color(0x91ecff);

/** 把 glTF 拆成网格列表，并归一到“包围盒中心为原点、最长边 = 1”（与 instantiate 的缩放约定一致）。 */
function partsOf(gltf: GLTF): Part[] {
  const root = gltf.scene;
  enhanceShipMaterials(root);
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const longest = Math.max(size.x, size.y, size.z) || 1;
  const norm = new THREE.Matrix4().makeScale(1 / longest, 1 / longest, 1 / longest).multiply(new THREE.Matrix4().makeTranslation(-center.x, -center.y, -center.z));
  const parts: Part[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    parts.push({ geometry: mesh.geometry, material: mesh.material, local: norm.clone().multiply(mesh.matrixWorld), modelLength:longest });
  });
  return parts;
}

/**
 * 舰船和残骸的实例化渲染（《技术方案》2 章“实例化渲染”）：同一模型、同一 LOD 级别的所有实例合成一个 InstancedMesh，
 * 上百艘舰船只需要“模型种类 × 级别 × 网格数”次绘制。每帧按相机原点重写实例矩阵（与 SpaceScene 的相对坐标一致），
 * 并做视锥剔除和 LOD 选择。选中、悬停、血条都在 2D 标记层（Overlay）按实体坐标绘制，不依赖 3D 物体。
 */
export class ShipInstances {
  private readonly trails: LightRibbons;
  private readonly head = new THREE.Vector3();
  private readonly tail = new THREE.Vector3();
  private readonly tint = new THREE.Color();
  readonly root = new THREE.Group();
  private readonly entries = new Map<number, Entry>();
  private readonly models = new Map<string, LevelState[]>();
  private readonly batches = new Map<string, Batch>();
  private readonly placeholderMat = new THREE.MeshStandardMaterial({ color: 0x8a96a8, metalness: 0.3, roughness: 0.6 });
  private readonly shipPlaceholder: Part[] = [
    { geometry: new THREE.ConeGeometry(0.25, 1, 6).rotateX(Math.PI / 2), material: this.placeholderMat, local: new THREE.Matrix4() },
  ];
  private readonly wreckPlaceholder: Part[] = [
    { geometry: new THREE.OctahedronGeometry(0.5), material: this.placeholderMat, local: new THREE.Matrix4() },
  ];
  private readonly m = new THREE.Matrix4();
  private readonly tmp = new THREE.Matrix4();
  private readonly pos = new THREE.Vector3();
  private readonly scl = new THREE.Vector3();
  private readonly dir = new THREE.Vector3();
  private readonly angles = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly frustum = new THREE.Frustum();
  private readonly sphere = new THREE.Sphere();
  options: ShipLodOptions = { lodScale: 1, drawDist: 250_000 };
  /** 上一帧的统计：画了几个实例、各级数量、绘制批次数 */
  stats = { drawn: 0, icon: 0, culled: 0, byLevel: [0, 0, 0], batches: 0 };

  constructor(scene: THREE.Scene) {
    scene.add(this.root);
    this.trails=new LightRibbons(this.root,384);
  }

  disposeTrails(){
    this.trails.dispose();
  }

  has(id: number): boolean {
    return this.entries.has(id);
  }

  add(e: WorldEntity): void {
    if (this.entries.has(e.snap.id)) return;
    this.entries.set(e.snap.id, { entity: e, heading: new THREE.Quaternion(), yaw: 0, pitch: 0, oriented: false, level: 0 });
  }

  attitude(id: number) {
    return this.entries.get(id);
  }

  /** 同一拍内的多束光迹从各自的模型挂点起始。 */
  launchOffset(id: number, index: number): THREE.Vector3 | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    const { visual, radius } = entry.entity.snap;
    const ports = weaponPorts(visual);
    const level = this.models.get(visual)?.[entry.level];
    if (!ports?.length || !Array.isArray(level) || !level[0]?.modelLength) return null;
    const [x, y, z] = ports[index % ports.length];
    return new THREE.Vector3(x, y, z).multiplyScalar(2 * radius / level[0].modelLength).applyQuaternion(entry.heading);
  }

  remove(id: number): void {
    this.entries.delete(id);
  }

  /** 取模型第 level 级的网格；还没加载就开始加载并返回 undefined。 */
  private levels(visual: string): LevelState[] {
    let st = this.models.get(visual);
    if (!st) {
      st = new Array(Math.max(1, modelLevels(visual))).fill(undefined);
      this.models.set(visual, st);
    }
    return st;
  }

  private request(visual: string, level: number): void {
    const st = this.levels(visual);
    if (st[level] !== undefined) return;
    st[level] = 'loading';
    void loadModelLevel(visual, level).then((g) => {
      const parts = g ? partsOf(g) : [];
      st[level] = parts.length ? parts : null;
    });
  }

  private batch(key: string, parts: Part[]): Batch {
    let b = this.batches.get(key);
    if (!b) {
      b = { parts, meshes: [], capacity: 0, n: 0 };
      this.batches.set(key, b);
    }
    return b;
  }

  /** 按新容量重建这一批的 InstancedMesh（只在容量不够时发生，容量按 2 倍增长）。 */
  private grow(b: Batch, need: number): void {
    for (const m of b.meshes) {
      this.root.remove(m);
      m.dispose();
    }
    b.capacity = Math.max(16, need, b.capacity * 2);
    b.meshes = b.parts.map((p) => {
      const m = new DynamicInstances(p.geometry, p.material, b.capacity);
      this.root.add(m);
      return m;
    });
  }

  /**
   * 每帧：更新朝向、做视锥剔除、选 LOD、写实例矩阵。
   * camera 在原点（相对坐标）；viewportH 为画面高度（像素），用来把距离换算成屏幕大小。
   */
  update(camWorld: Vec3, camera: THREE.PerspectiveCamera, viewportH: number, frameDt: number, glow=true, warpSpeed=0): void {
    this.frustum.setFromProjectionMatrix(this.tmp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const focalPx = viewportH / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    const { lodScale, drawDist } = this.options;
    const stats = { drawn: 0, icon: 0, culled: 0, byLevel: [0, 0, 0], batches: 0 };
    for (const b of this.batches.values()) b.n = 0;
    const pending: [Batch, Vec3, THREE.Quaternion, number][] = [];
    for (const entry of this.entries.values()) {
      const s = entry.entity.snap;
      const wp = renderPos(entry.entity.pred);
      this.pos.set(wp.x - camWorld.x, wp.y - camWorld.y, wp.z - camWorld.z);
      const length = s.radius * 2;
      if (s.kind === 'ship') {
        const v = entry.entity.pred.vel;
        const speed = len(v);
        if (speed > 2) {
          // 水平偏航后再俯仰，保持舰体横轴水平。最短弧直接对准速度会在反向飞行时产生滚转。
          const horizontal = Math.hypot(v.x, v.z);
          const k = entry.oriented ? 1 - Math.exp(-frameDt * 5) : 1;
          if (horizontal > speed * .001) entry.yaw += angleDiff(Math.atan2(v.x, v.z), entry.yaw) * k;
          entry.pitch += (Math.atan2(v.y, horizontal) - entry.pitch) * k;
          entry.heading.setFromEuler(this.angles.set(-entry.pitch, entry.yaw, 0, 'YXZ'));
          entry.oriented = true;
        }
      }
      const d = this.pos.length();
      if (s.kind === 'ship' && d >= drawDist) {
        entry.level = -1;
        stats.icon++;
        continue;
      }
      const st = this.levels(s.visual);
      const want = lodLevel(d > 0 ? (length * focalPx) / d : Infinity, modelLevels(s.visual) || 1, lodScale);
      entry.level = want;
      if (want < 0) {
        stats.icon++;
        continue;
      }
      this.sphere.set(this.pos, length * 0.6);
      if (!this.frustum.intersectsSphere(this.sphere)) {
        stats.culled++;
        continue;
      }
      if (modelLevels(s.visual)) this.request(s.visual, want);
      const use = nearestLoaded(want, st.map((x) => Array.isArray(x)));
      const parts = use >= 0 ? (st[use] as Part[]) : s.kind === 'wreck' ? this.wreckPlaceholder : this.shipPlaceholder;
      const boost = entry.entity.pred.motion.state === 'warping' ? warpSpeed : 0;
      if ((glow || boost>0) && s.kind==='ship' && want<=1 && parts[0]?.modelLength) {
        const speed=len(entry.entity.pred.vel);
        const ports=enginePorts(s.visual);
        if (ports && speed>2) {
          const throttle=Math.min(1,speed/Math.max(75,length*.65));
          this.tint.setHex(engineColor(s.visual)).lerp(WARP_TINT,boost);
          const trailLength = Math.min(length * (.05 + .46 * throttle + .56 * boost), d * .52);
          this.dir.set(0, 0, -trailLength).applyQuaternion(entry.heading);
          for (const [x,y,z] of ports) {
            this.head.set(x,y,z).multiplyScalar(length/parts[0].modelLength).applyQuaternion(entry.heading).add(this.pos);
            this.tail.copy(this.head).add(this.dir);
            this.trails.add(this.head,this.tail,length*(x===0?.036:.022),this.tint,throttle*(2.4+boost));
          }
        }
      }
      const key = use >= 0 ? `${s.visual}#${use}` : `#placeholder:${s.kind}`;
      const b = this.batch(key, parts);
      pending.push([b, wp, entry.heading, length]);
      b.n++;
      stats.drawn++;
      stats.byLevel[Math.max(0, use)]++;
    }
    for (const b of this.batches.values()) {
      if (b.n > b.capacity) this.grow(b, b.n);
      b.n = 0;
    }
    for (const [b, wp, heading, length] of pending) {
      this.pos.set(wp.x - camWorld.x, wp.y - camWorld.y, wp.z - camWorld.z);
      this.m.compose(this.pos, heading, this.scl.setScalar(length));
      for (let k = 0; k < b.meshes.length; k++) b.meshes[k].setMatrixAt(b.n, this.tmp.multiplyMatrices(this.m, b.parts[k].local));
      b.n++;
    }
    for (const b of this.batches.values()) {
      for (const m of b.meshes) m.publish(b.n);
      if (b.n) stats.batches += b.meshes.length;
    }
    this.trails.flush();
    this.stats = stats;
  }
}
