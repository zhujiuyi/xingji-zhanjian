import { currentImplants } from '../skills/implantEffects';
import { implantTotal } from '@xj/shared/formulas/implants';
import { FACTIONS } from '@xj/shared/config/types';
import {
  allocatePoints,
  commanderWageOf,
  fleetCommandMods,
  levelOfXp,
  POINTS_PER_LEVEL,
  type CommandStats,
  type FleetCommandMods,
} from '@xj/shared/formulas/military';
import type { CommanderAssignPayload, CommanderInfo } from '@xj/shared/military/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail, whereIs } from '../asset/assetService';
import { Effects } from '../contract/common';
import type { Queryable } from '../db/db';
import { addBalance } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import { dayOf } from '../util/scheduler';
import {
  commanderById,
  commandersWageDue,
  deleteCommander,
  deletePool,
  hireCommander,
  insertCommander,
  poolRows,
  setFleetCommander,
  updateCommander,
  type CommanderRow,
} from './commanderRepo';
import { fleetById, type FleetRow } from './fleetRepo';
import { DAY_MS, RENT_CODE, type FleetService } from './fleetService';

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** mulberry32：以空间站编号和日序号为种子，同一天同一站的招募池可复现。 */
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

export const statsOf = (c: Pick<CommanderRow, 'attack' | 'defense' | 'mobility' | 'logistics'>): CommandStats => ({
  attack: c.attack,
  defense: c.defense,
  mobility: c.mobility,
  logistics: c.logistics,
});

/**
 * NPC 指挥官（M3 任务 4，《舰船装配与战斗设计》5.12）：每座有船坞的 NPC 空间站每天一批待招募指挥官；
 * 雇佣付首日日薪（S10），之后按天付；派到舰队、摘下、解雇；参战得经验升级，每级 3 点按特性倾向分配。
 */
export class CommanderService {
  constructor(
    private readonly game: GameServer,
    private readonly fleets: FleetService,
  ) {}

  private get cfg() {
    return this.game.pack.military;
  }

  info(c: CommanderRow, fleetId: number | null = null): CommanderInfo {
    return {
      id: c.id,
      name: c.name,
      level: c.level,
      xp: c.xp,
      attack: c.attack,
      defense: c.defense,
      mobility: c.mobility,
      logistics: c.logistics,
      traits: c.traits,
      status: c.status,
      fleetId,
      dailyWage: commanderWageOf(c.level, this.cfg.wagePerLevel),
    };
  }

  /** 空间站今天的招募池（第一次查询时生成；换日后整批换新）。 */
  async poolAt(stationId: number): Promise<CommanderInfo[]> {
    if (!this.fleets.hasShipyard(stationId)) return [];
    const day = dayOf(this.game.now());
    return this.game.db.tx(async (q) => {
      let rows = await poolRows(q, stationId);
      if (!rows.length || rows.some((r) => r.pool_day !== day)) {
        await deletePool(q, stationId);
        rows = await this.generatePool(q, stationId, day);
      }
      return rows.map((r) => this.info(r));
    });
  }

  /** 角色停靠站的招募池（不在站里为空）。 */
  async poolFor(charId: number): Promise<CommanderInfo[]> {
    const { docked } = await whereIs(this.game.db, charId);
    return docked == null ? [] : this.poolAt(docked);
  }

