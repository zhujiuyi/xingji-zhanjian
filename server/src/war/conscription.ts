import { FACTION_NAME, FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { strengthOf } from '@xj/shared/formulas/military';
import type { PolityKey } from '@xj/shared/nation/types';
import { fail, type Fail } from '@xj/shared/protocol/errors';
import type { ConscriptionOrderView, ConscriptionReason, ConscriptionRespondRequest } from '@xj/shared/war/types';
import { corpById, memberOf, membersOf } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { addBalance } from '../db/repos/walletRepo';
import { factionOf } from '../faction/index';
import type { GameServer } from '../game';
import { assignNobleFleets } from '../npcArmy/nobleFleet';
import { openConscriptionOperation, recordConscriptionBattles, settleConscriptionMerit, type ConscriptionBattleScope } from './conscriptionMerit';
import { fiefsOfHolder } from '../territory/repo';
import { bumpOverdue } from '../territory/tributeRepo';
import * as R from './conscriptionRepo';

const DAY_MS = 86_400_000;

/**
 * 征召（M6 任务 19；《势力爵位与领地系统》4.9，M6 计划工程决定 21）：
 * - 发出：NPC 势力有边境战役、讨伐、收复失地时，向持有它封地的玩家军团发征召令，提前 24 小时，写明集结星系、时间、最低出兵规模；
 *   每个军团 14 天最多 1 次（全面战争不限）。最低规模 = 持有封地合计（星球 10、星系 40、星域 150 兵力点）；免役金 = 各封地免役金之和（全面战争不能缴）。
 *   玩家势力领袖也能向附庸军团发令（拒绝只记录）。NPC 贵族必定响应（私兵虚拟），不发令。
 * - 响应：军团长表示出兵（attend）、缴免役金（军团主账户 S14）或拒绝。
 * - 判定：集结后 1 小时内，军团成员在集结星系太空里的座舰和成员的 NPC 舰队兵力点达到最低规模就记到场；留满 2 小时算响应，
 *   在场成员各得战争贡献（来源 conscription）。到时没到场：不响应——军团持有的发出方封地各记一次欠缴，成员对该势力声望 −1。
 */
export class ConscriptionService {
  constructor(private readonly game: GameServer) {}

  private get cfg() {
    return this.game.pack.war.conscription;
  }

  /** 军团持有某势力的封地：最低出兵规模与免役金 */
  async scaleOf(q: Queryable, corpId: number, faction: string): Promise<{ minStrength: number; exemptionFee: number; fiefIds: number[] }> {
    const fiefs = (await fiefsOfHolder(q, 'corp', corpId)).filter((f) => f.faction_key === faction);
    return {
      minStrength: fiefs.reduce((a, f) => a + this.cfg.perFief[f.kind], 0),
      exemptionFee: fiefs.reduce((a, f) => a + this.game.pack.territory.fiefs[f.kind].exemptionFee, 0),
      fiefIds: fiefs.map((f) => f.id),
    };
  }

  /**
   * NPC 势力发征召令：给持有该势力封地的玩家军团（regionIds 给了就只发给在这些星域有封地的）。返回发出的征召令编号。
   * 全面战争时不受 14 天冷却限制、不能缴免役金。
   */
  async issue(p: { issuer: FactionKey; reason: Exclude<ConscriptionReason, 'nationLevy'>; musterSystemId: number; fullWar: boolean; regionIds?: number[]; battle?: ConscriptionBattleScope }): Promise<number[]> {
    const now = this.game.now();
    const musterAt = now + this.cfg.noticeS * 1000;
    const ids: number[] = [];
    const notices: { corpId: number; id: number }[] = [];
    await this.game.db.tx(async (q) => {
      let operationId: number | undefined;
      if (p.battle && p.reason !== 'borderCampaign') {
        const opened = await openConscriptionOperation(q, p.issuer, p.reason, p.battle, now);
        if (opened == null) return;
        operationId = opened;
        await assignNobleFleets(q, this.game.map, p.issuer, p.battle.fleetIds, p.regionIds);
      }
      const corps = new Set<number>();
      for (const r of await R.corpFiefsOfFaction(q, p.issuer)) {
        if (p.regionIds && !p.regionIds.includes(this.regionOfFief(r.kind, r.target_id))) continue;
        corps.add(r.holder_id);
      }
      for (const corpId of [...corps].sort((a, b) => a - b)) {
        if (!p.fullWar) {
          const last = await R.lastIssuedAt(q, corpId, p.issuer);
          if (last != null && now - last < this.cfg.cooldownDays * DAY_MS) continue;
        }
        const s = await this.scaleOf(q, corpId, p.issuer);
        if (!s.minStrength) continue;
        const id = await R.insertOrder(q, { issuer: p.issuer, reason: p.reason, corpId, musterSystemId: p.musterSystemId, musterAt, minStrength: s.minStrength, exemptionFee: p.fullWar ? null : s.exemptionFee, at: now, operationId });
        ids.push(id);
        notices.push({ corpId, id });
      }
    });
    for (const n of notices) this.notifyCorp(n.corpId, n.id, `${FACTION_NAME[p.issuer]}的征召令`, `集结于 ${this.game.map.systems[p.musterSystemId].name}，${new Date(musterAt).toISOString().slice(0, 16).replace('T', ' ')} UTC`);
    return ids;
  }

  /** 玩家势力领袖向附庸军团发征召令（拒绝只记录，不罚） */
  async levy(issuer: `pf:${number}`, corpId: number, musterSystemId: number): Promise<number> {
    const now = this.game.now();
    const id = await this.game.db.tx(async (q) => {
      const s = await this.scaleOf(q, corpId, issuer);
      return R.insertOrder(q, { issuer, reason: 'nationLevy', corpId, musterSystemId, musterAt: now + this.cfg.noticeS * 1000, minStrength: Math.max(1, s.minStrength), exemptionFee: null, at: now });
    });
    this.notifyCorp(corpId, id, '势力征召令', `集结于 ${this.game.map.systems[musterSystemId].name}`);
    return id;
  }

  private regionOfFief(kind: string, targetId: number): number {
    const m = this.game.map;
    if (kind === 'region') return targetId;
    if (kind === 'system') return m.systems[targetId]?.regionId ?? -1;
    return m.systems[m.planets[targetId]?.systemId]?.regionId ?? -1;
  }

  private notifyCorp(corpId: number, orderId: number, title: string, text: string): void {
    void this.game.events.emit('notifyEvent', {
      type: 'conscriptionIssued',
      recipients: [{ kind: 'corp', id: corpId }],
      title,
      text,
      goto: 'window:territory',
      data: { orderId },
    });
  }

  /** ConscriptionRespond（479）：军团长出兵 / 缴免役金 / 拒绝 */
  async respond(charId: number, p: ConscriptionRespondRequest): Promise<Fail | ConscriptionOrderView> {
    return this.game.db.tx(async (q) => {
      const o = await R.orderById(q, Number(p.orderId), true);
      if (!o) return fail('INVALID_INPUT', { what: 'conscription' });
      const corp = await corpById(q, o.corp_id);
      if (!corp || Number(corp.leader_id) !== charId) return fail('NO_PERMISSION', { reason: 'notCorpLeader' });
      if (o.status !== 'issued' && o.status !== 'mustering') return fail('ALREADY_TAKEN', { status: o.status });
      const now = this.game.now();
      if (p.action === 'attend') await R.updateOrder(q, o.id, { status: 'mustering' });
      else if (p.action === 'refuse') await R.updateOrder(q, o.id, { status: 'refused', ...(o.reason === 'nationLevy' ? { resolved_at: now } : {}) });
      else if (p.action === 'exempt') {
        if (o.exemption_fee == null) return fail('INVALID_INPUT', { reason: 'fullWar' });
        if ((await addBalance(q, 'corp', o.corp_id, -o.exemption_fee, 'S14', { type: 'conscription', id: o.id }, now)) == null) return fail('NOT_ENOUGH_MONEY', { need: o.exemption_fee });
        await R.updateOrder(q, o.id, { status: 'exempted', resolved_at: now });
      } else return fail('INVALID_INPUT', { action: p.action });
      return this.view((await R.orderById(q, o.id))!);
    });
  }

  /** ConscriptionQuery（525）：本军团的征召令 */
  async query(charId: number, history: boolean): Promise<{ orders: ConscriptionOrderView[] }> {
    const m = await memberOf(this.game.db, charId);
    if (!m) return { orders: [] };
    return { orders: (await R.ordersOfCorp(this.game.db, Number(m.corp_id), history)).map((o) => this.view(o)) };
  }

  view(o: R.ConscriptionRow): ConscriptionOrderView {
    return {
      id: o.id,
      issuer: o.issuer as PolityKey,
      reason: o.reason as ConscriptionReason,
      corpId: o.corp_id,
      musterSystemId: o.muster_system_id,
      musterAt: o.muster_at,
      minStrength: o.min_strength,
      exemptionFee: o.exemption_fee,
      status: o.status as ConscriptionOrderView['status'],
      attendedStrength: o.attended_strength,
      issuedAt: o.issued_at,
    };
  }

  /** 军团在集结星系的兵力点（成员太空里的座舰 + 成员的 NPC 舰队） */
  async presentStrength(q: Queryable, corpId: number, systemId: number): Promise<number> {
    const ships = this.game.pack.ships;
    let s = 0;
    for (const t of await R.memberShipClassesIn(q, corpId, systemId)) s += strengthOf(ships[t]?.class ?? 'frigate');
    for (const x of await R.memberFleetSquadronsIn(q, corpId, systemId)) s += strengthOf(ships[x.type_key]?.class ?? 'frigate') * x.count;
    return s;
  }

  async onBattleEnded(systemId: number): Promise<void> {
    await this.game.db.tx(async (q) => {
      if (await recordConscriptionBattles(this.game, q, systemId)) await settleConscriptionMerit(this.game, q, this.game.now());
    });
  }

  /** 扫描（每分钟）：到场判定、留场判定、不响应处罚 */
  async scan(now: number = this.game.now()): Promise<{ attended: number[]; noShow: number[] }> {
    const attended: number[] = [];
    const noShow: number[] = [];
    await this.game.db.tx(async (q) => {
      for (const o of await R.dueOrders(q, now)) {
        if (o.status === 'refused' && o.reason === 'nationLevy') continue;
        const present = o.status === 'refused' ? 0 : await this.presentStrength(q, o.corp_id, o.muster_system_id);
        const ok = present >= o.min_strength;
        if (o.attend_since == null) {
          if (ok) {
            await R.updateOrder(q, o.id, { status: 'mustering', attend_since: now, attended_strength: present });
            continue;
          }
          if (now < o.muster_at + this.cfg.arriveWithinS * 1000) continue;
          await this.punish(q, o, now);
          noShow.push(o.id);
          continue;
        }
        if (now < o.attend_since + this.cfg.stayS * 1000) {
          if (!ok) {
            // 提前离场：重新等到场（到场时限内还能回来）
            await R.updateOrder(q, o.id, { attend_since: null });
          }
          continue;
        }
        if (!ok) {
          await this.punish(q, o, now);
          noShow.push(o.id);
          continue;
        }
        await R.updateOrder(q, o.id, { status: 'attended', attended_strength: present, resolved_at: now });
        attended.push(o.id);
        if ((FACTIONS as readonly string[]).includes(o.issuer)) {
          const F = factionOf(this.game).service;
          for (const charId of await R.memberIdsPresent(q, o.corp_id, o.muster_system_id)) {
            if (await F.loyaltyOf(charId, q) !== o.issuer) continue;
            const rule = this.game.pack.war.contribution;
            const ref = { type: 'conscription', id: o.id };
            const points = await F.grantContribution(q, charId, rule.conscription.min, 'conscription', ref);
            if (points > 0) await addBalance(q, 'character', charId, points * rule.coinsPerPoint, 'F08', ref, now);
          }
        }
      }
      await recordConscriptionBattles(this.game, q);
      await settleConscriptionMerit(this.game, q, now);
    });
    return { attended, noShow };
  }

  /** 不响应：发出方是 NPC 势力时，军团持有的该势力封地各记一次欠缴，成员对该势力声望 −1 */
  private async punish(q: Queryable, o: R.ConscriptionRow, now: number): Promise<void> {
    await R.updateOrder(q, o.id, { status: 'noShow', resolved_at: now });
    if (!(FACTIONS as readonly string[]).includes(o.issuer)) return;
    const s = await this.scaleOf(q, o.corp_id, o.issuer);
    for (const id of s.fiefIds) await bumpOverdue(q, id, { type: 'corp', id: o.corp_id }, now);
    const F = factionOf(this.game).service;
    for (const m of await membersOf(q, o.corp_id)) await F.addFactionStanding(q, Number(m.character_id), o.issuer as FactionKey, -this.cfg.standingPenalty);
  }
}
