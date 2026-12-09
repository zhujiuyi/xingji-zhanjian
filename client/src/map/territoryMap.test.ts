import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { LordRef, PlanetTerritoryInfo, TerritoryMapView } from '@xj/shared/territory/types';
import type { StarMap } from '@xj/shared/world/starMap';
import { OWNER_LABEL } from './mapLogic';
import {
  buildLookup,
  devLevelsText,
  HOLDER_COLORS,
  holderGroups,
  lordLine,
  lordName,
  lordTagText,
  planetCountsText,
  planetTag,
  systemLord,
  territoryColor,
  territoryRefreshOf,
} from './territoryMap';

const rankNames = loadConfigPack().faction.rankNames;

// 小星图：星域 1 封地区（星系 10、11、12），星域 2 核心区（星系 20），星域 3 无主区（星系 30）
const sysDef = (id: number, regionId: number, planetIds: number[], faction: 'xuanqiong' | null) => ({ id, regionId, planetIds, faction });
const map = {
  regions: {
    1: { id: 1, zone: 'fief', quadrant: 'xuanqiong', capitalSystemId: 10, systemIds: [10, 11, 12] },
    2: { id: 2, zone: 'core', quadrant: 'xuanqiong', capitalSystemId: 20, systemIds: [20] },
    3: { id: 3, zone: 'deepWild', quadrant: null, capitalSystemId: 30, systemIds: [30] },
  },
  systems: {
    10: sysDef(10, 1, [101, 102, 103], 'xuanqiong'),
    11: sysDef(11, 1, [111, 112], 'xuanqiong'),
    12: sysDef(12, 1, [121], 'xuanqiong'),
    20: sysDef(20, 2, [201], 'xuanqiong'),
    30: sysDef(30, 3, [301], null),
  },
} as unknown as StarMap;

const corp: LordRef = { type: 'corp', id: 5, name: '星火军团', ticker: 'XH', faction: 'xuanqiong', rank: 3 };
const noble: LordRef = { type: 'noble', id: 7, name: '欧阳承嗣', faction: 'xuanqiong', rank: 5 };

const view: TerritoryMapView = {
  regions: [{ regionId: 1, holder: null }],
  systems: [
    { systemId: 10, holder: corp },
    { systemId: 11, holder: null },
    { systemId: 12, holder: null },
  ],
  planets: [
    { planetId: 101, holder: corp, devTotal: 4 },
    { planetId: 102, holder: corp, devTotal: 0 },
    { planetId: 103, holder: corp, devTotal: 1 },
    { planetId: 111, holder: noble, devTotal: 6 },
    { planetId: 112, holder: null, devTotal: 2 },
    { planetId: 121, holder: null, devTotal: 0 },
  ],
};