  private async generatePool(q: Queryable, stationId: number, day: number): Promise<CommanderRow[]> {
    const rng = rngOf(stationId * 100_003 + day);
    const pick = (k: number) => Math.floor(rng() * k);
    const st = this.game.map.stations[stationId];
    const faction = st?.ownerFaction ?? FACTIONS[pick(FACTIONS.length)];
    const names = this.cfg.commanderNames[faction];
    const traitKeys = Object.keys(this.cfg.traits);
    const out: CommanderRow[] = [];
    const used = new Set<string>();
    for (let i = 0; i < this.cfg.poolPerStation; i++) {
      let name = '';
      for (let tries = 0; tries < 10 && (!name || used.has(name)); tries++) name = names.family[pick(names.family.length)] + names.given[pick(names.given.length)];
      used.add(name);
      const trait = traitKeys[pick(traitKeys.length)];
      const stats = allocatePoints({ attack: 0, defense: 0, mobility: 0, logistics: 0 }, POINTS_PER_LEVEL, this.cfg.traits[trait].lean, pick);
      out.push(await insertCommander(q, { poolStationId: stationId, poolDay: day, name, level: 1, stats, traits: [trait], at: this.game.now() }));
    }
    return out;
  }

  private async op<T>(charId: number, fn: (q: Queryable, fx: Effects, now: number) => Promise<T>): Promise<Fail | T> {
    const fx = new Effects();
    try {
      const r = await this.game.assets.queue.run(charId, () => this.game.db.tx((q) => fn(q, fx, this.game.now())));
      fx.flush(this.game);
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** 雇佣停靠空间站今天招募池里的指挥官，付首日日薪。 */
  async hire(charId: number, commanderId: number): Promise<Fail | CommanderInfo> {
    if (!isInt(commanderId)) return { code: 'INVALID_INPUT', params: { field: 'commanderId' } };
    return this.op(charId, async (q, fx, now) => {
      const { docked } = await whereIs(q, charId);
      if (docked == null) bail('NOT_DOCKED');
      const c = await commanderById(q, commanderId, true);
      if (!c || c.owner_id != null || c.pool_station_id !== docked || c.pool_day !== dayOf(now)) bail('INVALID_INPUT', { field: 'commanderId' });
      const wage = commanderWageOf(c!.level, this.cfg.wagePerLevel);
      if ((await addBalance(q, 'character', charId, -wage, RENT_CODE, { type: 'commander', id: c!.id }, now)) == null) bail('NOT_ENOUGH_MONEY', { need: wage });
      await hireCommander(q, c!.id, charId, now, now + DAY_MS);
      fx.push(charId, 'military', 'wallet');
      return this.info({ ...c!, owner_id: charId, status: 'idle', pool_station_id: null, pool_day: null });
    });
  }

  /** 派到舰队、摘下或解雇。 */
  async assign(charId: number, p: CommanderAssignPayload): Promise<Fail | null> {
    if (!isInt(p?.commanderId)) return { code: 'INVALID_INPUT', params: { field: 'commanderId' } };
    return this.op(charId, async (q, fx, now) => {
      const c = await commanderById(q, p.commanderId, true);
      if (!c || c.owner_id !== charId) bail('INVALID_INPUT', { field: 'commanderId' });
      const [cur] = await q.query<{ id: number; status: string }>(`select id, status from fleet where commander_id = $1`, [c!.id]);
      if (cur?.status === 'combat') bail('COMBAT_TIMER');
      if (p.dismiss) {
        await deleteCommander(q, c!.id);
      } else if (p.fleetId == null) {
        if (cur) await setFleetCommander(q, cur.id, null, now);
      } else {
        if (!isInt(p.fleetId)) bail('INVALID_INPUT', { field: 'fleetId' });
        const f = await fleetById(q, p.fleetId, true);
        if (!f || f.owner_id !== charId) bail('INVALID_INPUT', { field: 'fleetId' });
        if (f!.status === 'combat') bail('COMBAT_TIMER');
        await setFleetCommander(q, f!.id, c!.id, now);
        fx.after(() => void this.game.events.emit('fleetChanged', { ownerId: charId, fleetId: f!.id }));
      }
      if (cur) fx.after(() => void this.game.events.emit('fleetChanged', { ownerId: charId, fleetId: cur.id }));
      fx.push(charId, 'military');
      return null;
    });
  }

  /** 按天付日薪；钱不够的指挥官离开（从舰队摘下并删除）并通知。返回离开的人数。 */
  async collectWages(): Promise<number> {
    const now = this.game.now();
    let left = 0;
    for (const c of await commandersWageDue(this.game.db, now)) {
      const r = await this.op(c.owner_id!, async (q, fx) => {
        const cur = await commanderById(q, c.id, true);
        if (!cur || cur.owner_id == null || cur.wage_paid_until > now) return 0;
        const wage = commanderWageOf(cur.level, this.cfg.wagePerLevel);
        if ((await addBalance(q, 'character', cur.owner_id, -wage, RENT_CODE, { type: 'commander', id: cur.id }, now)) != null) {
          await updateCommander(q, cur.id, { wage_paid_until: cur.wage_paid_until + DAY_MS }, now);
          fx.push(cur.owner_id, 'wallet');
          return 0;
        }
        await deleteCommander(q, cur.id);
        fx.push(cur.owner_id, 'military');
        fx.note(cur.owner_id, 'important', `余额不足以支付指挥官「${cur.name}」的日薪 ${wage.toLocaleString()} 币，指挥官已离开`);
        return 1;
      });
      if (typeof r === 'number') left += r;
    }
    return left;
  }

  /**
   * 参战经验（战报结算时调用，在调用方的事务里）：累计经验对应的等级提高时，每升一级按特性倾向加 3 点。
   * 返回升了几级。
   */
  async awardXp(q: Queryable, commanderId: number, xp: number): Promise<number> {
    const c = await commanderById(q, commanderId, true);
    if (!c || xp <= 0) return 0;
    const total = c.xp + Math.round(xp);
    const level = levelOfXp(total, this.cfg.xpToLevel);
    const gained = Math.max(0, level - c.level);
    let stats = statsOf(c);
    if (gained) {
      const rng = rngOf(c.id * 7919 + level);
      const lean = this.cfg.traits[c.traits[0]]?.lean ?? null;
      stats = allocatePoints(stats, gained * POINTS_PER_LEVEL, lean, (k) => Math.floor(rng() * k));
    }
    await updateCommander(q, c.id, { xp: total, level: Math.max(level, c.level), ...stats }, this.game.now());
    return gained;
  }

  /**
   * 舰队的指挥修正（数值结算、实时模拟落地共用）：NPC 指挥官 + 特性；playerLed 为真时每项取玩家（指挥技能等级 × 2，M4 任务 8 读真实等级）与指挥官中较高的；
   * present 为真（玩家在场实时指挥）时伤害和维修量再 +5%。
   */
  async modsOf(q: Queryable, f: Pick<FleetRow, 'commander_id' | 'status'> & { owner_id?: number }, o: { playerLed?: boolean; present?: boolean; playerId?: number } = {}): Promise<FleetCommandMods & { level: number | null }> {
    const c = f.commander_id != null ? await commanderById(q, f.commander_id) : null;
    let player: CommandStats | null = null;
    const playerId = o.playerId ?? f.owner_id;
    if (o.playerLed && playerId != null && playerId > 0) {
      const lv = (k: string) => skillsOf(this.game).levelOf(playerId, k, q);
      const [a, d, m, l] = await Promise.all(['offense_command', 'defense_command', 'mobility_command', 'logistics_command'].map(lv));
      const implants = await currentImplants(q, this.game.pack, playerId);
      player = { attack: a * 2 + implantTotal(implants,'command.attack'), defense: d * 2 + implantTotal(implants,'command.defense'),
        mobility: m * 2 + implantTotal(implants,'command.mobility'), logistics: l * 2 + implantTotal(implants,'command.logistics') };
    }
    const mods = fleetCommandMods({
      commander: c ? statsOf(c) : null,
      traits: (c?.traits ?? []).map((t) => this.cfg.traits[t]?.modifiers ?? []),
      player,
      present: o.present,
      garrison: f.status === 'garrison',
    });
    return { ...mods, level: c?.level ?? null };
  }
}
