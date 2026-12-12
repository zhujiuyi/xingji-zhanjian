import * as THREE from 'three/webgpu';
import { loadStarMap, STAR_KIND_NAME, type PlanetKind, type StarMap, type SystemDef } from '@xj/shared/world/starMap';
import { useUi } from '../state/store';
import { MapCamera, type V3 } from './mapCamera';
import { INTERIOR_RADIUS, MAP_FOV, screenFraction, zoomLevel } from './levels';
import { BAND_COLORS, factionBorders, OWNER_COLORS, regionShapes, ringColor, STAR_COLORS, type RegionShape } from './mapLogic';
import { useMapUi } from './mapState';
import { useStructures } from '../ui/structure/structureState';
import { world } from '../state/world';
import { MapLabels } from './mapLabels';
import { systemLord, territoryColor } from './territoryMap';
import { controllerStyle, useTerritoryMap } from './territoryState';

/** 3D 时把竖直方向放大一点，层次更明显。 */
const Z_EXAG = 1.5;
/** 星系色块半径（ly）。每个星系一块，合起来就是星域的形状。 */
const BLOB_RADIUS = 6.4;

function skyTexture(){
  if(typeof document==='undefined')return null;
  const c=document.createElement('canvas');
  c.width=1536;c.height=960;
  const g=c.getContext('2d')!;
  const glow=g.createRadialGradient(760,480,0,760,480,870);
  glow.addColorStop(0,'#0f2538');
  glow.addColorStop(.63,'#081421');
  glow.addColorStop(1,'#03080f');
  g.fillStyle=glow;g.fillRect(0,0,c.width,c.height);
  let seed=153;
  const rand=()=> (seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296;
  for(let i=0;i<1950;i++){
    const r=.3+rand()**6*1.2;
    g.fillStyle='rgba(171,206,231,'+(.16+rand()*.45)+')';
    g.fillRect(rand()*c.width,rand()*c.height,r,r);
  }
  const texture=new THREE.CanvasTexture(c);
  texture.colorSpace=THREE.SRGBColorSpace;
  return texture;
}

/** Soft fields blend adjacent systems. The grid is fixed to the galactic plane. */
function fieldTexture() {
  const data = new Uint8Array(64 * 64 * 4);
  for (let y=0;y<64;y++) for(let x=0;x<64;x++){
    const r = Math.hypot(x-31.5,y-31.5)/31.5;
    data.set([255,255,255,Math.round(255*Math.max(0,1-r*r)**2.4)],(y*64+x)*4);
  }
  const t=new THREE.DataTexture(data,64,64);
  t.magFilter=THREE.LinearFilter;
  t.needsUpdate=true;
  return t;
}

function coordinatePlane(radius:number) {
  const lines:number[]=[];
  const arc=(r:number,t:number)=>[Math.sin(t)*r,-.65,Math.cos(t)*r];
  const tau=Math.PI*2;
  for(let r=10;r<=radius*1.1;r+=10) {
    for(let i=0;i<192;i++)lines.push(...arc(r,tau*i/192),...arc(r,tau*(i+1)/192));
  }
  for(let i=0;i<48;i++){
    const t=tau*i/48;
    lines.push(...arc(i%4===0?3:radius*.94,t),...arc(radius*1.06,t));
  }
  const geometry=new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(lines,3));
  return new THREE.LineSegments(geometry,new THREE.LineBasicMaterial({color:0x4d809b,depthWrite:false,transparent:true,opacity:.14,toneMapped:false}));
}

const PLANET_COLORS: Record<PlanetKind, string> = {
  terran: '#5FA8D3',
  ocean: '#2E7FD9',
  rock: '#9A8F84',
  desert: '#D9B26F',
  ice: '#CFE8F5',
  lava: '#E2553A',
  gas: '#D9A46A',
  storm: '#8FA6C9',
  relic: '#B58CFF',
};

export type InteriorKind = 'star' | 'planet' | 'gate' | 'station' | 'structure';

export interface InteriorObj {
  kind: InteriorKind;
  /** 星系 / 星球 / 星门 / 空间站编号 */
  id: number;
  name: string;
  /** 相对星系中心的位置（场景坐标） */
  local: V3;
  /** 星门的目标星系 */
  destSystemId?: number;
  sx: number;
  sy: number;
  visible: boolean;
}

