import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SKILL_CATEGORIES } from '@xj/shared/skills/types';
import { buildConfigPack, ConfigError } from './configBuilder';
import {
  buildSkillConfig,
  checkSkillEffect,
  findPrerequisiteCycle,
  loadSkillConfigRaw,
  SKILL_EFFECT_KEYS,
  skillLevelPoints,
  skillTotalPoints,
  type SkillConfigRaw,
  type SkillRow,
} from './config/skills';

const configDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../config');
const assetDir = resolve(configDir, '../素材');
const pack = buildConfigPack(configDir, { assetDir });

/** 读一份原始配置的深拷贝，改完再校验（不复制目录） */
function rawCopy(): SkillConfigRaw {
  return structuredClone(loadSkillConfigRaw(configDir));
}
function rowOf(raw: SkillConfigRaw, key: string): SkillRow {
  for (const f of raw.skillFiles) {
    const r = f.rows.find((x) => x.key === key);
    if (r) return r;
  }
  throw new Error(`no skill ${key}`);
}
function build(raw: SkillConfigRaw): ReturnType<typeof buildSkillConfig> {
  return buildSkillConfig(raw, { ships: pack.ships, items: {}, names: {} });
}
function expectConfigError(raw: SkillConfigRaw, msg: RegExp): void {
  let err: unknown;
  try {
    build(raw);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ConfigError);
  expect((err as Error).message).toMatch(msg);
}

