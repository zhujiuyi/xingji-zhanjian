import * as THREE from 'three/webgpu';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { loadConfigPack, oreTextureName } from '@xj/shared/config/pack';
import { MsgType, type AsteroidUpdatePayload } from '@xj/shared/protocol/messages';
import type { Vec3 } from '@xj/shared/math/vec3';
import { baseOreKey, depositKind } from '@xj/shared/resource/config';
import { conn } from '../game/actions';
import type { World, WorldEntity } from '../state/world';
import { world as globalWorld } from '../state/world';
import { applyAsteroidUpdates, asteroidFade, asteroidOre, asteroidRotation } from '../ui/mining';
import { loadModel, loadTexture } from './assets';
import { gasCloudParts } from './resourceAssets';

const pack = loadConfigPack();

/** 超过这个距离的小行星不画（半径最多 1.2 km，再远只剩几个像素）。 */
const DRAW_DIST = 600_000;

let wired = false;

/** 接上 AsteroidUpdate 推送：只改快照里的储量，不动模型（任务 10）。重复调用只接一次。 */
export function installAsteroidUpdates(): void {
  if (wired) return;
  wired = true;
  conn.on(MsgType.AsteroidUpdate, (p) => applyAsteroidUpdates(globalWorld.entities, p as AsteroidUpdatePayload));
}

/** 模型的一个网格：几何体、材质，以及“模型原点居中、最长边 = 2”的局部变换（实例缩放取小行星半径）。 */
interface Part {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  local: THREE.Matrix4;
}

/** 同一模型 + 同一矿种的一批小行星，合成 InstancedMesh 绘制。 */
interface Batch {
  visual: string;
  ore: string;
  ids: number[];
  parts: Part[];
  meshes: THREE.InstancedMesh[];
  capacity: number;
}

interface Member {
  entity: WorldEntity;
  batch: Batch;
  rot: THREE.Quaternion;
}

interface Fade {
  member: Member;
  /** 开始淡出时的 星系|停靠站：换星系或停靠后直接丢弃，不在新场景里留残影 */
  scope: string;
  start: number;
  obj: THREE.Group | null;
  materials: THREE.Material[];
}

const ID = new THREE.Matrix4();

/** 矿种材质：矿种贴图（矿种_<名>），缺图时用岩石灰；法线贴图沿用模型自带的。 */
function oreMaterial(ore: string, base?: THREE.Material): THREE.Material {
  const resources = pack.resourceCatalog;
  const kind = resources ? depositKind(resources, ore) : 'ore';
  if (kind === 'ice' && base) return base;
  const tex = kind === 'ore' ? loadTexture(oreTextureName(pack, resources ? baseOreKey(resources, ore) : ore)) : null;
  const b = base as THREE.MeshStandardMaterial | undefined;
  return new THREE.MeshStandardMaterial({
    map: tex ?? b?.map ?? undefined,
    normalMap: b?.normalMap ?? undefined,
    color: tex || b?.map ? 0xffffff : kind === 'ice' ? 0xb5e0f6 : 0x7d7468,
    roughness: 0.95,
    metalness: 0.05,
  });
}

/** 把 glTF 拆成网格列表，并把整个模型归一到“包围盒中心为原点、最长边 = 2”。 */
function partsOf(gltf: GLTF, ore: string): Part[] {
  const root = gltf.scene;
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const longest = Math.max(size.x, size.y, size.z) || 1;
  const norm = new THREE.Matrix4().makeScale(2 / longest, 2 / longest, 2 / longest).multiply(new THREE.Matrix4().makeTranslation(-center.x, -center.y, -center.z));
  const parts: Part[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const base = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    parts.push({ geometry: mesh.geometry, material: oreMaterial(ore, base), local: norm.clone().multiply(mesh.matrixWorld) });
  });
  return parts;
}

/**
 * 小行星渲染（M2 计划任务 10）：`小行星_圆 / 尖 / 长` 三个模型按“模型 + 矿种”分批，用 InstancedMesh 合批绘制，
 * 按快照的 radius 缩放、按编号取固定朝向。储量变化不重建模型；采空（同一星系里消失）时单独拿出来淡出。
 * 每帧按相机原点重写实例矩阵（与 SpaceScene 的相对坐标一致）。
 */
export class AsteroidField {
  readonly root = new THREE.Group();
  private readonly batches = new Map<string, Batch>();
  private readonly members = new Map<number, Member>();
  private fades: Fade[] = [];
  private readonly placeholder = new THREE.IcosahedronGeometry(1, 1);
  private readonly m = new THREE.Matrix4();
  private readonly tmp = new THREE.Matrix4();
  private readonly pos = new THREE.Vector3();
  private readonly scl = new THREE.Vector3();
  /** 最远绘制距离（m），随画质档位变化 */
  drawDist = DRAW_DIST;

  constructor(
    scene: THREE.Scene,
    private readonly world: World,
  ) {
    scene.add(this.root);
  }

  has(id: number): boolean {
    return this.members.has(id);
  }

  private scope(): string {
    return `${this.world.systemName}|${this.world.dockedStationId ?? ''}`;
  }

