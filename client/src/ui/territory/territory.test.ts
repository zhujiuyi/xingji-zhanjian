import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { minNextBid, planetValuation } from '@xj/shared/formulas/territory';
import type { AuctionLotView, FiefView, LordRef, PlanetDevView, TributeBillView } from '@xj/shared/territory/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import {
  autoMidPick,
  billDisplay,
  blockText,
  buildFiefTree,
  bumpVersions,
  countdownText,
  devPreview,
  devProgress,
  fmtPct,
  holdingSummary,
  lordName,
  lotMinBid,
  lotValuation,
  mergeLots,
  stockOf,
  territoryErrorText,
  upkeepLine,
  validateBid,
  weeklyTributeOf,
} from './territoryLogic';

const pack = loadConfigPack();
const map = loadStarMap();
const rankNames = pack.faction.rankNames;

const corp = (id: number, name = `军团${id}`): LordRef => ({ type: 'corp', id, name, ticker: `C${id}`, faction: 'xuanqiong', rank: 3 });
const noble = (id: number, rank: number, name: string): LordRef => ({ type: 'noble', id, name, faction: 'xuanqiong', rank: rank as LordRef['rank'] });
const factionLord: LordRef = { type: 'faction', id: 0, name: '玄穹帝国', faction: 'xuanqiong' };

function fief(id: number, kind: FiefView['kind'], name: string, holder: LordRef, vassals: number[] = [], liege: LordRef = factionLord): FiefView {
  return { id, kind, targetId: id * 10, name, faction: 'xuanqiong', holder, acquiredAt: 1, nth: holder.type === 'corp' ? 1 : null, tributeMultiplier: 1, liege, vassalFiefIds: vassals, directPlanetIds: [] };
}

function lot(p: Partial<AuctionLotView> = {}): AuctionLotView {
  return {
    id: 1,
    kind: 'planet',
    targetId: Number(Object.keys(map.planets)[0]),
    name: '测试星球',
    faction: 'xuanqiong',
    regionId: 1,
    source: 'batch',
    status: 'open',
    startsAt: 0,
    endsAt: 10_000_000,
    startPrice: 5000,
    topBid: null,
    topBidder: null,
    minNextBid: 5000,
    myLeading: false,
    myFrozen: 0,
    bidCount: 0,
    blocked: null,
    ...p,
  };
}

const zero = { pop: 0, ind: 0, res: 0, def: 0 };
function planetView(p: Partial<PlanetDevView> = {}): PlanetDevView {
  const pd = pack.planetDev;
  const row = pd.levels[0];
  const cost = (dir: 'pop' | 'ind' | 'res' | 'def') => ({ targetLevel: 1, specialItem: pd.specialItem[dir], specialQty: row.specialQty, midQty: row.midQty, coins: row.coins, buildTimeS: row.buildTimeS });
  return {
    planetId: 1,
    name: '测试星球',
    type: 'terran',
    levels: { ...zero },
    caps: { pop: 6, ind: 4, res: 2, def: 0 },
    potentials: { pop: 3, ind: 2, res: 1, def: 0 },
    project: null,
    nextCost: { pop: cost('pop'), ind: cost('ind'), res: cost('res'), def: null },
    upkeep: { pop: { items: {}, shortDays: 0, paused: false }, ind: { items: {}, shortDays: 0, paused: false }, res: { items: {}, shortDays: 0, paused: false }, def: { items: {}, shortDays: 0, paused: false } },
    output: {
      taxPerDay: 0,
      researchDataPerDay: 0,
      industry: { colonyYield: 0, manufactureTime: 0, refineYield: 0 },
      research: { researchTime: 0, inventionChance: 0 },
      defense: { planetCoef: 1, shieldEhp: 0, heavyTurrets: 0, aaTurrets: 0, garrisonCap: 0, captureTimeS: 0 },
    },
    ...p,
  };
}

