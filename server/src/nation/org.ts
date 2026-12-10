import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { rankForCumulative } from '@xj/shared/formulas/faction';
import { fundedBuildTime, nameLengthOk, postEligible } from '@xj/shared/formulas/nation';
import {
  NATION_POSTS,
  NATION_POST_NAME,
  isNpcFactionKey,
  isPlayerFactionKey,
  playerFactionIdOf,
  playerFactionKey,
  type NationApplicationView,
  type NationChange,
  type NationMembershipRequest,
  type NationMembershipView,
  type NationPost,
  type NationView,
  type PlayerFactionActionRequest,
} from '@xj/shared/nation/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { bail } from '../asset/assetService';
import { Effects } from '../contract/common';
import { corpById, memberOf } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import { lockItems } from '../db/repos/itemRepo';
import { addContribution, contributionAccount, ensureRankRecord, rankRecord, setLoyalty, updateRankRecord } from '../faction/factionRepo';
import { factionOf } from '../faction/index';
import { insuranceOf } from '../insurance/index';
import { structuresOf } from '../structure/index';
import { controlOf, type ControlUpdate } from '../territory/control';
import { territoryOf, type FiefChange } from '../territory/index';
import { warOf } from '../war/index';
import * as FR from './foundingRepo';
import { reclaimFactionTechnology } from './fusionAmnesty';
import { EXILE_FACTION_KEY, isInt, type NationService } from './nationService';
import * as R from './nationServiceRepo';
import { FACTION_HANGAR, FACTION_OWNER } from './treasuryRepo';

/**
 * 玩家势力的组织（M6 任务 5，工程决定 5；《宇宙结构与社交设计》9.2，《势力爵位与领地系统》6.3、6.6）：
 * 名称与爵位名称、职务任命与免职、领袖设定（配额 / 借用价格、任务奖励比例）、禅让（对方确认）、解散、
 * 军团申请加入 / 批准 / 拒绝 / 开除 / 退出、个人成员加入（从 0 开始）与退出、瓦解与流亡、势力核心被毁、超级船坞加装。
 * 分封、收回、贡赋费率交给挂接 fiefAction（任务 6）。
 */
export class OrgService {
  constructor(private readonly n: NationService) {}

  private get game() {
    return this.n.game;
  }
  private get cfg() {
    return this.n.cfg;
  }

  // ———————————————— PlayerFactionAction（502） ————————————————

