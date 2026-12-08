import { describe, expect, it, vi } from 'vitest';
import type { AssetLocationSummary, ItemView, LocationRef } from '@xj/shared/asset/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { buildAssetTree, type MapLike } from './assetTree';
import { clampQuantity, planDrop, runDrop } from './dragDrop';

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
});
