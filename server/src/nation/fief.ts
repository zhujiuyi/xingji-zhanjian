import { FIEF_KINDS, type FiefKind } from '@xj/shared/territory/types';
import { tributeContributionRange } from '@xj/shared/formulas/nation';
import { canSpendNationPool, playerFactionKey, type NationFiefEntry } from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import type { Effects } from '../contract/common';
import { corpById } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { factionOf } from '../faction/index';
import { controlOf } from '../territory/control';
import { territoryOf, type FiefChange } from '../territory/index';
import type { DevKeeper, DirectDeveloper } from '../territory/planetDevService';
import * as TR from '../territory/repo';
import * as F from './fiefRepo';
import { isInt, type FiefActionRequest, type NationMemberCtx, type NationService } from './nationService';

/** 收回到期扫描间隔 */
export const REVOKE_SCAN_MS = 60_000;

/**
 * 玩家势力的分封与贡赋（M6 任务 6，工程决定 6；《势力爵位与领地系统》6.3，《经济与产业设计》9.7）。
 * - 领土：本势力控制的星球、首府被控制的星系、首府星系被控制的星域（控制层 controlOf）。封地复用 fief 表（faction_key = pf:<编号>），
 *   第一次分封时才建行。
 * - 分封（领袖，不竞拍）：受封军团属于本势力、军团长爵位达到 M5 门槛（男爵星球、伯爵星系、公爵星域）；封地未封出、没有被本势力已封出的上级覆盖。
 *   贡赋从下一个周一开始（M5 assignFief）。核心被毁时不能新分封（调用方已查）。
 * - 收回：领袖发起 24 小时后生效（每分钟扫描）；附庸退出时立即归势力直辖（挂接 onVassalLeave 的默认实现）；欠缴 3 周由 M5 贡赋结算收回。
 * - 贡赋费率：贡献部分在 NPC 标准的 0.5～2 倍内（周账单由 M5 贡赋结算出，终点进公共贡献库）；游戏币部分 = 该封地星球税收的 0～50%，
 *   随每小时税收从封臣军团主账户转入金库（T，金库流水 tribute），见 afterTax。
 * - 势力直辖星球（控制、但没有封给军团）：税收进金库（F07），维持物资从势力仓库扣，领袖或“军需”开发（星球开发的 directRule / directDeveloper 挂接）。
 */
export class NationFiefs {
  constructor(private readonly n: NationService) {}

  private get game() {
    return this.n.game;
  }
  private get t() {
    return this.game.pack.territory;
  }

  // ———————————————— 领土与分封页签 ————————————————

  /** 本势力控制的封地目标（同步缓存） */
  targets(factionId: number): { kind: FiefKind; targetId: number }[] {
    const key = playerFactionKey(factionId);
    const c = controlOf(this.game);
    return [
      ...c.regionsOf(key).map((id) => ({ kind: 'region' as const, targetId: id })),
      ...c.systemsOf(key).map((id) => ({ kind: 'system' as const, targetId: id })),
      ...c.planetsOf(key).map((id) => ({ kind: 'planet' as const, targetId: id })),
    ];
  }

  /** 分封页签：每块领土的封地状态 */
  async entries(q: Queryable, factionId: number): Promise<NationFiefEntry[]> {
    const key = playerFactionKey(factionId);
    const targets = this.targets(factionId);
    const rows = new Map((await TR.fiefsByTargets(q, targets)).filter((r) => (r.faction_key as string) === key).map((r) => [`${r.kind}:${r.target_id}`, r]));
    const corpIds = [...new Set([...rows.values()].filter((r) => r.holder_type === 'corp').map((r) => r.holder_id!))];
    const corps = new Map((await TR.corpsByIds(q, corpIds)).map((c) => [c.id, c]));
    const fiefs = territoryOf(this.game).fiefs;
    return targets.map(({ kind, targetId }) => {
      const r = rows.get(`${kind}:${targetId}`) ?? null;
      const standard = this.t.fiefs[kind].tributeContribution;
      const c = r?.holder_type === 'corp' ? corps.get(r.holder_id!) : undefined;
      return {
        kind,
        targetId,
        name: fiefs.fiefName(kind, targetId),
        fiefId: r?.id ?? null,
        holder: c ? { corpId: c.id, name: c.name, ticker: c.ticker } : null,
        tributeContribution: r?.tribute_contribution ?? standard,
        standard,
        range: tributeContributionRange(this.n.cfg, standard),
        coinShare: r?.coin_share ?? 0,
        revokeAt: r?.revoke_at ?? null,
        minRank: this.t.fiefs[kind].minRank,
      };
    });
  }

