import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import { itemInfoSections } from '../inventory/itemInfo';
import { findNearestGatherSpots } from './gatherNav';
import { npcSupply, sourceHints, supplyRecipe } from './sources';
const pack = loadConfigPack();
const map = loadStarMap();

describe('物品获取途径', () => {
  it('小型护盾回充器可沿图纸和材料逐级追溯', () => {
    const recipe = supplyRecipe(pack, 'shield_booster_s')!;
    expect(recipe.tab).toBe('manufacture');
    expect(recipe.blueprint).toBe('shield_booster_s_bpo');
    expect(recipe.inputs.grey_iron).toBe(800);
    expect(npcSupply(pack, recipe.blueprint!)).toContain('首都星域');
    expect(sourceHints(pack, 'grey_iron').find((s) => s.page === 'refine')?.related).toContain('ore_greyrock');
    expect(sourceHints(pack, 'ore_greyrock').some((s) => s.detail.includes('高安'))).toBe(true);
  });
  it('显示教学奖励、发明来源和派系声望要求', () => {
    expect(sourceHints(pack, 'axe_halberd')).toContainEqual(expect.objectContaining({ page: 'tutorial' }));
    expect(sourceHints(pack, 'shield_booster_s_imp_bpo')).toContainEqual(
      expect.objectContaining({ page: 'invention', related: ['shield_booster_s_bpo'] }),
    );
    expect(sourceHints(pack, 'political_gonghe')).toContainEqual(
      expect.objectContaining({ page: 'politics', detail: expect.stringContaining('声望达到 6') }),
    );
  });
  it('所有物品的蓝图和材料链接都能指向有效物品', () => {
    for (const key of Object.keys(pack.items)) {
      const supply = supplyRecipe(pack, key);
      const related = sourceHints(pack, key).flatMap((h) => h.related ?? []);
      if (supply) related.push(...Object.keys(supply.inputs));
      if (supply?.blueprint) related.push(supply.blueprint);
      for (const input of related) expect(pack.items[input], key + ' → ' + input).toBeDefined();
    }
  });
  it('所有舰船、模块、材料与植入体都有中文介绍且具备获取来源', () => {
    for (const [key, it] of Object.entries(pack.items)) {
      if (it.tech && it.tech.quality > 0) continue;
      const sections = itemInfoSections(key, pack);
      const desc = sections.find((s) => s.key === 'description')?.rows[0]?.[1] ?? '';
      expect(desc.length, key + ' 缺少中文介绍').toBeGreaterThan(4);
      const hasSource = !!supplyRecipe(pack, key) || !!npcSupply(pack, key) || sourceHints(pack, key).length > 0;
      expect(hasSource, key + ' 缺少获取来源').toBe(true);
    }
  });
  it('可采集资源能定位最近的可采集星系供一键前往', () => {
    const startId = Number(Object.keys(map.systems)[0]);
    const oreSpots = findNearestGatherSpots(pack, map, startId, 'ore_greyrock', 3);
    expect(oreSpots.length).toBeGreaterThan(0);
    expect(oreSpots[0].kind).toBe('ore');
    expect(oreSpots[0].jumps).toBeGreaterThanOrEqual(0);

    const iceSpots = findNearestGatherSpots(pack, map, startId, 'ice_blue', 2);
    expect(iceSpots.length).toBeGreaterThan(0);
    expect(iceSpots[0].kind).toBe('ice');

    const gasSpots = findNearestGatherSpots(pack, map, startId, 'gas_amber_mist', 2);
    expect(gasSpots.length).toBeGreaterThan(0);
    expect(gasSpots[0].kind).toBe('gas');

    const sporeSpots = findNearestGatherSpots(pack, map, startId, 'spore', 2);
    expect(sporeSpots.length).toBeGreaterThan(0);
    expect(sporeSpots[0].kind).toBe('planet');
    expect(sporeSpots[0].planetId).toBeDefined();
  });
});