describe('星图领土（M5 任务 18）', () => {
  it('colors and groups systems by fief holder', () => {
    const lookup = buildLookup(view);
    const lord = (id: number) => systemLord(lookup, map, map.systems[id]);
    expect(lord(10)).toMatchObject({ cat: 'corp', source: 'system', key: 'corp:5' });
    // 星系没封出、星域也没封出：看被封出的星球最多的持有方
    expect(lord(11)).toMatchObject({ cat: 'noble', source: 'planets', key: 'noble:7' });
    expect(lord(11).planets).toEqual({ corp: 0, noble: 1, faction: 1, none: 0 });
    expect(lord(12)).toMatchObject({ cat: 'faction', source: 'faction', key: 'faction:xuanqiong', holder: null });
    // 核心区不在 TerritoryMapQuery 里，按势力直辖；无主区无领主
    expect(lord(20)).toMatchObject({ cat: 'faction', source: 'faction' });
    expect(lord(30)).toMatchObject({ cat: 'none', source: 'none' });
    expect(territoryColor(lord(10))).toBe(HOLDER_COLORS.corp);
    expect(territoryColor(lord(11))).toBe(HOLDER_COLORS.noble);
    expect(territoryColor(lord(12))).toBe(HOLDER_COLORS.faction);
    expect(new Set(Object.values(HOLDER_COLORS)).size).toBe(4);

    // 星域封给贵族：没单独封出的星系归星域领主（拍板 2）
    const withRegion = buildLookup({ ...view, regions: [{ regionId: 1, holder: noble }] });
    expect(systemLord(withRegion, map, map.systems[12])).toMatchObject({ cat: 'noble', source: 'region' });
    expect(systemLord(withRegion, map, map.systems[10])).toMatchObject({ cat: 'corp', source: 'system' });

    // 分组：本军团在前，其余按星系数、星球数
    const groups = holderGroups(lookup, map, [10, 11, 12, 20, 30], rankNames, OWNER_LABEL, 5);
    expect(groups.map((g) => [g.key, g.systems, g.planets, g.mine])).toEqual([
      ['corp:5', 1, 3, true],
      ['faction:xuanqiong', 2, 3, false],
      ['noble:7', 1, 1, false],
      ['none', 1, 1, false],
    ]);
    expect(groups[0]).toMatchObject({ name: '[XH] 星火军团', color: HOLDER_COLORS.corp });
    expect(groups[1].name).toBe('玄穹帝国（直辖）');
  });

  it('lord labels use rank titles', () => {
    expect(lordName(noble, rankNames)).toBe('伯爵 欧阳承嗣');
    expect(lordName({ ...noble, faction: 'yaoguang' }, rankNames)).toBe('光卿 欧阳承嗣');
    expect(lordName(corp, rankNames)).toBe('[XH] 星火军团');
    const lookup = buildLookup(view);
    const l10 = systemLord(lookup, map, map.systems[10]);
    const l11 = systemLord(lookup, map, map.systems[11]);
    const l12 = systemLord(lookup, map, map.systems[12]);
    expect(lordTagText(l10, rankNames, 5)).toBe('[XH] · 本军团');
    expect(lordTagText(l10, rankNames, 9)).toBe('[XH]');
    expect(lordTagText(l11, rankNames)).toBe('伯爵 欧阳承嗣（部分）');
    expect(lordTagText(l12, rankNames)).toBeNull();
    expect(lordLine(l10, rankNames, OWNER_LABEL, 5)).toBe('星系领主：[XH] 星火军团（本军团）');
    expect(lordLine(l11, rankNames, OWNER_LABEL)).toBe('主要持有：伯爵 欧阳承嗣（NPC 贵族，部分星球）');
    expect(lordLine(l12, rankNames, OWNER_LABEL)).toBe('势力直辖：玄穹帝国');
    expect(lordLine(systemLord(lookup, map, map.systems[30]), rankNames, OWNER_LABEL)).toBe('领主：无');
    expect(planetCountsText(l11.planets)).toBe('封地星球：贵族 1 · 直辖 1');
    expect(planetCountsText(l12.planets)).toBeNull();
  });

  it('planet development text', () => {
    const levels = { pop: 2, ind: 1, res: 0, def: 3 };
    expect(devLevelsText(levels)).toBe('人2 产1 研0 防3');
    expect(devLevelsText(levels, { pop: 5, ind: 3, res: 2, def: 4 })).toBe('人2/5 产1/3 研0/2 防3/4');
    const info: PlanetTerritoryInfo = {
      planetId: 111,
      name: '某星 II',
      systemId: 11,
      regionId: 1,
      type: 'terran',
      zone: 'fief',
      faction: 'xuanqiong',
      holder: noble,
      fiefId: 3,
      lords: [],
      levels,
      caps: { pop: 5, ind: 3, res: 2, def: 4 },
      building: { direction: 'ind', targetLevel: 2, endsAt: 0 },
      auctionLotId: null,
    };
    const lookup = buildLookup(view);
    // 有 PlanetInfoQuery 结果：四方向等级 + 建设中
    expect(planetTag(info, lookup.planets.get(111), 'xuanqiong', rankNames, OWNER_LABEL)).toEqual({
      cat: 'noble',
      color: HOLDER_COLORS.noble,
      lord: '伯爵 欧阳承嗣',
      dev: '人2 产1 研0 防3',
      building: '建设中：产业 → 2',
    });
    // 只有星图数据：开发度之和；势力直辖写势力名
    expect(planetTag(null, lookup.planets.get(112), 'xuanqiong', rankNames, OWNER_LABEL)).toMatchObject({
      cat: 'faction',
      lord: '玄穹帝国直辖',
      dev: '开发度 2',
      building: null,
    });
    expect(planetTag(undefined, undefined, null, rankNames, OWNER_LABEL)).toMatchObject({ cat: 'none', lord: null, dev: null });
  });

  it('territory update decides what to refresh', () => {
    expect(territoryRefreshOf({ changed: ['auction'] })).toEqual({ map: false, planets: null });
    expect(territoryRefreshOf({ changed: ['fiefs'], planetIds: [101, 102] })).toEqual({ map: true, planets: [101, 102] });
    expect(territoryRefreshOf({ changed: ['planetDev'] })).toEqual({ map: true, planets: 'all' });
    expect(territoryRefreshOf(null)).toEqual({ map: false, planets: null });
  });
});
