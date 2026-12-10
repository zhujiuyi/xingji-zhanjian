import { decodeFleetOwner, NPC_FLEET_OWNER_BASE } from '@xj/shared/military/types';
import { isPlayerFactionKey } from '@xj/shared/nation/types';
import type { WarPartyKey } from '@xj/shared/war/types';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import type { FleetRow } from '../military/fleetRepo';
import { controlOf } from '../territory/control';
import { warOf, type WarModule } from '../war/index';

/** 外交与战争模块（M6）；只登记 M3 模块的测试里没有 */
function warMaybe(game: GameServer): WarModule | null {
  try {
    return warOf(game);
  } catch {
    return null;
  }
}

/**
 * 战略层的外交身份缓存（M6 任务 11，工程决定 13）：舰队所有者编号 → 外交身份（角色 = [效忠势力, corp:<军团>]；
 * 玩家势力舰队 = [pf:<编号>]；NPC 势力舰队 = [势力 key]）。每轮推进前、查询视野前刷新（一次查库），
 * 敌对判定（同步）读缓存。
 */
export class StrategicPolity {
  private readonly parties = new Map<number, readonly WarPartyKey[]>();
  private readonly combatParties = new Map<number, readonly WarPartyKey[]>();

  constructor(private readonly game: GameServer) {}

  /** 外交与战争模块已登记（只有 M3 模块的测试里为假：敌对只看进攻意图） */
  get enabled(): boolean {
    return warMaybe(this.game) != null;
  }

  /** 补查缓存里还没有的角色所有者（下令校验用） */
  async ensure(ownerIds: number[], q: Queryable = this.game.db): Promise<void> {
    const war = warMaybe(this.game);
    const miss = [...new Set(ownerIds.filter((id) => id > 0 && !this.parties.has(id)))];
    if (!war || !miss.length) return;
    const m = await war.partiesOfCharacters(q, miss);
    for (const id of miss) this.parties.set(id, m.get(id) ?? []);
    const combat = await war.partiesOfCharacters(q, miss, true);
    for (const id of miss) this.combatParties.set(id, combat.get(id) ?? []);
  }

  /** 非角色所有者的外交身份（不查库） */
  private static ownerParties(ownerId: number): WarPartyKey[] {
    const o = decodeFleetOwner(-ownerId >= NPC_FLEET_OWNER_BASE ? 'npcFaction' : 'playerFaction', ownerId);
    if (o?.type === 'playerFaction') return [`pf:${o.id}`];
    if (o?.type === 'npcFaction') return [o.faction];
    return [];
  }

  /** 刷新这些舰队的所有者和在线角色的外交身份 */
  async refresh(fleets: readonly Pick<FleetRow, 'owner_id'>[]): Promise<void> {
    const war = warMaybe(this.game);
    if (!war) return;
    const chars = [...new Set([...fleets.map((f) => f.owner_id).filter((id) => id > 0), ...this.game.sessions.keys()])];
    const m = await war.partiesOfCharacters(this.game.db, chars);
    const combat = await war.partiesOfCharacters(this.game.db, chars, true);
    this.parties.clear();
    this.combatParties.clear();
    for (const id of chars) this.parties.set(id, m.get(id) ?? []);
    for (const id of chars) this.combatParties.set(id, combat.get(id) ?? []);
    for (const f of fleets) if (f.owner_id < 0 && !this.parties.has(f.owner_id)) this.parties.set(f.owner_id, StrategicPolity.ownerParties(f.owner_id));
  }

  partiesOf(ownerId: number): readonly WarPartyKey[] {
    return this.parties.get(ownerId) ?? (ownerId < 0 ? StrategicPolity.ownerParties(ownerId) : []);
  }

  /** 两个所有者处于交战（含军团宣战、附庸随宗主参战）；新手星系、万象星域里不算 */
  atWar(a: number, b: number, systemId: number): boolean {
    const war = warMaybe(this.game);
    if (!war || a === b) return false;
    try {
      if (controlOf(this.game).isLocked(systemId)) return false;
    } catch {
      // 领土模块没有登记
    }
    const pa = this.combatParties.get(a) ?? this.partiesOf(a);
    const pb = this.combatParties.get(b) ?? this.partiesOf(b);
    return pa.length > 0 && pb.length > 0 && war.isHostileParties(pa, pb);
  }

  /** 所有者 owner 与外交身份 target 交战（授权进攻的目标校验：系统的控制者） */
  atWarWith(owner: number, target: WarPartyKey): boolean {
    const war = warMaybe(this.game);
    return !!war && war.isHostileParties(this.combatParties.get(owner) ?? this.partiesOf(owner), [target]);
  }

  /** viewer 共享战略视野、显示为友方的所有者（同一玩家势力、结盟、宗主与附庸；玩家势力舰队也算） */
  friendlyOwners(viewer: number): number[] {
    const war = warMaybe(this.game);
    if (!war) return [];
    const mine = this.partiesOf(viewer).filter(isPlayerFactionKey);
    if (!mine.length) return [];
    const same = (p: WarPartyKey) => mine.some((m) => m === p || war.allied(m, p) || war.suzerainOf(m) === p || war.suzerainOf(p) === m);
    const out: number[] = [];
    for (const [id, ps] of this.parties) if (id !== viewer && ps.some((p) => isPlayerFactionKey(p) && same(p))) out.push(id);
    return out;
  }
}