  // ———————————————— PlayerFactionAction 502：enfeoff / revoke / tributeRate ————————————————

  /** 挂接 fiefAction：领袖身份与核心被毁限制已由调用方检查（这里在事务里再查一次领袖） */
  async action(charId: number, req: FiefActionRequest): Promise<Fail | { fiefs: NationFiefEntry[] }> {
    return this.n.op(charId, async (q, fx, now) => {
      const c = await this.n.requireLeader(q, charId);
      if (req.action === 'enfeoff') await this.enfeoff(q, fx, c, req);
      else if (req.action === 'revoke') await this.revoke(q, fx, c, req.fiefId, now);
      else if (req.action === 'tributeRate') await this.setRate(q, c, req, now);
      else bail('INVALID_INPUT', { field: 'action' });
      fx.after(() => this.n.push(c.faction.id, ['fiefs']));
      return { fiefs: await this.entries(q, c.faction.id) };
    });
  }

  private async enfeoff(q: Queryable, fx: Effects, c: NationMemberCtx, req: Extract<FiefActionRequest, { action: 'enfeoff' }>): Promise<void> {
    if (!(FIEF_KINDS as readonly string[]).includes(req.kind)) bail('INVALID_INPUT', { field: 'kind' });
    if (!isInt(req.targetId)) bail('INVALID_INPUT', { field: 'targetId' });
    if (!isInt(req.corpId)) bail('INVALID_INPUT', { field: 'corpId' });
    const ctl = controlOf(this.game);
    if (ctl.controllerOf(req.kind, req.targetId) !== c.key) bail('INVALID_INPUT', { field: 'targetId', reason: 'notControlled' });
    const corp = await corpById(q, req.corpId);
    if (!corp || corp.faction_key !== c.key) bail('INVALID_INPUT', { field: 'corpId', reason: 'notInFaction' });
    const need = this.t.fiefs[req.kind].minRank;
    const rank = await factionOf(this.game).rankOf(corp!.leader_id, q);
    if (rank < need) bail('NO_PERMISSION', { reason: 'rank', need, rank });
    const now = this.game.now();
    const fiefId = await F.ensureFief(q, req.kind, req.targetId, c.key, now);
    const fiefs = territoryOf(this.game).fiefs;
    const f = (await fiefs.fiefById(q, fiefId, true))!;
    if (f.holder_type != null) bail('INVALID_INPUT', { field: 'targetId', reason: 'held' });
    const idx = await fiefs.indexAround(q, req.kind, req.targetId);
    const cover = idx.ancestors(req.kind, req.targetId).find((a) => (a.faction_key as string) === c.key && a.holder_type != null);
    if (cover)
      bail('INVALID_INPUT', {
        field: 'targetId',
        reason: 'covered',
        fiefId: cover.id,
      });
    const change = await fiefs.assignFief(q, fiefId, { type: 'corp', id: corp!.id }, 'enfeoff');
    fx.after(() => fiefs.publish([change]));
  }