  add(e: WorldEntity): void {
    const s = e.snap;
    if (this.members.has(s.id)) return;
    const ore = asteroidOre(s);
    const key = `${s.visual}|${ore}`;
    let b = this.batches.get(key);
    if (!b) {
      b = this.createBatch(s.visual, ore);
      this.batches.set(key, b);
    }
    const [x, y, z, w] = asteroidRotation(s.id);
    this.members.set(s.id, { entity: e, batch: b, rot: new THREE.Quaternion(x, y, z, w) });
    b.ids.push(s.id);
    if (b.ids.length > b.capacity) this.rebuild(b, Math.max(16, b.capacity * 2));
  }

  /** 移除：同一星系内的消失（采空）先登记淡出，下一帧确认场景没变再真正画淡出。 */
  remove(id: number): void {
    const mem = this.members.get(id);
    if (!mem) return;
    this.members.delete(id);
    const ids = mem.batch.ids;
    const i = ids.indexOf(id);
    if (i >= 0) {
      ids[i] = ids[ids.length - 1];
      ids.pop();
    }
    this.fades.push({ member: mem, scope: this.scope(), start: -1, obj: null, materials: [] });
  }

  private createBatch(visual: string, ore: string): Batch {
    const gas = pack.resourceCatalog ? gasCloudParts(pack.resourceCatalog, ore) : null;
    const b: Batch = { visual, ore, ids: [], parts: gas ?? [{ geometry: this.placeholder, material: oreMaterial(ore), local: ID.clone() }], meshes: [], capacity: 0 };
    this.rebuild(b, 16);
    if (gas) return b;
    void loadModel(visual).then((g) => {
      if (!g) return;
      const parts = partsOf(g, ore);
      if (!parts.length) return;
      b.parts = parts;
      this.rebuild(b, b.capacity);
    });
    return b;
  }

  /** 按新容量重建这一批的 InstancedMesh（只在容量不够或模型加载完成时发生）。 */
  private rebuild(b: Batch, capacity: number): void {
    for (const m of b.meshes) {
      this.root.remove(m);
      m.dispose();
    }
    b.capacity = capacity;
    b.meshes = b.parts.map((p) => {
      const m = new THREE.InstancedMesh(p.geometry, p.material, capacity);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.frustumCulled = false; // 实例每帧移动，包围球不可靠
      m.count = 0;
      this.root.add(m);
      return m;
    });
  }

  /** 一颗小行星的实例矩阵（不含网格局部变换）；太远返回 false。 */
  private compose(mem: Member, camWorld: Vec3, scaleK = 1): boolean {
    const p = mem.entity.snap.motion.pos;
    this.pos.set(p.x - camWorld.x, p.y - camWorld.y, p.z - camWorld.z);
    if (this.pos.length() > this.drawDist) return false;
    this.m.compose(this.pos, mem.rot, this.scl.setScalar(mem.entity.snap.radius * scaleK));
    return true;
  }

  /** 每帧：写实例矩阵、推进淡出。 */
  update(camWorld: Vec3, nowSec: number): void {
    for (const b of this.batches.values()) {
      let n = 0;
      for (const id of b.ids) {
        const mem = this.members.get(id);
        if (!mem || !this.compose(mem, camWorld)) continue;
        for (let k = 0; k < b.meshes.length; k++) b.meshes[k].setMatrixAt(n, this.tmp.multiplyMatrices(this.m, b.parts[k].local));
        n++;
      }
      for (const m of b.meshes) {
        m.count = n;
        m.instanceMatrix.needsUpdate = true;
      }
    }
    if (this.fades.length) this.updateFades(camWorld, nowSec);
  }

  private updateFades(camWorld: Vec3, nowSec: number): void {
    const scope = this.scope();
    const keep: Fade[] = [];
    for (const f of this.fades) {
      if (f.scope !== scope) {
        this.dropFade(f); // 换星系、停靠：整批移除，不是采空
        continue;
      }
      if (f.start < 0) {
        f.start = nowSec;
        const g = new THREE.Group();
        for (const p of f.member.batch.parts) {
          const mat = p.material.clone();
          mat.transparent = true;
          mat.depthWrite = false;
          f.materials.push(mat);
          const mesh = new THREE.Mesh(p.geometry, mat);
          mesh.matrixAutoUpdate = false;
          mesh.matrix.copy(p.local);
          g.add(mesh);
        }
        g.matrixAutoUpdate = false;
        this.root.add(g);
        f.obj = g;
      }
      const a = asteroidFade(nowSec - f.start);
      if (a.done) {
        this.dropFade(f);
        continue;
      }
      for (const mat of f.materials) mat.opacity = a.opacity;
      if (this.compose(f.member, camWorld, a.scale)) {
        f.obj!.visible = true;
        f.obj!.matrix.copy(this.m);
        f.obj!.matrixWorldNeedsUpdate = true;
      } else f.obj!.visible = false;
      keep.push(f);
    }
    this.fades = keep;
  }

  private dropFade(f: Fade): void {
    if (f.obj) this.root.remove(f.obj);
    for (const m of f.materials) m.dispose();
  }
}
