import * as THREE from 'three/webgpu';
import { add, lerp, sub, type Vec3 } from '@xj/shared/math/vec3';
import type { CombatEvent } from '@xj/shared/protocol/messages';
import { renderPos } from '../net/prediction';
import type { World } from '../state/world';
import type { QualitySettings } from './graphicsQuality';
import { LightRibbons } from './lightRibbons';

/** 武器颜色：动能炮橙黄、导弹白。 */
const TRACER_COLOR: Record<string, number> = {
  rapid_gun_s: 0xffc46b,
  rapid_gun_m: 0xffb04a,
  // M5 建筑炮台（服务器 fire 事件 weapon = structure_turret_heavy / aa），复用曳光表现
  structure_turret_heavy: 0xff8a3a,
  structure_turret_aa: 0x9ad8ff,
};

interface Tracer {
  color: THREE.Color;
  src: number;
  dst: number;
  miss: Vec3;
  age: number;
  life: number;
}
interface Missile {
  from: Vec3;
  dst: number;
  start: number;
  arrive: number;
}
interface Blast {
  color: THREE.Color;
  pos: Vec3;
  age: number;
  life: number;
  size: number;
}

/** 曳光、爆炸闪光的容量上限（高画质的上限；低档位按 quality 再截断）。 */
const TRACER_CAP = 600;
const BLAST_CAP = 300;

/**
 * 战斗表现（客户端只负责表现，不影响结果；《舰船装配与战斗设计》0.2）：
 * 炮弹曳光、导弹弹群、命中闪光、爆炸。
 * 全部批量绘制（《技术方案》2 章“实例化渲染”）：所有曳光合成一个 LineSegments，导弹、闪光各一个 InstancedMesh，
 * 高画质下光带另用一个绘制批次，数量上限随画质档位变化。
 */
export class Effects {
  private readonly streaks: LightRibbons;
  private readonly ribbonHead = new THREE.Vector3();
  private readonly ribbonTail = new THREE.Vector3();
  private readonly plasma = new THREE.Color(0x69caff);
  private tracers: Tracer[] = [];
  private missiles: Missile[] = [];
  private blasts: Blast[] = [];
  private readonly ball = new THREE.SphereGeometry(1, 12, 8);
  private lastPos = new Map<number, Vec3>();
  quality: Pick<QualitySettings, 'maxTracers' | 'maxBlasts' | 'hitFlashes'> = { maxTracers: TRACER_CAP, maxBlasts: BLAST_CAP, hitFlashes: true };
  private readonly tracerPos = new Float32Array(TRACER_CAP * 6);
  private readonly tracerCol = new Float32Array(TRACER_CAP * 6);
  private readonly tracerLines: THREE.LineSegments;
  private missileMesh: THREE.InstancedMesh;
  private readonly missileMat = new THREE.MeshBasicMaterial({ color: 0xe8f4ff });
  private readonly blastMesh: THREE.InstancedMesh;
  private readonly m = new THREE.Matrix4();
  private readonly v = new THREE.Vector3();
  private readonly q = new THREE.Quaternion();
  private readonly s = new THREE.Vector3();
  private readonly c = new THREE.Color();

  constructor(
    private readonly scene: THREE.Scene,
    private readonly world: World,
  ) {
    this.streaks=new LightRibbons(scene,TRACER_CAP+256);
    world.onCombat((events, time) => this.onEvents(events, time));
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.tracerPos, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(this.tracerCol, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setDrawRange(0, 0);
    // 叠加混合：颜色越暗越透明，淡出只需把颜色压暗
    this.tracerLines = new THREE.LineSegments(
      geo,
      new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    this.tracerLines.frustumCulled = false;
    scene.add(this.tracerLines);
    this.missileMesh = this.instanced(this.missileMat, 64);
    this.blastMesh = this.instanced(
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }),
      BLAST_CAP,
    );
    this.blastMesh.setColorAt(0, this.c.set(0));
  }

  private instanced(mat: THREE.Material, capacity: number): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(this.ball, mat, capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.count = 0;
    this.scene.add(mesh);
    return mesh;
  }

  private pos(id: number): Vec3 | null {
    const e = this.world.entities.get(id);
    if (e) {
      const p = renderPos(e.pred);
      this.lastPos.set(id, p);
      return p;
    }
    return this.lastPos.get(id) ?? null;
  }

  private onEvents(events: CombatEvent[], time: number): void {
    for (const ev of events) {
      if (ev.kind === 'fire') {
        if (this.tracers.length >= Math.min(TRACER_CAP, this.quality.maxTracers)) this.tracers.shift();
        const miss = ev.hit ? { x: 0, y: 0, z: 0 } : { x: (Math.random() - 0.5) * 400, y: (Math.random() - 0.5) * 400, z: (Math.random() - 0.5) * 400 };
        this.tracers.push({ color: new THREE.Color(TRACER_COLOR[ev.weapon] ?? 0xfff0c0), src: ev.src, dst: ev.dst, miss, age: 0, life: 0.35 });
        if (ev.hit && this.quality.hitFlashes) {
          const p = this.pos(ev.dst);
          if (p) this.blast(p, 25, 0.25, 0xffd28a);
        }
      } else if (ev.kind === 'missileVolley') {
        const from = this.pos(ev.src);
        if (!from) continue;
        this.missiles.push({ from, dst: ev.dst, start: time, arrive: ev.arriveAt });
      } else if (ev.kind === 'missileHit') {
        const p = this.pos(ev.dst);
        if (p) this.blast(p, 60, 0.4, 0xfff1d0);
      } else if (ev.kind === 'explode') {
        const p = this.pos(ev.id);
        const r = this.world.entities.get(ev.id)?.snap.radius ?? 60;
        if (p) this.blast(p, Math.max(120, r * 4), 1.2, 0xff9a4a, true);
      }
    }
  }