  private async revoke(q: Queryable, fx: Effects, c: NationMemberCtx, fiefId: unknown, now: number): Promise<void> {
    if (!isInt(fiefId)) bail('INVALID_INPUT', { field: 'fiefId' });
    const f = await territoryOf(this.game).fiefs.fiefById(q, fiefId as number, true);
    if (!f || (f.faction_key as string) !== c.key || f.holder_type !== 'corp') bail('INVALID_INPUT', { field: 'fiefId', reason: 'notHeld' });
    if (f!.revoke_at != null)
      bail('INVALID_INPUT', {
        field: 'fiefId',
        reason: 'pending',
        revokeAt: f!.revoke_at,
      });
    const at = now + this.n.cfg.tribute.revokeDelayS * 1000;
    await F.setRevokeAt(q, f!.id, at, now);
    const corpId = f!.holder_id!;
    const name = territoryOf(this.game).fiefs.fiefName(f!.kind, f!.target_id);
    fx.after(() =>
      this.n.notify({
        type: 'fiefRevoke',
        recipients: [{ kind: 'corp', id: corpId }],
        title: '封地将被收回',
        text: `领袖已下令收回封地 ${name}，24 小时后生效`,
        mergeKey: `fiefRevoke:${f!.id}`,
        data: { fiefId: f!.id, revokeAt: at },
      }),
    );
  }

  private async setRate(q: Queryable, c: NationMemberCtx, req: Extract<FiefActionRequest, { action: 'tributeRate' }>, now: number): Promise<void> {
    if (!isInt(req.fiefId)) bail('INVALID_INPUT', { field: 'fiefId' });
    const f = await territoryOf(this.game).fiefs.fiefById(q, req.fiefId, true);
    if (!f || (f.faction_key as string) !== c.key) bail('INVALID_INPUT', { field: 'fiefId' });
    const range = tributeContributionRange(this.n.cfg, this.t.fiefs[f!.kind].tributeContribution);
    if (!isInt(req.contribution) || req.contribution < range.min || req.contribution > range.max) bail('INVALID_INPUT', { field: 'contribution', ...range });
    const share = this.n.cfg.tribute.coinShare;
    if (typeof req.coinShare !== 'number' || !Number.isFinite(req.coinShare) || req.coinShare < share.min || req.coinShare > share.max) bail('INVALID_INPUT', { field: 'coinShare', ...share });
    await F.setTributeRate(q, f!.id, req.contribution, Math.round(req.coinShare * 1000) / 1000, now);
  }

  /** 到期的收回生效（每分钟扫描；收回后归势力直辖） */
  async revokesDue(now: number = this.game.now()): Promise<number> {
    const fiefs = territoryOf(this.game).fiefs;
    let n = 0;
    for (const id of await F.revokesDue(this.game.db, now)) {
      const r = await this.game.db.tx(async (q) => {
        const f = await fiefs.fiefById(q, id, true);
        if (!f || f.revoke_at == null || f.revoke_at > now) return null;
        if (f.holder_type == null) {
          await F.setRevokeAt(q, id, null, now);
          return null;
        }
        return {
          change: await fiefs.releaseFief(q, id, 'revoked'),
          factionId: this.n.byKey(f.faction_key)?.id ?? null,
        };
      });
      if (!r) continue;
      n++;
      fiefs.publish([r.change]);
      if (r.factionId != null) this.n.push(r.factionId, ['fiefs']);
    }
    return n;
  }

  /** 附庸退出 / 被开除（事务内）：该军团在本势力名下的封地立即归势力直辖 */
  async releaseCorp(q: Queryable, key: string, corpId: number): Promise<FiefChange[]> {
    const fiefs = territoryOf(this.game).fiefs;
    const out: FiefChange[] = [];
    for (const f of await fiefs.fiefsOfHolder(q, { type: 'corp', id: corpId }, true)) if (f.faction_key === key) out.push(await fiefs.releaseFief(q, f.id, 'revoked'));
    return out;
  }

  // ———————————————— 星球开发挂接（直辖星球、游戏币贡赋） ————————————————

