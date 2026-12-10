import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { combatPower } from '@xj/shared/formulas/battle';
import { hullCombatOf } from '@xj/shared/formulas/military';
import {
  captureScore,
  captureTierOf,
  clampWeariness,
  difficultyOf,
  killScore,
  wearinessAccrual,
  wearinessFromPlanets,
  wearinessFromPowerLoss,
} from '@xj/shared/formulas/war';
import { decodeFleetOwner, NPC_FLEET_OWNER_BASE } from '@xj/shared/military/types';
import { isNpcFactionKey, isPlayerFactionKey, playerFactionIdOf, type PolityKey } from '@xj/shared/nation/types';
import type { NotifyEventType, NotifyGoto } from '@xj/shared/notify/types';
import { MsgType } from '@xj/shared/protocol/messages';
import {
  allianceIdOfParty,
  alliancePartyKey,
  corpIdOfParty,
  partyPair,
  type DiplomacyState,
  type WarChange,
  type WarEndKind,
  type WarKind,
  type WarPartyKey,
  type WarScoreReason,
  type WarUpdatePayload,
} from '@xj/shared/war/types';
import { reportById } from '../battle/battleRepo';
import { employmentParties } from '../contract/employment';
import type { Queryable } from '../db/db';
import { updateNationWarStanding } from '../faction/standingPolicy';
import type { GameServer } from '../game';
import type { M6Events, NotifyRecipient } from '../services';
import { controlOf, type ControlUpdate } from '../territory/control';
import * as D from './diplomacyRepo';
import * as W from './warStateRepo';

/** 一对关系（缓存；side_a < side_b） */
export interface RelationEntry {
  a: WarPartyKey;
  b: WarPartyKey;
  state: DiplomacyState;
  since: number;
  until: number | null;
  warId: number | null;
  vassalSide: WarPartyKey | null;
  terms: Record<string, unknown>;
}

/** 没结束的战争（缓存，供同步判定准备期是否已过、军团宣战是否到期） */
export interface WarCacheEntry {
  id: number;
  kind: WarKind;
  a: WarPartyKey;
  b: WarPartyKey;
  attacker: WarPartyKey;
  status: 'preparing' | 'active';
  startsAt: number;
  expiresAt: number | null;
}

const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
const toEntry = (r: D.DiplomacyRow): RelationEntry => ({
  a: r.side_a as WarPartyKey,
  b: r.side_b as WarPartyKey,
  state: r.state as DiplomacyState,
  since: Number(r.since),
  until: r.until == null ? null : Number(r.until),
  warId: r.war_id == null ? null : Number(r.war_id),
  vassalSide: (r.vassal_side as WarPartyKey | null) ?? null,
  terms: r.terms ?? {},
});
const toWarEntry = (w: W.WarRow): WarCacheEntry | null =>
  w.status === 'ended'
    ? null
    : {
        id: Number(w.id),
        kind: w.kind,
        a: w.side_a as WarPartyKey,
        b: w.side_b as WarPartyKey,
        attacker: w.attacker as WarPartyKey,
        status: w.status,
        startsAt: Number(w.starts_at),
        expiresAt: w.expires_at == null ? null : Number(w.expires_at),
      };

/** 战争里哪一方：side_a 为 'a' */
export function sideOf(w: Pick<W.WarRow, 'side_a' | 'side_b'>, party: string): 'a' | 'b' | null {
  return w.side_a === party ? 'a' : w.side_b === party ? 'b' : null;
}
/** NPC 势力在哪一方（kind = npc） */
export function npcSideOf(w: Pick<W.WarRow, 'side_a' | 'side_b'>): 'a' | 'b' | null {
  return isNpcFactionKey(w.side_a) ? 'a' : isNpcFactionKey(w.side_b) ? 'b' : null;
}
const other = (s: 'a' | 'b'): 'a' | 'b' => (s === 'a' ? 'b' : 'a');

/** war_event.kind ← 计分原因 */
const EVENT_KIND: Record<WarScoreReason, string> = {
  planet: 'capture',
  systemCapital: 'capture',
  regionCapital: 'capture',
  kill: 'kill',
  punitiveRepelled: 'punitiveRepelled',
  treaty: 'ended',
  gm: 'weariness',
};

/**
 * 事务提交后要做的事（缓存、事件、通知、推送、控制层发布）。各写操作在事务里往这里记，提交后调 flush()；回滚时丢弃即可。
 */
export class WarFx {
  readonly relations = new Map<string, RelationEntry | null>();
  readonly wars = new Map<number, WarCacheEntry | null>();
  readonly emits: (() => void)[] = [];
  readonly notifies: M6Events['notifyEvent'][] = [];
  readonly controls: ControlUpdate[] = [];
  readonly pushParties = new Set<string>();
  readonly pushWarIds = new Set<number>();
  readonly pushChanged = new Set<WarChange>();
  readonly afters: (() => void)[] = [];

