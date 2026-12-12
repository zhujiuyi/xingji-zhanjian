import { describe, expect, it } from 'vitest';
import { loadConfigPack } from '@xj/shared/config/pack';
import { npcSupply, sourceHints, supplyRecipe } from './sources';
const pack = loadConfigPack();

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
});
