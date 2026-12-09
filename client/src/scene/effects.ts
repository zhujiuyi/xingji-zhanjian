import * as THREE from 'three/webgpu';
import { add, lerp, scale, sub, type Vec3 } from '@xj/shared/math/vec3';
import type { CombatEvent } from '@xj/shared/protocol/messages';
import { renderPos } from '../net/prediction';
import type { World } from '../state/world';

/** 武器颜色：动能炮橙黄、导弹白。 */
const TRACER_COLOR: Record<string, number> = {
  rapid_gun_s: 0xffc46b,
  rapid_gun_m: 0xffb04a,
  // M5 建筑炮台（服务器 fire 事件 weapon = structure_turret_heavy / aa），复用曳光表现
  structure_turret_heavy: 0xff8a3a,
  structure_turret_aa: 0x9ad8ff,
};

interface Tracer {
  line: THREE.Line;
  src: number;
  dst: number;
  miss: Vec3;
  age: number;
  life: number;
}
interface Missile {
  mesh: THREE.Mesh;
  from: Vec3;
  dst: number;
  start: number;
  arrive: number;
}
interface Blast {
  mesh: THREE.Mesh;
  pos: Vec3;
  age: number;
  life: number;
  size: number;
}

/**
 * 战斗表现（客户端只负责表现，不影响结果；《舰船装配与战斗设计》0.2）：
 * 炮弹曳光、导弹弹群、命中闪光、爆炸。
 */
export class Effects {
  private tracers: Tracer[] = [];
  private missiles: Missile[] = [];
  private blasts: Blast[] = [];
  private readonly ball = new THREE.SphereGeometry(1, 12, 8);
  private lastPos = new Map<number, Vec3>();

  constructor(
    private readonly scene: THREE.Scene,
    private readonly world: World,
  ) {
    world.onCombat((events, time) => this.onEvents(events, time));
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
        const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
        const mat = new THREE.LineBasicMaterial({ color: TRACER_COLOR[ev.weapon] ?? 0xfff0c0, transparent: true });
        const line = new THREE.Line(geo, mat);
        this.scene.add(line);
        const miss = ev.hit ? { x: 0, y: 0, z: 0 } : { x: (Math.random() - 0.5) * 400, y: (Math.random() - 0.5) * 400, z: (Math.random() - 0.5) * 400 };
        this.tracers.push({ line, src: ev.src, dst: ev.dst, miss, age: 0, life: 0.35 });
        if (ev.hit) {
          const p = this.pos(ev.dst);
          if (p) this.blast(p, 25, 0.25, 0xffd28a);
        }
      } else if (ev.kind === 'missileVolley') {
        const from = this.pos(ev.src);
        if (!from) continue;
        const mesh = new THREE.Mesh(this.ball, new THREE.MeshBasicMaterial({ color: 0xe8f4ff }));
        mesh.scale.setScalar(6);
        this.scene.add(mesh);
        this.missiles.push({ mesh, from, dst: ev.dst, start: time, arrive: ev.arriveAt });
      } else if (ev.kind === 'missileHit') {
        const p = this.pos(ev.dst);
        if (p) this.blast(p, 60, 0.4, 0xfff1d0);
      } else if (ev.kind === 'explode') {
        const p = this.pos(ev.id);
        const r = this.world.entities.get(ev.id)?.snap.radius ?? 60;
        if (p) this.blast(p, Math.max(120, r * 4), 1.2, 0xff9a4a);
      }
    }
  }

  private blast(pos: Vec3, size: number, life: number, color: number): void {
    const mesh = new THREE.Mesh(
      this.ball,
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    this.scene.add(mesh);
    this.blasts.push({ mesh, pos, age: 0, life, size });
  }

  update(cam: Vec3, dt: number): void {
    const now = this.world.serverNow();
    this.tracers = this.tracers.filter((t) => {
      t.age += dt;
      const a = this.pos(t.src);
      const b = this.pos(t.dst);
      if (t.age > t.life || !a || !b) {
        this.scene.remove(t.line);
        t.line.geometry.dispose();
        return false;
      }
      const end = add(b, t.miss);
      // 曳光从发射点沿弹道推进
      const k = Math.min(1, t.age / (t.life * 0.5));
      const head = lerp(a, end, k);
      const tail = lerp(a, end, Math.max(0, k - 0.35));
      const pa = sub(tail, cam);
      const pb = sub(head, cam);
      const attr = t.line.geometry.getAttribute('position') as THREE.BufferAttribute;
      attr.setXYZ(0, pa.x, pa.y, pa.z);
      attr.setXYZ(1, pb.x, pb.y, pb.z);
      attr.needsUpdate = true;
      (t.line.material as THREE.LineBasicMaterial).opacity = 1 - t.age / t.life;
      return true;
    });
    this.missiles = this.missiles.filter((m) => {
      const to = this.pos(m.dst);
      const k = (now - m.start) / Math.max(0.1, m.arrive - m.start);
      if (!to || k >= 1) {
        this.scene.remove(m.mesh);
        return false;
      }
      const p = sub(lerp(m.from, to, Math.max(0, k)), cam);
      m.mesh.position.set(p.x, p.y, p.z);
      return true;
    });
    this.blasts = this.blasts.filter((b) => {
      b.age += dt;
      if (b.age > b.life) {
        this.scene.remove(b.mesh);
        return false;
      }
      const p = sub(b.pos, cam);
      b.mesh.position.set(p.x, p.y, p.z);
      const k = b.age / b.life;
      b.mesh.scale.setScalar(b.size * (0.3 + k));
      (b.mesh.material as THREE.MeshBasicMaterial).opacity = 0.9 * (1 - k);
      return true;
    });
    void scale;
  }
}
