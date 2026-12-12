import type { ContractCreatePayload, ContractType, ContractView, ItemQuantity } from '@xj/shared/econ/types';
import { contractAmount, contractFee } from '@xj/shared/formulas/contract';
import type { Fail } from '@xj/shared/protocol/errors';
import { AssetError, bail, whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import { lockItems } from '../db/repos/itemRepo';
import { addBalance, lockWallets } from '../db/repos/walletRepo';
import type { ItemRow } from '../db/rows';
import { moveMoney } from '../economy/escrow';
import { assertNotFrozen } from '../economy/frozen';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import { KeyedQueue } from '../util/keyedQueue';
import { placeBid, settleAuction } from './auction';
import { charWallet, contractWallet, DAY_MS, Effects, noteContractUpdate, returnEscrow, type Ctx } from './common';
import { communicationText } from '../social/communicationText';
import { sensitiveFilter } from '../social/sensitiveText';
import {
  bidStats,
  characterIdByName,
  characterNames,
  characterWhere,
  countActiveIssued,
  dueContractIds,
  extendAuctionsEndingIn,
  getContract,
  insertContract,
  listAvailable,
  listMine,
  lockContract,
  lockHangarStacks,
  lockItemsAt,
  lostCrateContractIds,
  updateContract,
  type ContractRow,
} from './contractRepo';
import { acceptCourier, completeCourier, crateLost, failCourier, goodsVolume } from './courier';
import { acceptEmployment, employmentDue, finishEmployment } from './employment';
import type { EmploymentCreateRequest } from '@xj/shared/econ/types';

/** 一张合同最多带多少堆物品、要求多少种物品（防滥用的工程上限，规格没写）。 */
export const MAX_CONTRACT_ITEMS = 100;
export const MAX_WANT_ITEMS = 20;

const isInt = (v: unknown, min = 0): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const badField = (field: string): never => bail('INVALID_INPUT', { field });

// 发布费、合同金额：公式在 shared，服务器与客户端共用
export { contractAmount, contractFee };

/**
 * 合同服务（M2 任务 8；《经济与产业设计》6.1～6.4，M2 工程决定 17、21）。
 * - 合同操作都不要求停靠；涉及的物品必须在合同空间站的个人机库。
 * - 同一合同的操作按合同号串行（KeyedQueue），再进入操作者的资产队列（与 AssetService 的角色串行一致），然后开事务。
 * - 资金托管在合同钱包（owner_type = 'contract'），物品托管 location_type = 'contract'（运输接单后在 'crate'）。
 * - 推送和通知在事务提交之后发出（Effects）。
 */
export class ContractService {
  /** 按合同号串行 */
  readonly queue = new KeyedQueue();

  constructor(private readonly game: GameServer) {}

  private get k() {
    return this.game.pack.economy;
  }

  /** 同时持有（作为发起方且未结束）的合同上限 = 5 + 合同管理 × 3（M4 任务 8：按真实等级）。 */
  async limitOf(charId: number, q?: Queryable): Promise<number> {
    return this.k.contract.limitBase + this.k.contract.limitPerLevel * (await skillsOf(this.game).levelOf(charId, 'contracting', q));
  }

  /** 在事务里执行：AssetError 转成 Fail；提交后发推送和通知。 */
  private async run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<T | Fail> {
    const fx = new Effects();
    try {
      const r = await this.game.db.tx((q) => fn({ q, game: this.game, now: this.game.now(), fx }));
      fx.flush(this.game);
      return r;
    } catch (e) {
      if (e instanceof AssetError) return e.fail;
      throw e;
    }
  }

  /** 合同号串行 + 操作者的资产队列 + 事务。 */
  private onContract<T>(id: number, charId: number | null, fn: (ctx: Ctx) => Promise<T>): Promise<T | Fail> {
    return this.queue.run(id, () => (charId == null ? this.run(fn) : this.game.assets.queue.run(charId, () => this.run(fn))));
  }

  private regionOfStation(stationId: number): number | null {
    const st = this.game.map.stations[stationId];
    return st ? this.game.map.systems[st.systemId]?.regionId ?? null : null;
  }

  /** 角色当前所在的星域（座舰所在星系，或克隆基地）。 */
  async regionOf(q: Queryable, charId: number): Promise<number | null> {
    const w = await characterWhere(q, charId);
    if (w.systemId != null) return this.game.map.systems[w.systemId]?.regionId ?? null;
    return w.stationId != null ? this.regionOfStation(w.stationId) : null;
  }

  // —— 创建 ——

  create(charId: number, p: ContractCreatePayload): Promise<Fail | ContractView> {
    return this.game.assets.queue.run(charId, () =>
      this.run(async (ctx) => {
        const c = await this.createIn(ctx, charId, p);
        ctx.fx.publicContractChanged(this.game, c);
        return this.viewOne(ctx.q, c.id, charId);
      }),
    );
  }

  private async createIn(ctx: Ctx, charId: number, raw: ContractCreatePayload): Promise<ContractRow> {
    const { q, game, now } = ctx;
    const p = raw as ContractCreatePayload & Record<string, unknown>;
    if (!p || !['exchange', 'auction', 'courier'].includes(p.type)) badField('type');
    if (!isInt(p.stationId) || !game.map.stations[p.stationId]) badField('stationId');
    if (p.visibility !== 'public' && p.visibility !== 'private') badField('visibility');
    if (!isInt(p.durationDays, 1) || !this.k.contract.durationsDays.includes(p.durationDays)) badField('durationDays');
    const description = p.description == null || (typeof p.description === 'string' && !p.description.trim())
      ? undefined : communicationText(p.description, 1000, true);
    if (description === null) badField('description');
    const safeDescription = description ? (await sensitiveFilter(q))(description) : undefined;
    const ids = Array.isArray(p.itemIds) ? p.itemIds : badField('itemIds');
    if (ids.length > MAX_CONTRACT_ITEMS || ids.some((i) => !isInt(i, 1)) || new Set(ids).size !== ids.length) badField('itemIds');

    let assigneeId: number | null = null;
    if (p.visibility === 'private') {
      if (typeof p.assigneeName !== 'string' || !p.assigneeName) badField('assigneeName');
      assigneeId = await characterIdByName(q, p.assigneeName!);
      if (assigneeId == null || assigneeId === charId) badField('assigneeName');
    }

    let wantItems: ItemQuantity[] = [];
    let giveCoins = 0;
    let wantCoins = 0;
    let startPrice: number | null = null;
    let buyout: number | null = null;
    let reward: number | null = null;
    let collateral: number | null = null;
    let endStationId: number | null = null;
    let deadlineDays: number | undefined;
    if (p.type === 'exchange') {
      if (!isInt(p.giveCoins)) badField('giveCoins');
      if (!isInt(p.wantCoins)) badField('wantCoins');
      giveCoins = p.giveCoins;
      wantCoins = p.wantCoins;
      wantItems = this.normWantItems(p.wantItems);
      if (!ids.length && giveCoins === 0) badField('itemIds'); // 什么都不给的交换合同没有意义
    } else if (p.type === 'auction') {
      if (!ids.length) badField('itemIds');
      if (!isInt(p.startPrice, 1)) badField('startPrice');
      if (p.buyout != null && (!isInt(p.buyout, 1) || p.buyout < p.startPrice)) badField('buyout');
      startPrice = p.startPrice;
      buyout = p.buyout ?? null;
    } else {
      if (!ids.length) badField('itemIds');
      if (!isInt(p.endStationId) || !game.map.stations[p.endStationId] || p.endStationId === p.stationId) badField('endStationId');
      if (!isInt(p.reward)) badField('reward');
      if (!isInt(p.collateral)) badField('collateral');
      const dl = this.k.contract.courierDeadlineDays;
      if (!isInt(p.deadlineDays, dl.min) || p.deadlineDays > dl.max) badField('deadlineDays');
      endStationId = p.endStationId;
      reward = p.reward;
      collateral = p.collateral;
      deadlineDays = p.deadlineDays;
    }

    await assertNotFrozen(q, charId);
    const limit = await this.limitOf(charId, q);
    if ((await countActiveIssued(q, charId)) >= limit) bail('INVALID_INPUT', { reason: 'contractLimit', limit });

    // 加锁顺序：钱包 → 物品（编号升序）
    await lockWallets(q, [charWallet(charId)]);
    const items = await lockItems(q, ids);
    if (items.length !== ids.length) badField('itemIds');
    for (const it of items) {
      if (it.owner_type !== 'character' || it.owner_id !== charId) bail('NO_PERMISSION');
      if (it.location_type !== 'hangar' || it.location_id !== p.stationId) bail('INVALID_INPUT', { reason: 'notInStationHangar' });
      game.assets.assertTradable(it);
    }

    const fee = contractFee(this.k.contract, p.visibility, contractAmount(p));
    const escrowCoins = p.type === 'exchange' ? giveCoins : p.type === 'courier' ? reward! : 0;
    const itemsQ = mergeQuantities(items.map((it) => ({ typeKey: it.type_key, quantity: it.quantity })));
    const c = await insertContract(q, {
      type: p.type,
      issuer_id: charId,
      visibility: p.visibility,
      assignee_id: assigneeId,
      region_id: this.regionOfStation(p.stationId)!,
      station_id: p.stationId,
      end_station_id: endStationId,
      give_coins: giveCoins,
      want_coins: wantCoins,
      start_price: startPrice,
      buyout,
      reward,
      collateral,
      issued_at: now,
      expires_at: now + p.durationDays * DAY_MS,
      details: {
        items: itemsQ,
        wantItems,
        fee,
        ...(safeDescription ? { description: safeDescription } : {}),
        ...(p.type === 'courier' ? { volume: goodsVolume((t) => game.assets.unitVolume(t), itemsQ), deadlineDays } : {}),
      },
    });
    const ref = { type: 'contract', id: c.id };
    if ((await addBalance(q, 'character', charId, -fee, 'S04', ref, now)) == null) bail('NOT_ENOUGH_MONEY', { need: fee + escrowCoins });
    if (!(await moveMoney(q, charWallet(charId), contractWallet(c.id), escrowCoins, ref, now))) bail('NOT_ENOUGH_MONEY', { need: fee + escrowCoins });
    for (const it of items) await game.assets.lockToEscrow(q, it, it.quantity, { type: 'contract', id: c.id });
    ctx.fx.push(charId, 'contracts', 'wallet', 'inventory');
    if (assigneeId != null) {
      ctx.fx.push(assigneeId, 'contracts');
      ctx.fx.note(assigneeId, 'normal', `你收到一份指定给你的合同 #${c.id}`);
    }
    return c;
  }

  createEmployment(charId: number, p: EmploymentCreateRequest): Promise<Fail | ContractView> {
    return this.game.assets.queue.run(charId, () => this.run(async (ctx) => {
      const { q, now } = ctx;
      const task = communicationText(p?.task, 400, true);
      const name = typeof p?.targetName === 'string' ? p.targetName.trim() : '';
      if (!task || task.length > 400 || !isInt(p?.durationDays, 1) || p.durationDays > 14 || !isInt(p.reward, 1)
        || (p.worker !== 'character' && p.worker !== 'corp')) return badField('employmentTerms');
      const safeTask = (await sensitiveFilter(q))(task);
      const { docked: station } = await whereIs(q, charId);
      if (station == null || !this.game.map.stations[station]) return bail('NOT_DOCKED');
      let assignee: number | null = null;
      let namedCorpId: number | undefined;
      if (name && p.worker === 'corp') {
        const [corp] = await q.query<{ leader_id: number; id: number }>(`select id,leader_id from corp where name=$1 and disband_at is null`, [name]);
        if (!corp || corp.leader_id === charId) return badField('assigneeName');
        assignee = corp.leader_id;
        namedCorpId = corp.id;
      } else if (name) {
        assignee = await characterIdByName(q, name);
        if (assignee == null || assignee === charId) return badField('assigneeName');
      }
      await assertNotFrozen(q, charId);
      await lockWallets(q, [charWallet(charId)]);
      const limit = await this.limitOf(charId, q);
      if (await countActiveIssued(q, charId) >= limit) return bail('INVALID_INPUT', { reason: 'contractLimit', limit });
      const region = this.regionOfStation(station);
      if (region == null) return badField('stationId');
      const visibility = assignee == null ? 'public' : 'private';
      const fee = contractFee(this.k.contract, visibility, p.reward);
      const contract = await insertContract(q, { type: 'employment', issuer_id: charId, visibility, assignee_id: assignee, region_id: region,
        station_id: station, end_station_id: null, give_coins: 0, want_coins: 0, start_price: null, buyout: null,
        reward: p.reward, collateral: null, issued_at: now, expires_at: now + 7 * DAY_MS,
        details: { items: [], wantItems: [], fee, employment: { task: safeTask, durationDays: p.durationDays, worker: p.worker, targetName: name || undefined, namedCorpId } } });
      const ref = { type: 'contract', id: contract.id };
      if ((await addBalance(q, 'character', charId, -fee, 'S04', ref, now)) == null
        || !await moveMoney(q, charWallet(charId), contractWallet(contract.id), p.reward, ref, now)) {
        return bail('NOT_ENOUGH_MONEY', { need: fee + p.reward });
      }
      ctx.fx.push(charId, 'contracts', 'wallet');
      if (assignee != null) ctx.fx.push(assignee, 'contracts');
      ctx.fx.publicContractChanged(this.game, contract);
      return this.viewOne(q, contract.id, charId);
    }));
  }

  private normWantItems(v: unknown): ItemQuantity[] {
    if (v == null) return [];
    if (!Array.isArray(v) || v.length > MAX_WANT_ITEMS) badField('wantItems');
    const list = (v as unknown[]).map((x) => {
      const w = x as Partial<ItemQuantity> | null;
      const t = w && typeof w.typeKey === 'string' ? this.game.pack.items[w.typeKey] : undefined;
      if (!t || !t.tradable || t.category === 'crate' || this.game.pack.ships[t.key]?.bound || !isInt(w!.quantity, 1)) badField('wantItems');
      return { typeKey: t!.key, quantity: w!.quantity! };
    });
    return mergeQuantities(list);
  }

  // —— 接受、出价、完成、取消、失败 ——

  /** 公共校验：合同存在、进行中、未到期、不是自己发起的、可见（指定角色 / 本星域）、未被冻结。 */
  private async checkTaker(ctx: Ctx, id: number, charId: number): Promise<ContractRow> {
    const c = await lockContract(ctx.q, id);
    if (!c) badField('contractId');
    if (c!.status !== 'open') bail('ALREADY_TAKEN');
    if (ctx.now >= c!.expires_at) bail('INVALID_INPUT', { reason: 'expired' });
    if (c!.issuer_id === charId) bail('INVALID_INPUT', { reason: 'ownContract' });
    if (c!.visibility === 'private' && c!.assignee_id !== charId) bail('NO_PERMISSION');
    if (c!.visibility === 'public' && (await this.regionOf(ctx.q, charId)) !== c!.region_id) bail('NO_PERMISSION', { reason: 'otherRegion' });
    await assertNotFrozen(ctx.q, charId);
    return c!;
  }

  accept(charId: number, id: number): Promise<Fail | ContractView> {
    if (!isInt(id, 1)) return Promise.resolve({ code: 'INVALID_INPUT', params: { field: 'contractId' } });
    return this.onContract(id, charId, async (ctx) => {
      const c = await this.checkTaker(ctx, id, charId);
      if (c.type === 'auction') bail('INVALID_INPUT', { reason: 'auctionUseBid' });
      if (c.type === 'exchange') await this.acceptExchange(ctx, c, charId);
      else if (c.type === 'employment') await acceptEmployment(ctx, c, charId);
      else await acceptCourier(ctx, c, charId);
      ctx.fx.publicContractChanged(this.game, c);
      return this.viewOne(ctx.q, id, charId);
    });
  }

  /**
   * 交换：一个事务内核对接受方在该站机库备齐要求的物品、钱包够要求的游戏币，然后双向转移，物品都留在该站。
   */
  private async acceptExchange(ctx: Ctx, c: ContractRow, acceptorId: number): Promise<void> {
    const { q, now } = ctx;
    const assets = this.game.assets;
    await lockWallets(q, [charWallet(acceptorId), charWallet(c.issuer_id), contractWallet(c.id)]);
    // 接受方要交出的物品：按堆编号顺序凑够数量（跳过绑定、未打包舰船等不可交易的堆）
    const picks: { it: ItemRow; n: number }[] = [];
    const reserved=new Map<number,number>();
    for (const w of [...c.details.wantItems].sort((a,b)=>b.typeKey.split('~').length-a.typeKey.split('~').length)) {
      let left = w.quantity;
      for (const it of await lockHangarStacks(q, acceptorId, c.station_id, w.typeKey)) {
        if (left <= 0) break;
        try {
          assets.assertTradable(it);
        } catch {
          continue;
        }
        const used=reserved.get(it.id)??0;
        const n = Math.min(left,it.quantity-used);
        if(n<=0)continue;
        reserved.set(it.id,used+n);
        const existing=picks.find(p=>p.it.id===it.id);
        if(existing)existing.n+=n;
        else picks.push({ it, n });
        left -= n;
      }
      if (left > 0) bail('INVALID_INPUT', { reason: 'missingItems', typeKey: w.typeKey, need: left });
    }
    const ref = { type: 'contract', id: c.id };
    if (!(await moveMoney(q, charWallet(acceptorId), charWallet(c.issuer_id), c.want_coins, ref, now))) bail('NOT_ENOUGH_MONEY', { need: c.want_coins });
    const here = { kind: 'hangar' as const, stationId: c.station_id };
    for (const { it, n } of picks) await assets.releaseFromEscrow(q, it, n, here, c.issuer_id, 'CONTRACT');
    for (const it of await lockItemsAt(q, 'contract', c.id)) await assets.releaseFromEscrow(q, it, it.quantity, here, acceptorId, 'CONTRACT');
    if (!(await moveMoney(q, contractWallet(c.id), charWallet(acceptorId), c.give_coins, ref, now))) throw new Error(`合同 ${c.id} 钱包余额不足`);
    await updateContract(q, c.id, { status: 'completed', acceptor_id: acceptorId, accepted_at: now, finished_at: now });
    ctx.fx.push(acceptorId, 'contracts', 'wallet', 'inventory');
    ctx.fx.push(c.issuer_id, 'contracts', 'wallet', 'inventory');
    noteContractUpdate(ctx, c.issuer_id, c.id, 'completed', `交换合同 #${c.id} 已被接受`);
  }

  bid(charId: number, id: number, amount: number): Promise<Fail | ContractView> {
    if (!isInt(id, 1)) return Promise.resolve({ code: 'INVALID_INPUT', params: { field: 'contractId' } });
    if (!isInt(amount, 1)) return Promise.resolve({ code: 'INVALID_INPUT', params: { field: 'amount' } });
    return this.onContract(id, charId, async (ctx) => {
      const c = await this.checkTaker(ctx, id, charId);
      if (c.type !== 'auction') bail('INVALID_INPUT', { reason: 'notAuction' });
      await placeBid(ctx, c, charId, amount);
      ctx.fx.publicContractChanged(this.game, c);
      return this.viewOne(ctx.q, id, charId);
    });
  }

  complete(charId: number, id: number): Promise<Fail | ContractView> {
    if (!isInt(id, 1)) return Promise.resolve({ code: 'INVALID_INPUT', params: { field: 'contractId' } });
    return this.onContract(id, charId, async (ctx) => {
      const c = await lockContract(ctx.q, id);
      if (!c) badField('contractId');
      if (c!.type !== 'courier') bail('INVALID_INPUT', { reason: 'notCourier' });
      if (c!.status !== 'accepted') bail('ALREADY_TAKEN');
      await completeCourier(ctx, c!, charId);
      return this.viewOne(ctx.q, id, charId);
    });
  }

  /** 发起方取消：只能取消还没人接的合同；拍卖有出价后不能取消。发布费不退。 */
  cancel(charId: number, id: number): Promise<Fail | ContractView> {
    if (!isInt(id, 1)) return Promise.resolve({ code: 'INVALID_INPUT', params: { field: 'contractId' } });
    return this.onContract(id, charId, async (ctx) => {
      const c = await lockContract(ctx.q, id);
      if (!c) badField('contractId');
      if (c!.issuer_id !== charId) bail('NO_PERMISSION');
      if (c!.type === 'employment' && c!.status === 'accepted') {
        await finishEmployment(ctx, c!);
        return this.viewOne(ctx.q, id, charId);
      }
      if (c!.status !== 'open') bail('ALREADY_TAKEN');
      if (c!.type === 'auction' && (await bidStats(ctx.q, [id])).get(id)) bail('INVALID_INPUT', { reason: 'hasBids' });
      await returnEscrow(ctx, c!, 'cancelled');
      ctx.fx.publicContractChanged(this.game, c!);
      return this.viewOne(ctx.q, id, charId);
    });
  }

  /** 委托方宣告运输委托失败（超期后）。 */
  fail(charId: number, id: number): Promise<Fail | ContractView> {
    if (!isInt(id, 1)) return Promise.resolve({ code: 'INVALID_INPUT', params: { field: 'contractId' } });
    return this.onContract(id, charId, async (ctx) => {
      const c = await lockContract(ctx.q, id);
      if (!c) badField('contractId');
      if (c!.type !== 'courier') bail('INVALID_INPUT', { reason: 'notCourier' });
      if (c!.status !== 'accepted') bail('ALREADY_TAKEN');
      await failCourier(ctx, c!, charId);
      return this.viewOne(ctx.q, id, charId);
    });
  }

  // —— 到期、停机、货箱被毁 ——

  /** 处理到期的合同（open 且到期）：拍卖按出价结算，其余退回发起方（expired）。返回处理的数量。 */
  async settleDue(now: number): Promise<number> {
    let n = 0;
    for (const id of await dueContractIds(this.game.db, now)) {
      const r = await this.onContract(id, null, async (ctx) => {
        const c = await lockContract(ctx.q, id);
        if (!c || c.status !== 'open' || c.expires_at > now) return false;
        if (c.type === 'auction') await settleAuction(ctx, c);
        else await returnEscrow(ctx, c, 'expired');
        ctx.fx.publicContractChanged(this.game, c);
        return true;
      });
      if (r === true) n++;
    }
    for (const id of await employmentDue(this.game.db, now)) {
      const settled = await this.onContract(id, null, async (ctx) => {
        const contract = await lockContract(ctx.q, id);
        if (contract?.type !== 'employment' || contract.status !== 'accepted' || (contract.due_at ?? Infinity) > now) return false;
        await finishEmployment({ ...ctx, now }, contract);
        return true;
      });
      if (settled === true) n++;
    }
    n += await this.handleLostCrates();
    return n;
  }

  /** 接单中、货箱已经不存在的运输委托 → 失败（shipDestroyed 后、以及每次到期扫描时检查）。返回处理的数量。 */
  async handleLostCrates(): Promise<number> {
    let n = 0;
    for (const id of await lostCrateContractIds(this.game.db)) {
      const r = await this.onContract(id, null, async (ctx) => {
        const c = await lockContract(ctx.q, id);
        if (!c || c.status !== 'accepted' || c.crate_item_id == null) return false;
        const [crate] = await lockItems(ctx.q, [c.crate_item_id]);
        if (crate) return false;
        await crateLost(ctx, c);
        return true;
      });
      if (r === true) n++;
    }
    return n;
  }

  /**
   * 开服（《系统流程补遗》1.3）：截止落在停机期间 (downFrom, now] 的拍卖顺延到开服后 30 分钟；
   * 其余到期的合同按到期处理。downFrom = 上次存活时间（没有记录时不顺延）。
   */
  async onBoot(downFrom: number | null, now: number): Promise<void> {
    if (downFrom != null && downFrom < now) {
      await extendAuctionsEndingIn(this.game.db, downFrom, now, now + this.k.auction.downtimeGraceS * 1000);
    }
    await this.settleDue(now);
  }

  // —— 查询 ——

  async query(charId: number, scope: 'mine' | 'available', type?: ContractType | null): Promise<Fail | ContractView[]> {
    if (scope !== 'mine' && scope !== 'available') return { code: 'INVALID_INPUT', params: { field: 'scope' } };
    if (type != null && !['exchange', 'auction', 'courier', 'employment'].includes(type)) return { code: 'INVALID_INPUT', params: { field: 'type' } };
    const q = this.game.db;
    const rows =
      scope === 'mine'
        ? await listMine(q, charId, type ?? null)
        : await listAvailable(q, charId, await this.regionOf(q, charId), type ?? null, this.game.now());
    return this.views(q, rows, charId);
  }

  async viewOne(q: Queryable, id: number, charId: number): Promise<ContractView> {
    const c = await getContract(q, id);
    if (!c) throw new Error(`合同 ${id} 不存在`);
    return (await this.views(q, [c], charId))[0];
  }

  private async views(q: Queryable, rows: ContractRow[], charId: number): Promise<ContractView[]> {
    const names = await characterNames(
      q,
      rows.flatMap((r) => (r.acceptor_id != null ? [r.issuer_id, r.acceptor_id] : [r.issuer_id])),
    );
    const bids = await bidStats(
      q,
      rows.filter((r) => r.type === 'auction').map((r) => r.id),
    );
    return rows.map((r) => {
      const v: ContractView = {
        id: r.id,
        type: r.type,
        status: r.status,
        issuerName: names.get(r.issuer_id) ?? '',
        stationId: r.station_id,
        items: r.details.items,
        giveCoins: r.give_coins,
        wantCoins: r.want_coins,
        wantItems: r.details.wantItems ?? [],
        expiresAt: r.expires_at,
        mine: r.issuer_id === charId,
        description: r.details.description,
      };
      if (r.acceptor_id != null) v.acceptorName = names.get(r.acceptor_id) ?? '';
      if (r.type === 'auction') {
        v.startPrice = r.start_price ?? undefined;
        if (r.buyout != null) v.buyout = r.buyout;
        const b = bids.get(r.id);
        if (b) v.topBid = b.top;
        v.bids = b?.count ?? 0;
      }
      if (r.type === 'courier') {
        v.endStationId = r.end_station_id ?? undefined;
        v.reward = r.reward ?? 0;
        v.collateral = r.collateral ?? 0;
        v.volume = r.details.volume ?? 0;
        if (r.due_at != null) v.dueAt = r.due_at;
      }
      if (r.type === 'employment' && r.details.employment) {
        v.reward = r.reward ?? 0;
        if (r.due_at != null) v.dueAt = r.due_at;
        v.employment = r.details.employment;
      }
      return v;
    });
  }
}

/** 同类物品数量合并（保持首次出现的顺序）。 */
export function mergeQuantities(list: ItemQuantity[]): ItemQuantity[] {
  const m = new Map<string, number>();
  for (const x of list) m.set(x.typeKey, (m.get(x.typeKey) ?? 0) + x.quantity);
  return [...m.entries()].map(([typeKey, quantity]) => ({ typeKey, quantity }));
}