  async action(charId: number, p: PlayerFactionActionRequest): Promise<Fail | NationView | unknown> {
    switch (p?.action) {
      case 'enfeoff':
      case 'revoke':
      case 'tributeRate': {
        const pre = await this.n.op(charId, async (q) => {
          const c = await this.n.requireLeader(q, charId);
          // 6.6：核心被毁后不能新分封
          if (p.action === 'enfeoff' && !this.n.coreIntact(c.faction.id)) bail('NO_PERMISSION', { reason: 'coreDestroyed' });
          return c.faction.id;
        });
        if (typeof pre !== 'number') return pre;
        return this.n.hooks.fiefAction(charId, p);
      }
      case 'superShipyard':
        return this.installSuperShipyard(charId, Number(p.itemId), p.useContributionPool === true);
      case 'dissolve':
        return this.dissolve(charId);
      case 'abdicateAccept':
      case 'abdicateDecline':
        return this.abdicateAnswer(charId, p.action === 'abdicateAccept');
      default:
        break;
    }
    const r = await this.n.op(charId, async (q, fx, now) => {
      const c = await this.n.requireLeader(q, charId);
      const f = c.faction;
      const changed: NationChange[] = [];
      switch (p?.action) {
        case 'rename': {
          const name = typeof p.name === 'string' ? p.name.trim() : '';
          if (!nameLengthOk(name, this.cfg.nameLength)) bail('INVALID_INPUT', { field: 'name', ...this.cfg.nameLength });
          const other = await R.activeFactionByName(q, name);
          if (other && other.id !== f.id) bail('ALREADY_TAKEN', { field: 'name' });
          await R.updateFaction(q, f.id, { name }, now);
          changed.push('org');
          break;
        }
        case 'accent': {
          if(typeof p.color!=='string'||!/^#[0-9a-f]{6}$/i.test(p.color))bail('INVALID_INPUT',{field:'color'});
          await R.updateFaction(q,f.id,{settings:{...f.settings,accent:p.color}},now);
          changed.push('org');
          break;
        }
        case 'rankNames': {
          const names = p.names;
          if (!Array.isArray(names) || names.length !== 8) bail('INVALID_INPUT', { field: 'names' });
          const clean = names.map((x) => (typeof x === 'string' ? x.trim() : ''));
          clean.forEach((x, i) => {
            if (!nameLengthOk(x, this.cfg.rankNameLength)) bail('INVALID_INPUT', { field: `names.${i}`, ...this.cfg.rankNameLength });
          });
          await R.updateFaction(q, f.id, { rank_names: clean }, now);
          changed.push('org');
          break;
        }
        case 'appoint': {
          const post = p.post as NationPost;
          if (!NATION_POSTS.includes(post) || !isInt(p.charId)) bail('INVALID_INPUT', { field: 'post' });
          if ((await R.loyaltyColumn(q, p.charId)) !== c.key) bail('INVALID_INPUT', { reason: 'notMember' });
          const rank = (await rankRecord(q, p.charId, c.key as FactionKey))?.rank ?? 0;
          if (!postEligible(this.cfg, post, rank)) bail('RANK_REQUIRED', { rank: this.cfg.postMinRank[post], have: rank });
          let limit: number | null = null;
          if (post === 'treasury') {
            limit = p.dailyLimit ?? 0;
            if (!isInt(limit) || limit < 0) bail('INVALID_INPUT', { field: 'dailyLimit' });
          }
          await R.upsertPost(q, f.id, p.charId, post, limit, now);
          fx.note(p.charId, 'important', `你被任命为${f.name}的「${NATION_POST_NAME[post]}」`);
          changed.push('posts');
          break;
        }
        case 'dismiss': {
          if (!NATION_POSTS.includes(p.post) || !isInt(p.charId)) bail('INVALID_INPUT', { field: 'post' });
          if (!(await R.deletePost(q, f.id, p.charId, p.post))) bail('INVALID_INPUT', { reason: 'notAppointed' });
          changed.push('posts');
          break;
        }
        case 'prices': {
          const s = { ...f.settings };
          const chk = (v: unknown, r: { min: number; max: number }, field: string, int: boolean) => {
            if (v == null) return undefined;
            if (typeof v !== 'number' || !Number.isFinite(v) || (int && !Number.isInteger(v)) || v < r.min || v > r.max) bail('INVALID_INPUT', { field, ...r });
            return v as number;
          };
          const qp = chk(p.quotaPerWeek, this.cfg.quota.pricePerWeek, 'quotaPerWeek', true);
          const lp = chk(p.loanPerDay, this.cfg.loan.pricePerDay, 'loanPerDay', true);
          const tr = chk(p.taskRewardRatio, this.cfg.tasks.rewardRatio, 'taskRewardRatio', false);
          const mr = chk(p.materialDeliveryPayRatio, { min: 0, max: 1 }, 'materialDeliveryPayRatio', false);
          if (qp != null) s.quotaPerWeek = qp;
          if (lp != null) s.loanPerDay = lp;
          if (tr != null) s.taskRewardRatio = tr;
          if (mr != null) {
            s.materialDeliveryPayRatio = mr;
            changed.push('org');
          }
          await R.updateFaction(q, f.id, { settings: s }, now);
          changed.push('quota', 'loan');
          break;
        }
        case 'abdicate': {
          if (!isInt(p.toCharId) || p.toCharId === charId) bail('INVALID_INPUT', { field: 'toCharId' });
          if ((await R.loyaltyColumn(q, p.toCharId)) !== c.key) bail('INVALID_INPUT', { reason: 'notMember' });
          await R.updateFaction(q, f.id, { abdicate_to: p.toCharId, abdicate_expires_at: now + this.cfg.abdicateExpireS * 1000 }, now);
          fx.note(p.toCharId, 'important', `${f.name}的领袖要把领袖之位禅让给你，请在势力窗口确认`);
          changed.push('org');
          break;
        }
        default:
          bail('INVALID_INPUT', { field: 'action' });
      }
      return { factionId: f.id, changed };
    });
    if ('code' in r) return r;
    await this.n.reload();
    this.n.push(r.factionId, r.changed);
    return this.n.view(charId);
  }

  /** 被禅让者接受 / 拒绝（领袖本人“拒绝”= 撤回）。接受后领袖改为对方，对方爵位不低于最高爵位（9.7 领袖视为最高爵位） */
  private async abdicateAnswer(charId: number, accept: boolean): Promise<Fail | NationView> {
    const r = await this.n.op(charId, async (q, fx, now) => {
      const c = await this.n.requireMember(q, charId);
      const f = (await R.factionById(q, c.faction.id, true))!;
      const pending = f.abdicate_to != null && (f.abdicate_expires_at ?? 0) > now;
      if (!pending || (f.abdicate_to !== charId && !(f.leader_id === charId && !accept))) bail('INVALID_INPUT', { reason: 'noAbdication' });
      if (!accept) {
        await R.updateFaction(q, f.id, { abdicate_to: null, abdicate_expires_at: null }, now);
        return { id: f.id, changed: ['org'] as const };
      }
      const old = f.leader_id;
      await R.updateFaction(q, f.id, { leader_id: charId, abdicate_to: null, abdicate_expires_at: null }, now);
      const rr = await rankRecord(q, charId, c.key as FactionKey, true);
      if ((rr?.rank ?? 0) < this.cfg.leaderRank) await updateRankRecord(q, charId, c.key as FactionKey, { rank: this.cfg.leaderRank, bpo_rank: this.cfg.leaderRank, reached_at: now }, now);
      fx.note(old, 'important', `领袖之位已禅让`);
      fx.note(charId, 'important', `你已成为${f.name}的领袖`);
      fx.push(charId, 'faction');
      return { id: f.id, changed: ['org', 'posts'] as const };
    });
    if ('code' in r) return r;
    await this.n.reload();
    this.n.push(r.id, [...r.changed]);
    return this.n.view(charId);
  }

  // ———————————————— 超级船坞 ————————————————

  /**
   * 在势力核心上加装超级船坞（4.9：7 天，燃料在核心上 +30/小时）：领袖；核心完好且已上线；套件在势力仓库或领袖在核心空间站的机库里。
   * 套件进核心（流水 STRUCTURE）；到期由定时任务置为在线。
   */
  async installSuperShipyard(charId: number, itemId: number, useContributionPool = false): Promise<Fail | NationView> {
    if (!isInt(itemId)) return { code: 'INVALID_INPUT', params: { field: 'itemId' } };
    const r = await this.n.op(charId, async (q, _fx, now) => {
      const c = await this.n.requireLeader(q, charId);
      const f = c.faction;
      if (f.leader_id !== charId || f.status !== 'active') bail('NO_PERMISSION', { reason: 'notLeader' });
      if (f.core_destroyed_at != null || f.core_structure_id == null) bail('NO_PERMISSION', { reason: 'coreDestroyed' });
      const core = await FR.structureState(q, f.core_structure_id!);
      if (!core || core.state === 'deploying' || core.state === 'unanchoring') bail('INVALID_INPUT', { reason: 'coreNotOnline' });
      if (f.super_shipyard_state) bail('ALREADY_TAKEN', { reason: 'superShipyard' });
      const t = this.game.pack.structureTypes[this.cfg.superShipyardStructureType];
      if (!t) bail('INVALID_INPUT', { reason: 'later' });
      const station = this.n.warehouseStationOf(f)!;
      const [it] = await lockItems(q, [itemId]);
      if (!it || it.type_key !== t!.kitItem) bail('INVALID_INPUT', { field: 'itemId' });
      const inWarehouse = it!.owner_type === FACTION_OWNER && Number(it!.owner_id) === f.id && it!.location_type === FACTION_HANGAR && Number(it!.location_id) === station;
      const inHangar = it!.owner_type === 'character' && Number(it!.owner_id) === charId && it!.location_type === 'hangar' && Number(it!.location_id) === station;
      if (!inWarehouse && !inHangar) bail('INVALID_INPUT', { reason: 'kitNotAtCore' });
      const projects = this.cfg.publicProjects;
      const buildS = useContributionPool ? fundedBuildTime(projects, t!.deployTimeS) : t!.deployTimeS;
      if (useContributionPool) await this.n.spendProjectPool(q, c, projects.superShipyardPoints, { type: 'superShipyard', id: f.core_structure_id! });
      await this.game.assets.takeFrom(q, { ...it!, quantity: Number(it!.quantity), owner_id: Number(it!.owner_id), location_id: Number(it!.location_id) }, 1, 'STRUCTURE', `structure:${f.core_structure_id}`, {
        type: 'structure',
        id: f.core_structure_id!,
      });
      await R.updateFaction(q, f.id, { super_shipyard_state: 'deploying', super_shipyard_ends_at: now + buildS * 1000 }, now);
      return f.id;
    });
    if (typeof r !== 'number') return r;
    await this.n.reload();
    this.game.push(charId, ['inventory']);
    this.n.push(r, useContributionPool ? ['core', 'warehouse', 'pool'] : ['core', 'warehouse']);
    return this.n.view(charId);
  }

  /** 到期的超级船坞上线（定时任务）：先把核心燃料按旧速率结算到现在，再改状态（燃料 +30/小时从此刻起算） */
  async shipyardsDue(now: number): Promise<number[]> {
    const done: number[] = [];
    for (const id of await R.shipyardsDue(this.game.db, now)) {
      const f = this.n.byId(id);
      if (f?.core_structure_id != null) await structuresOf(this.game).settleOne(f.core_structure_id, now);
      const ok = await this.game.db.tx(async (q) => {
        const row = await R.factionById(q, id, true);
        if (!row || row.super_shipyard_state !== 'deploying' || (row.super_shipyard_ends_at ?? Infinity) > now) return false;
        await R.updateFaction(q, id, { super_shipyard_state: 'online' }, now);
        return true;
      });
      if (ok) {
        done.push(id);
        await this.n.reload();
        this.n.push(id, ['core']);
      }
    }
    return done;
  }

  // ———————————————— 核心被毁、瓦解、解散 ————————————————

  /** 势力核心被毁或拆除（6.6）：冻结宣战、新分封、超级旗舰建造，超级船坞随核心损失；势力不瓦解 */
  async onCoreLost(structureId: number): Promise<void> {
    const f = [...this.n.cache.values()].find((x) => x.status === 'active' && x.core_structure_id === structureId && x.core_destroyed_at == null);
    if (!f) return;
    const now = this.game.now();
    const ok = await this.game.db.tx(async (q) => {
      const row = await R.factionById(q, f.id, true);
      if (!row || row.status !== 'active' || row.core_structure_id !== structureId || row.core_destroyed_at != null) return false;
      await R.updateFaction(q, f.id, { core_destroyed_at: now, super_shipyard_state: null, super_shipyard_ends_at: null }, now);
      return true;
    });
    if (!ok) return;
    await this.n.reload();
    this.n.push(f.id, ['core']);
    this.n.notify({
      type: 'nationFounded',
      recipients: [{ kind: 'polity', key: playerFactionKey(f.id) }],
      title: '势力核心被摧毁',
      text: `${f.name} 的势力核心被摧毁：在本势力星球上重建之前不能宣战、不能新分封、不能建造超级旗舰`,
      data: { factionId: f.id, structureId },
    });
  }

  /** 控制者变化（提交后）：玩家势力失去最后一颗星球即瓦解（6.6） */
  async onControlChanged(e: { level: string; from: string | null }): Promise<void> {
    if (e.level !== 'planet' || !isPlayerFactionKey(e.from)) return;
    const id = playerFactionIdOf(e.from)!;
    if (this.n.byId(id)?.status !== 'active') return;
    if (controlOf(this.game).planetsOf(e.from).length > 0) return;
    await this.endNation(id, 'collapsed');
  }

  /** 领袖解散势力（星球全部变无主，成员流亡） */
  async dissolve(charId: number): Promise<Fail | NationView> {
    const r = await this.n.op(charId, async (q) => (await this.n.requireLeader(q, charId)).faction.id);
    if (typeof r !== 'number') return r;
    await this.endNation(r, 'dissolved');
    return this.n.view(charId);
  }

  /**
   * 势力结束（瓦解 / 解散）：一个事务，状态列防重。解散时本势力星球全部改为无主；全部军团流亡（不效忠任何势力），成员效忠清空、
   * 本势力爵位冻结；职务、军团登记、待处理申请清掉；金库余额转入主体军团主账户（T）；挂接 onNationEnd 清理封地等。
   */
  async endNation(factionId: number, reason: 'collapsed' | 'dissolved'): Promise<boolean> {
    const key = playerFactionKey(factionId);
    const fx = new Effects();
    const after: (() => void)[] = [];
    let members: number[] = [];
    const ok = await this.game.db.tx(async (q) => {
      const f = await R.factionById(q, factionId, true);
      if (!f || f.status !== 'active') return false;
      const now = this.game.now();
      const control = controlOf(this.game);
      const planets = await control.planetsOfQ(q, key);
      if (reason === 'collapsed' && planets.length) return false;
      const updates: ControlUpdate[] = [];
      for (const pid of planets) if (!control.isLocked(this.game.map.planets[pid].systemId)) updates.push(await control.setPlanetController(q, pid, null, 'collapse', now));
      after.push(() => control.publish(updates));
      const end = await this.n.hooks.onNationEnd(q, factionId, key, reason);
      if (end) after.push(end);
      // 它的全部战争结束、关系删除（外交与战争模块，任务 9）
      const wars = await warOf(this.game).endWarsOf(q, key, 'collapse', now);
      after.push(() => wars.publish());
      // 金库余额 → 主体军团主账户
      const bal = await this.n.treasuryBalance(q, factionId);
      const main = await corpById(q, f.main_corp_id);
      if (bal > 0 && main) await this.n.transfer(q, factionId, { ownerType: 'corp', ownerId: main.id, division: 1 }, -bal, { kind: 'closing', charId: null });
      const corps = await R.corpsOfFaction(q, factionId, key);
      for (const c of corps) await R.setCorpFaction(q, c.corp_id, EXILE_FACTION_KEY, now);
      members = await R.loyalCharIds(q, key);
      for (const id of members) await this.dropMember(q, fx, id, key, now);
      await R.deletePostsOf(q, factionId);
      await R.deleteNationCorpsOf(q, factionId);
      await R.closeApplicationsOf(q, factionId, now);
      await R.updateFaction(q, factionId, { status: reason, ended_at: now, abdicate_to: null, abdicate_expires_at: null, super_shipyard_state: null, super_shipyard_ends_at: null }, now);
      after.push(() => {
        for (const c of corps) territoryOf(this.game).fiefs.pushCorp(c.corp_id, ['fiefs']);
      });
      return true;
    });
    if (!ok) return false;
    await this.n.reload();
    fx.flush(this.game);
    for (const a of after) a();
    void structuresOf(this.game).reloadRelations();
    this.n.push(factionId, ['status'], members);
    const f = this.n.byId(factionId);
    this.n.notify({
      type: 'nationFounded',
      recipients: members.map((id) => ({ kind: 'character' as const, id })),
      title: reason === 'collapsed' ? '势力瓦解' : '势力解散',
      text: reason === 'collapsed' ? `${f?.name ?? key} 失去了全部星球，势力瓦解，军团进入流亡` : `${f?.name ?? key} 已由领袖解散，军团进入流亡`,
      data: { factionId, reason },
    });
    return true;
  }

  /**
   * 招安并入前的收尾（外交与战争模块招安事务里调用，挂在 warOf(game).treaty.hooks.beforeAmnesty）：
   * 金库余额转入主体军团主账户（T）、职务 / 军团登记 / 待处理申请清掉、超级船坞与禅让清空、成员在本势力的爵位冻结。
   * 领土、封地、效忠、NPC 爵位换算和状态由招安事务自己做；提交后它发 nationChanged（status），本模块据此刷新缓存。
   */
  async beforeAmnesty(q: Queryable, factionId: number, at: number): Promise<void> {
    const f = await R.factionById(q, factionId, true);
    if (!f || f.status !== 'active') return;
    const key = playerFactionKey(factionId);
    const bal = await this.n.treasuryBalance(q, factionId);
    const main = await corpById(q, f.main_corp_id);
    if (bal > 0 && main) await this.n.transfer(q, factionId, { ownerType: 'corp', ownerId: main.id, division: 1 }, -bal, { kind: 'closing', charId: null });
    for (const id of await R.loyalCharIds(q, key)) {
      await ensureRankRecord(q, id, key as FactionKey, at);
      await updateRankRecord(q, id, key as FactionKey, { frozen: true }, at);
    }
    await R.deletePostsOf(q, factionId);
    await R.deleteNationCorpsOf(q, factionId);
    await R.closeApplicationsOf(q, factionId, at);
    await R.updateFaction(q, factionId, { abdicate_to: null, abdicate_expires_at: null, super_shipyard_state: null, super_shipyard_ends_at: null }, at);
  }

  /** 角色离开玩家势力（事务内）：效忠清空（自由人）、本势力爵位冻结、职务清掉 */
  private async dropMember(q: Queryable, fx: Effects, charId: number, key: `pf:${number}`, now: number): Promise<void> {
    const recall = await reclaimFactionTechnology(this.game, q, {
      pf: key, nationId: playerFactionIdOf(key)!, characterId: charId, at: now,
      refundInsurance: (txn, ship, at) => insuranceOf(this.game).refundRecall(txn, ship, at),
    });
    fx.after(recall);
    await setLoyalty(q, charId, null, now);
    await ensureRankRecord(q, charId, key as FactionKey, now);
    await updateRankRecord(q, charId, key as FactionKey, { frozen: true }, now);
    await R.deletePostsOfChar(q, playerFactionIdOf(key)!, charId);
    fx.push(charId, 'faction', 'corp');
  }

  // ———————————————— 成员与附庸军团（NationMembership 503） ————————————————

  async membership(charId: number, p: NationMembershipRequest): Promise<Fail | NationMembershipView | NationView> {
    switch (p?.action) {
      case 'list':
        return this.listApps(charId);
      case 'apply':
        return this.apply(charId, Number(p.factionId));
      case 'cancel':
        return this.cancelApp(charId);
      case 'approve':
      case 'reject':
        return this.decide(charId, Number(p.corpId), p.action === 'approve');
      case 'kick':
        return this.kick(charId, Number(p.corpId));
      case 'leave':
        return this.leave(charId);
      default:
        return { code: 'INVALID_INPUT', params: { field: 'action' } };
    }
  }

  private async appViews(q: Queryable, apps: R.ApplicationRow[]): Promise<NationApplicationView[]> {
    const briefs = await R.corpBriefs(
      q,
      apps.map((a) => a.corp_id),
    );
    return apps.map((a) => {
      const b = briefs.get(a.corp_id);
      return {
        id: a.id,
        factionId: a.faction_id,
        factionName: this.n.byId(a.faction_id)?.name ?? '',
        corpId: a.corp_id,
        corpName: b?.name ?? '',
        ticker: b?.ticker ?? '',
        leaderId: b?.leaderId ?? 0,
        leaderName: b?.leaderName ?? '',
        memberCount: b?.members ?? 0,
        createdAt: a.created_at,
      };
    });
  }

  private async listApps(charId: number): Promise<NationMembershipView> {
    const q = this.game.db;
    const out: NationMembershipView = { applications: [], mine: null };
    const me = await this.n.memberCtx(q, charId);
    if (me?.leader) out.applications = await this.appViews(q, await R.openApplicationsOf(q, me.faction.id));
    const m = await memberOf(q, charId);
    if (m) {
      const app = await R.openApplicationOfCorp(q, m.corp_id);
      if (app) out.mine = (await this.appViews(q, [app]))[0];
    }
    return out;
  }

  /**
   * 申请加入：军团长 → 本军团申请成为附庸军团（领袖批准）；不在军团里的自由人 → 以个人身份加入（从 0 级、累计 0 开始；
   * 之后再申请加入本势力的某个军团）。曾在本势力的人回归按 3.5（冻结的累计贡献恢复，被剥夺的恢复 50%，可用从 0 开始）。
   */
  private async apply(charId: number, factionId: number): Promise<Fail | NationMembershipView | NationView> {
    if (!isInt(factionId)) return { code: 'INVALID_INPUT', params: { field: 'factionId' } };
    const r = await this.n.op(charId, async (q, fx, now) => {
      const f = await R.factionById(q, factionId);
      if (!f || f.status !== 'active') bail('INVALID_INPUT', { field: 'factionId' });
      const key = playerFactionKey(factionId);
      const m = await memberOf(q, charId);
      if (m) {
        const corp = await corpById(q, m.corp_id, true);
        if (!corp || corp.leader_id !== charId) bail('NO_PERMISSION', { reason: 'notCorpLeader' });
        if (corp!.disband_at != null) bail('INVALID_INPUT', { reason: 'corpDisbanding' });
        if (isPlayerFactionKey(corp!.faction_key)) bail('INVALID_INPUT', { reason: 'alreadyNation' });
        if (await R.openApplicationOfCorp(q, corp!.id)) bail('ALREADY_TAKEN', { reason: 'pending' });
        await R.insertApplication(q, factionId, corp!.id, now);
        fx.note(f!.leader_id, 'important', `军团「${corp!.name}」申请加入${f!.name}`);
        return { kind: 'corp' as const, factionId };
      }
      const loyalty = await factionOf(this.game).loyaltyOf(charId, q);
      if ((loyalty as string | null) === key) bail('INVALID_INPUT', { reason: 'alreadyMember' });
      if (loyalty != null) bail('INVALID_INPUT', { reason: 'notFreeman' });
      await this.rejoin(q, charId, key, now);
      fx.push(charId, 'faction');
      return { kind: 'person' as const, factionId };
    });
    if ('code' in r) return r;
    if (r.kind === 'person') {
      this.n.push(r.factionId, ['org'], [charId]);
      return this.n.view(charId);
    }
    this.n.push(r.factionId, ['corps']);
    return this.listApps(charId);
  }

  /** 个人加入 / 回归（事务内）：有冻结记录按 3.5 恢复，否则 0 级、累计 0 */
  private async rejoin(q: Queryable, charId: number, key: `pf:${number}`, now: number): Promise<void> {
    await setLoyalty(q, charId, key as FactionKey, now);
    await ensureRankRecord(q, charId, key as FactionKey, now);
    const rr = (await rankRecord(q, charId, key as FactionKey, true))!;
    const acc = await contributionAccount(q, 'character', charId, key);
    let cumulative = acc?.cumulative ?? 0;
    if (acc && (rr.frozen || acc.available > 0)) {
      const keep = rr.stripped ? Math.floor(acc.cumulative * this.game.pack.faction.strippedRestoreRatio) : acc.cumulative;
      await addContribution(q, { ownerType: 'character', ownerId: charId, faction: key, deltaCumulative: keep - acc.cumulative, deltaAvailable: -acc.available, source: 'restore', ref: { type: 'nation', id: playerFactionIdOf(key)! }, at: now });
      cumulative = keep;
    }
    const rank = rankForCumulative(this.game.pack.faction.rankThresholds, cumulative);
    await updateRankRecord(q, charId, key as FactionKey, { rank, bpo_rank: rank, frozen: false, stripped: false }, now);
  }

  private async cancelApp(charId: number): Promise<Fail | NationMembershipView> {
    const r = await this.n.op(charId, async (q, _fx, now) => {
      const m = await memberOf(q, charId);
      const corp = m ? await corpById(q, m.corp_id) : null;
      if (!corp || corp.leader_id !== charId) bail('NO_PERMISSION', { reason: 'notCorpLeader' });
      const app = await R.openApplicationOfCorp(q, corp!.id, true);
      if (!app) bail('INVALID_INPUT', { reason: 'noApplication' });
      await R.closeApplication(q, app!.id, 'cancelled', now);
      return app!.faction_id;
    });
    if (typeof r !== 'number') return r;
    this.n.push(r, ['corps']);
    return this.listApps(charId);
  }

  /**
   * 领袖批准 / 拒绝军团的申请。批准：整团加入为附庸军团，成员按建国同一规则换算（累计 = 历史转入该军团贡献池的总量，
   * 保底按原军团职位，军团长按副军团长档）；原 NPC 封地收回；贡献池余额进公共贡献库。
   */
  private async decide(charId: number, corpId: number, approve: boolean): Promise<Fail | NationMembershipView> {
    if (!isInt(corpId)) return { code: 'INVALID_INPUT', params: { field: 'corpId' } };
    const after: (() => void)[] = [];
    const r = await this.n.op(charId, async (q, fx, now) => {
      const c = await this.n.requireLeader(q, charId);
      const app = await R.openApplicationOfCorp(q, corpId, true);
      if (!app || app.faction_id !== c.faction.id) bail('INVALID_INPUT', { reason: 'noApplication' });
      if (!approve) {
        await R.closeApplication(q, app!.id, 'rejected', now);
        const corp = await corpById(q, corpId);
        if (corp) fx.note(corp.leader_id, 'important', `${c.faction.name} 拒绝了你的军团的加入申请`);
        return { factionId: c.faction.id, chars: [] as number[] };
      }
      const corp = await corpById(q, corpId, true);
      if (!corp || corp.disband_at != null || isPlayerFactionKey(corp.faction_key)) bail('INVALID_INPUT', { reason: 'corpUnavailable' });
      // 原 NPC 封地收回
      const fiefs = territoryOf(this.game).fiefs;
      const changes: FiefChange[] = [];
      for (const h of await fiefs.fiefsOfHolder(q, { type: 'corp', id: corpId }, true)) changes.push(await fiefs.releaseFief(q, h.id, 'revoked'));
      after.push(() => fiefs.publish(changes));
      const conv = await this.n.founding.convertCorp(q, fx, corp!, c.faction.id, corp!.leader_id, 'deputy', now);
      await R.upsertNationCorp(q, corpId, c.faction.id, 'vassal', now);
      await R.closeApplication(q, app!.id, 'approved', now);
      fx.note(corp!.leader_id, 'important', `你的军团已加入${c.faction.name}，成为附庸军团`);
      return { factionId: c.faction.id, chars: conv.map((x) => x.charId) };
    });
    if ('code' in r) return r;
    for (const a of after) a();
    void structuresOf(this.game).reloadRelations();
    this.n.push(r.factionId, ['corps', 'pool', 'org'], r.chars);
    return this.listApps(charId);
  }

  /** 领袖开除附庸军团（主体军团不能开除） */
  private async kick(charId: number, corpId: number): Promise<Fail | NationView> {
    if (!isInt(corpId)) return { code: 'INVALID_INPUT', params: { field: 'corpId' } };
    const r = await this.n.op(charId, async (q, fx, now) => {
      const c = await this.n.requireLeader(q, charId);
      return this.exileCorp(q, fx, c.faction, corpId, now);
    });
    if ('code' in r) return r;
    for (const a of r.after) a();
    this.n.push(r.factionId, ['corps', 'org'], r.chars);
    return this.n.view(charId);
  }

  /**
   * 退出：附庸军团的军团长 → 整团退出（受封的封地归还势力直辖，成员成为自由人，军团流亡）；
   * 不是军团长的成员 → 个人退出（成为自由人，本势力爵位冻结；军团模块按效忠变化让其退团）。领袖、主体军团不能退出。
   */
  private async leave(charId: number): Promise<Fail | NationView> {
    let person: { key: `pf:${number}`; factionId: number } | null = null;
    const r = await this.n.op(charId, async (q, fx, now) => {
      const c = await this.n.requireMember(q, charId);
      if (c.leader) bail('INVALID_INPUT', { reason: 'leaderCannotLeave' });
      const corp = c.corpId != null ? await corpById(q, c.corpId) : null;
      if (corp && corp.leader_id === charId) return this.exileCorp(q, fx, c.faction, corp.id, now);
      await this.dropMember(q, fx, charId, c.key, now);
      person = { key: c.key, factionId: c.faction.id };
      return { factionId: c.faction.id, chars: [charId], after: [] as (() => void)[] };
    });
    if ('code' in r) return r;
    for (const a of r.after) a();
    if (person) {
      const p = person as { key: `pf:${number}`; factionId: number };
      // 军团模块按效忠变化让成员退团（8.1）
      void this.game.events.emit('loyaltyChanged', { charId, from: p.key as unknown as FactionKey, to: null });
    }
    this.n.push(r.factionId, ['corps', 'org'], r.chars);
    return this.n.view(charId);
  }

  /** 附庸军团离开势力（事务内）：挂接 onVassalLeave（封地归还）、成员成为自由人、军团流亡 */
  private async exileCorp(q: Queryable, fx: Effects, f: R.PlayerFactionRow, corpId: number, now: number): Promise<{ factionId: number; chars: number[]; after: (() => void)[] }> {
    const key = playerFactionKey(f.id);
    const corp = await corpById(q, corpId, true);
    if (!corp || corp.faction_key !== key) bail('INVALID_INPUT', { reason: 'notNationCorp' });
    if (corpId === f.main_corp_id) bail('INVALID_INPUT', { reason: 'mainCorp' });
    const after: (() => void)[] = [];
    const a = await this.n.hooks.onVassalLeave(q, f.id, key, corpId);
    if (a) after.push(a);
    const chars = (await R.memberPresets(q, corpId)).map((m) => m.charId);
    for (const id of chars) if ((await R.loyaltyColumn(q, id)) === key) await this.dropMember(q, fx, id, key, now);
    await R.setCorpFaction(q, corpId, EXILE_FACTION_KEY, now);
    await R.deleteNationCorp(q, corpId);
    fx.note(corp!.leader_id, 'important', `你的军团已离开${f.name}，进入流亡`);
    after.push(() => void structuresOf(this.game).reloadRelations());
    return { factionId: f.id, chars, after };
  }
}

/** 势力名（NPC 势力中文名；玩家势力编号） */
export function polityName(n: NationService, key: string | null): string {
  if (!key) return '';
  if (isNpcFactionKey(key)) return FACTION_NAME[key];
  return n.byKey(key)?.name ?? key;
}