export interface MapRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const tmpV = new THREE.Vector3();
const tmpM = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpS = new THREE.Vector3();
const tmpC = new THREE.Color();

/**
 * 地图场景（星图与战略地图共用，6 章）：星系节点和外圈用 InstancedMesh、星门连线和势力边界用 LineSegments 合批；
 * 名称等文字由 MapLabels 画在一张 2D 画布上。坐标：场景单位 ly，(东, 上, −北)。
 */
export class MapScene {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(MAP_FOV, 1, 0.05, 3000);
  readonly cam = new MapCamera();
  readonly map: StarMap = loadStarMap();
  readonly systems: SystemDef[];
  readonly sysIndex = new Map<number, number>();
  readonly regions: RegionShape[];
  readonly regionById = new Map<number, RegionShape>();
  readonly borders: ReturnType<typeof factionBorders>;
  /** 每个星系当前的场景坐标 */
  readonly pos: Float32Array;
  /** 屏幕坐标（相对地图视口左上角，像素）和是否在相机前方 */
  readonly sx: Float32Array;
  readonly sy: Float32Array;
  readonly sv: Uint8Array;
  readonly tints: string[] = [];
  private readonly grid: THREE.LineSegments;
  readonly rx: Float32Array;
  readonly ry: Float32Array;
  readonly rv: Uint8Array;
  viewW = 1;
  viewH = 1;
  /** 节点在屏幕上的大致半径（像素） */
  nodePx = 4;
  interiorObjs: InteriorObj[] = [];
  interiorFor: number | null = null;
  private structureViews=useStructures.getState().views;
  private structureVersion=-1;

  private flatK = 0;
  private posFlatK = -1;
  private nodeScale = 0;
  private hiddenIndex = -1;
  private colorKey = '';
  private readonly cores: THREE.InstancedMesh;
  private readonly rings: THREE.InstancedMesh;
  private readonly blobs: THREE.InstancedMesh;
  private readonly gateLines: THREE.LineSegments;
  private readonly gatePairs: [number, number][] = [];
  private readonly borderLines: THREE.LineSegments;
  private readonly bg: THREE.Mesh;
  private interior: THREE.Group | null = null;
  private readonly blobMat: THREE.MeshBasicMaterial;
  private readonly gateMat: THREE.LineBasicMaterial;
  private readonly borderMat: THREE.LineBasicMaterial;
  // 星系内部共用的几何体和材质
  private readonly gSphere = new THREE.SphereGeometry(1, 20, 12);
  private readonly gOcta = new THREE.OctahedronGeometry(1);
  private readonly gBox = new THREE.BoxGeometry(1, 1, 1);
  private readonly gCircle: THREE.BufferGeometry;
  private readonly mats = new Map<string, THREE.MeshBasicMaterial>();
  private readonly orbitMat = new THREE.LineBasicMaterial({ color: 0x3a4452, transparent: true, opacity: 0.8 });