describe('领地窗口：我的封地', () => {
  it('fief tree nests vassals under liege fief', () => {
    // 本军团持有星域 1 和星球 4；星域下有贵族的星系 2，星系下有本军团的星球 3（列表里没有的下级 99 忽略）
    const fiefs = [
      fief(4, 'planet', '乙星', corp(7)),
      fief(3, 'planet', '甲星', corp(7), [], noble(1, 4, '欧阳承嗣')),
      fief(2, 'system', '某星系', noble(1, 4, '欧阳承嗣'), [3, 99], corp(7)),
      fief(1, 'region', '某星域', corp(7), [2]),
    ];
    const rows = buildFiefTree(fiefs, 7);
    expect(rows.map((r) => [r.fief.id, r.depth, r.mine])).toEqual([
      [1, 0, true],
      [2, 1, false],
      [3, 2, true],
      [4, 0, true],
    ]);
  });

  it('noble names carry rank title, corps carry ticker', () => {
    const title = rankNames.xuanqiong[5];
    expect(lordName(noble(1, 5, '欧阳承嗣'), rankNames)).toBe(`${title} 欧阳承嗣`);
    expect(lordName(corp(7, '星火'), rankNames)).toBe('[C7] 星火');
    expect(lordName(factionLord, rankNames)).toBe('玄穹帝国');
    expect(lordName(null, rankNames)).toBe('NPC 直辖');
  });

  it('holding counts leading lots and weekly tribute uses nth multiplier', () => {
    const h = holdingSummary({ held: 1, leading: 1, cap: 3, capBase: 2, capFromPool: 1, pool30d: 12_000 });
    expect(h.used).toBe(2);
    expect(h.free).toBe(1);
    expect(h.text).toContain('2 / 3');
    const base = pack.territory.fiefs.planet;
    const t = weeklyTributeOf(pack.territory, 'planet', 1.15);
    expect(t.contribution).toBe(Math.round(base.tributeContribution * 1.15));
    for (const [k, n] of Object.entries(base.tributeResources)) expect(t.resources[k]).toBe(Math.round(n * 1.15));
  });
});

describe('领地窗口：拍卖大厅', () => {
  const a = pack.territory.auction;

  it('min next bid follows shared formula', () => {
    expect(lotMinBid(lot(), a)).toBe(5000);
    expect(lotMinBid(lot({ topBid: 5000 }), a)).toBe(minNextBid(5000, 5000, a));
    expect(lotMinBid(lot({ topBid: 5000 }), a)).toBe(5000 + Math.max(Math.ceil(5000 * a.minIncrementRatio), a.minIncrement));
  });

  it('bid validation', () => {
    const l = lot({ topBid: 5000 });
    const min = lotMinBid(l, a);
    expect(validateBid(l, min, 100_000, pack, 0)).toBeNull();
    expect(validateBid(l, min - 1, 100_000, pack, 0)).toContain('出价至少');
    expect(validateBid(l, 12.5, 100_000, pack, 0)).toBe('出价要填正整数');
    expect(validateBid(l, min, min - 1, pack, 0)).toContain('贡献池可用贡献不足');
    expect(validateBid(l, min, null, pack, 0)).toBeNull();
    expect(validateBid(l, min, 100_000, pack, l.endsAt)).toBe('拍卖已截止');
    expect(validateBid(lot({ blocked: 'cap' }), 5000, 100_000, pack, 0)).toBe('持有当量已到上限');
    expect(validateBid(lot({ blocked: 'leading' }), 5000, 100_000, pack, 0)).toBe('本军团已领先');
  });

  it('blocked reason in chinese with rank title', () => {
    const minRank = pack.territory.fiefs.system.minRank;
    expect(blockText(lot({ kind: 'system', blocked: 'rank' }), pack)).toBe(`军团长爵位不够（星系封地要${rankNames.xuanqiong[minRank]}）`);
    expect(blockText(lot({ blocked: 'permission' }), pack)).toBe('没有动用贡献池的权限');
    expect(blockText(lot(), pack)).toBeNull();
  });

  it('countdown text', () => {
    expect(countdownText(1000, 2000)).toBe('已截止');
    expect(countdownText(65_000, 0)).toBe('00:01:05');
    expect(countdownText(86_400_000 + 3_723_000, 0)).toBe('1天 01:02:03');
  });

  it('valuation matches noble formula', () => {
    const pid = Number(Object.keys(map.planets)[0]);
    const levels = { pop: 1, ind: 1, res: 0, def: 0 };
    const potentials = map.planets[pid].potentials;
    expect(lotValuation(lot({ targetId: pid, planet: { type: map.planets[pid].type, potentials, levels } }), map, pack.nobles.valuation)).toBe(
      planetValuation(5000, potentials, levels, pack.nobles.valuation),
    );
    const sid = map.planets[pid].systemId;
    const v = lotValuation(lot({ kind: 'system', targetId: sid, startPrice: 30_000, planet: undefined }), map, pack.nobles.valuation);
    expect(v).toBeGreaterThanOrEqual(Math.round(30_000 * pack.nobles.valuation.potentialMin));
    expect(v).toBeLessThanOrEqual(Math.round(30_000 * pack.nobles.valuation.potentialMax));
  });

  it('pushed lots merge and versions bump', () => {
    const merged = mergeLots([lot({ id: 1 }), lot({ id: 2 })], [lot({ id: 2, topBid: 6000 }), lot({ id: 3 })]);
    expect(merged.map((l) => [l.id, l.topBid])).toEqual([
      [1, null],
      [2, 6000],
      [3, null],
    ]);
    const v = bumpVersions({ fiefs: 0, auction: 0, tribute: 0, planetDev: 0, settings: 0 }, ['auction', 'tribute']);
    expect(v).toEqual({ fiefs: 0, auction: 1, tribute: 1, planetDev: 0, settings: 0 });
  });
});

