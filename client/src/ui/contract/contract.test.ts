import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { ContractView, LedgerEntryView, WalletQueryPayload, WalletView } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import {
  bountyPreview,
  buildContractPayload,
  contractActions,
  contractErrorText,
  contractLimit,
  createCost,
  emptyDraft,
  minNextBid,
  parseCoins,
  stationsNear,
  suggestedCollateral,
  type WizardDraft,
} from './contractLogic';
import { ledgerRow, loadWalletPage, refText, shouldLoadMore, type WalletSend } from '../wallet/walletLogic';
import { runRepair, serviceAction, stationServiceButtons, type ServiceSend } from '../wallet/stationServices';

const pack = loadConfigPack();
const k = pack.economy;
const draft = (p: Partial<WizardDraft>): WizardDraft => ({ ...emptyDraft(k, 101), ...p });

describe('M2 任务 13：合同、悬赏', () => {
  it('contract wizard builds valid payload per type', () => {
    // 交换：千分位、要求物品合并，只带交换的字段；发布费 = 10,000 + (1,000 + 50,000) × 0.3% = 10,153
    const ex = buildContractPayload(
      draft({ type: 'exchange', itemIds: [1, 2], giveCoins: '1,000', wantCoins: '50000', wantItems: [{ typeKey: 'tritanium', quantity: 2 }, { typeKey: 'tritanium', quantity: 3 }] }),
      k,
    );
    expect(ex.ok).toBe(true);
    if (!ex.ok) return;
    expect(ex.payload).toEqual({
      type: 'exchange',
      stationId: 101,
      itemIds: [1, 2],
      durationDays: 3,
      visibility: 'public',
      giveCoins: 1000,
      wantCoins: 50000,
      wantItems: [{ typeKey: 'tritanium', quantity: 5 }],
    });
    expect(createCost(ex.payload, k)).toEqual({ fee: 10_153, escrow: 1000, total: 11_153 });
    // 指定角色：发布费 2,000，带角色名；没填名字不行
    const priv = buildContractPayload(draft({ itemIds: [1], visibility: 'private', assigneeName: ' 林远 ' }), k);
    expect(priv.ok && priv.payload.assigneeName).toBe('林远');
    expect(priv.ok && createCost(priv.payload, k).fee).toBe(2000);
    expect(buildContractPayload(draft({ itemIds: [1], visibility: 'private' }), k).ok).toBe(false);
    expect(buildContractPayload(draft({ itemIds: [] }), k)).toEqual({ ok: false, error: '交换合同至少要给出物品或游戏币' });
    expect(buildContractPayload(draft({ itemIds: [1], giveCoins: '1.5' }), k).ok).toBe(false);
    expect(buildContractPayload(draft({ itemIds: Array.from({ length: 101 }, (_, i) => i + 1) }), k).ok).toBe(false);
    expect(buildContractPayload(draft({ stationId: null, itemIds: [1] }), k).ok).toBe(false);

    // 拍卖：一口价留空不带；合同金额 = 一口价（没有则起拍价）
    const au = buildContractPayload(draft({ type: 'auction', itemIds: [7], startPrice: '100000', buyout: '', durationDays: 7 }), k);
    expect(au).toEqual({ ok: true, payload: { type: 'auction', stationId: 101, itemIds: [7], durationDays: 7, visibility: 'public', startPrice: 100_000 } });
    const au2 = buildContractPayload(draft({ type: 'auction', itemIds: [7], startPrice: '100000', buyout: '2,000,000' }), k);
    expect(au2.ok && createCost(au2.payload, k)).toEqual({ fee: 16_000, escrow: 0, total: 16_000 });
    expect(buildContractPayload(draft({ type: 'auction', itemIds: [7], startPrice: '100', buyout: '50' }), k)).toEqual({ ok: false, error: '一口价不能低于起拍价' });
    expect(buildContractPayload(draft({ type: 'auction', itemIds: [], startPrice: '100' }), k).ok).toBe(false);
    expect(buildContractPayload(draft({ type: 'auction', itemIds: [7], startPrice: '0' }), k).ok).toBe(false);

    // 运输：终点 ≠ 起点，期限 1～14 天；报酬托管；发布费按报酬算
    const co = buildContractPayload(draft({ type: 'courier', itemIds: [3], endStationId: 202, reward: '300000', collateral: '5,000,000', deadlineDays: 5 }), k);
    expect(co).toEqual({
      ok: true,
      payload: { type: 'courier', stationId: 101, itemIds: [3], durationDays: 3, visibility: 'public', endStationId: 202, reward: 300_000, collateral: 5_000_000, deadlineDays: 5 },
    });
    expect(co.ok && createCost(co.payload, k)).toEqual({ fee: 10_900, escrow: 300_000, total: 310_900 });
    expect(buildContractPayload(draft({ type: 'courier', itemIds: [3], endStationId: 101, reward: '1' }), k).ok).toBe(false);
    expect(buildContractPayload(draft({ type: 'courier', itemIds: [3], endStationId: 202, deadlineDays: 15 }), k).ok).toBe(false);
    expect(buildContractPayload(draft({ type: 'courier', itemIds: [3], endStationId: null }), k).ok).toBe(false);

    // 押金建议 = 货物参考价总额（参考价单位 0.01 币；查不到用基准价）
    expect(suggestedCollateral([{ typeKey: 'a', quantity: 3 }, { typeKey: 'b', quantity: 2 }], { a: 1050 }, () => 40)).toBe(32 + 80);

    // 拍卖最低出价：没有出价 = 起拍价；之后 = 当前价 × 1.05 向上取整
    expect(minNextBid({ startPrice: 1000 }, k)).toBe(1000);
    expect(minNextBid({ startPrice: 1000, topBid: 1000 }, k)).toBe(1050);
    expect(minNextBid({ startPrice: 1000, topBid: 1001 }, k)).toBe(1052);

    // 详情页操作
    const base: ContractView = {
      id: 9, type: 'courier', status: 'accepted', issuerName: '甲', acceptorName: '乙', stationId: 101, endStationId: 202, items: [],
      giveCoins: 0, wantCoins: 0, wantItems: [], reward: 1, collateral: 1, volume: 10, expiresAt: 5_000, dueAt: 10_000, mine: false,
    };
    expect(contractActions(base, { name: '乙', now: 1_000 }).map((a) => a.key)).toEqual(['complete']);
    expect(contractActions({ ...base, mine: true }, { name: '甲', now: 1_000 })).toEqual([{ key: 'fail', label: '宣告失败', disabled: '还没超过完成期限' }]);
    expect(contractActions({ ...base, mine: true }, { name: '甲', now: 20_000 })[0].disabled).toBeNull();
    const auction: ContractView = { ...base, type: 'auction', status: 'open', acceptorName: undefined, bids: 2, topBid: 500, startPrice: 100 };
    expect(contractActions(auction, { name: '乙', now: 1_000 }).map((a) => a.key)).toEqual(['bid']);
    expect(contractActions({ ...auction, mine: true }, { name: '甲', now: 1_000 })[0].disabled).toBe('拍卖已有出价，不能取消');

    // 失败原因
    expect(contractErrorText('INVALID_INPUT', { reason: 'bidTooLow', min: 1050 })).toBe('出价太低，最低 1,050 币');
    expect(contractErrorText('INVALID_INPUT', { reason: 'contractLimit', limit: 14 })).toBe('同时进行的合同已达上限（14 个）');
    expect(contractErrorText('NO_PERMISSION', { reason: 'otherRegion' })).toContain('本星域');
    expect(contractErrorText('ALREADY_TAKEN')).toBe('合同已被别人接走或已经结束');
    expect(contractLimit(k)).toBe(14);

    // 悬赏：至少 100 万，另收 5%
    expect(bountyPreview('丙', '999,999', k)).toEqual({ ok: false, error: '悬赏金额至少 1,000,000 币' });
    expect(bountyPreview('丙', '1,000,000', k)).toEqual({ ok: true, payload: { targetName: '丙', amount: 1_000_000 }, fee: 50_000, total: 1_050_000 });

    // 终点站默认列表：起点 5 跳内、按跳数升序、不含起点
    const map = loadStarMap();
    const from = Number(Object.keys(map.stations)[0]);
    const near = stationsNear(map, from, 5);
    expect(near.length).toBeGreaterThan(0);
    expect(near.some((s) => s.id === from)).toBe(false);
    expect(near.every((s, i) => s.jumps <= 5 && (i === 0 || near[i - 1].jumps <= s.jumps))).toBe(true);
    expect(parseCoins('')).toBe(0);
    expect(parseCoins('-3')).toBeNull();
  });
});