  constructor() {
    this.systems = Object.values(this.map.systems).sort((a, b) => a.id - b.id);
    this.systems.forEach((s, i) => this.sysIndex.set(s.id, i));
    this.regions = regionShapes(this.map);
    for (const r of this.regions) this.regionById.set(r.id, r);
    this.borders = factionBorders(this.map);
    this.grid = coordinatePlane(this.borders.outer);
    this.scene.add(this.grid);
    const n = this.systems.length;
    this.pos = new Float32Array(n * 3);
    this.sx = new Float32Array(n);
    this.sy = new Float32Array(n);
    this.sv = new Uint8Array(n);
    this.rx = new Float32Array(this.regions.length);
    this.ry = new Float32Array(this.regions.length);
    this.rv = new Uint8Array(this.regions.length);

    // 背景（挂在相机上，叠画时盖住太空场景）
    this.bg = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map:skyTexture(), depthTest: false, depthWrite: false, toneMapped:false }),
    );
    this.bg.renderOrder = -1000;
    this.bg.frustumCulled = false;
    this.bg.position.set(0, 0, -1);
    this.camera.add(this.bg);
    this.scene.add(this.camera);

    // 星域色块：每个星系一块半透明圆盘
    this.blobMat = new THREE.MeshBasicMaterial({map:fieldTexture(), transparent:true, opacity:.22,depthWrite:false,side:THREE.DoubleSide,blending:THREE.AdditiveBlending });
    this.blobs = new THREE.InstancedMesh(new THREE.CircleGeometry(1, 32).rotateX(-Math.PI / 2), this.blobMat, n);
    this.blobs.renderOrder = -10;
    this.blobs.frustumCulled = false;
    this.scene.add(this.blobs);

    // 节点内核（恒星类型）和外圈（数据层 / 领土）
    this.cores = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 1), new THREE.MeshBasicMaterial(), n);
    this.rings = new THREE.InstancedMesh(
      new THREE.RingGeometry(1.56, 1.85, 28).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, toneMapped:false }),
      n,
    );
    this.cores.frustumCulled = false;
    this.rings.frustumCulled = false;
    this.scene.add(this.cores);
    this.scene.add(this.rings);
    for (let i = 0; i < n; i++) {
      this.cores.setColorAt(i, tmpC.set(STAR_COLORS[this.systems[i].star]));
      this.rings.setColorAt(i, tmpC.set('#30A46C'));
      this.blobs.setColorAt(i, tmpC.set('#30A46C'));
    }

    // 星门连线（每对星门一条）
    for (const g of Object.values(this.map.gates)) {
      if (g.id > g.destGateId) continue;
      const a = this.sysIndex.get(g.systemId);
      const b = this.sysIndex.get(g.destSystemId);
      if (a != null && b != null) this.gatePairs.push([a, b]);
    }
    const gGeo = new THREE.BufferGeometry();
    gGeo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(this.gatePairs.length * 6), 3));
    this.gateMat = new THREE.LineBasicMaterial({ color: 0x6299b6, transparent: true, opacity: 0.7, depthWrite: false });
    this.gateLines = new THREE.LineSegments(gGeo, this.gateMat);
    this.gateLines.frustumCulled = false;
    this.scene.add(this.gateLines);

    // 势力边界：从万象星域外沿到星图外沿的射线
    const bPos: number[] = [];
    for (const a of this.borders.angles) {
      const c = Math.cos(a);
      const s = Math.sin(a);
      bPos.push(c * this.borders.inner, 0, -s * this.borders.inner, c * this.borders.outer, 0, -s * this.borders.outer);
    }
    const bGeo = new THREE.BufferGeometry();
    bGeo.setAttribute('position', new THREE.Float32BufferAttribute(bPos, 3));
    this.borderMat = new THREE.LineBasicMaterial({ color: 0x9aa4b2, transparent: true, opacity: 0.45, depthWrite: false });
    this.borderLines = new THREE.LineSegments(bGeo, this.borderMat);
    this.borderLines.frustumCulled = false;
    this.scene.add(this.borderLines);

    // 轨道圆（单位圆，XZ 平面）
    const circle: number[] = [];
    for (let i = 0; i < 96; i++) {
      const a = (i / 96) * Math.PI * 2;
      circle.push(Math.cos(a), 0, Math.sin(a));
    }
    this.gCircle = new THREE.BufferGeometry();
    this.gCircle.setAttribute('position', new THREE.Float32BufferAttribute(circle, 3));

    this.relayout();
    this.cam.snap();
  }

  /** 按 2D / 3D 压平程度重算星系位置和星门连线。 */
  private relayout(): void {
    this.posFlatK = this.flatK;
    const zk = Z_EXAG * (1 - this.flatK);
    for (let i = 0; i < this.systems.length; i++) {
      const p = this.systems[i].pos;
      this.pos[i * 3] = p.x;
      this.pos[i * 3 + 1] = p.z * zk;
      this.pos[i * 3 + 2] = -p.y;
    }
    const attr = this.gateLines.geometry.getAttribute('position') as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    this.gatePairs.forEach(([a, b], k) => {
      arr.set(this.pos.subarray(a * 3, a * 3 + 3), k * 6);
      arr.set(this.pos.subarray(b * 3, b * 3 + 3), k * 6 + 3);
    });
    attr.needsUpdate = true;
    this.nodeScale = -1;
  }

  /** 离星图坐标 (x, y)（东, 北）最近的星系下标。 */
  nearestSystemIndex(x: number, y: number): number {
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < this.systems.length; i++) {
      const p = this.systems[i].pos;
      const d = (p.x - x) ** 2 + (p.y - y) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best;
  }

  /** 星系的场景坐标。 */
  systemPos(id: number): V3 {
    const i = this.sysIndex.get(id);
    if (i == null) return { x: 0, y: 0, z: 0 };
    return { x: this.pos[i * 3], y: this.pos[i * 3 + 1], z: this.pos[i * 3 + 2] };
  }

  /** 星域中心的场景坐标。 */
  regionPos(r: RegionShape): V3 {
    return { x: r.cx, y: r.cz * Z_EXAG * (1 - this.flatK), z: -r.cy };
  }

  private mat(color: string, extra?: THREE.MeshBasicMaterialParameters): THREE.MeshBasicMaterial {
    const key = color + (extra ? JSON.stringify(extra) : '');
    let m = this.mats.get(key);
    if (!m) {
      m = new THREE.MeshBasicMaterial({ color, ...extra });
      this.mats.set(key, m);
    }
    return m;
  }

  /** 星系内部示意图（6.2：恒星、按轨道示意的星球、星门、空间站，不按真实比例）。 */
  private buildInterior(sysId: number | null): void {
    if (this.interior) this.scene.remove(this.interior);
    this.interior = null;
    this.interiorObjs = [];
    this.interiorFor = sysId;
    if (sysId == null) return;
    const map = this.map;
    const sys = map.systems[sysId];
    if (!sys) return;
    const g = new THREE.Group();
    const R = INTERIOR_RADIUS;
    const objs: InteriorObj[] = [];
    const add = (o: Omit<InteriorObj, 'sx' | 'sy' | 'visible'>) => objs.push({ ...o, sx: 0, sy: 0, visible: false });

    const star = new THREE.Mesh(this.gSphere, this.mat(STAR_COLORS[sys.star]));
    star.scale.setScalar(R * 0.08);
    g.add(star);
    const glow = new THREE.Mesh(
      this.gSphere,
      this.mat(STAR_COLORS[sys.star], { transparent: true, opacity: 0.22, depthWrite: false, blending: THREE.AdditiveBlending }),
    );
    glow.scale.setScalar(R * 0.16);
    g.add(glow);
    add({ kind: 'star', id: sys.id, name: `${sys.name}（${STAR_KIND_NAME[sys.star]}）`, local: { x: 0, y: 0, z: 0 } });

    const planets = sys.planetIds.map((id) => map.planets[id]).filter(Boolean);
    const maxOrbit = Math.max(1, ...planets.map((p) => p.orbit));
    const orbitR = (o: number) => R * (0.22 + 0.74 * (maxOrbit <= 1 ? 0.5 : (o - 1) / (maxOrbit - 1)));
    const planetLocal = new Map<number, V3>();
    for (const p of planets) {
      const r = orbitR(p.orbit);
      const a = Math.atan2(p.pos.z, p.pos.x);
      const local = { x: Math.cos(a) * r, y: 0, z: Math.sin(a) * r };
      planetLocal.set(p.id, local);
      const orbit = new THREE.LineLoop(this.gCircle, this.orbitMat);
      orbit.scale.setScalar(r);
      g.add(orbit);
      const m = new THREE.Mesh(this.gSphere, this.mat(PLANET_COLORS[p.type]));
      m.scale.setScalar(R * (p.type === 'gas' || p.type === 'storm' ? 0.04 : 0.028));
      m.position.set(local.x, local.y, local.z);
      g.add(m);
      add({ kind: 'planet', id: p.id, name: p.name, local });
    }
    for (const gid of sys.gateIds) {
      const gate = map.gates[gid];
      if (!gate) continue;
      const a = Math.atan2(gate.pos.z, gate.pos.x);
      const local = { x: Math.cos(a) * R * 1.12, y: 0, z: Math.sin(a) * R * 1.12 };
      const m = new THREE.Mesh(this.gOcta, this.mat('#6FB7FF'));
      m.scale.setScalar(R * 0.03);
      m.position.set(local.x, local.y, local.z);
      g.add(m);
      add({ kind: 'gate', id: gate.id, name: `星门 → ${map.systems[gate.destSystemId]?.name ?? ''}`, local, destSystemId: gate.destSystemId });
    }
    for (const sid of sys.stationIds) {
      const st = map.stations[sid];
      if (!st) continue;
      // 摆在离它最近的星球旁边
      let near: V3 | null = null;
      let best = Infinity;
      for (const p of planets) {
        const d = Math.hypot(p.pos.x - st.pos.x, p.pos.y - st.pos.y, p.pos.z - st.pos.z);
        if (d < best) {
          best = d;
          near = planetLocal.get(p.id)!;
        }
      }
      let local: V3;
      if (near) {
        const len = Math.hypot(near.x, near.z) || 1;
        local = { x: near.x + (near.x / len) * R * 0.09, y: R * 0.04, z: near.z + (near.z / len) * R * 0.09 };
      } else {
        const a = Math.atan2(st.pos.z, st.pos.x);
        local = { x: Math.cos(a) * R * 0.5, y: 0, z: Math.sin(a) * R * 0.5 };
      }
      const m = new THREE.Mesh(this.gBox, this.mat('#E6EAF0'));
      m.scale.setScalar(R * 0.032);
      m.position.set(local.x, local.y, local.z);
      g.add(m);
      add({ kind: 'station', id: st.id, name: st.name, local });
    }
    const markers=new Map<number,{name:string;planet:number|undefined}>();
    for(const v of Object.values(this.structureViews)){
      if(v.systemId===sysId)markers.set(v.id,{name:v.name,planet:v.planetId});
    }
    if(useUi.getState().location?.systemId===sysId)for(const e of world.entities.values()){
      const s=e.snap;
      if(!s.structure||markers.has(s.structure.structureId))continue;
      const closest=[...planets].sort((a,b)=>Math.hypot(a.pos.x-s.motion.pos.x,a.pos.z-s.motion.pos.z)-Math.hypot(b.pos.x-s.motion.pos.x,b.pos.z-s.motion.pos.z))[0];
      markers.set(s.structure.structureId,{name:s.name,planet:closest?.id});
    }
    const next=new Map<number|undefined,number>();
    for(const [id,v] of markers){
      const anchor=v.planet==null?null:planetLocal.get(v.planet),index=next.get(v.planet)??0;
      next.set(v.planet,index+1);
      const a=index*2.4,local={x:(anchor?.x??0)+Math.cos(a)*R*.08,y:R*.07,z:(anchor?.z??0)+Math.sin(a)*R*.08};
      const mesh=new THREE.Mesh(this.gBox,this.mat('#81c5f5'));
      mesh.scale.setScalar(R*.025);mesh.position.set(local.x,local.y,local.z);g.add(mesh);
      add({kind:'structure',id,name:v.name,local});
    }
    this.interior = g;
    this.interiorObjs = objs;
    this.scene.add(g);
  }

  /** 安全区 / 归属 / 资产颜色改变时重写外圈和色块颜色。 */
  private updateColors(): void {
    const ms = useMapUi.getState();
    const mode = useUi.getState().windows.map === 'strategic' ? 'strategic' : 'nav';
    const terr = useTerritoryMap.getState();
    // 战略地图和“封地领主”数据层：外圈按封地持有方着色（M5 任务 18）
    const byHolder = mode === 'strategic' || ms.layer === 'territory';
    const key = `${mode}|${ms.layer}|${ms.assetsVersion}|${ms.layerVersion}|${byHolder ? terr.version : 0}|${mode === 'strategic' ? terr.control.size : 0}`;
    if (key === this.colorKey) return;
    this.colorKey = key;
    for (let i = 0; i < this.systems.length; i++) {
      const s = this.systems[i];
      const ring = byHolder ? territoryColor(systemLord(terr.lookup, this.map, s)) : ringColor(this.map, s, mode, ms.layer, ms.assets.get(s.id) ?? 0, { v: ms.layerValues.get(s.id), max: ms.layerMax });
      this.rings.setColorAt(i, tmpC.set(ring));
      this.tints[i]=ring;
      const r = this.regionById.get(s.regionId);
      // 战略模式：色块按领土控制层的控制者（M6 任务 14；没加载时按开服归属）
      const ctl = terr.control.get(s.id);
      const blob = mode === 'strategic' ? (ctl ? controllerStyle(ctl.controller).color : OWNER_COLORS[r?.owner ?? 'none']) : BAND_COLORS[r?.band ?? 'high'];
      this.blobs.setColorAt(i, tmpC.set(blob));
    }
    this.rings.instanceColor!.needsUpdate = true;
    this.blobs.instanceColor!.needsUpdate = true;
  }

  /** 每帧：相机、层级、位置、颜色、投影。返回本帧层级。 */
  frame(dt: number, w: number, h: number): void {
    this.viewW = w;
    this.viewH = h;
    const ms = useMapUi.getState();
    const cam = this.cam;
    cam.setFlat(ms.flat);
    cam.update(dt);

    // 层级判定（按目标值，飞行途中不会来回跳）
    const gt = cam.goalTarget;
    let level = ms.level;
    let regionId = ms.regionId;
    if (level === 'system' && ms.regionId != null) {
      const r = this.regionById.get(ms.regionId)!;
      level = zoomLevel('system', screenFraction(r.radius * 2, cam.goalDistance), cam.goalDistance);
    }
    if (level !== 'system') {
      // 相机所对的星域 = 离画面中心最近的星系所在星域（星域范围互相交错，按中心点判断不准）
      let r = this.regionById.get(this.systems[this.nearestSystemIndex(gt.x, -gt.z)].regionId);
      // 刚双击进入的星域：画面中心还在它的中心附近时保持不变
      const keep = ms.regionId != null ? this.regionById.get(ms.regionId) : undefined;
      if (keep && keep !== r && Math.hypot(keep.cx - gt.x, keep.cy + gt.z) < keep.radius * 0.5) r = keep;
      const frac = r ? screenFraction(r.radius * 2, cam.goalDistance) : 0;
      level = zoomLevel(level, frac, cam.goalDistance);
      regionId = level === 'region' ? (r?.id ?? null) : null;
    }
    if (level !== ms.level || regionId !== ms.regionId || (level !== 'system' && ms.interiorId != null)) {
      ms.set({ level, regionId, interiorId: level === 'system' ? ms.interiorId : null });
    }
    const interiorId = level === 'system' ? useMapUi.getState().interiorId : null;
    const structures=useStructures.getState().views;
    if(interiorId!==this.interiorFor || interiorId!=null&&(structures!==this.structureViews||world.structureVersion!==this.structureVersion)){
      this.structureViews=structures;this.structureVersion=world.structureVersion;this.buildInterior(interiorId);
    }

    // 2D / 3D 压平动画
    const flatGoal = ms.flat ? 1 : 0;
    this.flatK += (flatGoal - this.flatK) * (1 - Math.exp(-dt * 8));
    if (Math.abs(flatGoal - this.flatK) < 1e-3) this.flatK = flatGoal;
    if (this.flatK !== this.posFlatK) this.relayout();

    // 节点大小随相机距离变化，屏幕上大致保持几个像素
    const scale = Math.max(0.035, Math.min(0.9, cam.distance * (level==='universe' ? .00335 : .00435)));
    const hidden = interiorId != null ? (this.sysIndex.get(interiorId) ?? -1) : -1;
    if (Math.abs(scale - this.nodeScale) > this.nodeScale * 0.002 || hidden !== this.hiddenIndex) {
      this.nodeScale = scale;
      this.hiddenIndex = hidden;
      for (let i = 0; i < this.systems.length; i++) {
        tmpV.set(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]);
        const s = i === hidden ? 0 : scale;
        tmpS.set(s, s, s);
        this.cores.setMatrixAt(i, tmpM.compose(tmpV, tmpQ, tmpS));
        this.rings.setMatrixAt(i, tmpM.compose(tmpV, tmpQ, tmpS));
        tmpS.set(BLOB_RADIUS, 1, BLOB_RADIUS);
        tmpV.y -= 0.02;
        this.blobs.setMatrixAt(i, tmpM.compose(tmpV, tmpQ, tmpS));
      }
      this.cores.instanceMatrix.needsUpdate = true;
      this.rings.instanceMatrix.needsUpdate = true;
      this.blobs.instanceMatrix.needsUpdate = true;
    }
    this.updateColors();

    // 各层级的显示细节
    this.grid.visible = level !== 'system';
    this.blobMat.opacity = level === 'universe' ? 0.075 : level === 'region' ? 0.06 : 0.025;
    this.gateLines.visible = ms.showGates;
    this.gateMat.opacity = level === 'universe' ? 0.35 : 0.75;
    this.borderLines.visible = level !== 'system';
    this.borderMat.opacity = level === 'universe' ? 0.5 : 0.2;
    if (this.interior) {
      const c = this.systemPos(this.interiorFor!);
      this.interior.position.set(c.x, c.y, c.z);
    }

    // 相机
    const p = cam.position();
    // Centre navigation in the space left by the right side panel. Projection,
    // picking, routes and labels must all use this same off-axis camera.
    const shift = Math.min(136,w*.125);
    this.camera.setViewOffset(w,Math.max(h,1),shift,0,w,Math.max(h,1));
    this.camera.near = Math.max(0.01, cam.distance * 0.01);
    this.camera.far = cam.distance * 4 + 400;
    this.camera.updateProjectionMatrix();
    this.camera.position.set(p.x, p.y, p.z);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(cam.target.x, cam.target.y, cam.target.z);
    this.camera.updateMatrixWorld();
    // 背景片放在近平面后面、铺满视口
    const bgD = this.camera.near * 2;
    const bh = 2 * bgD * Math.tan((MAP_FOV * Math.PI) / 360) * 1.05;
    this.bg.position.set(bh*this.camera.aspect*shift/w, 0, -bgD);
    this.bg.scale.set(bh * this.camera.aspect, bh, 1);

    // 投影到屏幕
    const project = (x: number, y: number, z: number): [number, number, boolean] => {
      tmpV.set(x, y, z).project(this.camera);
      return [((tmpV.x + 1) / 2) * w, ((1 - tmpV.y) / 2) * h, tmpV.z > -1 && tmpV.z < 1];
    };
    for (let i = 0; i < this.systems.length; i++) {
      const [x, y, v] = project(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]);
      this.sx[i] = x;
      this.sy[i] = y;
      this.sv[i] = v ? 1 : 0;
    }
    this.regions.forEach((r, i) => {
      const c = this.regionPos(r);
      const [x, y, v] = project(c.x, c.y, c.z);
      this.rx[i] = x;
      this.ry[i] = y;
      this.rv[i] = v ? 1 : 0;
    });
    if (this.interiorFor != null) {
      const c = this.systemPos(this.interiorFor);
      for (const o of this.interiorObjs) {
        const [x, y, v] = project(c.x + o.local.x, c.y + o.local.y, c.z + o.local.z);
        o.sx = x;
        o.sy = y;
        o.visible = v;
      }
    }
    // 节点在屏幕上的半径（像素）
    this.nodePx = (scale / (Math.tan((MAP_FOV * Math.PI) / 360) * cam.distance)) * (h / 2);
  }

  /** 屏幕坐标附近的星系（像素）。 */
  pickSystem(x: number, y: number, radius = 10): number | null {
    const r = Math.max(radius, this.nodePx * 2.2);
    let best = -1;
    let bd = r * r;
    for (let i = 0; i < this.systems.length; i++) {
      if (!this.sv[i] || i === this.hiddenIndex) continue;
      const d = (this.sx[i] - x) ** 2 + (this.sy[i] - y) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best >= 0 ? this.systems[best].id : null;
  }

  /** 星系内部层：屏幕坐标附近的天体。 */
  pickInterior(x: number, y: number, radius = 12): InteriorObj | null {
    let best: InteriorObj | null = null;
    let bd = radius * radius;
    for (const o of this.interiorObjs) {
      if (!o.visible) continue;
      const d = (o.sx - x) ** 2 + (o.sy - y) ** 2;
      // 恒星离得近时让给其他天体
      const dd = o.kind === 'star' ? d * 1.5 : d;
      if (dd < bd) {
        bd = dd;
        best = o;
      }
    }
    return best;
  }

  /** 屏幕坐标对应的地面（Y = 0）上的星图坐标 (东, 北)。 */
  groundPoint(x: number, y: number): { x: number; y: number } | null {
    const ndc = new THREE.Vector3((x / this.viewW) * 2 - 1, 1 - (y / this.viewH) * 2, 0.5);
    ndc.unproject(this.camera);
    const o = this.camera.position;
    const d = ndc.sub(o).normalize();
    if (Math.abs(d.y) < 1e-6) return null;
    const t = -o.y / d.y;
    if (t <= 0) return null;
    return { x: o.x + d.x * t, y: -(o.z + d.z * t) };
  }

  /** 屏幕坐标所在的星域（离该点最近的星系所在星域；离所有星系都太远时为空）。 */
  pickRegion(x: number, y: number): RegionShape | null {
    const g = this.groundPoint(x, y);
    if (!g) return null;
    const i = this.nearestSystemIndex(g.x, g.y);
    const p = this.systems[i].pos;
    if (Math.hypot(p.x - g.x, p.y - g.y) > 10) return null;
    return this.regionById.get(this.systems[i].regionId) ?? null;
  }
}