  push(parties: readonly string[], changed: WarChange[], warIds: number[] = []): void {
    parties.forEach((p) => this.pushParties.add(p));
    changed.forEach((c) => this.pushChanged.add(c));
    warIds.forEach((w) => this.pushWarIds.add(w));
  }
}

/** 战争分数与厌战度的一次结果（warScored 负载） */
export type WarScoredEvent = M6Events['warScored'];

/**
 * 外交关系与战争状态（M6 任务 9，工程决定 12、13）：关系缓存与同步敌对判定、建 / 开战 / 结束战争、战争分数与厌战度、
 * 准备期与停战期扫描、按事件累计分数（controlChanged 攻占、battleEnded 与 shipDestroyed 击毁）。
 */
export class WarStateService {
  alliances?: {
    characterParties(q: Queryable, charIds: number[], now: number): Promise<{ id: number; loyalty: string | null; corp_id: number | null; alliance_id: number | null }[]>;
    namesOf(q: Queryable, allianceIds: number[]): Promise<Map<number, string>>;
  };
  private readonly relations = new Map<string, RelationEntry>();
  /** 附庸 → 宗主 */
  private readonly suzerains = new Map<string, WarPartyKey>();
  private readonly wars = new Map<number, WarCacheEntry>();
  private loadP: Promise<void> | null = null;
  private loaded = false;
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly game: GameServer) {}

  private get cfg() {
    return this.game.pack.war;
  }

  // ———————————————— 缓存 ————————————————

  /** 载入关系与进行中的战争（可重复调用；不能在事务里调用） */
  ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    if (!this.loadP)
      this.loadP = this.reload().then(
        () => {
          this.loaded = true;
        },
        (e: unknown) => {
          this.loadP = null;
          throw e;
        },
      );
    return this.loadP;
  }

  async reload(q: Queryable = this.game.db): Promise<void> {
    const rels = await D.allRelations(q);
    const wars = await W.openWars(q);
    this.relations.clear();
    this.suzerains.clear();
    this.wars.clear();
    for (const r of rels) this.setRelationCache(toEntry(r));
    for (const w of wars) {
      const e = toWarEntry(w);
      if (e) this.wars.set(e.id, e);
    }
  }

  private setRelationCache(e: RelationEntry | null, key?: string): void {
    const k = key ?? (e ? pairKey(e.a, e.b) : '');
    const old = this.relations.get(k);
    if (old?.state === 'vassal' && old.vassalSide) this.suzerains.delete(old.vassalSide);
    if (!e) {
      this.relations.delete(k);
      return;
    }
    this.relations.set(k, e);
    if (e.state === 'vassal' && e.vassalSide) this.suzerains.set(e.vassalSide, e.vassalSide === e.a ? e.b : e.a);
  }

  /** 提交后：更新缓存、发布控制层、发事件与通知、推 WarUpdate */
  flush(fx: WarFx): void {
    for (const [k, e] of fx.relations) this.setRelationCache(e, k);
    for (const [id, w] of fx.wars) {
      if (w) this.wars.set(id, w);
      else this.wars.delete(id);
    }
    if (fx.controls.length) controlOf(this.game).publish(fx.controls);
    for (const f of fx.afters) f();
    for (const f of fx.emits) f();
    for (const n of fx.notifies) void this.game.events.emit('notifyEvent', n);
    if (fx.pushParties.size) this.pushTo([...fx.pushParties], [...fx.pushChanged], [...fx.pushWarIds]);
  }

  // ———————————————— 同步判定（任务 7、11 用） ————————————————

  /** 两方之间的有效关系（准备期已过算交战、军团宣战到期与停战期满算中立；不考虑附庸连带） */
  relation(a: WarPartyKey, b: WarPartyKey, now: number = this.game.now()): DiplomacyState {
    if (a === b) return 'neutral';
    const r = this.relations.get(pairKey(a, b));
    if (!r) return 'neutral';
    if (r.state === 'preparing' || r.state === 'war') {
      const w = r.warId != null ? this.wars.get(r.warId) : undefined;
      if (!w) return r.state;
      if (w.expiresAt != null && w.expiresAt <= now && w.startsAt <= now) return 'neutral';
      return w.startsAt <= now ? 'war' : 'preparing';
    }
    if (r.state === 'truce' && r.until != null && r.until <= now) return 'neutral';
    return r.state;
  }

  /** 附庸势力的宗主（不是附庸为 null） */
  suzerainOf(party: WarPartyKey): WarPartyKey | null {
    return this.suzerains.get(party) ?? null;
  }

  /** 参战时算作同一方的势力：本身 + 宗主（宗主宣战时附庸自动参战，8.7） */
  private expand(x: WarPartyKey): WarPartyKey[] {
    const s = this.suzerains.get(x);
    return s && s !== x ? [x, s] : [x];
  }

  /** 两方是否处于交战（含附庸随宗主参战；准备期内为 false） */
  atWar(a: WarPartyKey, b: WarPartyKey, now: number = this.game.now()): boolean {
    if (a === b) return false;
    for (const x of this.expand(a)) for (const y of this.expand(b)) if (x !== y && this.relation(x, y, now) === 'war') return true;
    return false;
  }

  /** 敌对判定（工程决定 13 的外交部分）：处于交战。任务 11 在战略层把它与“进攻意图”取或 */
  isHostile(a: WarPartyKey, b: WarPartyKey, now: number = this.game.now()): boolean {
    return this.atWar(a, b, now);
  }

  /** 两组身份（例如角色的效忠势力 + 所在军团）之间是否有任何一对交战 */
  isHostileParties(as: readonly WarPartyKey[], bs: readonly WarPartyKey[], now: number = this.game.now()): boolean {
    for (const a of as) for (const b of bs) if (this.atWar(a, b, now)) return true;
    return false;
  }

  /** 是否结盟（颜色蓝、共享视野） */
  allied(a: WarPartyKey, b: WarPartyKey): boolean {
    return this.relation(a, b) === 'alliance';
  }

  /** 某方当前交战的对象（不含附庸连带） */
  enemiesOf(party: WarPartyKey, now: number = this.game.now()): WarPartyKey[] {
    const out: WarPartyKey[] = [];
    for (const r of this.relations.values()) {
      if (r.a !== party && r.b !== party) continue;
      const o = r.a === party ? r.b : r.a;
      if (this.relation(r.a, r.b, now) === 'war') out.push(o);
    }
    return out;
  }

  /** 缓存里的关系（外交页签的快速读、测试） */
  relationEntry(a: WarPartyKey, b: WarPartyKey): RelationEntry | null {
    return this.relations.get(pairKey(a, b)) ?? null;
  }

  // ———————————————— 身份解析 ————————————————

  /** 角色的外交身份：效忠的势力、军团和当前参战的联盟。 */
  async partiesOfCharacters(q: Queryable, charIds: number[], includeEmployment = false): Promise<Map<number, WarPartyKey[]>> {
    const out = new Map<number, WarPartyKey[]>();
    const ids = [...new Set(charIds)];
    const employed = includeEmployment ? await employmentParties(q, ids, this.game.now()) : [];
    const participants = [...new Set([...ids, ...employed.map(({ employer_id }) => Number(employer_id))])];
    const rows: { id: number; loyalty: string | null; corp_id: number | null; alliance_id?: number | null }[] =
      await (this.alliances?.characterParties(q, participants, this.game.now()) ?? D.charParties(q, participants));
    for (const r of rows) {
      const l: WarPartyKey[] = [];
      if (r.loyalty && (isNpcFactionKey(r.loyalty) || isPlayerFactionKey(r.loyalty))) l.push(r.loyalty);
      if (r.corp_id != null) l.push(`corp:${Number(r.corp_id)}`);
      if (r.alliance_id != null) l.push(alliancePartyKey(r.alliance_id));
      out.set(Number(r.id), l);
    }
    if (!employed.length) return out;
    const memberships = new Map(ids.filter((id) => out.has(id)).map((id) => [id, new Set(out.get(id) ?? [])]));
    for (const { worker_id, employer_id } of employed) {
      for (const party of out.get(Number(employer_id)) ?? []) {
        if (this.enemiesOf(party).length) memberships.get(Number(worker_id))?.add(party);
      }
    }
    return new Map([...memberships].map(([id, parties]) => [id, [...parties]]));
  }

  /** 舰队 / 战斗力量所有者编号（角色为正；势力舰队为编码后的负数）→ 外交身份 */
  async partiesOfOwners(q: Queryable, ownerIds: number[], includeEmployment = false): Promise<WarPartyKey[]> {
    const out = new Set<WarPartyKey>();
    const chars = ownerIds.filter((x) => x > 0);
    for (const l of (await this.partiesOfCharacters(q, chars, includeEmployment)).values()) l.forEach((p) => out.add(p));
    for (const id of ownerIds.filter((x) => x < 0)) {
      const o = decodeFleetOwner(-id >= NPC_FLEET_OWNER_BASE ? 'npcFaction' : 'playerFaction', id);
      if (o?.type === 'playerFaction') out.add(`pf:${o.id}`);
      if (o?.type === 'npcFaction') out.add(o.faction);
    }
    return [...out];
  }

  /** 显示名：NPC 势力中文名、玩家势力名、军团名 */
  async namesOf(q: Queryable, parties: readonly string[]): Promise<Map<string, string>> {
    const nids = parties.map((p) => playerFactionIdOf(p)).filter((x): x is number => x != null);
    const cids = parties.map((p) => corpIdOfParty(p)).filter((x): x is number => x != null);
    const allianceIds = parties.map(allianceIdOfParty).filter((id): id is number => id != null);
    const alliances = await this.alliances?.namesOf(q, allianceIds);
    const n = await D.namesOf(q, nids, cids);
    const out = new Map<string, string>();
    for (const p of parties) {
      if (isNpcFactionKey(p)) out.set(p, FACTION_NAME[p]);
      else if (isPlayerFactionKey(p)) out.set(p, n.nations.get(playerFactionIdOf(p)!) ?? p);
      else {
        const c = corpIdOfParty(p);
        const a = allianceIdOfParty(p);
        out.set(p, c != null ? (n.corps.get(c) ?? p) : a != null ? (alliances?.get(a) ?? p) : p);
      }
    }
    return out;
  }

  // ———————————————— 写（调用方事务里） ————————————————

  /** 改一对关系（加行锁读旧值；状态变化时提交后发 diplomacyChanged） */
  async writeRelation(
    q: Queryable,
    fx: WarFx,
    x: WarPartyKey,
    y: WarPartyKey,
    next: { state: DiplomacyState; until?: number | null; warId?: number | null; vassalSide?: WarPartyKey | null; terms?: Record<string, unknown> } | null,
    at: number,
  ): Promise<void> {
    const [a, b] = partyPair(x, y);
    const old = await D.relationRow(q, a, b, true);
    const from = (old?.state as DiplomacyState | undefined) ?? 'neutral';
    if (!next || (next.state === 'neutral' && !next.terms)) {
      if (old) await D.deleteRelation(q, a, b);
      fx.relations.set(pairKey(a, b), null);
    } else {
      const since = old && old.state === next.state ? Number(old.since) : at;
      const e: RelationEntry = {
        a,
        b,
        state: next.state,
        since,
        until: next.until ?? null,
        warId: next.warId ?? null,
        vassalSide: next.vassalSide ?? null,
        terms: next.terms ?? {},
      };
      await D.upsertRelation(q, { a, b, state: e.state, since, until: e.until, warId: e.warId, vassalSide: e.vassalSide, terms: e.terms }, at);
      fx.relations.set(pairKey(a, b), e);
    }
    const to = next?.state ?? 'neutral';
    if (from !== to) {
      const warId = next?.warId ?? (old?.war_id == null ? null : Number(old.war_id));
      fx.emits.push(() => void this.game.events.emit('diplomacyChanged', { a, b, from, to, warId }));
    }
    fx.push([a, b], ['relations']);
  }

  /** 建一场战争（宣战、带地叛乱、NPC 主动宣战、军团宣战）：写 war、关系、事件；startsAt ≤ declaredAt 时立即开战 */
  async createWar(
    q: Queryable,
    fx: WarFx,
    o: { kind: WarKind; attacker: WarPartyKey; defender: WarPartyKey; declaredAt: number; startsAt: number; fee: number; expiresAt?: number | null; text?: string },
  ): Promise<W.WarRow> {
    const [a, b] = partyPair(o.attacker, o.defender);
    const active = o.startsAt <= o.declaredAt;
    const npc = o.kind === 'npc';
    const diff = npc ? difficultyOf(this.cfg, 0, false) : null;
    const row = await W.insertWar(
      q,
      {
        kind: o.kind,
        side_a: a,
        side_b: b,
        attacker: o.attacker,
        status: active ? 'active' : 'preparing',
        declared_at: o.declaredAt,
        starts_at: o.startsAt,
        fee: o.fee,
        weariness: npc ? 0 : null,
        weariness_settled_at: npc ? o.startsAt : null,
        difficulty_min: diff?.min ?? null,
        difficulty_max: diff?.max ?? null,
        expires_at: o.expiresAt ?? null,
      },
      o.declaredAt,
    );
    await W.insertWarEvent(q, { warId: row.id, kind: 'declared', side: sideOf(row, o.attacker), points: 0, data: { attacker: o.attacker, fee: o.fee, text: o.text ?? null }, at: o.declaredAt });
    if (active) await W.insertWarEvent(q, { warId: row.id, kind: 'started', side: null, points: 0, at: o.declaredAt });
    if (isPlayerFactionKey(o.attacker) && isNpcFactionKey(o.defender)) {
      await updateNationWarStanding(this.game, q, o.attacker, o.defender, 'declare');
    }
    await this.writeRelation(q, fx, a, b, { state: active ? 'war' : 'preparing', until: active ? (o.expiresAt ?? null) : o.startsAt, warId: Number(row.id) }, o.declaredAt);
    fx.wars.set(Number(row.id), toWarEntry(row));
    fx.push([a, b], ['wars'], [Number(row.id)]);
    return row;
  }

  /** 准备期结束：开战（状态列防重） */
  async activateWar(q: Queryable, fx: WarFx, warId: number, now: number): Promise<W.WarRow | null> {
    const w = await W.warById(q, warId, true);
    if (!w || w.status !== 'preparing' || Number(w.starts_at) > now) return null;
    await W.updateWar(q, w.id, { status: 'active', weariness_settled_at: w.kind === 'npc' ? Number(w.starts_at) : null }, now);
    await W.insertWarEvent(q, { warId: w.id, kind: 'started', side: null, points: 0, at: now });
    const a = w.side_a as WarPartyKey;
    const b = w.side_b as WarPartyKey;
    await this.writeRelation(q, fx, a, b, { state: 'war', until: w.expires_at == null ? null : Number(w.expires_at), warId: Number(w.id) }, now);
    const nw = { ...w, status: 'active' as const };
    fx.wars.set(Number(w.id), toWarEntry(nw));
    fx.push([a, b], ['wars'], [Number(w.id)]);
    const names = await this.namesOf(q, [a, b]);
    const txt = `${names.get(w.attacker) ?? w.attacker}与${names.get(w.attacker === a ? b : a)}的战争准备期结束，正式开战`;
    this.notifyParties(fx, 'warDeclared', [a, b], '宣战生效', txt, { warId: Number(w.id) }, 'window:faction:war');
    return nw;
  }

  /**
   * 结束一场战争（和约、招安、瓦解、到期、取消、GM；状态列防重）。after：结束后这一对的关系（停战、中立、附庸、删除）。
   * 关系行只在仍指向这场战争（或处于准备 / 交战）时改写。
   */
  async endWar(
    q: Queryable,
    fx: WarFx,
    warId: number,
    kind: WarEndKind,
    at: number,
    after: { state: 'truce'; until: number } | { state: 'neutral' } | { state: 'vassal'; vassalSide: WarPartyKey; terms: Record<string, unknown> } | { state: 'delete' },
    treatyId: number | null = null,
  ): Promise<boolean> {
    const w = await W.warById(q, warId, true);
    if (!w || w.status === 'ended') return false;
    if (w.kind === 'npc') await this.settleWeariness(q, fx, w, at);
    await W.updateWar(q, w.id, { status: 'ended', ended_at: at, end_kind: kind, treaty_id: treatyId }, at);
    await W.insertWarEvent(q, { warId: w.id, kind: 'ended', side: null, points: 0, refType: treatyId != null ? 'treaty' : null, refId: treatyId, data: { endKind: kind }, at });
    const a = w.side_a as WarPartyKey;
    const b = w.side_b as WarPartyKey;
    if (kind === 'peace') {
      if (isPlayerFactionKey(a) && isNpcFactionKey(b)) await updateNationWarStanding(this.game, q, a, b, 'peace');
      if (isPlayerFactionKey(b) && isNpcFactionKey(a)) await updateNationWarStanding(this.game, q, b, a, 'peace');
    }
    const rel = await D.relationRow(q, a, b);
    if (!rel || rel.war_id == null || Number(rel.war_id) === Number(w.id) || rel.state === 'preparing' || rel.state === 'war') {
      if (after.state === 'delete' || after.state === 'neutral') await this.writeRelation(q, fx, a, b, null, at);
      else if (after.state === 'truce') await this.writeRelation(q, fx, a, b, { state: 'truce', until: after.until, warId: Number(w.id) }, at);
      else await this.writeRelation(q, fx, a, b, { state: 'vassal', vassalSide: after.vassalSide, terms: after.terms }, at);
    }
    fx.wars.set(Number(w.id), null);
    fx.push([a, b], ['wars'], [Number(w.id)]);
    fx.emits.push(() => void this.game.events.emit('warEnded', { warId: Number(w.id), kind, a, b, treatyId }));
    if (kind !== 'cancelled') {
      const names = await this.namesOf(q, [a, b]);
      const how: Record<WarEndKind, string> = { peace: '签订和约', amnesty: '接受招安', collapse: '一方瓦解', expired: '宣战到期', cancelled: '撤回宣战', gm: '管理员结束' };
      this.notifyParties(fx, 'warEnded', [a, b], '战争结束', `${names.get(a)}与${names.get(b)}的战争结束：${how[kind]}`, { warId: Number(w.id) }, 'window:faction:war');
    }
    return true;
  }

  /** 加战争分数（写事件；提交后发 warScored） */
  async addScore(
    q: Queryable,
    fx: WarFx,
    w: W.WarRow,
    side: 'a' | 'b',
    points: number,
    reason: WarScoreReason,
    ref: { type: string; id: number } | null,
    at: number,
    data: Record<string, unknown> = {},
  ): Promise<W.WarRow> {
    const p = Math.round(points * 1000) / 1000;
    const scoreA = Number(w.score_a) + (side === 'a' ? p : 0);
    const scoreB = Number(w.score_b) + (side === 'b' ? p : 0);
    await W.updateWar(q, w.id, { score_a: scoreA, score_b: scoreB }, at);
    await W.insertWarEvent(q, { warId: w.id, kind: EVENT_KIND[reason], side, points: p, refType: ref?.type ?? null, refId: ref?.id ?? null, data: { reason, ...data }, at });
    const nw = { ...w, score_a: scoreA, score_b: scoreB };
    if (p !== 0) {
      const ev: WarScoredEvent = { warId: Number(w.id), reason, side, delta: p, scoreA, scoreB, weariness: w.weariness == null ? null : Number(w.weariness) };
      fx.emits.push(() => void this.game.events.emit('warScored', ev));
    }
    fx.push([w.side_a, w.side_b], ['score'], [Number(w.id)]);
    return nw;
  }

  /** 按时间结算厌战度（每 7 天 +5、连续 7 天无交战 −10），返回结算后的行（kind = npc 且进行中才结算） */
  async settleWeariness(q: Queryable, fx: WarFx, w: W.WarRow, now: number): Promise<W.WarRow> {
    if (w.kind !== 'npc' || w.status !== 'active') return w;
    const settled = w.weariness_settled_at == null ? Number(w.starts_at) : Number(w.weariness_settled_at);
    if (now <= settled) return w;
    const delta = wearinessAccrual(this.cfg, { startsAt: Number(w.starts_at), lastCombatAt: w.last_combat_at == null ? null : Number(w.last_combat_at), settledAt: settled, now });
    const before = Number(w.weariness ?? 0);
    const after = clampWeariness(this.cfg, before + delta);
    await W.updateWar(q, w.id, { weariness: after, weariness_settled_at: now }, now);
    if (delta !== 0) {
      await W.insertWarEvent(q, { warId: w.id, kind: 'weariness', side: npcSideOf(w), points: 0, data: { reason: 'time', delta, weariness: after }, at: now });
      this.emitWeariness(fx, w, after);
    }
    return { ...w, weariness: after, weariness_settled_at: now };
  }

  /** NPC 一方厌战度增减（先按时间结算到 now） */
  async addWeariness(q: Queryable, fx: WarFx, w0: W.WarRow, delta: number, reason: string, at: number): Promise<W.WarRow> {
    const w = await this.settleWeariness(q, fx, w0, at);
    if (w.kind !== 'npc' || !delta) return w;
    const after = clampWeariness(this.cfg, Number(w.weariness ?? 0) + delta);
    await W.updateWar(q, w.id, { weariness: after }, at);
    await W.insertWarEvent(q, { warId: w.id, kind: 'weariness', side: npcSideOf(w), points: 0, data: { reason, delta, weariness: after }, at });
    this.emitWeariness(fx, w, after);
    return { ...w, weariness: after };
  }

  private emitWeariness(fx: WarFx, w: W.WarRow, weariness: number): void {
    const ev: WarScoredEvent = { warId: Number(w.id), reason: 'gm', side: npcSideOf(w) ?? 'a', delta: 0, scoreA: Number(w.score_a), scoreB: Number(w.score_b), weariness };
    fx.emits.push(() => void this.game.events.emit('warScored', ev));
    fx.push([w.side_a, w.side_b], ['score'], [Number(w.id)]);
  }

  /** 记一次交战（厌战度“连续 7 天没有交战”从这里重新计） */
  async markCombat(q: Queryable, fx: WarFx, w0: W.WarRow, at: number): Promise<W.WarRow> {
    const w = await this.settleWeariness(q, fx, w0, at);
    await W.updateWar(q, w.id, { last_combat_at: at }, at);
    return { ...w, last_combat_at: at };
  }

  /** 两方之间进行中的战争（含附庸随宗主参战）：返回战争和 x 所在的一方 */
  async activeWarFor(q: Queryable, x: WarPartyKey, y: WarPartyKey, now: number, lock = true): Promise<{ war: W.WarRow; side: 'a' | 'b' } | null> {
    for (const xs of this.expand(x))
      for (const ys of this.expand(y)) {
        if (xs === ys) continue;
        const [a, b] = partyPair(xs, ys);
        const w = await W.openWarBetween(q, a, b, lock);
        if (!w) continue;
        if (w.status === 'preparing' && Number(w.starts_at) > now) continue;
        if (w.expires_at != null && Number(w.expires_at) <= now) continue;
        return { war: w, side: sideOf(w, xs)! };
      }
    return null;
  }

  // ———————————————— 通知与推送 ————————————————

  /** 发通知（NPC 势力一方不发，免得给全体效忠者刷屏；军团发全体成员） */
  notifyParties(fx: WarFx, type: NotifyEventType, parties: readonly string[], title: string, text: string, data: Record<string, unknown>, goto?: NotifyGoto): void {
    const recipients: NotifyRecipient[] = [];
    for (const p of parties) {
      if (isPlayerFactionKey(p)) recipients.push({ kind: 'polity', key: p });
      const c = corpIdOfParty(p);
      if (c != null) recipients.push({ kind: 'corp', id: c });
      const a = allianceIdOfParty(p);
      if (a != null) recipients.push({ kind: 'alliance', id: a });
    }
    if (recipients.length) fx.notifies.push({ type, recipients, title, text, goto, data });
  }

  /** 给在线的相关成员推 WarUpdate（效忠该势力或在该军团的角色） */
  pushTo(parties: readonly string[], changed: WarChange[], warIds: number[]): void {
    const online = [...this.game.sessions.keys()];
    if (!online.length) return;
    const set = new Set(parties);
    const payload: WarUpdatePayload = { changed: changed.length ? changed : ['relations'], ...(warIds.length ? { warIds } : {}) };
    void this.track(
      (async () => {
        for (const [charId, parties] of await this.partiesOfCharacters(this.game.db, online)) {
          if (parties.some((party) => set.has(party))) this.game.sendTo(charId, MsgType.WarUpdate, payload);
        }
      })(),
    );
  }

  // ———————————————— 事件累计 ————————————————

  track<T>(p: Promise<T>): Promise<T> {
    const t = this.game.track(p);
    this.pending.add(t);
    void t.catch(() => {}).finally(() => this.pending.delete(t));
    return t;
  }

  /** 等后台的计分监听做完（测试、GM 用） */
  async idle(): Promise<void> {
    // 事件监听在下一个微任务才开始（EventBus.emit），先让出几轮再等
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setImmediate(r));
      while (this.pending.size) await Promise.allSettled([...this.pending]);
    }
  }

  /** 攻占计分（controlChanged，星球级、原因 capture；同一星球同一时刻只计一次） */
  async onControlChanged(e: M6Events['controlChanged']): Promise<void> {
    if (e.level !== 'planet' || e.reason !== 'capture' || !e.from || !e.to || e.from === e.to) return;
    const fx = new WarFx();
    await this.game.db.tx(async (q) => {
      const hit = await this.activeWarFor(q, e.to as PolityKey, e.from as PolityKey, e.at);
      if (!hit) return;
      let w = hit.war;
      if (await W.warEventExists(q, w.id, 'capture', 'planet', e.targetId, e.at)) return;
      const tier = captureTierOf(this.game.map, e.targetId);
      const reason: WarScoreReason = tier;
      w = await this.addScore(q, fx, w, hit.side, captureScore(this.cfg, tier), reason, { type: 'planet', id: e.targetId }, e.at, { from: e.from, to: e.to });
      w = await this.markCombat(q, fx, w, e.at);
      const takenKey = hit.side === 'a' ? 'planets_taken_a' : 'planets_taken_b';
      const taken = Number(w[takenKey]) + 1;
      const patch: W.WarPatch = { [takenKey]: taken };
      const npc = npcSideOf(w);
      if (w.kind === 'npc' && npc && npc !== hit.side) {
        // NPC 失去星球：厌战度 +3；玩家攻占计数推高讨伐难度；核心区失守进入全面战争（8.8）
        w = await this.addWeariness(q, fx, w, wearinessFromPlanets(this.cfg, 1), 'planetLost', e.at);
        const p = this.game.map.planets[e.targetId];
        const zone = p ? this.game.map.regions[this.game.map.systems[p.systemId].regionId]?.zone : undefined;
        const fullWar = w.full_war || zone === 'core';
        const d = difficultyOf(this.cfg, taken, fullWar);
        Object.assign(patch, { difficulty_min: d.min, difficulty_max: d.max, full_war: fullWar });
        if (fullWar && !w.full_war) await W.insertWarEvent(q, { warId: w.id, kind: 'fullWar', side: npc, points: 0, refType: 'planet', refId: e.targetId, at: e.at });
      }
      await W.updateWar(q, w.id, patch, e.at);
    });
    this.flush(fx);
  }

  /** 击毁计分（数值 / 实时战斗结束的战报；同一战斗每场战争只计一次） */
  async onBattleEnded(e: { battleId: number; reportId: number }): Promise<void> {
    const fx = new WarFx();
    await this.game.db.tx(async (q) => {
      const rep = await reportById(q, e.reportId);
      if (!rep) return;
      const sides = rep.payload.sides;
      const lost = sides.map((s) => s.losses.reduce((n, l) => n + this.powerOf(l.typeKey) * l.count, 0));
      const parties = [await this.partiesOfOwners(q, sides[0].ownerIds, true), await this.partiesOfOwners(q, sides[1].ownerIds, true)];
      await this.scoreKills(q, fx, parties[0], parties[1], lost[1], lost[0], { type: 'battle', id: e.battleId }, this.game.now());
    });
    this.flush(fx);
  }

  /** 实时战斗里玩家座舰被毁（attackers 为最近 15 分钟造成伤害的角色） */
  async onShipDestroyed(e: { shipId: number; ownerId: number; typeKey: string; attackers: { charId: number }[] }): Promise<void> {
    if (!e.attackers.length) return;
    const power = this.powerOf(e.typeKey);
    if (!(power > 0)) return;
    const fx = new WarFx();
    await this.game.db.tx(async (q) => {
      const byChar = await this.partiesOfCharacters(q, [e.ownerId, ...e.attackers.map((a) => a.charId)], true);
      const victim = byChar.get(e.ownerId) ?? [];
      const att = [...new Set(e.attackers.flatMap((a) => byChar.get(a.charId) ?? []))];
      await this.scoreKills(q, fx, att, victim, power, 0, { type: 'ship', id: e.shipId }, this.game.now());
    });
    this.flush(fx);
  }

  /** 舰型战力值（标准装配，2.6） */
  powerOf(typeKey: string): number {
    const h = hullCombatOf(this.game.pack, typeKey);
    return h ? combatPower(h.ehp, h.dps) : 0;
  }

  /**
   * 一次交战的击毁计分：xs 一方击毁对方 lostByY 战力、ys 一方击毁 lostByX 战力；按两方之间的每场进行中战争各计一次
   * （ref 防重）；NPC 一方损失按国力折算厌战度；记交战时刻。任务 7、16 的星球防御 / 驻军参战也可以直接调。
   */
  async scoreKills(q: Queryable, fx: WarFx, xs: readonly WarPartyKey[], ys: readonly WarPartyKey[], lostByY: number, lostByX: number, ref: { type: string; id: number }, at: number): Promise<number[]> {
    const done = new Set<number>();
    for (const x of xs)
      for (const y of ys) {
        if (x === y) continue;
        const hit = await this.activeWarFor(q, x, y, at);
        if (!hit || done.has(Number(hit.war.id))) continue;
        done.add(Number(hit.war.id));
        let w = hit.war;
        if (await W.warEventExists(q, w.id, 'kill', ref.type, ref.id)) continue;
        w = await this.addScore(q, fx, w, hit.side, killScore(this.cfg, lostByY), 'kill', ref, at, { lostPower: lostByY });
        if (lostByX > 0) w = await this.addScore(q, fx, w, other(hit.side), killScore(this.cfg, lostByX), 'kill', ref, at, { lostPower: lostByX });
        w = await this.markCombat(q, fx, w, at);
        const npc = npcSideOf(w);
        if (w.kind === 'npc' && npc) {
          const npcLost = npc === hit.side ? lostByX : lostByY;
          const power = await W.npcPower(q, npc === 'a' ? w.side_a : w.side_b);
          const dw = wearinessFromPowerLoss(this.cfg, npcLost, power);
          if (dw > 0) await this.addWeariness(q, fx, w, dw, 'powerLoss', at);
        }
      }
    return [...done];
  }

  /** NPC 国力损失（战略 AI 在驻军折损、讨伐全灭等不经过战报的地方调用；lostPower 为战力值） */
  async recordNpcPowerLoss(warId: number, lostPower: number): Promise<void> {
    const fx = new WarFx();
    await this.game.db.tx(async (q) => {
      const w = await W.warById(q, warId, true);
      if (!w || w.kind !== 'npc' || w.status !== 'active') return;
      const npc = npcSideOf(w)!;
      const power = await W.npcPower(q, npc === 'a' ? w.side_a : w.side_b);
      await this.addWeariness(q, fx, w, wearinessFromPowerLoss(this.cfg, lostPower, power), 'powerLoss', this.game.now());
    });
    this.flush(fx);
  }

  // ———————————————— 定时扫描 ————————————————

  /** 准备期结束开战、军团宣战到期、停战期满、提议过期、厌战度按时间结算（每分钟；开服补跑） */
  async scan(now: number = this.game.now()): Promise<void> {
    await this.ensureLoaded();
    for (const w of await W.preparingDue(this.game.db, now)) {
      const fx = new WarFx();
      await this.game.db.tx((q) => this.activateWar(q, fx, Number(w.id), now));
      this.flush(fx);
    }
    for (const w of await W.corpWarsExpired(this.game.db, now)) {
      const fx = new WarFx();
      await this.game.db.tx((q) => this.endWar(q, fx, Number(w.id), 'expired', now, { state: 'neutral' }));
      this.flush(fx);
    }
    for (const r of await D.trucesDue(this.game.db, now)) {
      const fx = new WarFx();
      await this.game.db.tx(async (q) => {
        const cur = await D.relationRow(q, r.side_a, r.side_b, true);
        if (cur?.state === 'truce' && cur.until != null && Number(cur.until) <= now) await this.writeRelation(q, fx, r.side_a as WarPartyKey, r.side_b as WarPartyKey, null, now);
      });
      this.flush(fx);
    }
    for (const w of await W.openWars(this.game.db)) {
      if (w.kind !== 'npc' || w.status !== 'active') continue;
      const settled = w.weariness_settled_at == null ? Number(w.starts_at) : Number(w.weariness_settled_at);
      const delta = wearinessAccrual(this.cfg, { startsAt: Number(w.starts_at), lastCombatAt: w.last_combat_at == null ? null : Number(w.last_combat_at), settledAt: settled, now });
      if (!delta) continue;
      const fx = new WarFx();
      await this.game.db.tx(async (q) => {
        const cur = await W.warById(q, w.id, true);
        if (cur) await this.settleWeariness(q, fx, cur, now);
      });
      this.flush(fx);
    }
  }

  /** NPC 一方的厌战度（按时间结算到 now 的值，只读） */
  wearinessNow(w: W.WarRow, now: number = this.game.now()): number | null {
    if (w.kind !== 'npc') return null;
    if (w.status !== 'active') return Number(w.weariness ?? 0);
    const settled = w.weariness_settled_at == null ? Number(w.starts_at) : Number(w.weariness_settled_at);
    const delta = wearinessAccrual(this.cfg, { startsAt: Number(w.starts_at), lastCombatAt: w.last_combat_at == null ? null : Number(w.last_combat_at), settledAt: settled, now });
    return clampWeariness(this.cfg, Number(w.weariness ?? 0) + delta);
  }

  /** 这一方是不是 NPC 势力 */
  static isNpc(p: string): p is FactionKey {
    return isNpcFactionKey(p);
  }
}
