import { FACTION_NAME } from '@xj/shared/config/types';
import { alive, forcePower, type BForce, type BSide, type BSquad } from '@xj/shared/formulas/battle';
import { commanderFateOf, persuadeChanceOf } from '@xj/shared/formulas/military';
import { decodeFleetOwner, type CaptiveActionRequest, type CaptiveView, type CommanderFate, type FleetOwnerType } from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail } from '../asset/assetService';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { DAY_MS } from '../util/scheduler';
import {
  captivesOf,
  detachFromFleets,
  fateCommanderById,
  fleetOwners,
  markCaptured,
  markKilled,
  markResting,
  persuadeFailed,
  playerFactionName,
  releaseDue,
  restDue,
  restoreOwner,
  transferToCaptor,
  type FateCommanderRow,
} from './commanderFateRepo';
import { nameOfChar } from './supplyRepo';
import { canManageFleets, factionRoleOf, type SupplyService } from './supplyService';

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
/** 非角色所有者的指挥官不按角色日薪扣费（M3 collectWages 只认角色）：日薪付到“永远” */
export const NEVER_DUE = 8_640_000_000_000_000;

/** mulberry32：种子 = 战斗编号 / 指挥官编号 / 劝降次数，结算可复现（M6 全局约束“公平与确定性”） */
function rngOf(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 战斗结束时的一方（数值结算与实时同步后的状态，shared/formulas/battle 的 BState.sides） */
interface FinishedBattle {
  id: number;
  systemId: number;
  saved: { state: { sides: BSide[] } };
}

export interface FateOutcome {
  commanderId: number;
  fate: CommanderFate;
  ownerType: FleetOwnerType;
  ownerId: number;
  captor: { type: FleetOwnerType; id: number } | null;
}

/**
 * 指挥官阵亡与俘虏（M6 任务 8，《舰船装配与战斗设计》8.5，工程决定 11）：
 * - 战斗结束（结算事务里，写回之前）：每支带指挥官的舰队，指挥座舰 = 该舰队单舰战力最高的中队里的一艘（同战力取编号小的）；
 *   该中队打光，或按“损失艘数 ÷ 起始艘数”的概率（战斗编号 + 指挥官编号做种子）判定座舰被毁。
 *   被毁时 40% 阵亡、30% 被俘（战斗结束时敌方仍有未撤离的舰队才成立，俘获方 = 敌方剩余战力最高的舰队的所有者；否则改为逃脱）、30% 逃脱（休整 24 h）。
 * - 俘虏由俘获方持有：释放、劝降（每 24 h 一次，成功率 50% − 4% × 等级，不低于 5%，成功后归俘获方、等级保留），30 天后自动释放。
 * - 被俘、休整、阵亡期间 owner_id 置空（原主不付日薪、不能任命），原所有者记在 former_owner_*。
 */
export class CommanderFateService {
  /** 战斗编号 → 提交后要发的事件（battleEnded 时发出） */
  private readonly pending = new Map<number, FateOutcome[]>();

  constructor(
    private readonly game: GameServer,
    private readonly supply: SupplyService,
  ) {}

  private get cfg() {
    return this.game.pack.commanderFate;
  }

  /** 一支舰队的指挥座舰所在中队：单舰战力最高、同战力取编号小的 */
  static flagshipSquad(side: BSide, fleetId: number): BSquad | null {
    const mine = side.squads.filter((x) => x.fleetId === fleetId);
    if (!mine.length) return null;
    return [...mine].sort((a, b) => b.power - a.power || a.id - b.id)[0];
  }

  /** 敌方在场时的俘获方：未撤离、仍有存活舰船的玩家 / 势力舰队里剩余战力最高的一支 */
  private static captorForce(enemy: BSide): BForce | null {
    let best: BForce | null = null;
    let bestPow = 0;
    for (const f of enemy.forces) {
      if (f.fleetId == null || f.gone || f.withdrawing != null) continue;
      const pow = forcePower(enemy, f);
      if (pow > bestPow) {
        best = f;
        bestPow = pow;
      }
    }
    return best;
  }

  /**
   * 战斗结束（BattleService.finish 的事务里、写回之前调用）：判定每位指挥官的命运并落库；事件挂到 battleEnded 后发出。
   * 被判定的指挥官从结算状态里摘掉（不再拿本场经验）。
   */
  async onBattleFinish(q: Queryable, b: FinishedBattle): Promise<FateOutcome[]> {
    const st = b.saved.state;
    const now = this.game.now();
    const fleetIds = st.sides.flatMap((s) => s.forces.map((f) => f.fleetId)).filter((x): x is number => x != null);
    const owners = await fleetOwners(q, fleetIds);
    const out: FateOutcome[] = [];
    for (let si = 0; si < 2; si++) {
      const side = st.sides[si];
      const enemy = st.sides[1 - si];
      for (const f of side.forces) {
        if (f.commanderId == null || f.fleetId == null) continue;
        const sq = CommanderFateService.flagshipSquad(side, f.fleetId);
        if (!sq) continue;
        const lost = sq.startCount - alive(sq);
        if (lost <= 0) continue;
        const rng = rngOf(b.id * 7919 + f.commanderId * 104_729);
        const destroyed = alive(sq) === 0 || rng() < lost / sq.startCount;
        if (!destroyed) continue;
        const c = await fateCommanderById(q, f.commanderId, true);
        const own = owners.get(f.fleetId);
        if (!c || c.owner_id == null || !own || c.owner_id !== own.ownerId) continue;
        let fate: 'killed' | 'captured' | 'escaped' = commanderFateOf(rng(), this.cfg.chances);
        let captor: { type: FleetOwnerType; id: number } | null = null;
        if (fate === 'captured') {
          const cf = CommanderFateService.captorForce(enemy);
          const co = cf?.fleetId != null ? owners.get(cf.fleetId) : undefined;
          if (co && co.ownerId !== c.owner_id) captor = { type: co.ownerType as FleetOwnerType, id: co.ownerId };
          else fate = 'escaped';
        }
        await detachFromFleets(q, c.id, now);
        if (fate === 'killed') await markKilled(q, c, now);
        else if (fate === 'captured') await markCaptured(q, c, captor!, now, now + this.cfg.autoReleaseDays * DAY_MS);
        else await markResting(q, c, now, now + this.cfg.restS * 1000);
        f.commanderId = null;
        out.push({ commanderId: c.id, fate, ownerType: (c.owner_type ?? 'character') as FleetOwnerType, ownerId: c.owner_id, captor });
      }
    }
    if (out.length) this.pending.set(b.id, [...(this.pending.get(b.id) ?? []), ...out]);
    return out;
  }

  /** battleEnded（事务已提交）：发 commanderFate 事件和通知 */
  async flushBattle(battleId: number, systemId: number): Promise<void> {
    const list = this.pending.get(battleId);
    if (!list) return;
    this.pending.delete(battleId);
    for (const o of list) await this.announce(o, battleId, systemId);
  }

  private async announce(o: FateOutcome, battleId: number | null, systemId: number | null): Promise<void> {
    const q = this.game.db;
    const c = await fateCommanderById(q, o.commanderId);
    const name = c?.name ?? `#${o.commanderId}`;
    const word: Record<CommanderFate, string> = { killed: '阵亡', captured: '被俘', escaped: '逃脱，回据点休整 24 小时', released: '获释归队', persuaded: '被劝降' };
    const fx = new Effects();
    const text = `指挥官「${name}」${word[o.fate]}`;
    const owners = await this.supply.recipientsOf(q, o.ownerType, o.ownerId);
    const captors = o.captor ? await this.supply.recipientsOf(q, o.captor.type, o.captor.id) : [];
    const ids = [...new Set([...owners, ...captors])];
    for (const id of owners) fx.note(id, 'important', text);
    for (const id of captors) fx.note(id, 'important', o.fate === 'captured' ? `俘获敌方指挥官「${name}」` : text);
    fx.flush(this.game);
    await this.game.events.emit('commanderFate', { commanderId: o.commanderId, fate: o.fate, ownerType: o.ownerType, ownerId: o.ownerId, captor: o.captor, battleId });
    if (ids.length)
      await this.game.events.emit('notifyEvent', {
        type: 'commanderFate',
        recipients: ids.map((id) => ({ kind: 'character' as const, id })),
        title: '指挥官命运',
        text,
        ...(systemId != null ? { goto: `system:${systemId}` as const } : {}),
        data: { commanderId: o.commanderId, fate: o.fate, ...(battleId != null ? { battleId } : {}), ...(systemId != null ? { systemId } : {}) },
      });
  }

  /** 原所有者的显示名 */
  private async ownerName(q: Queryable, type: string | null, id: number | null): Promise<string> {
    if (type == null || id == null) return '';
    const o = decodeFleetOwner(type, id);
    if (!o) return '';
    if (o.type === 'character') return nameOfChar(q, o.id);
    if (o.type === 'playerFaction') return (await playerFactionName(q, o.id)) ?? `势力 #${o.id}`;
    return FACTION_NAME[o.faction] ?? o.faction;
  }

  async captiveView(q: Queryable, c: FateCommanderRow): Promise<CaptiveView> {
    return {
      commanderId: c.id,
      name: c.name,
      level: c.level,
      formerOwner: await this.ownerName(q, c.former_owner_type, c.former_owner_id),
      capturedAt: c.captured_at ?? 0,
      autoReleaseAt: c.release_at ?? 0,
      persuadeAt: c.persuade_at ?? 0,
      persuadeChance: persuadeChanceOf(c.level, this.cfg.persuade),
    };
  }

  /** 角色能处置的俘虏的持有方：本人（角色舰队俘获的），以及能管理舰队的玩家势力 */
  private async captorKeysOf(q: Queryable, charId: number): Promise<{ type: string; id: number }[]> {
    const out = [{ type: 'character', id: charId }];
    const role = await factionRoleOf(this.game, q, charId);
    if (role && canManageFleets(role)) out.push({ type: 'playerFaction', id: -role.factionId });
    return out;
  }

  /** 角色能处置的俘虏列表 */
  async captives(charId: number): Promise<CaptiveView[]> {
    const q = this.game.db;
    const out: CaptiveView[] = [];
    for (const k of await this.captorKeysOf(q, charId)) for (const c of await captivesOf(q, k.type, k.id)) out.push(await this.captiveView(q, c));
    return out;
  }

  /** 日薪付到：角色所有者从现在起按天付；势力所有者不按角色日薪扣 */
  private paidUntilFor(ownerType: string | null, now: number, firstDayFree: boolean): number {
    return ownerType === 'character' ? (firstDayFree ? now + DAY_MS : now) : NEVER_DUE;
  }

  /** CaptiveAction（523）：释放或劝降。劝降返回成功与否和下次可劝降时刻。 */
  async act(charId: number, p: CaptiveActionRequest): Promise<Fail | { commanderId: number; action: 'release' | 'persuade'; success: boolean; chance: number; nextAt: number | null }> {
    if (!isInt(p?.commanderId)) return { code: 'INVALID_INPUT', params: { field: 'commanderId' } };
    if (p.action !== 'release' && p.action !== 'persuade') return { code: 'INVALID_INPUT', params: { field: 'action' } };
    let outcome: FateOutcome | null = null;
    try {
      const r = await this.game.db.tx(async (q) => {
        const now = this.game.now();
        const c = await fateCommanderById(q, p.commanderId, true);
        if (!c || c.status !== 'captive' || c.captor_type == null || c.captor_id == null) bail('INVALID_INPUT', { field: 'commanderId' });
        const keys = await this.captorKeysOf(q, charId);
        if (!keys.some((k) => k.type === c!.captor_type && k.id === c!.captor_id)) bail('NO_PERMISSION', { reason: 'notCaptor' });
        const chance = persuadeChanceOf(c!.level, this.cfg.persuade);
        const base = { ownerType: (c!.former_owner_type ?? 'character') as FleetOwnerType, ownerId: c!.former_owner_id ?? 0, captor: { type: c!.captor_type as FleetOwnerType, id: c!.captor_id! } };
        if (p.action === 'release') {
          await restoreOwner(q, c!.id, now, this.paidUntilFor(c!.former_owner_type, now, false));
          outcome = { commanderId: c!.id, fate: 'released', ...base };
          return { commanderId: c!.id, action: 'release' as const, success: true, chance, nextAt: null };
        }
        if (c!.persuade_at != null && now < c!.persuade_at) bail('INVALID_INPUT', { reason: 'cooldown', at: c!.persuade_at });
        const roll = rngOf(c!.id * 1_000_003 + c!.persuade_tries * 7_919 + (c!.captured_at ?? 0) % 1_000_000)();
        const nextAt = now + this.cfg.persuade.intervalS * 1000;
        if (roll < chance) {
          await transferToCaptor(q, c!, now, this.paidUntilFor(c!.captor_type, now, true));
          outcome = { commanderId: c!.id, fate: 'persuaded', ...base };
          return { commanderId: c!.id, action: 'persuade' as const, success: true, chance, nextAt: null };
        }
        await persuadeFailed(q, c!.id, now, nextAt);
        return { commanderId: c!.id, action: 'persuade' as const, success: false, chance, nextAt };
      });
      if (outcome) await this.announce(outcome, null, null);
      this.game.push(charId, ['military']);
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** 到期处理（每 60 s）：休整结束回到原所有者；俘虏满 30 天自动释放 */
  async settleDue(now: number = this.game.now()): Promise<number> {
    let n = 0;
    for (const c0 of await restDue(this.game.db, now)) {
      await this.game.db.tx(async (q) => {
        const c = await fateCommanderById(q, c0.id, true);
        if (!c || c.status !== 'resting' || (c.rest_until ?? 0) > now) return;
        await restoreOwner(q, c.id, now, this.paidUntilFor(c.former_owner_type, now, false));
      });
      if (c0.former_owner_type === 'character' && c0.former_owner_id != null) this.game.push(c0.former_owner_id, ['military']);
      n++;
    }
    for (const c0 of await releaseDue(this.game.db, now)) {
      const done = await this.game.db.tx(async (q) => {
        const c = await fateCommanderById(q, c0.id, true);
        if (!c || c.status !== 'captive' || (c.release_at ?? 0) > now) return false;
        await restoreOwner(q, c.id, now, this.paidUntilFor(c.former_owner_type, now, false));
        return true;
      });
      if (!done) continue;
      n++;
      await this.announce(
        {
          commanderId: c0.id,
          fate: 'released',
          ownerType: (c0.former_owner_type ?? 'character') as FleetOwnerType,
          ownerId: c0.former_owner_id ?? 0,
          captor: c0.captor_type != null && c0.captor_id != null ? { type: c0.captor_type as FleetOwnerType, id: c0.captor_id } : null,
        },
        null,
        null,
      );
    }
    return n;
  }
}