describe('M4 skills config', () => {
  it('full skill table loads (1.3 + 技能与配方全表第 1 章)', () => {
    const skills = Object.values(pack.skills);
    expect(skills).toHaveLength(106);
    for (const c of SKILL_CATEGORIES) expect(skills.some((s) => s.category === c)).toBe(true);
    for (const s of skills) {
      expect(Number.isInteger(s.difficulty) && s.difficulty >= 1 && s.difficulty <= 16).toBe(true);
      for (const p of s.prerequisites) expect(pack.skills[p.skill]).toBeDefined();
    }
    expect(findPrerequisiteCycle(pack.skills)).toBeNull();
    expect(pack.skills.small_weapons).toMatchObject({ name: '小型武器操作', category: 'combat', difficulty: 1, prerequisites: [] });
    expect(pack.skills.capital_piloting).toMatchObject({
      difficulty: 14,
      prerequisites: [
        { skill: 'battleship_piloting', level: 5 },
        { skill: 'jump_navigation', level: 4 },
      ],
    });
    expect(pack.skills.superweapon_operations.difficulty).toBe(16);
    expect(pack.skills.reverse_engineering.prerequisites).toEqual([
      { skill: 'archaeology', level: 3 },
      { skill: 'invention', level: 3 },
    ]);
    // 势力路线技能：每势力 2 个（D4、D5），要公民，前置驱逐舰驾驶 2
    const routes = skills.filter((s) => s.faction);
    expect(routes).toHaveLength(8);
    for (const f of ['xuanqiong', 'yaoguang', 'nomos', 'oseria']) {
      expect(routes.filter((s) => s.faction === f).map((s) => s.difficulty).sort()).toEqual([4, 5]);
    }
    for (const s of routes) {
      expect(s).toMatchObject({ category: 'neuro', minRank: 1, prerequisites: [{ skill: 'destroyer_piloting', level: 2 }] });
    }
  });

  it('every effect key is legal and the effect key list is all in use', () => {
    const used = new Set<string>();
    for (const s of Object.values(pack.skills)) {
      for (const e of s.effects) {
        expect(checkSkillEffect(e, pack.ships)).toBeNull();
        used.add(e.stat);
      }
    }
    for (const k of Object.keys(SKILL_EFFECT_KEYS)) expect(used.has(k), k).toBe(true);
  });

  it('skill numbers agree with economy constants', () => {
    const eff = (key: string, stat: string) => pack.skills[key].effects.find((e) => e.stat === stat)!.value;
    const m = pack.economy.market;
    expect(eff('trade', 'market.orderLimit')).toBe(m.orderLimitPerLevel.trade);
    expect(eff('wholesale', 'market.orderLimit')).toBe(m.orderLimitPerLevel.wholesale);
    expect(eff('tycoon', 'market.orderLimit')).toBe(m.orderLimitPerLevel.tycoon);
    expect(m.orderLimitBase + 5 * (4 + 8 + 16)).toBe(145);
    expect((m.brokerFeeBase * -eff('brokerage', 'market.brokerFee')) / 100).toBeCloseTo(m.brokerFeePerLevel, 10);
    expect((m.salesTaxBase * -eff('taxation', 'market.salesTax')) / 100).toBeCloseTo(m.salesTaxPerLevel, 10);
    expect(eff('refining', 'refine.yield') / 100).toBeCloseTo(pack.economy.refine.skillPerLevel, 10);
    expect(-eff('manufacturing', 'industry.time') / 100).toBeCloseTo(pack.economy.industry.timeSkillPerLevel, 10);
    expect(eff('contracting', 'contract.limit')).toBe(pack.economy.contract.limitPerLevel);
  });

  it('training points formula samples (1.2)', () => {
    const t = pack.training;
    // D = 1 各级：1,000 / 3,000 / 9,000 / 27,000 / 81,000，累计 121,000
    expect([1, 2, 3, 4, 5].map((l) => skillLevelPoints(t, 1, l))).toEqual([1000, 3000, 9000, 27000, 81000]);
    expect(skillTotalPoints(t, 1, 5)).toBe(121000);
    expect(skillTotalPoints(t, 1, 3)).toBe(13000);
    // D = 5 练到 5 级共 605,000 点，约 25 天
    expect(skillTotalPoints(t, 5, 5)).toBe(605000);
    expect(skillTotalPoints(t, 5, 5) / t.realtimePerHour / 24).toBeCloseTo(25.2, 1);
    // 旗舰驾驶（D = 14）练到 1 级要 14 小时
    expect(skillLevelPoints(t, pack.skills.capital_piloting.difficulty, 1) / t.realtimePerHour).toBe(14);
    // 每周现实时间训练量 168,000
    expect(t.realtimePerHour * 24 * 7).toBe(168000);
  });

  it('training constants match 1.6–1.10', () => {
    const t = pack.training;
    expect(t).toMatchObject({
      levelBase: 1000,
      levelMult: 3,
      newbieBoost: { days: 30, mult: 2, maxDifficulty: 5, maxLevel: 4 },
      idleCapHours: 24,
      queueMax: 50,
      reserveCap: 160000,
      weeklyEarnCap: 80000,
      starter: { perServerDay: 12000, cap: 1500000, maxDifficulty: 8, maxLevel: 4 },
      catchup: { medianRatio: 0.6, earnCapMult: 1.5, priceMult: 0.5 },
    });
    // 速训三档合计 275 万
    let cost = 0;
    let prev = 0;
    for (const tier of t.purchase.tiers) {
      cost += (tier.upTo - prev) * tier.price;
      prev = tier.upTo;
    }
    expect(prev).toBe(50000);
    expect(cost).toBe(2_750_000);
    expect(t.sources.mission.perTier).toEqual([600, 1200, 2500, 4000, 10000]);
    expect(t.sources.scan).toEqual({ amount: 100, dailyCap: 3000 });
    expect(t.sources.firstTemplate.amount).toBe(1000);
  });

  it('starter skills match 6.1', () => {
    const s = pack.training.starterSkills;
    expect(s.common).toEqual([
      { skill: 'basic_navigation', level: 2 },
      { skill: 'frigate_piloting', level: 1 },
      { skill: 'energy_management', level: 1 },
      { skill: 'cpu_optimization', level: 1 },
    ]);
    expect(s.byBackground).toEqual({
      military: [
        { skill: 'small_weapons', level: 2 },
        { skill: 'gunnery', level: 1 },
      ],
      artisan: [
        { skill: 'mining', level: 2 },
        { skill: 'manufacturing', level: 1 },
      ],
      wanderer: [
        { skill: 'astrometrics', level: 2 },
        { skill: 'trade', level: 1 },
      ],
    });
    expect(pack.training.starterQueue!.at(-2)).toEqual({ skill: 'small_weapons', level: 3 });
  });

  it('skill books are items with 1.5 prices', () => {
    const books = Object.values(pack.skillBooks);
    expect(books).toHaveLength(Object.keys(pack.skills).length);
    expect(pack.skillBooks.skillbook_small_weapons).toEqual({ key: 'skillbook_small_weapons', skill: 'small_weapons', currency: 'coins', price: 3000, sale: 'anyStation' });
    expect(pack.skillBooks.skillbook_signal_analysis).toMatchObject({ currency: 'coins', price: 12000, sale: 'anyStation' });
    expect(pack.skillBooks.skillbook_battlecruiser_piloting).toMatchObject({ currency: 'coins', price: 180000, sale: 'coreAndWanxiang' });
    expect(pack.skillBooks.skillbook_heavy_gun_hull).toMatchObject({ currency: 'contribution', price: 800, sale: 'factionShop', minRank: 1 });
    expect(pack.skillBooks.skillbook_archaeology).toMatchObject({ currency: 'coins', price: 700000, sale: 'factionShopOrWanxiang', minRank: 2 });
    for (const b of books) {
      const it = pack.items[b.key];
      expect(it).toMatchObject({ category: 'skillbook', stackable: true, tradable: true, npcTrade: 'none' });
      expect(it.basePrice).toBeGreaterThan(0);
      expect(pack.names[b.key]).toBe(`${pack.skills[b.skill].name}技能书`);
    }
    expect(pack.items.skillbook_mining.icon).toBe('技能书_工业');
    expect(pack.items.skillbook_heavy_gun_hull.icon).toBe('技能书_神经科学与势力路线');
  });

  it('build rejects a prerequisite cycle', () => {
    const raw = rawCopy();
    rowOf(raw, 'basic_navigation').prerequisites = [{ skill: 'cruiser_piloting', level: 1 }];
    expectConfigError(raw, /前置链有环.*basic_navigation/);
  });

  it('build rejects difficulty outside 1–16', () => {
    for (const d of [0, 17, 2.5]) {
      const raw = rawCopy();
      rowOf(raw, 'mining').difficulty = d;
      expectConfigError(raw, /难度系数 D/);
    }
  });

  it('build rejects illegal effect fields', () => {
    const cases: [SkillRow['effects'][number], RegExp][] = [
      [{ stat: 'market.unknown', op: 'add', value: 1 }, /不在技能效果键清单/],
      [{ stat: 'notAShipAttr', op: 'pct', value: 5 }, /不在技能效果键清单/],
      [{ stat: 'weaponDamage:Q', op: 'pct', value: 5 }, /不在技能效果键清单/],
      [{ stat: 'market.orderLimit', op: 'pct', value: 4 }, /op 必须是 add/],
      [{ stat: 'ship.pilot', op: 'add', value: 1 }, /必须写 when/],
      [{ stat: 'ship.pilot', op: 'add', value: 1, when: 'spaceship' }, /when “spaceship” 不合法/],
      [{ stat: 'maxSpeed', op: 'pct', value: 5, when: 'nowhere' }, /不是舰级/],
      [{ stat: 'industry.time', op: 'pct', value: 0 }, /非零数字/],
    ];
    for (const [effect, msg] of cases) {
      const raw = rawCopy();
      rowOf(raw, 'trade').effects = [effect];
      expectConfigError(raw, msg);
    }
    // 舰船属性、武器尺寸、舰级 when 都合法
    const raw = rawCopy();
    rowOf(raw, 'trade').effects = [
      { stat: 'shieldHp', op: 'pct', value: 5 },
      { stat: 'weaponTracking:L', op: 'pct', value: 2 },
      { stat: 'cargo', op: 'pct', value: 5, when: 'industrial' },
    ];
    expect(() => build(raw)).not.toThrow();
  });

  it('build rejects references to missing skills', () => {
    const raw = rawCopy();
    rowOf(raw, 'gunnery').prerequisites = [{ skill: 'no_such_skill', level: 1 }];
    expectConfigError(raw, /不存在的技能 “no_such_skill”/);

    const raw2 = rawCopy();
    raw2.starter.starterSkills.byBackground.military = [{ skill: 'laser_eyes', level: 1 }];
    expectConfigError(raw2, /不存在的技能 “laser_eyes”/);

    const raw3 = rawCopy();
    raw3.books.overrides = { ghost: { currency: 'coins', price: 1, sale: 'anyStation' } };
    expectConfigError(raw3, /overrides 引用了不存在的技能/);
  });

  it('build rejects a starter queue that breaks prerequisites', () => {
    const raw = rawCopy();
    raw.starter.starterQueue = [{ skill: 'cruiser_piloting', level: 1 }];
    expectConfigError(raw, /前置 destroyer_piloting 3/);
  });
});
