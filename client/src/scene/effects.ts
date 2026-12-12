import * as THREE from 'three/webgpu';
import type { Vec3 } from '@xj/shared/math/vec3';
import type { CombatEvent } from '@xj/shared/protocol/messages';
import { renderPos } from '../net/prediction';
import type { World, WorldEntity } from '../state/world';
import type { QualitySettings } from './graphicsQuality';
import type { ShipInstances } from './shipInstances';
import { LightRibbons } from './lightRibbons';
import { DynamicInstances } from './dynamicInstances';
import { radialLight } from './lightProfile';

const MAX_SHOTS = 600,
  MAX_FLASHES = 300;
const WHITE = new THREE.Color(0xfffaf0);
const BLUE = new THREE.Color(0x52cfff);
const GOLD = new THREE.Color(0xffa348);
const AMBER = new THREE.Color(0xff6020);
const TAU = Math.PI * 2;
const clamp = THREE.MathUtils.clamp;

/** 近处出发的光迹按投影距离匀速推进，避免第一帧就拉出一整条线。 */
export function shotFraction(progress: number, startDepth: number, endDepth: number) {
  const t = clamp(progress, 0, 1);
  if (startDepth <= 1 || endDepth <= 1) return t;
  return (t * startDepth) / ((1 - t) * endDepth + t * startDepth);
}

interface Shot {
  start: THREE.Vector3;
  end: THREE.Vector3;
  age: number;
  duration: number;
  tint: THREE.Color;
  missile?: { destination: number; start: number };
}

interface Flash {
  center: THREE.Vector3;
  age: number;
  span: number;
  radius: number;
  tint: THREE.Color;
  breakup: boolean;
  seed: number;
}

/** 面向相机的柔光和冲击环。按投影大小限制最近视角的覆盖面积。 */
class GlowBatch {
  private readonly mesh: DynamicInstances;
  private readonly material: THREE.MeshBasicMaterial;
  private readonly matrix = new THREE.Matrix4();
  private readonly scale = new THREE.Vector3();
  private readonly color = new THREE.Color();
  private used = 0;