  /** 直辖星球：本势力控制、没有封给本势力军团的星球 */
  async directRule(q: Queryable): Promise<
    {
      factionId: number;
      stationId: number | null;
      planets: { planetId: number; acquiredAt: number }[];
    }[]
  > {
    const out: {
      factionId: number;
      stationId: number | null;
      planets: { planetId: number; acquiredAt: number }[];
    }[] = [];
    const ctl = controlOf(this.game);
    for (const f of this.n.activeFactions()) {
      const key = playerFactionKey(f.id);
      const all = ctl.planetsOf(key);
      if (!all.length) continue;
      const idx = await territoryOf(this.game).fiefs.indexOfFaction(q, key as never);
      const held = new Set(idx.rows.filter((r) => r.holder_type === 'corp').flatMap((r) => idx.directPlanetIds(r)));
      const planets = all.filter((p) => !held.has(p)).map((p) => ({ planetId: p, acquiredAt: ctl.info('planet', p).since }));
      if (planets.length)
        out.push({
          factionId: f.id,
          stationId: this.n.warehouseStationOf(f),
          planets,
        });
    }
    return out;
  }

  /** 角色能否开发这颗直辖星球：本势力领袖或“军需”，星球归本势力控制且没有封给军团 */
  async directDeveloper(q: Queryable, charId: number, planetId: number): Promise<DirectDeveloper | null> {
    const c = await this.n.memberCtx(q, charId);
    if (!c || (!c.leader && !c.posts.includes('quartermaster'))) return null;
    if ((await controlOf(this.game).planetQ(q, planetId))?.controller !== c.key) return null;
    if (await territoryOf(this.game).fiefs.directHolderOfPlanet(q, planetId)) return null;
    return {
      type: 'playerFaction',
      id: c.faction.id,
      stationId: this.n.warehouseStationOf(c.faction),
      canSpendPool: canSpendNationPool(c),
    };
  }

  /** 势力成员可查看本势力直接经营的全部星球。 */
  async directPlanets(q: Queryable, charId: number): Promise<number[]> {
    const c = await this.n.memberCtx(q, charId);
    if (!c) return [];
    const all = await controlOf(this.game).planetsOfQ(q, c.key);
    const idx = await territoryOf(this.game).fiefs.indexOfFaction(q, c.key as never);
    return all.filter((planetId) => !idx.directFiefOfPlanet(planetId));
  }

  async spendDevelopmentPool(q: Queryable, charId: number, factionId: number, points: number, id: number): Promise<void> {
    const member = await this.n.requireMember(q, charId);
    if (member.faction.id !== factionId || (!member.leader && !member.posts.includes('quartermaster'))) {
      bail('NO_PERMISSION', { reason: 'publicContributionPermission' });
    }
    await this.n.spendProjectPool(q, member, points, { type: 'planetDev', id });
  }

  /** 一次税收入账之后（同一事务）：封臣军团按各封地的 coin_share 把这部分税收转入金库（T），金库有钱后先抵欠款 */
  async afterTax(q: Queryable, keeper: DevKeeper, byPlanet: Map<number, number>): Promise<void> {
    if (keeper.type === 'playerFaction') {
      await this.n.upkeep.payArrears(q, keeper.id);
      return;
    }
    const fiefs = territoryOf(this.game).fiefs;
    const byFaction = new Map<number, number>();
    for (const [pid, tax] of byPlanet) {
      const d = await fiefs.directHolderOfPlanet(q, pid);
      if (!d || d.holder.type !== 'corp' || d.holder.id !== keeper.id || d.fief.coin_share <= 0) continue;
      const pf = this.n.byKey(d.fief.faction_key);
      if (!pf || pf.status !== 'active') continue;
      const share = Math.floor(tax * d.fief.coin_share);
      if (share > 0) byFaction.set(pf.id, (byFaction.get(pf.id) ?? 0) + share);
    }
    for (const [fid, amount] of byFaction) {
      await this.n.transfer(q, fid, { ownerType: 'corp', ownerId: keeper.id, division: 1 }, amount, { kind: 'tribute', charId: null });
      await this.n.upkeep.payArrears(q, fid);
    }
  }
}
