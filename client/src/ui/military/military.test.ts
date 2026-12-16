import { describe, expect, it } from 'vitest';
import type { FleetInfo, MilitaryOverview } from '@xj/shared/military/types';
import { DEFAULT_TACTICS } from '@xj/shared/military/types';
import { findNearestShipyard, hirePreview, ordersText, shipsOf, tacticSlots, whereText } from './militaryLogic';
import { squadRoleMeta } from '../../command/feedback';

const fleet = (o: Partial<FleetInfo> = {}): FleetInfo => ({
  id: 1,
  ownerId: 1,
  name: '先锋',
  systemId: 1,
  stationId: null,
  status: 'garrison',
  commanderId: null,
  squadrons: [
    { id: 1, typeKey: 'shuttle_spear', count: 5, crewGrade: 'regular', hp: 1 },
    { id: 2, typeKey: 'long_ji', count: 1, crewGrade: 'regular', hp: 0.5 },
  ],
  orders: [],
  tactics: DEFAULT_TACTICS,
  nextSystemId: null,
  nextArriveAt: null,
  supply: 1,
  morale: 'normal',
  autoReplenish: false,
  ownerOnly: false,
  dailyRent: 180_000,
  rentCurrency: 'coins',
  ...o,
});
const overview = (ships: number, strength: number): MilitaryOverview => ({
  fleets: [],
  commanders: [],
  templates: [],
  limits: { ships: 60, strength: 200 },
  used: { ships, strength },
  dailyCost: 0,
  dailyContribution: 0,
  canHireWithContribution: true,
  pool: [],
});

describe('NPC 军队窗口', () => {
  it('hire preview shows cost and blocks over the limits', () => {
    const offer = { typeKey: 'long_ji', dailyRent: 80_000, strength: 4 };
    expect(hirePreview(overview(10, 20), offer, 3)).toEqual({ cost: 240_000, ships: 13, strength: 32, blocked: null });
    expect(hirePreview(overview(58, 20), offer, 3).blocked).toContain('舰船数');
    expect(hirePreview(overview(10, 190), offer, 3).blocked).toContain('兵力点');
  });

  it('fleet summary texts', () => {
    const f = fleet();
    expect(shipsOf(f)).toBe(6);
    expect(ordersText(f)).toBe('无指令');
    expect(ordersText(fleet({ orders: [{ kind: 'retreat' }] }))).toBe('撤退');
    expect(whereText(fleet({ status: 'marching', systemId: 1, nextSystemId: 2 }))).toContain('→');
    expect([1, 4, 7, 10].map(tacticSlots)).toEqual([1, 2, 3, 4]);
  });

  it('finds nearest shipyard and classifies ship roles for RTS UI', () => {
    const yard = findNearestShipyard(1);
    expect(yard).not.toBeNull();
    expect(yard!.hops).toBeGreaterThanOrEqual(0);
    expect(squadRoleMeta('shuttle_spear').tier).toBe('light');
    expect(squadRoleMeta('long_ji').tier).toBe('medium');
  });
});
