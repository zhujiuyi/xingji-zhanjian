import { DAY_MS } from '@xj/shared/formulas/war';
import type { Fail } from '@xj/shared/protocol/errors';
import { corpPartyKey, type CorpWarActionRequest } from '@xj/shared/war/types';
import { bail } from '../asset/assetService';
import { corpById, memberOf, rolesOf } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { addBalance } from '../db/repos/walletRepo';
import type { GameServer } from '../game';
import * as D from './diplomacyRepo';
import type { DiplomacyService } from './diplomacy';
import type { WarStateService } from './warState';
import * as W from './warStateRepo';

/** 军团钱包主账户（宣战费从这里扣，S15） */
const CORP_MASTER_DIVISION = 1;

/**
 * 军团宣战（M6 任务 9；《宇宙结构与社交设计》5.2）：发起方付 50 万（S15，军团主账户），24 小时准备期后生效，持续 7 天，可续期；
 * 需要 `diplo.war` 权限（军团长默认有）。只影响合法目标判定和颜色（工程决定 12、规格缺口 15）。
 */
export class CorpWarService {
  constructor(
    private readonly game: GameServer,
    private readonly state: WarStateService,
    private readonly dip: DiplomacyService,
  ) {}

  private get cfg() {
    return this.game.pack.war.declare.corp;
  }

  /** 角色所在军团（要求 diplo.war 权限或军团长） */
  private async myCorp(q: Queryable, charId: number): Promise<number> {
    const m = await memberOf(q, charId);
    if (!m) return bail('NO_PERMISSION', { reason: 'noCorp' });
    const corp = await corpById(q, m.corp_id, true);
    if (!corp || corp.disbanded_at != null) return bail('NO_PERMISSION', { reason: 'noCorp' });
    if (Number(corp.leader_id) === charId) return Number(corp.id);
    const roles = await rolesOf(q, corp.id);
    const ok = roles.some((r) => m.role_ids.includes(Number(r.id)) && (r.permissions.includes('diplo.war') || r.permissions.includes('*')));
    if (!ok) bail('NO_PERMISSION', { permission: 'diplo.war' });
    return Number(corp.id);
  }

  async action(charId: number, p: CorpWarActionRequest): Promise<Fail | { warId: number; startsAt?: number; expiresAt?: number | null }> {
    switch (p?.action) {
      case 'declare':
        return this.declare(charId, Number(p.targetCorpId));
      case 'renew':
        return this.renew(charId, Number(p.warId));
      case 'cancel':
        return this.cancel(charId, Number(p.warId));
      default:
        return { code: 'INVALID_INPUT', params: { field: 'action' } };
    }
  }

  /** 宣战：50 万 S15，24 h 后生效，到期 = 生效 + 7 天 */
  async declare(charId: number, targetCorpId: number): Promise<Fail | { warId: number; startsAt: number; expiresAt: number | null }> {
    return this.dip.op(charId, async (q, fx, now) => {
      const mine = await this.myCorp(q, charId);
      const target = await D.corpBrief(q, targetCorpId);
      if (!target || target.disbanded_at != null || Number(target.id) === mine) return bail('ILLEGAL_TARGET', { reason: 'corp' });
      const a = corpPartyKey(mine);
      const b = corpPartyKey(Number(target.id));
      const [x, y] = a < b ? [a, b] : [b, a];
      if (await W.openWarBetween(q, x, y, true)) bail('ALREADY_TAKEN', { reason: 'atWar' });
      const startsAt = now + this.cfg.prepareS * 1000;
      const w = await this.state.createWar(q, fx, { kind: 'corp', attacker: a, defender: b, declaredAt: now, startsAt, fee: this.cfg.fee, expiresAt: startsAt + this.cfg.durationDays * DAY_MS });
      if ((await addBalance(q, 'corp', mine, -this.cfg.fee, 'S15', { type: 'war', id: Number(w.id) }, now, CORP_MASTER_DIVISION)) == null) bail('NOT_ENOUGH_MONEY', { need: this.cfg.fee });
      const names = await this.state.namesOf(q, [a, b]);
      this.state.notifyParties(fx, 'warDeclared', [b], '军团宣战', `${names.get(a)}向你的军团宣战，24 小时后生效`, { warId: Number(w.id) }, 'window:corp');
      return { warId: Number(w.id), startsAt, expiresAt: w.expires_at == null ? null : Number(w.expires_at) };
    });
  }

  /** 续期：再付 50 万，到期时刻顺延 7 天 */
  async renew(charId: number, warId: number): Promise<Fail | { warId: number; expiresAt: number }> {
    return this.dip.op(charId, async (q, fx, now) => {
      const mine = await this.myCorp(q, charId);
      const w = await W.warById(q, warId, true);
      if (!w || w.kind !== 'corp' || w.status === 'ended' || w.attacker !== corpPartyKey(mine)) return bail('INVALID_INPUT', { field: 'warId' });
      if ((await addBalance(q, 'corp', mine, -this.cfg.fee, 'S15', { type: 'war', id: Number(w.id) }, now, CORP_MASTER_DIVISION)) == null) bail('NOT_ENOUGH_MONEY', { need: this.cfg.fee });
      const expiresAt = Math.max(Number(w.expires_at ?? now), now) + this.cfg.durationDays * DAY_MS;
      await W.updateWar(q, w.id, { expires_at: expiresAt, fee: Number(w.fee) + this.cfg.fee }, now);
      if (w.status === 'active') await this.state.writeRelation(q, fx, w.side_a as `corp:${number}`, w.side_b as `corp:${number}`, { state: 'war', until: expiresAt, warId: Number(w.id) }, now);
      fx.wars.set(Number(w.id), { id: Number(w.id), kind: 'corp', a: w.side_a as `corp:${number}`, b: w.side_b as `corp:${number}`, attacker: w.attacker as `corp:${number}`, status: w.status, startsAt: Number(w.starts_at), expiresAt });
      fx.push([w.side_a, w.side_b], ['corpWar', 'wars'], [Number(w.id)]);
      return { warId, expiresAt };
    });
  }

  /** 撤回（发起方；费用不退） */
  async cancel(charId: number, warId: number): Promise<Fail | { warId: number }> {
    return this.dip.op(charId, async (q, fx, now) => {
      const mine = await this.myCorp(q, charId);
      const w = await W.warById(q, warId, true);
      if (!w || w.kind !== 'corp' || w.status === 'ended' || w.attacker !== corpPartyKey(mine)) return bail('INVALID_INPUT', { field: 'warId' });
      await this.state.endWar(q, fx, warId, 'cancelled', now, { state: 'neutral' });
      return { warId };
    });
  }
}