  constructor(scene: THREE.Scene, capacity: number, map: THREE.Texture) {
    this.material = new THREE.MeshBasicMaterial({
      map,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const plane = new THREE.PlaneGeometry(1, 1);
    this.mesh = new DynamicInstances(plane, this.material, capacity);
    this.mesh.setColorAt(0, WHITE);
    scene.add(this.mesh);
  }

  add(p: THREE.Vector3, q: THREE.Quaternion, width: number, height: number, color: THREE.Color, intensity: number) {
    if (this.used >= this.mesh.count || intensity < 0.001) return;
    this.mesh.setMatrixAt(this.used, this.matrix.compose(p, q, this.scale.set(width, height, 1)));
    this.mesh.setColorAt(this.used++, this.color.copy(color).multiplyScalar(intensity));
  }

  flush() {
    this.mesh.publish(this.used);
    this.used = 0;
  }

  dispose() {
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.material.map?.dispose();
    this.material.dispose();
  }
}

/** 光迹、命中和解体按同一时间线绘制，伤害和命中结果只取服务器事件。 */
export class Effects {
  quality: Pick<QualitySettings, 'maxTracers' | 'maxBlasts' | 'hitFlashes'> = {
    maxTracers: MAX_SHOTS,
    maxBlasts: MAX_FLASHES,
    hitFlashes: true,
  };
  private readonly trails: LightRibbons;
  private readonly glows: GlowBatch;
  private readonly waves: GlowBatch;
  private readonly shots: Shot[] = [];
  private readonly flashes: Flash[] = [];
  private readonly recent = new Map<number, { pos: THREE.Vector3; radius: number; at: number }>();
  private readonly off: () => void;
  private readonly head = new THREE.Vector3();
  private readonly tail = new THREE.Vector3();
  private readonly center = new THREE.Vector3();
  private readonly direction = new THREE.Vector3();

  constructor(
    scene: THREE.Scene,
    private readonly world: World,
    private readonly ships: ShipInstances,
  ) {
    this.trails = new LightRibbons(scene, MAX_SHOTS * 3 + MAX_FLASHES * 12);
    this.glows = new GlowBatch(
      scene,
      MAX_SHOTS * 3 + MAX_FLASHES * 3,
      radialLight((r) => Math.exp(-7 * r * r) * 0.36 + Math.exp(-52 * r * r) * 0.64),
    );
    this.waves = new GlowBatch(
      scene,
      MAX_FLASHES,
      radialLight((r) => Math.exp(-(((r - 0.76) / 0.05) ** 2)), 128),
    );
    this.off = world.onCombat((events, time) => this.onEvents(events, time));
  }

  // 同一帧先收到移除再收到爆炸时仍能找到消失点，跨星系不保留长时间的旧坐标。
  remember(e: WorldEntity) {
    if (e.snap.kind !== 'ship' && e.snap.kind !== 'structure') return;
    if (this.recent.size >= 192) this.recent.delete(this.recent.keys().next().value!);
    this.recent.set(e.snap.id, {
      pos: new THREE.Vector3().copy(renderPos(e.pred)),
      radius: e.snap.radius,
      at: performance.now(),
    });
  }

  private point(id: number) {
    const e = this.world.entities.get(id);
    if (e) return { pos: new THREE.Vector3().copy(renderPos(e.pred)), radius: e.snap.radius };
    const last = this.recent.get(id);
    return last && performance.now() - last.at < 1500 ? { pos: last.pos.clone(), radius: last.radius } : null;
  }

  private flash(center: THREE.Vector3, radius: number, tint: THREE.Color, delay: number, breakup = false) {
    if (!breakup && !this.quality.hitFlashes) return;
    if (this.flashes.length >= this.quality.maxBlasts) {
      if (!breakup) return;
      this.flashes.shift();
    }
    this.flashes.push({
      center,
      age: -delay,
      radius,
      tint,
      span: breakup ? 1.05 : 0.31,
      breakup,
      seed: Math.random() * TAU,
    });
  }

  private onEvents(events: CombatEvent[], time: number) {
    const ports = new Map<number, number>();
    const arrivals = new Map<number, number>();
    for (const ev of events) {
      if (ev.kind === 'fire' || ev.kind === 'missileVolley') {
        const source = this.point(ev.src),
          target = this.point(ev.dst);
        if (!source || !target) continue;
        const port = ports.get(ev.src) ?? 0;
        ports.set(ev.src, port + 1);
        const offset = this.ships.launchOffset(ev.src, port);
        if (offset) source.pos.add(offset);
        const delay = Math.min(port, 3) * 0.075;
        const missile = ev.kind === 'missileVolley';
        const duration = missile
          ? Math.max(0.08, ev.arriveAt - time)
          : clamp(0.21 + source.pos.distanceTo(target.pos) / 39000, 0.22, 0.44);
        const tint = missile || ev.weapon === 'structure_turret_aa' ? BLUE : GOLD;
        if (!missile && !ev.hit) {
          const d = Math.max(target.radius * 2.8, 90);
          target.pos.add(new THREE.Vector3().randomDirection().multiplyScalar(d));
        }
        if (this.shots.length >= this.quality.maxTracers) this.shots.shift();
        this.shots.push({
          start: source.pos,
          end: target.pos,
          tint,
          age: -delay,
          duration,
          missile: missile ? { destination: ev.dst, start: time } : undefined,
        });
        if (!missile && ev.hit) {
          arrivals.set(ev.dst, duration + delay);
          this.flash(target.pos, target.radius, BLUE, duration + delay);
        }
      } else if (ev.kind === 'missileHit') {
        const p = this.point(ev.dst);
        if (p) this.flash(p.pos, p.radius, GOLD, 0);
      }
    }
    for (const ev of events)
      if (ev.kind === 'explode') {
        const p = this.point(ev.id);
        if (p) this.flash(p.pos, p.radius, AMBER, arrivals.get(ev.id) ?? 0, true);
      }
  }

  update(cam: Vec3, dt: number, camera: THREE.PerspectiveCamera, height: number, reduced: boolean) {
    const now = this.world.serverNow();
    const px = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5)) / height;
    const q = camera.quaternion;
    const full = this.quality.hitFlashes && !reduced;
    const { head, tail, center, direction } = this;
    let kept = 0;
    for (const shot of this.shots) {
      const { start, end, duration, tint, missile } = shot;
      if (missile) {
        shot.age = now - missile.start;
        const dst = this.world.entities.get(missile.destination);
        if (dst) end.copy(renderPos(dst.pred));
      } else shot.age += dt;
      const t = shot.age / duration;
      if (t > 1.32) continue;
      this.shots[kept++] = shot;
      if (t < 0) continue;
      // 运动的脉冲由白芯、暖色余辉与短尾组成，抵达时尾端追上头部。
      const startZ = -center.copy(start).sub(cam).applyMatrix4(camera.matrixWorldInverse).z;
      const endZ = -center.copy(end).sub(cam).applyMatrix4(camera.matrixWorldInverse).z;
      const fraction = (progress: number) => (missile ? clamp(progress, 0, 1) : shotFraction(progress, startZ, endZ));
      head.lerpVectors(start, end, fraction(t)).sub(cam);
      const unit = Math.max(0.001, head.length() * px);
      const fade = 1 - THREE.MathUtils.smoothstep(t, 0.86, 1.16);
      const span = missile ? Math.min(0.14, 0.24 / duration) : 0.16;
      tail.lerpVectors(start, end, fraction(t - span)).sub(cam);
      const width = unit * (missile ? 2.2 : 1.8);
      this.trails.add(head, tail, width, WHITE, fade * 3.8, 0, 0.14);
      if (full) {
        this.trails.add(head, tail, width * 3.2, tint, fade * 0.52, 0, 0.17);
        tail.lerpVectors(start, end, fraction(t - span * 2)).sub(cam);
        this.trails.add(head, tail, width * 0.72, tint, fade * 1.45, 0, 0.08);
        center.copy(start).sub(cam);
        const launchSize = center.length() * px * 36;
        this.glows.add(center, q, launchSize, launchSize, tint, 2 * Math.max(0, 1 - t * 3.6));
      }
      this.glows.add(head, q, unit * 22, unit * 22, tint, fade * 2.2);
    }
    this.shots.length = kept;
    kept = 0;
    for (const hit of this.flashes) {
      hit.age += dt;
      const t = hit.age / hit.span;
      if (t >= 1) continue;
      this.flashes[kept++] = hit;
      if (t < 0) continue;
      center.copy(hit.center).sub(cam);
      const unit = Math.max(0.001, center.length() * px);
      const big = hit.breakup;
      const size = unit * clamp((hit.radius / unit) * (big ? 6 : 2.2), big ? 94 : 34, big ? 155 : 58);
      const fade = (1 - t) ** 2 * (reduced ? 0.36 : 1);
      const extent = size * (0.42 + 0.7 * Math.sqrt(t));
      this.glows.add(center, q, extent, extent, hit.tint, fade * 2.7);
      this.glows.add(center, q, extent * 0.44, extent * 0.44, WHITE, fade * 4.5);
      if (!full) continue;
      this.glows.add(center, q, extent * 1.7, unit * 5, WHITE, fade * 1.15);
      this.waves.add(center, q, size * (0.18 + Math.sqrt(t)), size * (0.18 + Math.sqrt(t)), hit.tint, fade * 0.66);
      const count = big ? 12 : 5;
      for (let i = 0; i < count; i++) {
        const a = hit.seed + i * 2.39996;
        direction.set(Math.cos(a), Math.sin(a), 0.43 * Math.sin(a * 3)).applyQuaternion(q);
        const d = size * (0.26 + (0.36 * ((i * 7) % 13)) / 13);
        head.copy(center).addScaledVector(direction, d * (1 - (1 - t) ** 3));
        tail.copy(center).addScaledVector(direction, d * (1 - (1 - Math.max(0, t - 0.13)) ** 3));
        this.trails.add(head, tail, unit * (big ? 1.7 : 1.15), i % 3 ? GOLD : WHITE, fade * 2.6);
      }
    }
    this.flashes.length = kept;
    this.trails.flush();
    this.glows.flush();
    this.waves.flush();
  }

  dispose() {
    this.off();
    this.glows.dispose();
    this.waves.dispose();
    this.trails.dispose();
  }
}
