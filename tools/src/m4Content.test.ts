import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FACTIONS } from '@xj/shared/config/types';
import { CORP_PERMISSIONS } from '@xj/shared/corp/types';
import { MISSION_TEMPLATES } from '@xj/shared/missions/types';
import { buildConfigAndMap, ConfigError } from './configBuilder';
import { buildM4Content, loadM4Raw, nameCapacity, SITE_BAND, type M4Context } from './config/content';

const configDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../config');
const { pack, starMap } = buildConfigAndMap(configDir);
const ctx: M4Context = { items: pack.items, ships: pack.ships, npcs: pack.npcs, skills: pack.skills, skillBooks: pack.skillBooks, starMap };
/** 每次拿一份新的原始配置（测试里改它不影响别的用例） */
const freshRaw = () => structuredClone(loadM4Raw(configDir));

describe('M4 content config', () => {
  it('has all 14 mission templates with first-time guides', () => {
    expect(Object.keys(pack.missionTemplates).sort()).toEqual([...MISSION_TEMPLATES].sort());
    for (const t of Object.values(pack.missionTemplates)) {
      if (t.key === 'story') expect(t.guide).toEqual([]);
      else expect(t.guide.length).toBeGreaterThanOrEqual(3);
      expect(t.guide.length).toBeLessThanOrEqual(5);
      expect(t.steps.length).toBeLessThanOrEqual(3);
    }
    // 侦测、取回、勘测依赖探索，M4a 标“后续版本”
    // M4b：探索开放后侦测、取回、勘测正式可做
    expect(['detect', 'retrieve', 'survey'].every((k) => !pack.missionTemplates[k].later)).toBe(true);
    expect(pack.missionTemplates.clear.waves).toEqual({ min: 2, max: 4 });
    expect(pack.missionTemplates.defend.waves).toEqual({ min: 3, max: 5 });
    expect(pack.missionTemplates.supply.deposit?.perTier).toHaveLength(5);
  });

  it('mission constants follow 5.1-5.4', () => {
    const m = pack.missionConstants;
    expect(m.timeLimitS).toEqual([1800, 2700, 3600, 5400, 7200]);
    expect(m.rewards.map((r) => r.coins)).toEqual([5000, 25000, 75000, 350000, 1000000]);
    expect(m.rewards.map((r) => r.contribution)).toEqual([40, 120, 320, 750, 2000]);
    expect(m.typeMult).toMatchObject({ combat: 1, explore: 1, build: 0.9, transport: 0.8, mining: 0.8 });
    expect(m.maxAgentMissions).toBe(5);
    expect(m.firstTime).toEqual({ trainingPoints: 1000, timeLimitMult: 2 });
    expect(m.weekly.contributionByRank).toEqual([0, 300, 600, 1200, 2000, 3000, 4000, 5000]);
  });

  it('storyline chapter 1 of all four factions chains from first to last task', () => {
    for (const f of FACTIONS) {
      const ch = pack.storylines[`${f}_1`];
      expect(ch.later).toBeFalsy();
      expect(ch.unlockRank).toBe(1);
      expect(ch.titleReward).toBeTruthy();
      expect(ch.tasks.map((t) => t.index)).toEqual(ch.tasks.map((_, i) => i + 1));
      for (const t of ch.tasks) {
        const tpl = pack.missionTemplates[t.template];
        // 探索类任务在 M4a 用“前往并停留”代替，文本带标注；其余模板正式做
        void tpl;
        expect(t.simplified).toBeFalsy();
      }
      // M7 已开放四势力后续章节。
      for (let n = 2; n <= 5; n++) {
        const laterChapter = pack.storylines[`${f}_${n}`];
        expect(laterChapter).toBeDefined();
        expect(laterChapter.later).toBeFalsy();
        expect(laterChapter.tasks.length).toBeGreaterThan(0);
      }
    }
    expect(pack.storylines.xuanqiong_1.tasks.map((t) => t.template)).toEqual(['clear', 'supply', 'escort', 'eliminate', 'defend']);
  });

  it('tutorial chain graduates to citizen and supplies the bound mining ship before the mining lesson', () => {
    const tut = pack.tutorial!;
    expect(tut).toHaveLength(22);
    expect(tut.reduce((s, x) => s + x.contribution, 0)).toBe(pack.faction.rankThresholds[1]);
    expect(tut.reduce((s, x) => s + x.trainingPoints, 0)).toBe(30000);
    expect(tut[11].key).toBe('mine');
    expect(tut[10].items).toEqual([
      { typeKey: 'mining_ant', quantity: 1, bound: true },
      { typeKey: 'miner_std', quantity: 2 },
    ]);
    expect(tut[21].rankUp).toBe(1);
  });

  it('faction constants and hire tiers follow 9.8', () => {
    const f = pack.faction;
    expect(f.rankThresholds).toEqual([0, 1000, 5000, 20000, 60000, 150000, 400000, 1000000]);
    expect(f.rankNames.yaoguang[7]).toBe('执政官');
    expect(f.donation).toEqual({ coinsPerPoint: 7000, weeklyCapPerRank: 500, weeklyCapMax: 4000 });
    expect(f.hireTiers.map((h) => [h.key, h.minRank, h.strengthCap])).toEqual([
      ['escort', 2, 6],
      ['squadron', 4, 40],
      ['fleet', 5, 200],
      ['grandFleet', 7, 600],
    ]);
  });

  it('faction shop entries reference existing items and derive skill books', () => {
    const entries = Object.values(pack.factionShop);
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(pack.items[e.typeKey]).toBeDefined();
      expect(e.contribution + e.coins).toBeGreaterThan(0);
    }
    const books = Object.values(pack.skillBooks).filter((b) => b.sale === 'factionShop' || b.sale === 'factionShopOrWanxiang');
    for (const b of books) expect(pack.factionShop[`book_${b.key}`]?.typeKey).toBe(b.key);
    for (const e of entries.filter((x) => x.key.startsWith('ship_'))) expect(pack.ships[e.typeKey]).toBeDefined();
  });

  it('exploration sites cover every kind and tier used by signal refresh', () => {
    const tiers = new Set(Object.values(pack.signals.perSystem).flatMap((z) => z.tiers));
    for (const kind of ['data', 'relic', 'resource', 'combat'] as const) {
      for (const t of tiers) expect(Object.values(pack.explorationSites).some((s) => s.kind === kind && s.tier === t)).toBe(true);
    }
    for (const s of Object.values(pack.explorationSites)) {
      expect(s.band).toBe(SITE_BAND[s.kind]);
      for (const l of [...(s.containers?.loot ?? []), ...(s.boss?.loot ?? [])]) expect(pack.items[l.typeKey]).toBeDefined();
    }
    expect(pack.signals.hiddennessByTier).toEqual([5, 10, 20, 40]);
    expect(pack.signals.minigames.spectrum.byTier[0]).toEqual({ length: 4, symbols: 6 });
  });

  it('corp presets and agent name pools are usable', () => {
    expect(pack.corp.roles.find((r) => r.key === 'deputy')?.permissions).toEqual(['*']);
    expect(pack.corp.roles.some((r) => r.key === 'recruit')).toBe(true);
    for (const r of pack.corp.roles) for (const p of r.permissions) expect(p === '*' || CORP_PERMISSIONS.includes(p)).toBe(true);
    for (const f of FACTIONS) {
      const stations = Object.values(starMap.stations).filter((s) => s.ownerFaction === f).length;
      expect(nameCapacity(pack.agentRules.names[f])).toBeGreaterThanOrEqual(stations * pack.agentRules.perStation.max);
    }
  });

  it('build check rejects a broken storyline chain, a simplified goal on an open template and a missing item', () => {
    const gap = freshRaw();
    gap.storylines.find((r) => r.row.key === 'xuanqiong_1')!.row.tasks.splice(1, 1);
    expect(() => buildM4Content(gap, ctx)).toThrow(ConfigError);

    // 模板已正式开放时不能再写简化目标
    const simplified = freshRaw();
    const task = simplified.storylines.find((r) => r.row.key === 'nomos_1')!.row.tasks[0];
    task.simplified = true;
    expect(() => buildM4Content(simplified, ctx)).toThrow(/简化目标/);

    const missing = freshRaw();
    missing.shop[0].row.typeKey = 'no_such_item';
    expect(() => buildM4Content(missing, ctx)).toThrow(/不存在的物品/);
  });
});