  private blast(pos: Vec3, size: number, life: number, color: number, important = false): void {
    if (this.blasts.length >= Math.min(BLAST_CAP, this.quality.maxBlasts)) {
      if (!important) return;
      this.blasts.shift(); // 舰船爆炸总是显示，挤掉最早的闪光
    }
    this.blasts.push({ color: new THREE.Color(color), pos, age: 0, life, size });
  }

  disposeTrails() { this.streaks.dispose(); }

  update(cam: Vec3, dt: number, glow=true): void {
    const now = this.world.serverNow();
    let n = 0;
    this.tracers = this.tracers.filter((t) => {
      t.age += dt;
      const a = this.pos(t.src);
      const b = this.pos(t.dst);
      if (t.age > t.life || !a || !b) return false;
      const end = add(b, t.miss);
      // 曳光从发射点沿弹道推进
      const k = Math.min(1, t.age / (t.life * 0.5));
      const head = lerp(a, end, k);
      const tail = lerp(a, end, Math.max(0, k - 0.35));
      const pa = sub(tail, cam);
      const pb = sub(head, cam);
      const fade = 1 - t.age / t.life;
      const o = n * 6;
      this.tracerPos.set([pa.x, pa.y, pa.z, pb.x, pb.y, pb.z], o);
      const r = t.color.r * fade, g = t.color.g * fade, bl = t.color.b * fade;
      this.tracerCol.set([r*.22, g*.22, bl*.22, r*1.75, g*1.75, bl*1.75], o);
      if(glow) {
        this.ribbonHead.set(pb.x,pb.y,pb.z);
        this.ribbonTail.set(pa.x,pa.y,pa.z);
        this.streaks.add(this.ribbonHead,this.ribbonTail,Math.max(1.5,Math.min(48,this.ribbonHead.length()*.0016)),t.color,fade*2.3);
      }
      n++;
      return true;
    });
    const geo = this.tracerLines.geometry;
    geo.setDrawRange(0, n * 2);
    this.tracerLines.visible = n > 0;
    if (n) {
      (geo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
      (geo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
    }

    this.missiles = this.missiles.filter((m) => {
      const to = this.pos(m.dst);
      const k = (now - m.start) / Math.max(0.1, m.arrive - m.start);
      return !!to && k < 1;
    });
    if (this.missiles.length > this.missileMesh.instanceMatrix.count) {
      this.scene.remove(this.missileMesh);
      this.missileMesh.dispose();
      this.missileMesh = this.instanced(this.missileMat, this.missiles.length * 2);
    }
    n = 0;
    for (const m of this.missiles) {
      const to = this.pos(m.dst)!;
      const k = (now - m.start) / Math.max(0.1, m.arrive - m.start);
      const p = sub(lerp(m.from, to, Math.max(0, k)), cam);
      if(glow) {
        const trail=sub(lerp(m.from,to,Math.max(0,k-.075)),cam);
        this.ribbonHead.set(p.x,p.y,p.z);
        this.ribbonTail.set(trail.x,trail.y,trail.z);
        this.streaks.add(this.ribbonHead,this.ribbonTail,Math.min(39,5+this.ribbonHead.length()*.001),this.plasma,2.7);
      }
      this.missileMesh.setMatrixAt(n++, this.m.compose(this.v.set(p.x, p.y, p.z), this.q, this.s.setScalar(6)));
    }
    this.streaks.flush();
    this.missileMesh.count = n;
    this.missileMesh.visible = n > 0;
    if (n) this.missileMesh.instanceMatrix.needsUpdate = true;

    n = 0;
    this.blasts = this.blasts.filter((b) => {
      b.age += dt;
      if (b.age > b.life) return false;
      const p = sub(b.pos, cam);
      const k = b.age / b.life;
      this.blastMesh.setMatrixAt(n, this.m.compose(this.v.set(p.x, p.y, p.z), this.q, this.s.setScalar(b.size * (0.3 + k))));
      this.blastMesh.setColorAt(n, this.c.copy(b.color).multiplyScalar(0.9 * (1 - k)));
      n++;
      return true;
    });
    this.blastMesh.count = n;
    this.blastMesh.visible = n > 0;
    if (n) {
      this.blastMesh.instanceMatrix.needsUpdate = true;
      if (this.blastMesh.instanceColor) this.blastMesh.instanceColor.needsUpdate = true;
    }
  }
}
