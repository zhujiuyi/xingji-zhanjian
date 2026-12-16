import { describe, expect, it, vi } from 'vitest';
import type { AssetLocationSummary, ItemView, LocationRef } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import { clearInventory, loadContainer, locKey } from '../../state/inventory';
import { buildAssetTree, type MapLike } from './assetTree';
import { clampQuantity, planDrop, runDrop } from './dragDrop';
import { itemInfoSections } from './itemInfo';
import { itemRepairTarget } from './itemRepair';
import { symbolFor } from './ModuleGlyph';

const hangar: LocationRef = { kind: 'hangar', stationId: 60_000_001 };
const cargo: LocationRef = { kind: 'cargo', shipId: 7 };
const item = (id: number, typeKey: string, quantity: number, location: LocationRef = hangar): ItemView => ({
  id,
  typeKey,
  quantity,
  packaged: false,
  bound: false,
  unitVolume: 5,
  location,
});

describe('inventory window', () => {
  it('drop on container sends ItemMove', async () => {
    const send = vi.fn(async (_type: unknown, _payload?: unknown) => ({ ok: true }));
    const gun = item(11, 'rapid_gun_s', 4);
    const actions = planDrop({ kind: 'items', items: [gun], from: hangar, shift: false }, { kind: 'container', loc: cargo });
    expect(actions).toEqual([{ kind: 'move', itemId: 11, quantity: null, to: cargo }]);
    expect(await runDrop(actions, send)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(MsgType.ItemMove, { itemId: 11, to: cargo });

    // 多选一起拖动：每堆一条 ItemMove；已经在目标容器里的不动
    send.mockClear();
    const plate = item(12, 'armor_plate_s', 1);
    const there = item(13, 'afterburner_s', 1, cargo);
    await runDrop(planDrop({ kind: 'items', items: [gun, plate, there], from: hangar, shift: false }, { kind: 'container', loc: cargo }), send);
    expect(send.mock.calls).toEqual([
      [MsgType.ItemMove, { itemId: 11, to: cargo }],
      [MsgType.ItemMove, { itemId: 12, to: cargo }],
    ]);

    // 拖到同一容器里的同类堆叠上 = 合并
    send.mockClear();
    const gun2 = item(14, 'rapid_gun_s', 2);
    await runDrop(planDrop({ kind: 'items', items: [gun2], from: hangar, shift: false }, { kind: 'item', item: gun }), send);
    expect(send).toHaveBeenCalledWith(MsgType.ItemStack, { targetId: 11, sourceIds: [14] });

    // Shift 拖动先问数量，确认后带数量移动
    send.mockClear();
    const ask = vi.fn();
    const shifted = planDrop({ kind: 'items', items: [gun], from: hangar, shift: true }, { kind: 'container', loc: cargo });
    expect(shifted).toEqual([{ kind: 'askQuantity', itemId: 11, max: 4, to: cargo }]);
    await runDrop(shifted, send, ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    await runDrop([{ kind: 'move', itemId: 11, quantity: 3, to: cargo }], send);
    expect(send).toHaveBeenCalledWith(MsgType.ItemMove, { itemId: 11, quantity: 3, to: cargo });
  });

  it('quantity dialog clamps to stack size', () => {
    expect(clampQuantity('12', 50)).toEqual({ value: 12, note: null, text: '12' });
    const over = clampQuantity('999', 50);
    expect(over.value).toBe(50);
    expect(over.text).toBe('50');
    expect(over.note).toContain('上限');
    // 只能输入正整数
    expect(clampQuantity('', 50).value).toBeNull();
    expect(clampQuantity('0', 50).value).toBeNull();
    expect(clampQuantity('abc', 50).value).toBeNull();
    expect(clampQuantity('-3', 50)).toMatchObject({ value: 3, text: '3' });
    expect(clampQuantity('007', 50)).toMatchObject({ value: 7, text: '7' });
    // 拆分的上限是堆叠数 − 1
    expect(clampQuantity('10', 10 - 1).value).toBe(9);
  });

  it('keeps ice and gas inventories separate and sends the hold selected for a transfer', async () => {
    const iceHold = { kind: 'iceHold', shipId: 7 } as const;
    const gasHold = { kind: 'gasHold', shipId: 7 } as const;
    const oreHold = { kind: 'oreHold', shipId: 7 } as const;
    expect(new Set([cargo, oreHold, iceHold, gasHold].map(locKey)).size).toBe(4);
    const ice = item(14, 'ice_blue', 5, iceHold);
    const gas = item(15, 'gas_amber_mist', 5, gasHold);
    const [a, b] = await Promise.all([
      loadContainer(iceHold, 1, async () => ({ ok: true, payload: { items: [ice] } })),
      loadContainer(gasHold, 1, async () => ({ ok: true, payload: { items: [gas] } })),
    ]);
    expect(a.view?.items).toEqual([ice]);
    expect(b.view?.items).toEqual([gas]);
    clearInventory();
    const send = vi.fn(async () => ({ ok: true }));
    const fromCargo = { ...gas, location: cargo };
    const moving = planDrop({ kind: 'items', items: [fromCargo], from: cargo, shift: false }, { kind: 'container', loc: gasHold });
    await runDrop(moving, send);
    expect(send).toHaveBeenCalledWith(MsgType.ItemMove, { itemId: gas.id, to: gasHold });
    expect(itemRepairTarget(iceHold, true, 9)).toMatchObject({ shipId: 7 });
    const pack = loadConfigPack();
    expect(itemInfoSections(ice.typeKey, pack).find(({ key }) => key === 'basic')?.rows).toContainEqual(['类别', '冰块']);
    expect(itemInfoSections(gas.typeKey, pack).find(({ key }) => key === 'basic')?.rows).toContainEqual(['类别', '气体']);
  });

  it('asset tree groups by region system station', () => {
    const map: MapLike = {
      regions: {
        10_000_001: { id: 10_000_001, name: '京畿疆', systemIds: [30_000_001, 30_000_002] },
        10_000_002: { id: 10_000_002, name: '万象星域', systemIds: [30_000_003] },
      } as unknown as MapLike['regions'],
      systems: {
        30_000_001: { id: 30_000_001, name: '砺锋', py: 'lf', regionId: 10_000_001 },
        30_000_002: { id: 30_000_002, name: '玄晶', py: 'xj', regionId: 10_000_001 },
        30_000_003: { id: 30_000_003, name: '万象港', py: 'wxg', regionId: 10_000_002 },
      } as unknown as MapLike['systems'],
      stations: {
        60_000_001: { id: 60_000_001, name: '砺锋A站', systemId: 30_000_001 },
        60_000_002: { id: 60_000_002, name: '砺锋B站', systemId: 30_000_001 },
        60_000_003: { id: 60_000_003, name: '玄晶空间站', systemId: 30_000_002 },
        60_000_004: { id: 60_000_004, name: '万象港空间站', systemId: 30_000_003 },
      } as unknown as MapLike['stations'],
    };
    const summary: AssetLocationSummary[] = [
      { regionId: 10_000_001, systemId: 30_000_001, stationId: 60_000_001, itemCount: 3, shipCount: 1 },
      { regionId: 10_000_001, systemId: 30_000_001, stationId: 60_000_002, itemCount: 2, shipCount: 0 },
      { regionId: 10_000_001, systemId: 30_000_002, stationId: 60_000_003, itemCount: 0, shipCount: 2 },
      // 汇总缺星系、星域编号时按星图补齐
      { regionId: null, systemId: null, stationId: 60_000_004, itemCount: 5, shipCount: 0 },
    ];
    const tree = buildAssetTree(summary, map, 60_000_004);
    // 当前所在站所在的星域置顶
    expect(tree.map((r) => r.name)).toEqual(['万象星域', '京畿疆']);
    expect(tree[0]).toMatchObject({ items: 5, ships: 0, current: true });
    expect(tree[0].systems[0].stations).toEqual([{ id: 60_000_004, name: '万象港空间站', items: 5, ships: 0, current: true }]);
    const jj = tree[1];
    expect(jj).toMatchObject({ items: 5, ships: 3, current: false });
    expect(jj.systems.map((s) => [s.name, s.items, s.ships])).toEqual([
      ['砺锋', 5, 1],
      ['玄晶', 0, 2],
    ]);
    expect(jj.systems[0].stations.map((s) => s.id)).toEqual([60_000_001, 60_000_002]);

    // 当前站在京畿疆时，京畿疆、砺锋、该站都排到最前
    const t2 = buildAssetTree(summary, map, 60_000_002);
    expect(t2[0].name).toBe('京畿疆');
    expect(t2[0].systems[0].name).toBe('砺锋');
    expect(t2[0].systems[0].stations[0]).toMatchObject({ id: 60_000_002, current: true });
  });

  it('常见不同职能装备模块具有互相区分的独立图标与色盘', () => {
    const samples = [
      { family: 'turret', damage: { kin: 20, therm: 0, exp: 0, cor: 0 } },
      { family: 'turret', damage: { kin: 0, therm: 20, exp: 0, cor: 0 } },
      { family: 'missile' },
      { family: 'miner', harvest: { kind: 'ore', m3: 10, range: 10000 } },
      { family: 'miner', harvest: { kind: 'ice', m3: 10, range: 10000 } },
      { family: 'afterburner' },
      { family: 'microwarpdrive' },
      { family: 'shieldExtender' },
      { family: 'shieldBooster' },
      { family: 'armorPlate' },
      { family: 'armorRepairer' },
      { family: 'damageControl' },
      { family: 'webifier' },
      { family: 'warpScrambler' },
      { family: 'capBooster' },
      { family: 'cloak' },
    ] as const;
    const ids = samples.map((m) => symbolFor(m as never).id);
    expect(new Set(ids).size).toBe(samples.length);
  });
});