describe('M2 任务 13：钱包', () => {
  const entry = (id: number, code: string, amount: number): LedgerEntryView => ({
    id, at: Date.UTC(2026, 11, 8, 3, 4), amount, balanceAfter: 1000 + id, code, label: '', group: 'income', refType: code === 'T' ? 'contract' : null, refId: code === 'T' ? 7 : null,
  });

  it('wallet ledger shows code labels and paging', async () => {
    // 代码中文名、收入绿支出红、关联对象
    const r1 = ledgerRow(entry(3, 'S18', -2500));
    expect(r1).toMatchObject({ label: '修理费（S18）', amount: '-2,500', tone: 'out', group: 'expense', ref: '—', balance: '1,003' });
    const r2 = ledgerRow(entry(4, 'T', 1_200_000));
    expect(r2).toMatchObject({ label: '转移（T）', amount: '+1,200,000', tone: 'in', group: 'transfer', ref: '合同 #7' });
    expect(ledgerRow(entry(5, 'F01', 900)).label).toBe('NPC 赏金（F01）');
    expect(refText('bid', 12)).toBe('拍卖出价 · 合同 #12');

    // 假服务器：120 条流水，每页 50 条，按编号倒序；带分组筛选
    const all = Array.from({ length: 120 }, (_, i) => entry(120 - i, i % 3 === 0 ? 'S04' : 'F10', i % 3 === 0 ? -10 : 10));
    const calls: WalletQueryPayload[] = [];
    const send: WalletSend = async (p) => {
      calls.push(p);
      const rows = all.filter((e) => (p.before == null || e.id < p.before) && (p.group == null || ledgerRow(e).group === p.group));
      const page = rows.slice(0, 50);
      const view: WalletView = { balance: 5000, escrow: { orders: 1, contracts: 2, bids: 3 }, entries: page, nextBefore: rows.length > 50 ? page[49].id : null };
      return { ok: true, payload: view };
    };
    let s = await loadWalletPage(send, null, null, false);
    expect(s?.entries.length).toBe(50);
    expect(s?.nextBefore).toBe(71);
    expect(shouldLoadMore({ scrollTop: 500, clientHeight: 300, scrollHeight: 820 }, s, false)).toBe(true);
    expect(shouldLoadMore({ scrollTop: 0, clientHeight: 300, scrollHeight: 820 }, s, false)).toBe(false);
    s = await loadWalletPage(send, s, null, true);
    s = await loadWalletPage(send, s, null, true);
    expect(s?.entries.length).toBe(120);
    expect(s?.nextBefore).toBeNull();
    expect(new Set(s?.entries.map((e) => e.id)).size).toBe(120);
    expect(shouldLoadMore({ scrollTop: 500, clientHeight: 300, scrollHeight: 820 }, s, false)).toBe(false);
    expect(calls).toEqual([{}, { before: 71 }, { before: 21 }]);
    // 换筛选：从第一页重新开始，只有支出
    const e = await loadWalletPage(send, s, 'expense', false);
    expect(calls[3]).toEqual({ group: 'expense' });
    expect(e?.entries.length).toBe(40);
    expect(e?.entries.every((x) => x.code === 'S04')).toBe(true);
    expect(e?.escrow).toEqual({ orders: 1, contracts: 2, bids: 3 });
  });
});

