import type { ConfigPack, SiteWaveEntry } from '@xj/shared/config/types';
import { buildSquad, type BSquad } from '@xj/shared/formulas/battle';
import {
  buildPlanetSquad,
  isPlanetSquad,
  planetDefenseFire,
  readPlanetSquad,
  type PlanetDefenseMax,
  type PlanetDefenseState,
  type PlanetSquad,
} from '@xj/shared/formulas/siege';
import type { BattleService, LiveBattle } from './battleService';

/**
 * 数值结算里的星球防御（M6 任务 7；《舰船装配与战斗设计》7.2“防御设施”、7.3 第 7 步、第 9 章）：
 * 行星护盾、发生器和轨道炮台作为守方的一个静态中队参战（口径见 shared/src/formulas/siege.ts）。
 * - 每轮之前：按攻占模块的最新防御状态重建静态中队（实时一侧的伤害、回充都已反映在状态里），再结算炮台还击；
 * - 每轮之后：把静态中队受到的伤害读回成防御状态，交给攻占模块写库；
 * - 原住守卫：探索战斗点的波次组成 NPC 中队（第一波在场，其余作为增援）。
 */

/** 攻占模块提供的防御状态 */
export interface PlanetDefenseProvider {
  /** 当前防御状态（已推进到 now）；没有轨道防御返回 null */
  current(planetId: number): { state: PlanetDefenseState; max: PlanetDefenseMax } | null;
  /** 一轮结算后写回（写库由攻占模块负责） */
  update(planetId: number, s: PlanetDefenseState, battleId: number): Promise<void>;
}

/** 由站点波次组 NPC 中队（原住守卫） */
export function wavesToSquads(pack: ConfigPack, waves: SiteWaveEntry[][], nextId: () => number): BSquad[][] {
  return waves.map((wave) =>
    wave
      .map((e) => {
        const npc = pack.npcs[e.npc];
        if (!npc) return null;
        const shipType = pack.fittings[npc.fitting]?.shipType;
        return shipType ? buildSquad(pack, { id: nextId(), fleetId: null, ownerId: null, typeKey: shipType, count: e.count, hpK: 1, pool: {}, bounty: npc.bounty }) : null;
      })
      .filter((x): x is BSquad => !!x),
  ).filter((w) => w.length > 0);
}

/** 挂到战斗服务上：每轮前后同步静态中队 */
export function installPlanetDefense(battles: BattleService, pack: ConfigPack, provider: PlanetDefenseProvider, now: () => number): void {
  const cfg = pack.siege;
  const prevBefore = battles.hooks.beforeRound;
  const prevAfter = battles.hooks.afterRound;
  battles.hooks.beforeRound = async (b: LiveBattle) => {
    await prevBefore?.(b);
    const st = b.saved.state;
    st.sides.forEach((side, si) => {
      side.squads.forEach((q, k) => {
        if (!isPlanetSquad(q)) return;
        const old = q as PlanetSquad;
        const cur = provider.current(old.siege.planetId);
        const fresh = cur ? buildPlanetSquad(old.siege.planetId, cur.state, cur.max, cfg) : null;
        if (!fresh) {
          old.ships = [];
          return;
        }
        fresh.dealt = old.dealt;
        fresh.taken = old.taken;
        side.squads[k] = fresh;
        planetDefenseFire(st, si as 0 | 1, fresh, cfg);
      });
    });
  };
  battles.hooks.afterRound = async (b: LiveBattle) => {
    await prevAfter?.(b);
    const st = b.saved.state;
    for (const side of st.sides) {
      for (const q of side.squads) {
        if (!isPlanetSquad(q)) continue;
        const sq = q as PlanetSquad;
        if (!sq.siege.base) continue;
        const before = sq.siege.base;
        const after = readPlanetSquad(sq, cfg, now());
        if (before.shield > 0.5 && after.shield <= 0.5) st.events.push({ round: st.round, text: `${side.label}行星护盾归零` });
        if (before.genDestroyedAt == null && after.genDestroyedAt != null) st.events.push({ round: st.round, text: `${side.label}护盾发生器被摧毁` });
        const lost = after.turrets.filter((t, i) => t.destroyed && !before.turrets[i]?.destroyed).length;
        if (lost) st.events.push({ round: st.round, text: `${side.label}${lost} 门轨道炮台被摧毁` });
        await provider.update(sq.siege.planetId, after, b.id);
      }
    }
  };
}