/**
 * 地图运行时：MapView 挂上标签画布和容器，GameView 的渲染循环每帧调用 render（M1 工程决定 21：
 * 和太空场景共用一个渲染器；全屏时只画地图，缩回时用 scissor 视口叠画在太空场景上）。
 */
interface MapRenderView {
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;
  frame(dt: number, w: number, h: number): void;
}

class MapRuntime {
  scene: MapScene | null = null;
  readonly labels = new MapLabels();
  private canvas: HTMLCanvasElement | null = null;
  private container: HTMLElement | null = null;
  private probeView: MapRenderView | null = null;
  /** 地图第一次画出来之后要执行的动作（例如打开时定位到当前位置） */
  onReady: ((s: MapScene) => void) | null = null;

  attach(canvas: HTMLCanvasElement, container: HTMLElement): void {
    this.canvas = canvas;
    this.container = container;
  }

  attachProbeView(view: MapRenderView, container: HTMLElement): void {
    this.probeView = view;
    this.container = container;
  }

  detach(): void {
    this.canvas = null;
    this.container = null;
    this.probeView = null;
  }

  ensure(): MapScene {
    if (!this.scene) this.scene = new MapScene();
    return this.scene;
  }

  /** 地图视口是否铺满整个画布。 */
  isFullscreen(): boolean {
    return !!this.container && (this.probeView != null || useMapUi.getState().fullscreen);
  }

