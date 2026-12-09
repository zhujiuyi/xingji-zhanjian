import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { npcPackPriceOf, recruitFeeOf, strengthOf } from '@xj/shared/formulas/military';
import type { TaskBoardEntryView } from '@xj/shared/war/types';
import { planetActions } from '../../map/SystemInfoPanel';
import { deliverEntries, procurementCapacity, procurementPay, recruitableShips, recruitEstimate, REPLICA_COST, replicableShips, replicaProgress } from './nationExtras';
import { persuadeText } from './WarTab';

const pack = loadConfigPack();

describe('势力窗口补充界面（船坞、科技、俘虏、采购与交付、星球操作）', () => {
  it('recruit list and estimate', () => {
    const ships = recruitableShips(pack);
    expect(ships.length).toBeGreaterThan(0);
    expect(ships.every((k) => !pack.ships[k].npcOnly && !['carrier', 'dreadnought', 'supercarrier', 'titan'].includes(pack.ships[k].class))).toBe(true);
    const k = ships[0];
    const s = pack.ships[k];
    const e = recruitEstimate(pack, k, 3)!;
    expect(e.fee).toBe(recruitFeeOf(s.basePrice, pack.nation.recruit.feeRate) * 3);
    expect(e.packCost).toBe(npcPackPriceOf(s.basePrice) * 3);
    expect(e.total).toBe(e.fee + e.packCost);
    expect(e.strength).toBe(strengthOf(s.class) * 3);
    expect(e.timeS).toBeGreaterThan(0);
  });

  it('replicable ships and progress', () => {
    const list = replicableShips(pack);
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((k) => !!pack.ships[k].faction && !!REPLICA_COST[pack.ships[k].class])).toBe(true);
    expect(replicaProgress({ data: { need: 500, have: 250 }, instruments: { need: 20, have: 20 } })).toBe(0.75);
  });

  it('procurement capacity and pay', () => {
    const c = { typeKeys: ['fuel_rod'], shareQty: 100, sharesLeft: 3, unitPrice: 12 };
    const f = pack.npcEconomy.items.fuel_rod.factor;
    const hangar = [
      { typeKey: 'fuel_rod', quantity: Math.ceil(250 / f), bound: false },
      { typeKey: 'fuel_rod', quantity: 1000, bound: true },
    ];
    expect(procurementCapacity(pack, c, hangar).shares).toBe(2);
    expect(procurementPay(c, 2)).toBe(2_400);
  });

  it('deliver entries from task board', () => {
    const base = { polity: 'pf:1', systemId: null, planetId: null, participants: 0, joined: false, reward: { contribution: 300, coins: 0 }, expiresAt: null } as const;
    const rows: TaskBoardEntryView[] = [
      { ...base, id: 1, kind: 'nationTask', title: '物资交付', progress: 0.25, params: { need: 'deliver', typeKey: 'fuel_rod', want: 140, goal: 100 } },
      { ...base, id: 2, kind: 'nationTask', title: '前线补给', progress: 0, params: { need: 'supply', fleetId: 3 } },
    ];
    expect(deliverEntries(rows)).toEqual([{ entry: rows[0], typeKey: 'fuel_rod', want: 140, left: 75 }]);
  });

  it('captive persuade text and planet actions', () => {
    expect(persuadeText({ persuadeAt: 0, persuadeChance: 0.35 }, 1_000)).toEqual({ ready: true, text: '成功率 35%' });
    expect(persuadeText({ persuadeAt: 1_000 + 3_600_000, persuadeChance: 0.35 }, 1_000).ready).toBe(false);
    const control = { level: 'planet' as const, targetId: 1, controller: 'pf:2' as const, since: 0, origin: null };
    const defense = { planetId: 1, level: 3, shield: { hp: 100, max: 200 }, generator: null, rebuildAt: null, turrets: [], lastDamagedAt: null };
    const ctx = { inSystemSpace: true, deviceItemId: 9 };
    expect(planetActions({ control, defense, capture: null }, 'pf:2', ctx)).toEqual({ shield: 'turnOff', deploy: null });
    expect(planetActions({ control, defense: { ...defense, shieldOff: true }, capture: null }, 'pf:2', ctx).shield).toBe('turnOn');
    expect(planetActions({ control, defense, capture: null }, 'xuanqiong', ctx)).toEqual({ shield: null, deploy: 9 });
    expect(planetActions({ control, defense, capture: null }, 'xuanqiong', { inSystemSpace: false, deviceItemId: 9 }).deploy).toBeNull();
  });
});