describe('领地窗口：贡赋账单', () => {
  const week = 1_000;
  const bill = (p: Partial<TributeBillView> = {}): TributeBillView => ({
    id: 1,
    fiefId: 1,
    fiefName: '甲星',
    kind: 'planet',
    week,
    multiplier: 1,
    contribution: { due: 1000, paid: 400 },
    resources: [{ typeKey: 'fuel_rod', due: 50, paid: 20 }],
    status: 'open',
    overdueWeeks: 0,
    paidAt: null,
    ...p,
  });

  it('bill shows due paid and owed', () => {
    const d = billDisplay(bill(), week, 3, pack.names);
    expect(d.statusText).toBe('未缴清');
    expect(d.contributionOwed).toBe(600);
    expect(d.contributionText).toBe('400 / 1,000');
    expect(d.resources[0]).toMatchObject({ name: pack.names.fuel_rod ?? 'fuel_rod', owed: 30 });
    expect(d.canPay).toBe(true);
    expect(d.overdueText).toBe('—');
    expect(d.revokeWarn).toBe(false);
  });

  it('overdue weeks warn before revoke and pay rules', () => {
    const d = billDisplay(bill({ overdueWeeks: 2 }), week, 3, pack.names);
    expect(d.overdueText).toBe('连续欠缴 2 周（满 3 周收回）');
    expect(d.revokeWarn).toBe(true);
    expect(billDisplay(bill({ week: week - 1 }), week, 3, pack.names).payBlocked).toBe('只能补缴本周的账单');
    expect(billDisplay(bill({ status: 'overdue' }), week, 3, pack.names).payBlocked).toBe('已逾期，不能补缴');
    const paid = billDisplay(bill({ status: 'paid', contribution: { due: 1000, paid: 1000 }, resources: [] }), week, 3, pack.names);
    expect(paid.canPay).toBe(false);
    expect(paid.statusText).toBe('已缴清');
    expect(billDisplay(bill(), week, 3, pack.names, false).payBlocked).toBe('没有动用贡献池的权限');
  });
});