  render(renderer: THREE.WebGPURenderer, gl: HTMLCanvasElement, dt: number): void {
    if (!this.container) return;
    const navigation = this.probeView ? null : this.ensure();
    const s = this.probeView ?? navigation!;
    const cr = this.container.getBoundingClientRect();
    const gr = gl.getBoundingClientRect();
    const rect: MapRect = { x: cr.left - gr.left, y: cr.top - gr.top, w: cr.width, h: cr.height };
    if (rect.w < 2 || rect.h < 2) return;
    s.frame(dt, rect.w, rect.h);
    if (navigation && this.onReady) {
      const f = this.onReady;
      this.onReady = null;
      f(navigation);
    }
    const full = rect.x <= 0.5 && rect.y <= 0.5 && rect.w >= gr.width - 1 && rect.h >= gr.height - 1;
    if (full) renderer.render(s.scene, s.camera);
    else {
      renderer.autoClear = false;
      renderer.setViewport(rect.x, rect.y, rect.w, rect.h);
      renderer.setScissor(rect.x, rect.y, rect.w, rect.h);
      renderer.setScissorTest(true);
      renderer.clearDepth();
      renderer.render(s.scene, s.camera);
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, gr.width, gr.height);
      renderer.setScissor(0, 0, gr.width, gr.height);
      renderer.autoClear = true;
    }
    if (this.canvas && navigation) this.labels.draw(this.canvas, navigation, rect.w, rect.h);
  }
}

export const mapRuntime = new MapRuntime();
