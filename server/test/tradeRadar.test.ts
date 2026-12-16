import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import { scanTradeArbitrage } from '../src/market/tradeRadar';

const pack = loadConfigPack();
const map = loadStarMap();

describe('M9c-2 星际跑商套利雷达', () => {
  it('能扫描买卖价差并按货舱与安全范围正确过滤排序', () => {
    const highStations = Object.values(map.stations).filter((s) => map.systems[s.systemId]?.band === 'high');
    const stA = highStations[0];
    const stB = highStations[1];
    const regA = map.systems[stA.systemId].regionId;
    const regB = map.systems[stB.systemId].regionId;

    const routes = scanTradeArbitrage(
      pack,
      map,
      [
        { type_key: 'grey_iron', is_buy: false, station_id: stA.id, region_id: regA, price: 1000, qty_left: 500 },
        { type_key: 'grey_iron', is_buy: true, station_id: stB.id, region_id: regB, price: 1600, qty_left: 300 },
      ],
      { maxCargo: 5000, security: 'high' },
    );
    expect(routes).toHaveLength(1);
    expect(routes[0].typeKey).toBe('grey_iron');
    expect(routes[0].tradeQty).toBe(300);
    expect(routes[0].unitProfit).toBeGreaterThan(500);
    expect(routes[0].totalProfit).toBe(routes[0].unitProfit * 300);
    expect(routes[0].minBand).toBe('high');
  });
});
