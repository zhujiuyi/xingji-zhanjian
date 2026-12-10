import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fittingStats, slotsFromModules, validateFitting } from '@xj/shared/formulas/fitting';
import { standardFittingOf } from '@xj/shared/formulas/military';
import { buildConfigPack, readTargets } from './configBuilder';
import { MAX_PRICE_DEVIATION } from './recipes';

const configDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../config');
const assetDir = resolve(configDir, '../素材');
const pack = buildConfigPack(configDir, { assetDir });
const ships = Object.values(pack.ships);
/** 通用舰：没有势力、带四套势力外观（NPC 舰船没有外观） */
const generic = ships.filter((s) => !s.faction && Object.keys(s.skins ?? {}).length === 4);
const exclusive = ships.filter((s) => !!s.faction);
const RANK: Record<string, number> = { frigate: 1, destroyer: 1, cruiser: 3, battlecruiser: 4, battleship: 4, carrier: 6, dreadnought: 6, supercarrier: 7, titan: 7 };

describe('M4 任务 4 舰船与装备', () => {
  it('ship counts: 36 generic and 63 faction hulls including NPC-only hulls', () => {
    expect(generic).toHaveLength(36);
    for (const k of ['qicheng', 'escape_pod', 'shuttle_spear', 'gousuo', 'luopan', 'junu', 'dizhu', 'louchuan', 'pili', 'jukun', 'kaitian', 'mining_ant', 'kuangcheng', 'yuandu']) {
      expect(generic.map((s) => s.key)).toContain(k);
    }
    expect(exclusive).toHaveLength(63);
    const npcHulls = exclusive.filter((s) => s.npcOnly);
    expect(npcHulls.map((s) => s.key).sort()).toEqual(['na_u1', 'na_u2', 'swarm_spore_hull']);
    const variants = exclusive.filter((s) => s.grade === 'adv');
    expect(variants.map((s) => s.key).sort()).toEqual(['ciguang', 'guben', 'ns_07x', 'suoweina']);
    // 8 条路线各 7 艘（护卫到超级旗舰）
    const main = exclusive.filter((s) => !s.npcOnly && s.grade !== 'adv');
    expect(main).toHaveLength(56);
    const byRoute: Record<string, string[]> = {};
    for (const s of main) (byRoute[s.route!] ??= []).push(s.class);
    expect(Object.keys(byRoute).sort()).toEqual(['chongqun', 'huidun', 'huoti', 'qianwang', 'tiebi', 'xiangwei', 'yinglei', 'zhixie']);
    for (const classes of Object.values(byRoute)) {
      expect(classes).toHaveLength(7);
      expect(classes.filter((c) => ['frigate', 'destroyer', 'cruiser', 'battlecruiser', 'battleship'].includes(c)).sort()).toEqual(['battlecruiser', 'battleship', 'cruiser', 'destroyer', 'frigate']);
      expect(classes.filter((c) => c === 'carrier' || c === 'dreadnought')).toHaveLength(1);
      expect(classes.filter((c) => c === 'supercarrier' || c === 'titan')).toHaveLength(1);
    }
    // 每个势力两种旗舰都有（一条路线出无畏舰、一条出航母）
    for (const f of ['xuanqiong', 'yaoguang', 'nomos', 'oseria'] as const) {
      const caps = main.filter((s) => s.faction === f).map((s) => s.class);
      expect(caps).toContain('carrier');
      expect(caps).toContain('dreadnought');
    }
  });

  it('every ship has a valid standard fitting', () => {
    for (const s of [...generic, ...exclusive]) {
      const fitKey = standardFittingOf(pack, s.key);
      expect(fitKey, s.key).toBeTruthy();
      const fit = pack.fittings[fitKey!];
      const slots = slotsFromModules(s, fit.modules, pack);
      const placed = Object.values(slots).flat().filter(Boolean).length;
      expect(placed, s.key).toBe(fit.modules.length);
      const check = validateFitting(s, slots, pack);
      expect(check.errors, s.key).toEqual([]);
      expect(s.hardpoints, s.key).toEqual({ turret: expect.any(Number), missile: expect.any(Number) });
      // 属性面板（技能按 3 级）：大型、旗舰尺寸的武器加成不出 NaN
      const st = fittingStats(s, slots, pack, 3);
      expect(Number.isFinite(st.dps) && Number.isFinite(st.ehp) && Number.isFinite(st.attrs.maxSpeed), s.key).toBe(true);
      expect(fit.rigs?.length ?? 0).toBeLessThanOrEqual(s.slots.rig);
    }
    // 舱位：航母有舰载机，营垒有部署件，智械控制舰有无人舰
    expect(pack.fittings.fit_louchuan_std.bays?.fighter).toBeGreaterThan(0);
    expect(pack.fittings.fit_jintang_std.bays?.deploy_heavy_turret).toBeGreaterThan(0);
    expect(pack.fittings.fit_na_03_std.bays).toEqual({ na_u1: 1, na_u2: 1 });
  });

  it('recipes complete and within 5% of target', () => {
    const targets = readTargets(configDir);
    for (const s of [...generic, ...exclusive]) {
      if (s.bound) {
        expect(pack.recipes[s.key], s.key).toBeUndefined();
        continue;
      }
      expect(pack.recipes[s.key], s.key).toBeDefined();
      expect(pack.items[`${s.key}_bpo`], s.key).toBeDefined();
    }
    for (const m of Object.values(pack.modules)) {
      if (m.grade === 'faction') {
        expect(pack.recipes[m.key], m.key).toBeUndefined();
        continue;
      }
      expect(pack.recipes[m.key], m.key).toBeDefined();
    }
    for (const [k, t] of Object.entries(targets)) expect(Math.abs(pack.items[k].basePrice - t) / t, k).toBeLessThanOrEqual(MAX_PRICE_DEVIATION);
    // 改进型消耗标准型成品；专属舰配方含本势力特产和顺邻势力特产
    expect(pack.recipes.rapid_gun_s_imp.inputs.rapid_gun_s).toBe(1);
    expect(pack.recipes.rapid_gun_s_adv.inputs.rapid_gun_s_imp).toBe(1);
    expect(pack.recipes.gousuo.inputs.shuttle_spear).toBe(1);
    expect(Object.keys(pack.recipes.xuanjia.inputs)).toEqual(expect.arrayContaining(['xuantie_ingot', 'huineng_grain']));
    expect(Object.keys(pack.recipes.daiweina.inputs)).toEqual(expect.arrayContaining(['active_spore', 'xuantie_ingot']));
    // 时间：战列舰 20 小时、旗舰级 7 天、先进型 × 3
    expect(pack.recipes.dizhu.timeS).toBe(72_000);
    expect(pack.recipes.pili.timeS).toBe(604_800);
    expect(pack.recipes.gousuo.timeS).toBe(3_600 * 3);
  });

  it('exclusive ships and gear follow rank tiers and are bound', () => {
    for (const s of exclusive.filter((x) => !x.npcOnly && x.grade !== 'adv')) {
      expect(s.rankRequired, s.key).toBe(RANK[s.class]);
      expect(s.route).toBeTruthy();
      const routeSkill = s.requiredSkills!.find((r) => r.skill !== s.requiredSkills![0].skill)!;
      expect(routeSkill.level, s.key).toBe(s.rankRequired! >= 6 ? 5 : s.rankRequired! >= 3 ? 3 : 1);
      expect(pack.items[`${s.key}_bpo`]).toMatchObject({ tradable: false, faction: s.faction });
      expect(pack.items[s.key].faction).toBe(s.faction);
    }
    const gear = Object.values(pack.modules).filter((m) => m.route);
    expect(gear.length).toBeGreaterThan(30);
    for (const m of gear) {
      expect(m.rankRequired, m.key).toBeGreaterThanOrEqual(1);
      expect(pack.items[`${m.key}_bpo`].tradable).toBe(false);
    }
    // M4 的十二件势力商店变体与 M7 的派系商店奖励都标记原势力。
    const variants = Object.values(pack.modules).filter((m) => m.grade === 'faction');
    const politicalRewards = Object.entries(pack.strategyAi.governance.groups).flatMap(([faction, groups]) =>
      groups.map((group) => ({ key: `political_${group.key}`, faction, sect: group.name })),
    );
    expect(variants).toHaveLength(12 + politicalRewards.length);
    for (const v of variants) expect(pack.items[v.key].faction).toBe(v.faction);
    for (const { key, faction, sect } of politicalRewards) {
      const variant = pack.modules[key];
      expect(variant, key).toMatchObject({ grade: 'faction', faction, sect });
      expect(pack.modules[variant.upgradeOf!], key).toMatchObject({ grade: 'std', family: variant.family, size: variant.size });
      expect(pack.items[key], key).toMatchObject({ faction, tradable: true });
    }
  });

  it('skill requirements reference the skill table', () => {
    expect(Object.keys(pack.skills).length).toBeGreaterThan(0);
    for (const x of [...ships, ...Object.values(pack.modules)]) {
      for (const r of x.requiredSkills ?? []) expect(pack.skills[r.skill], `${x.key} → ${r.skill}`).toBeDefined();
    }
    // 启程标准装配的小型速射炮免技能（用户拍板）；其他舰体仍要小型武器操作 1
    expect(pack.modules.rapid_gun_s.skillFreeOn).toEqual(['qicheng']);
    expect(pack.modules.rapid_gun_s.requiredSkills).toEqual([{ skill: 'small_weapons', level: 1 }]);
    expect(pack.ships.gousuo.requiredSkills).toEqual([{ skill: 'frigate_piloting', level: 4 }, { skill: 'interdiction', level: 3 }]);
  });

  it('modules cover sizes and grades', () => {
    const mods = Object.values(pack.modules);
    for (const m of mods.filter((x) => x.grade === 'imp' || x.grade === 'adv')) {
      const base = pack.modules[m.upgradeOf!];
      expect(base, m.key).toBeDefined();
      expect(base.grade).toBe(m.grade === 'imp' ? 'std' : 'imp');
    }
    for (const fam of ['turret', 'shieldExtender', 'armorPlate', 'hullReinforcer', 'shieldBooster', 'armorRepairer', 'remoteArmor']) {
      expect(new Set(mods.filter((m) => m.family === fam && !m.route).map((m) => m.size)), fam).toEqual(new Set(fam === 'turret' ? ['S', 'M', 'L', 'XL'] : ['S', 'M', 'L', 'XL']));
    }
    expect(mods.filter((m) => m.family === 'rig')).toHaveLength(54);
    for (const k of ['probe_launcher', 'hacking_module', 'relic_analyzer', 'probe_launcher_imp', 'hacking_module_adv']) expect(pack.modules[k], k).toBeDefined();
    expect(pack.items.drone_light).toMatchObject({ category: 'module', volume: 5 });
    expect(pack.items.deploy_forward_dock.volume).toBe(20_000);
    expect(pack.items.rapid_gun_l.volume).toBe(25);
  });

  it('implants carry learning effect and death-loss fields', () => {
    const imps = Object.values(pack.items).filter((i) => i.category === 'implant');
    expect(imps.length).toBeGreaterThan(100);
    expect(pack.items.implant_mingshi_basic.implant).toMatchObject({ slot: 1, grade: 'basic', neuralLevel: 1, lostOnDeath: true, dropChance: 0.2, effects: [{ stat: 'training.speed', value: 3 }] });
    expect(pack.items.implant_mingshi_superior.implant?.effects[0].value).toBe(10);
    expect(pack.items.implant_mingshi_starter).toMatchObject({ tradable: false, implant: { lostOnDeath: false, dropChance: 0 } });
    expect(pack.items.implant_set_tiemu_core).toMatchObject({ faction: 'xuanqiong', implant: { slot: 6, setBonus: { pieces: 3 } } });
  });

  it('hireable list includes battlecruiser and battleship', () => {
    expect(pack.military.hireable).toEqual(expect.arrayContaining(['shuttle_spear', 'axe_halberd', 'long_ji', 'junu', 'dizhu']));
    expect(pack.ships.junu.class).toBe('battlecruiser');
    expect(pack.ships.dizhu.class).toBe('battleship');
  });
});