describe('M2 任务 13：停靠服务', () => {
  it('station services enable configured market, industry, repair, clone and insurance', async () => {
    const buttons = stationServiceButtons(['market', 'fitting', 'repair', 'clone', 'industry', 'insurance']);
    expect(buttons.filter((b) => b.enabled).map((b) => b.label)).toEqual(['市场', '装配', '维修', '克隆', '工业', '保险']);
    expect(serviceAction('market')).toEqual({ kind: 'window', window: 'market' });
    expect(serviceAction('industry')).toEqual({ kind: 'window', window: 'industry', intent: { tab: 'manufacture' } });
    expect(serviceAction('repair')).toEqual({ kind: 'repair' });
    expect(serviceAction('insurance')).toEqual({ kind: 'panel', panel: 'insurance' });
    expect(serviceAction('clone')).toEqual({ kind: 'panel', panel: 'clone' });

    // 维修：先报价；0 = 无需维修（不发 RepairShip）；> 0 弹确认“维修费 X 币”，确认后收费
    const fake = (cost: number, repair: { ok: boolean; code?: 'NOT_ENOUGH_MONEY'; params?: Record<string, unknown> } = { ok: true }) => {
      const sent: MsgType[] = [];
      const send: ServiceSend = async (t) => {
        sent.push(t);
        if (t === MsgType.RepairQuote) return { ok: true, payload: { cost } };
        return repair.ok ? { ok: true, payload: { cost } } : { ok: false, code: repair.code, params: repair.params };
      };
      return { send, sent };
    };
    let f = fake(0);
    expect(await runRepair(f.send, 1, async () => true)).toEqual({ kind: 'noNeed' });
    expect(f.sent).toEqual([MsgType.RepairQuote]);

    f = fake(12_345);
    const asked: string[] = [];
    expect(await runRepair(f.send, 1, async (text) => (asked.push(text), true))).toEqual({ kind: 'repaired', cost: 12_345 });
    expect(asked).toEqual(['维修费 12,345 币']);
    expect(f.sent).toEqual([MsgType.RepairQuote, MsgType.RepairShip]);

    f = fake(12_345);
    expect(await runRepair(f.send, 1, async () => false)).toEqual({ kind: 'declined', cost: 12_345 });
    expect(f.sent).toEqual([MsgType.RepairQuote]);

    f = fake(500, { ok: false, code: 'NOT_ENOUGH_MONEY', params: { need: 500 } });
    expect(await runRepair(f.send, 1, async () => true)).toEqual({ kind: 'error', text: '余额不足：维修费 500 币' });
  });
});
