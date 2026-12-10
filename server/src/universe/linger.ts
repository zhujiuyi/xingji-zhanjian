import { AU } from '@xj/shared/formulas/motion';
import { dist, type Vec3 } from '@xj/shared/math/vec3';
import type { StarSystem } from '../space/starSystem';

/**
 * 下线停留（《操作与界面设计》1.8）：
 * 太空中下线 → 原地停留 60 s → 自动跃迁到离所有天体 ≥ 1 AU 的随机深空点 → 再停留 60 s → 消失（写库 gone）。
 * 下线前 15 分钟内打过仗：原地停留 15 分钟，不自动跃迁。跃迁被阻止时留在原地直到停留结束。
 */
export const LINGER_FIRST = 60;
export const LINGER_SECOND = 60;
export const COMBAT_LINGER = 15 * 60;

export interface LingerState {
  shipId: number;
  phase: 'stay' | 'warping' | 'deepStay';
  /** 当前阶段结束的宇宙时间 */
  until: number;
  lastAttackNoticeAt?: number;
}

export class LingerManager {
  readonly states = new Map<number, LingerState>();

  /** 开始停留。combatRecent：下线前 15 分钟内打过仗。 */
  start(shipId: number, now: number, combatRecent: boolean): LingerState {
    const st: LingerState = combatRecent
      ? { shipId, phase: 'deepStay', until: now + COMBAT_LINGER }
      : { shipId, phase: 'stay', until: now + LINGER_FIRST };
    this.states.set(shipId, st);
    return st;
  }

  cancel(shipId: number): void {
    this.states.delete(shipId);
  }

  has(shipId: number): boolean {
    return this.states.has(shipId);
  }

  /**
   * 推进：返回本步该消失的舰船编号。locate 找到舰船所在星系；舰船已不在模拟里（被击毁等）就丢掉状态。
   */
  tick(now: number, locate: (id: number) => { sys: StarSystem } | null, rng: () => number): number[] {
    const gone: number[] = [];
    for (const st of [...this.states.values()]) {
      const f = locate(st.shipId);
      if (!f) {
        this.states.delete(st.shipId);
        continue;
      }
      const ship = f.sys.ship(st.shipId)!;
      if (st.phase === 'stay' && now >= st.until) {
        // 自动跃迁到深空点（M1 没有跃迁抑制，跃迁总能进入）
        warpTo(f.sys, ship.id, deepSpacePoint(f.sys, rng), now);
        st.phase = 'warping';
        continue;
      }
      if (st.phase === 'warping' && !ship.warp) {
        st.phase = 'deepStay';
        st.until = now + LINGER_SECOND;
        continue;
      }
      if (st.phase === 'deepStay' && now >= st.until) {
        this.states.delete(st.shipId);
        gone.push(st.shipId);
      }
    }
    return gone;
  }
}

/** 星系里离所有天体 ≥ 1 AU 的随机点。 */
export function deepSpacePoint(sys: StarSystem, rng: () => number): Vec3 {
  const cels = [...sys.entities.values()].filter((e) => e.kind === 'celestial');
  const far = Math.max(...cels.map((c) => Math.hypot(c.pos.x, c.pos.z)), 3 * AU);
  for (let i = 0; i < 500; i++) {
    const a = rng() * Math.PI * 2;
    const r = (0.3 + rng() * 0.7) * far;
    const p = { x: Math.cos(a) * r, y: (rng() - 0.5) * 0.1 * AU, z: Math.sin(a) * r };
    if (cels.every((c) => dist(c.pos, p) - c.radius >= AU)) return p;
  }
  return { x: far * 1.2, y: 0, z: 0 };
}

/** 直接让舰船进入跃迁到某点（下线自动跃迁用，不需要对准）。 */
function warpTo(sys: StarSystem, shipId: number, to: Vec3, now: number): void {
  const ship = sys.ship(shipId);
  if (!ship) return;
  const D = dist(ship.pos, to);
  const W = ship.fitted.attrs.warpSpeed * AU;
  const accel = 4;
  const cruise = Math.max(0, (D - W * accel) / W);
  ship.warp = { from: { ...ship.pos }, to, start: now, duration: 2 * accel + cruise };
  ship.state = 'warping';
  ship.cmd = { kind: 'stop' };
}
