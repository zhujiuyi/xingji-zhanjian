import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { MarketBookView, OrderView } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import { angleDiff, facingAngles, warpArrivedAtBelt } from '../scene/cameraController';
import { buildBuyPlan, buyRequests, loadBooks } from './fitting/marketBuy';
import { depositable, groupCorpHangar } from './inventory/CorpHangarPane';
import { itemInfoSections, modifierText } from './inventory/itemInfo';
import { itemRepairTarget } from './inventory/itemRepair';
import { clampRect } from './Window';

const pack = loadConfigPack();
const map = loadStarMap();

const sell = (id: number, price: number, qty: number, stationId = 1): OrderView => ({
  id,
  typeKey: 'rapid_gun_s',
  isBuy: false,
  price,
  quantityLeft: qty,
  quantityTotal: qty,
  stationId,
  systemId: 1,
  jumps: 0,
  range: 'station',
  minQuantity: 1,
  expiresAt: null,
  mine: false,
  npc: false,
});

describe('一键购买缺件', () => {
  it('buys at the cheapest sell orders with a limit price', () => {
    const book: MarketBookView = { sells: [sell(2, 20_000, 5, 2), sell(1, 10_000, 1, 1)], buys: [] };
    const plan = buildBuyPlan([{ typeKey: 'rapid_gun_s', count: 3 }], { rapid_gun_s: book }, map, pack.economy);
    expect(plan.lines[0].qty).toBe(3);
    expect(plan.lines[0].limitPrice).toBe(20_000);
    expect(plan.total).toBe(100 + 2 * 200);
    expect(plan.short).toBe(false);
    expect(plan.lines[0].where).toEqual([
      { stationId: 1, qty: 1 },
      { stationId: 2, qty: 2 },
    ]);
    expect(buyRequests(plan)).toEqual([{ typeKey: 'rapid_gun_s', isBuy: true, quantity: 3, limitPrice: 20_000 }]);
  });

  it('marks short lines and loads books per item', async () => {
    const plan = buildBuyPlan([{ typeKey: 'adaptive_hardener', count: 2 }], { adaptive_hardener: null }, map, pack.economy);
    expect(plan.short).toBe(true);
    expect(buyRequests(plan)).toEqual([]);
    const calls: unknown[] = [];
    const books = await loadBooks(3, ['a', 'a', 'b'], async (t, p) => {
      calls.push([t, p]);
      return { ok: true, payload: { sells: [], buys: [] } };
    });
    expect(Object.keys(books)).toEqual(['a', 'b']);
    expect(calls[0]).toEqual([MsgType.MarketQuery, { regionId: 3, typeKey: 'a' }]);
  });
});

describe('仓库与物品菜单', () => {
  it('repair target is the containing ship or the active ship here', () => {
    expect(itemRepairTarget({ kind: 'cargo', shipId: 5 }, true, 9)).toEqual({ shipId: 5, label: '修理所在舰船' });
    expect(itemRepairTarget({ kind: 'hangar', stationId: 1 }, true, 9)).toEqual({ shipId: 9, label: '修理当前舰船' });
    expect('disabled' in itemRepairTarget({ kind: 'hangar', stationId: 1 }, false, 9)).toBe(true);
  });

  it('groups corp hangar by division and filters depositable items', () => {
    const g = groupCorpHangar(
      [
        { id: 1, typeKey: 'b', quantity: 1, division: 2 },
        { id: 2, typeKey: 'a', quantity: 1, division: 1 },
        { id: 3, typeKey: 'c', quantity: 1, division: 1 },
      ],
      (k) => k,
    );
    expect(g.map((x) => x.division)).toEqual([1, 2]);
    expect(g[0].items.map((i) => i.typeKey)).toEqual(['a', 'c']);
    const items = [
      { id: 1, typeKey: 'a', quantity: 1, packaged: true, bound: false, unitVolume: 1, location: { kind: 'hangar' as const, stationId: 1 } },
      { id: 2, typeKey: 'b', quantity: 1, packaged: true, bound: true, unitVolume: 1, location: { kind: 'hangar' as const, stationId: 1 } },
    ];
    expect(depositable(items, 'hangar').map((i) => i.id)).toEqual([1]);
    expect(depositable(items, 'cargo')).toEqual([]);
  });

  it('info window lists full attributes for ships, modules and items', () => {
    const ship = Object.keys(pack.ships)[0];
    const s = itemInfoSections(ship, pack);
    expect(s.map((x) => x.key)).toContain('attrs');
    expect(s.find((x) => x.key === 'attrs')!.rows.some(([k]) => k === '护盾')).toBe(true);
    expect(s.find((x) => x.key === 'fit')!.rows[0][0]).toBe('槽位');
    const gun = itemInfoSections('rapid_gun_s', pack).find((x) => x.key === 'attrs')!;
    expect(gun.rows.some(([k]) => k === '每秒伤害')).toBe(true);
    const ore = itemInfoSections('ore_greyrock', pack);
    expect(ore.some((x) => x.key === 'refine')).toBe(true);
    expect(modifierText({ attr: 'shieldHp', op: 'pct', value: 5, perLevel: true })).toBe('护盾 +5%（每级技能）');
  });

  it('shows description, ownership, history and actual fitting where there is data', () => {
    const sections = itemInfoSections('long_ji', pack, {
      ownerName: '试飞员', createdAt: Date.UTC(2026, 11, 9), mounted: [{ slot: 'weapon', index: 0, typeKey: 'rapid_gun_s' }],
    });
    expect(sections.find((section) => section.key === 'description')?.rows[0][1]).toContain('标准巡洋舰');
    expect(sections.find((section) => section.key === 'fit')?.rows).toContainEqual(['武器槽 1', pack.names.rapid_gun_s]);
    expect(sections.find((section) => section.key === 'ownership')?.rows).toContainEqual(['持有者', '试飞员']);
    expect(sections.find((section) => section.key === 'history')?.rows.map(([name]) => name)).toContain('舰船组装');
    const fusion = itemInfoSections('fusion_chenjia', pack).find((section) => section.key === 'history');
    expect(fusion?.rows).toContainEqual(['融合来源', pack.names.zhenyue]);
    const plain = itemInfoSections('grey_iron', pack);
    expect(plain.some((section) => section.key === 'description')).toBe(true);
    expect(plain.some((section) => ['ownership', 'history'].includes(section.key))).toBe(false);
    expect(plain.every((section) => section.rows.length > 0)).toBe(true);
  });
});

describe('窗口与镜头', () => {
  it('clamps the 1100-wide fitting window into a small viewport', () => {
    expect(clampRect({ x: 200, y: 60, w: 1100, h: 680 }, 1024, 700)).toEqual({ x: 8, y: 12, w: 1008, h: 680 });
    expect(clampRect({ x: 100, y: 50, w: 400, h: 300 }, 1920, 1080)).toEqual({ x: 100, y: 50, w: 400, h: 300 });
  });

  it('faces the belt centre after warp', () => {
    const a = facingAngles({ x: 0, y: 0, z: 1 });
    // 镜头在 −z 一侧，看向 +z
    expect(Math.abs(angleDiff(a.yaw, Math.PI))).toBeLessThan(1e-9);
    expect(a.pitch).toBeCloseTo(0.2);
    expect(angleDiff(0.1, Math.PI * 2 - 0.1)).toBeCloseTo(0.2);
    expect(warpArrivedAtBelt(true, false, 7, (id) => id === 7)).toBe(7);
    expect(warpArrivedAtBelt(true, true, 7, () => true)).toBeNull();
    expect(warpArrivedAtBelt(true, false, 8, (id) => id === 7)).toBeNull();
  });
});