describe('领地窗口：星球开发', () => {
  const pd = pack.planetDev;
  const opts = { held: true, canDevelop: true, hasWarehouse: true };
  const row = pd.levels[0];

  it('dev preview needs special item and exact mid total', () => {
    const v = planetView();
    const stock: Record<string, number> = { [pd.specialItem.pop]: row.specialQty };
    for (const k of pd.midItems) stock[k] = row.midQty;
    const pick = autoMidPick(row.midQty, pd.midItems, stock);
    expect(Object.values(pick).reduce((a, b) => a + b, 0)).toBe(row.midQty);
    const ok = devPreview(v, 'pop', pick, stock, pd, pack.names, opts);
    expect(ok.canStart).toBe(true);
    expect(ok.need.find((n) => n.typeKey === pd.specialItem.pop)?.need).toBe(row.specialQty);

    const short = devPreview(v, 'pop', pick, { ...stock, [pd.specialItem.pop]: row.specialQty - 1 }, pd, pack.names, opts);
    expect(short.canStart).toBe(false);
    expect(short.missing[0]).toContain('缺 1');

    const under = devPreview(v, 'pop', { [pd.midItems[0]]: row.midQty - 1 }, stock, pd, pack.names, opts);
    expect(under.midOk).toBe(false);
    expect(under.canStart).toBe(false);
  });

  it('dev blocked reasons', () => {
    const v = planetView();
    expect(devPreview(v, 'def', {}, null, pd, pack.names, opts).blocked).toContain('已到等级上限');
    expect(devPreview(v, 'pop', {}, null, pd, pack.names, { ...opts, held: false }).blocked).toBe('不是本军团直接持有的星球');
    expect(devPreview(v, 'pop', {}, null, pd, pack.names, { ...opts, canDevelop: false }).blocked).toBe('没有星球开发权限');
    expect(devPreview(v, 'pop', {}, null, pd, pack.names, { ...opts, hasWarehouse: false }).blocked).toContain('领地仓库');
    const busy = planetView({ project: { id: 1, planetId: 1, direction: 'ind', targetLevel: 2, startedAt: 0, endsAt: 1000, startedBy: 1 } });
    expect(devPreview(busy, 'pop', {}, null, pd, pack.names, opts).blocked).toContain('同一颗星球同时只建一个方向');
    expect(devProgress({ startedAt: 0, endsAt: 1000 }, 250)).toBe(0.25);
  });

  it('upkeep shortage hint and warehouse stock', () => {
    const u = upkeepLine({ items: { fuel_rod: 10 }, shortDays: 3, paused: true }, pack.names, pd.shortageDemoteDays);
    expect(u.text).toContain('10 / 天');
    expect(u.warn).toBe(`缺货 3 天，产出暂停（连续 ${pd.shortageDemoteDays} 天降 1 级）`);
    expect(upkeepLine({ items: {}, shortDays: 0, paused: false }, pack.names, 7)).toEqual({ text: '无', warn: null });
    expect(
      stockOf(
        [
          { typeKey: 'a', quantity: 2, division: 1 },
          { typeKey: 'a', quantity: 3, division: 1 },
          { typeKey: 'a', quantity: 9, division: 2 },
        ],
        1,
      ),
    ).toEqual({ a: 5 });
    expect(fmtPct(0.003)).toBe('0.3%');
  });
});

describe('领地窗口：错误文案', () => {
  it('territory errors in chinese', () => {
    expect(territoryErrorText('INVALID_INPUT', { reason: 'tooLow', min: 5250 })).toBe('出价太低，至少 5,250');
    expect(territoryErrorText('INVALID_INPUT', { reason: 'cap', cap: 2 })).toContain('持有当量已到上限（2）');
    expect(territoryErrorText('INVALID_INPUT', { reason: 'rank', minRank: 5 }, { rankName: (r) => rankNames.xuanqiong[r] })).toBe(`军团长爵位不够（需要${rankNames.xuanqiong[5]}）`);
    expect(territoryErrorText('INVALID_INPUT', { reason: 'notEnough', key: 'fuel_rod', need: 10, have: 3 }, { names: { fuel_rod: '燃料棒' } })).toBe('领地仓库里燃料棒不够：需要 10，现有 3');
    expect(territoryErrorText('INVALID_INPUT', { field: 'midItems', reason: 'total', need: 20, got: 15 })).toBe('中级品合计要正好 20（现在 15）');
    expect(territoryErrorText('INVALID_INPUT', { field: 'marketSurcharge', max: 0.03 })).toBe('交易附加税要在 0～3%');
    expect(territoryErrorText('INVALID_INPUT', { field: 'planetId', reason: 'notHeld' })).toBe('这颗星球不归本军团直接持有');
    expect(territoryErrorText('NO_PERMISSION', { permission: 'pool.spend' })).toContain('pool.spend');
    expect(territoryErrorText('NO_PERMISSION', { permission: 'leader' })).toBe('只有军团长可以这样做');
    expect(territoryErrorText('NOT_ENOUGH_MONEY', { need: 1000, have: 10 })).toContain('需要 1,000 币');
    expect(territoryErrorText('NOT_ENOUGH_CONTRIBUTION', { reason: 'nothingPaid' })).toBe('贡献池和领地仓库里都没有可缴的东西');
    expect(territoryErrorText('INTERNAL', {})).toBe('服务器内部错误');
  });
});
