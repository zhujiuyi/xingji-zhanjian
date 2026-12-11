/**
 * M4 任务 3：任务、代理人、势力常数、势力商店、故事线、教程链、探索站点、信号、军团配置的读取与校验。
 *
 * 目录：`config/mission/`（constants、templates、tutorial）、`config/agent/`（rules、messages）、`config/faction/constants.yaml`、
 * `config/factionShop/`（shop、rules）、`config/storyline/`（每个势力一个文件）、`config/site/exploration.yaml`、
 * `config/signal/constants.yaml`、`config/corp/constants.yaml`。
 *
 * 规格：《NPC 与任务清单》第 3～5 章；《故事线任务脚本》；《成长、探索与 PvE 设计》第 3 章、第 5 章、6.2；
 * 《经济与产业设计》9.3、9.8；《势力爵位与领地系统》第 3、5 章；《宇宙结构与社交设计》第 7、8 章。
 *
 * 构建校验：引用的物品、舰船、NPC、技能书、模板存在；数值区间；故事线每章从第 1 个任务串到最后一个；
 * M4a 不能正式做的探索模板（later）在开放的章节里必须写简化目标。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  ENEMY_GROUPS,
  FAIL_RULES,
  MESSAGE_CHANNELS,
  MESSAGE_PLACEHOLDERS,
  MISSION_PLACEHOLDERS,
  STORY_CHAPTER_RANK,
  STORY_LOCATIONS,
} from '@xj/shared/missions/types';
import { SITE_BAND } from '@xj/shared/exploration/types';
import type {
  AgentRules,
  ConfigPack,
  CorpConfig,
  ExplorationSiteTemplate,
  FactionConstants,
  FactionKey,
  FactionShopEntry,
  GuideStepDef,
  ItemType,
  LootEntry,
  MissionConstants,
  MissionTemplateDef,
  NameRule,
  NpcMessageDef,
  NpcType,
  ShipType,
  SignalConstants,
  SiteWaveEntry,
  SkillBookDef,
  SkillDef,
  StoryChapterDef,
  StoryTaskDef,
  TutorialStepDef,
} from '@xj/shared/config/types';
import { FACTIONS } from '@xj/shared/config/types';
import { CORP_PERMISSIONS } from '@xj/shared/corp/types';
import { SIGNAL_BANDS } from '@xj/shared/exploration/types';
import type { SignalBand, SiteKind } from '@xj/shared/exploration/types';
import { AGENT_DEPTS, RANK_COUNT } from '@xj/shared/faction/types';
import { MISSION_CATEGORY_OF, MISSION_TEMPLATES } from '@xj/shared/missions/types';
import type { MissionCategory, MissionTemplateKey } from '@xj/shared/missions/types';
import type { StarMap } from '@xj/shared/world/starMap';
import { ConfigError } from '../configBuilder';

// ———————————————— 约定（给任务 9、10、12、14、16 用）————————————————

/** 站点类型 → 小游戏（3.3） */
const SITE_MINIGAME = { data: 'spectrum', relic: 'circuit' } as const;

// 共用常量已挪到 shared/src/missions/types.ts、shared/src/exploration/types.ts（服务器也要用）；这里转出，保持原导出名
export { ENEMY_GROUPS, FAIL_RULES, MESSAGE_CHANNELS, MESSAGE_PLACEHOLDERS, MISSION_PLACEHOLDERS, SITE_BAND, STORY_CHAPTER_RANK, STORY_LOCATIONS };

// ———————————————— 读取 ————————————————

interface Row<T> {
  file: string;
  row: T;
}

/** 势力商店的定价规则（`config/factionShop/rules.yaml`，只给构建用） */
export interface ShopRules {
  coinsMult: number;
  shipByClass: Record<string, { minRank: number; contribution: number }>;
  unsellableClasses: string[];
  implantContribution: { min: number; max: number };
}

/** YAML 里的商店行：舰船可以不写 coins（按基准价 × coinsMult 自动算） */
type ShopRow = Omit<FactionShopEntry, 'coins'> & { coins?: number };

/** 从 config/ 读出的原始数据（未校验） */
export interface M4Raw {
  missionConstants: MissionConstants;
  templates: Row<MissionTemplateDef>[];
  tutorial: Row<TutorialStepDef>[];
  agentRules: AgentRules;
  npcMessages: Row<NpcMessageDef>[];
  faction: FactionConstants;
  shop: Row<ShopRow>[];
  shopRules: ShopRules;
  storylines: Row<StoryChapterDef>[];
  sites: Row<ExplorationSiteTemplate>[];
  signals: SignalConstants;
  corp: CorpConfig;
}

/** 校验需要的上下文（其他配置表） */
export interface M4Context {
  items: Record<string, ItemType>;
  ships: Record<string, ShipType>;
  npcs: Record<string, NpcType>;
  skills: Record<string, SkillDef>;
  skillBooks: Record<string, SkillBookDef>;
  /** 给出时校验代理人取名池够用（按各势力空间站数） */
  starMap?: StarMap;
}

export type M4Content = Pick<
  ConfigPack,
  'missionTemplates' | 'missionConstants' | 'agentRules' | 'factionShop' | 'faction' | 'storylines' | 'explorationSites' | 'signals' | 'corp'
> & { tutorial: TutorialStepDef[]; npcMessages: NpcMessageDef[] };

function readObject<T>(configDir: string, file: string): T {
  const path = join(configDir, file);
  if (!existsSync(path)) throw new ConfigError(file, '-', '找不到配置文件');
  const data = parse(readFileSync(path, 'utf8')) as unknown;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ConfigError(file, '-', '文件内容必须是对象');
  return data as T;
}

function readArray<T>(configDir: string, file: string): Row<T>[] {
  const path = join(configDir, file);
  if (!existsSync(path)) throw new ConfigError(file, '-', '找不到配置文件');
  const data = parse(readFileSync(path, 'utf8')) as unknown;
  if (!Array.isArray(data)) throw new ConfigError(file, '-', '文件内容必须是数组');
  return data.map((row) => ({ file, row: row as T }));
}

function readDirArrays<T>(configDir: string, dir: string): Row<T>[] {
  const path = join(configDir, dir);
  if (!existsSync(path)) throw new ConfigError(dir, '-', '找不到配置目录');
  return readdirSync(path)
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .flatMap((f) => readArray<T>(configDir, `${dir}/${f}`));
}

/** 读取任务 3 的全部配置文件（不校验） */
export function loadM4Raw(configDir: string): M4Raw {
  return {
    missionConstants: readObject(configDir, 'mission/constants.yaml'),
    templates: readArray(configDir, 'mission/templates.yaml'),
    tutorial: readArray(configDir, 'mission/tutorial.yaml'),
    agentRules: readObject(configDir, 'agent/rules.yaml'),
    npcMessages: readArray(configDir, 'agent/messages.yaml'),
    faction: readObject(configDir, 'faction/constants.yaml'),
    shop: readArray(configDir, 'factionShop/shop.yaml'),
    shopRules: readObject(configDir, 'factionShop/rules.yaml'),
    storylines: readDirArrays(configDir, 'storyline'),
    sites: readDirArrays(configDir, 'site'),
    signals: readObject(configDir, 'signal/constants.yaml'),
    corp: readObject(configDir, 'corp/constants.yaml'),
  };
}

/** 读取并校验任务 3 的配置（configBuilder 调用） */
export function readM4Content(configDir: string, ctx: M4Context): M4Content {
  return buildM4Content(loadM4Raw(configDir), ctx);
}

// ———————————————— 校验小工具 ————————————————

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/** 一个文件内的校验器：出错时带文件名和字段路径 */
export class Checker {
  constructor(readonly file: string) {}

  fail(key: string, msg: string): never {
    throw new ConfigError(this.file, key, msg);
  }

  /** 只允许这些字段，必需字段要在 */
  keys(key: string, v: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
    if (!isObj(v)) this.fail(key, '必须是对象');
    for (const k of Object.keys(v)) if (!required.includes(k) && !optional.includes(k)) this.fail(`${key}.${k}`, '未知的字段');
    for (const k of required) if (v[k] === undefined) this.fail(`${key}.${k}`, '缺少字段');
    return v;
  }

  num(key: string, v: unknown, min: number, max: number, opts: { int?: boolean } = {}): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) this.fail(key, '必须是数字');
    if (opts.int && !Number.isInteger(v)) this.fail(key, '必须是整数');
    if (v < min || v > max) this.fail(key, `必须在 ${min}～${max} 之间（现为 ${v}）`);
    return v;
  }

  int(key: string, v: unknown, min: number, max: number): number {
    return this.num(key, v, min, max, { int: true });
  }

  str(key: string, v: unknown): string {
    if (!isStr(v)) this.fail(key, '必须是非空文本');
    return v;
  }

  strs(key: string, v: unknown, minLen = 1): string[] {
    if (!Array.isArray(v) || v.length < minLen) this.fail(key, `至少要有 ${minLen} 条文本`);
    v.forEach((s, i) => this.str(`${key}[${i}]`, s));
    return v as string[];
  }

  oneOf<T extends string>(key: string, v: unknown, allowed: readonly T[]): T {
    if (typeof v !== 'string' || !allowed.includes(v as T)) this.fail(key, `必须是 ${allowed.join(' / ')} 之一（现为 ${String(v)}）`);
    return v as T;
  }

  bool(key: string, v: unknown): boolean {
    if (typeof v !== 'boolean') this.fail(key, '必须是 true / false');
    return v;
  }

  range(key: string, v: unknown, min: number, max: number, opts: { int?: boolean } = {}): { min: number; max: number } {
    const r = this.keys(key, v, ['min', 'max']);
    const a = this.num(`${key}.min`, r.min, min, max, opts);
    const b = this.num(`${key}.max`, r.max, min, max, opts);
    if (a > b) this.fail(key, 'min 不能大于 max');
    return { min: a, max: b };
  }

  /** 长度固定的数字数组；increasing = 严格递增，nonDecreasing = 不减 */
  nums(key: string, v: unknown, len: number | null, min: number, max: number, opts: { int?: boolean; increasing?: boolean; nonDecreasing?: boolean } = {}): number[] {
    if (!Array.isArray(v) || v.length === 0) this.fail(key, '必须是非空数字数组');
    if (len !== null && v.length !== len) this.fail(key, `必须有 ${len} 个数（现为 ${v.length}）`);
    v.forEach((x, i) => this.num(`${key}[${i}]`, x, min, max, opts));
    for (let i = 1; i < v.length; i++) {
      if (opts.increasing && !(v[i] > v[i - 1])) this.fail(key, '必须严格递增');
      if (opts.nonDecreasing && v[i] < v[i - 1]) this.fail(key, '不能递减');
    }
    return v as number[];
  }

  /** 文本里的 {占位} 必须在允许清单里 */
  placeholders(key: string, text: string, allowed: readonly string[]): void {
    for (const m of text.matchAll(/\{([^}]*)\}/g)) {
      if (!allowed.includes(m[1])) this.fail(key, `未知的占位 {${m[1]}}（允许：${allowed.join('、')}）`);
    }
  }

  item(key: string, v: unknown, items: Record<string, ItemType>): ItemType {
    const k = this.str(key, v);
    if (!items[k]) this.fail(key, `引用了不存在的物品 “${k}”`);
    return items[k];
  }

  npc(key: string, v: unknown, npcs: Record<string, NpcType>): string {
    const k = this.str(key, v);
    if (!npcs[k]) this.fail(key, `引用了不存在的 npcType “${k}”`);
    return k;
  }

  waves(key: string, v: unknown, npcs: Record<string, NpcType>): SiteWaveEntry[][] {
    if (!Array.isArray(v) || v.length === 0) this.fail(key, '至少要有 1 波');
    v.forEach((wave, i) => this.waveEntries(`${key}[${i}]`, wave, npcs));
    return v as SiteWaveEntry[][];
  }

  waveEntries(key: string, v: unknown, npcs: Record<string, NpcType>): SiteWaveEntry[] {
    if (!Array.isArray(v) || v.length === 0) this.fail(key, '这一波不能为空');
    v.forEach((e, j) => {
      const r = this.keys(`${key}[${j}]`, e, ['npc', 'count'], ['elite']);
      this.npc(`${key}[${j}].npc`, r.npc, npcs);
      this.int(`${key}[${j}].count`, r.count, 1, 50);
      if (r.elite !== undefined) this.bool(`${key}[${j}].elite`, r.elite);
    });
    return v as SiteWaveEntry[];
  }

  loot(key: string, v: unknown, items: Record<string, ItemType>): LootEntry[] {
    if (!Array.isArray(v) || v.length === 0) this.fail(key, '掉落表不能为空');
    v.forEach((e, i) => {
      const r = this.keys(`${key}[${i}]`, e, ['typeKey', 'weight', 'quantity'], ['runs']);
      const item = this.item(`${key}[${i}].typeKey`, r.typeKey, items);
      if (r.runs !== undefined) {
        this.int(`${key}[${i}].runs`, r.runs, 1, 100);
        if (item.category !== 'blueprint') this.fail(`${key}[${i}].runs`, '只有蓝图能写拷贝次数');
      }
      this.num(`${key}[${i}].weight`, r.weight, 0.0001, 1e6);
      this.range(`${key}[${i}].quantity`, r.quantity, 1, 1e6, { int: true });
    });
    return v as LootEntry[];
  }

  /** 对象的 key 必须正好是这一组 */
  exactKeys(key: string, v: unknown, expected: readonly string[]): Record<string, unknown> {
    if (!isObj(v)) this.fail(key, '必须是对象');
    for (const k of Object.keys(v)) if (!expected.includes(k)) this.fail(`${key}.${k}`, '未知的键');
    for (const k of expected) if (v[k] === undefined) this.fail(`${key}.${k}`, '缺少');
    return v;
  }
}

const TIERS = [1, 2, 3, 4, 5] as const;
const tierList = (c: Checker, key: string, v: unknown): number[] => {
  if (!Array.isArray(v) || v.length === 0) c.fail(key, '至少要有一个阶');
  v.forEach((t, i) => c.int(`${key}[${i}]`, t, 1, 5));
  if (new Set(v).size !== v.length) c.fail(key, '阶重复');
  return v as number[];
};

// ———————————————— 各表校验 ————————————————

const CATEGORIES: readonly MissionCategory[] = ['combat', 'transport', 'mining', 'build', 'explore', 'story'];

function checkMissionConstants(m: MissionConstants): MissionConstants {
  const c: Checker = new Checker('mission/constants.yaml');
  c.keys('-', m, [
    'timeLimitS',
    'rewards',
    'typeMult',
    'onTimeBonus',
    'nullsecCoinBonus',
    'nullsecContributionBonus',
    'maxAgentMissions',
    'declineCooldownS',
    'freeDeclineWindowS',
    'firstTime',
    'daily',
    'weekly',
    'lowTierJumps',
    'highTierJumps',
    'tiersByRank',
  ]);
  c.nums('timeLimitS', m.timeLimitS, 5, 60, 86400, { int: true, increasing: true });
  if (!Array.isArray(m.rewards) || m.rewards.length !== 5) c.fail('rewards', '必须有 5 阶');
  m.rewards.forEach((r, i) => {
    c.keys(`rewards[${i}]`, r, ['coins', 'contribution', 'trainingPoints']);
    c.int(`rewards[${i}].coins`, r.coins, 1, 1e8);
    c.int(`rewards[${i}].contribution`, r.contribution, 1, 1e6);
    c.int(`rewards[${i}].trainingPoints`, r.trainingPoints, 1, 1e6);
    if (i > 0) {
      const p = m.rewards[i - 1];
      if (r.coins < p.coins || r.contribution < p.contribution || r.trainingPoints < p.trainingPoints) c.fail(`rewards[${i}]`, '高阶奖励不能低于低阶');
    }
  });
  c.exactKeys('typeMult', m.typeMult, CATEGORIES);
  for (const k of CATEGORIES) c.num(`typeMult.${k}`, m.typeMult[k], 0.1, 3);
  c.num('onTimeBonus', m.onTimeBonus, 0, 1);
  c.num('nullsecCoinBonus', m.nullsecCoinBonus, 0, 2);
  c.num('nullsecContributionBonus', m.nullsecContributionBonus, 0, 2);
  c.int('maxAgentMissions', m.maxAgentMissions, 1, 20);
  c.int('declineCooldownS', m.declineCooldownS, 0, 7 * 86400);
  c.int('freeDeclineWindowS', m.freeDeclineWindowS, 0, 7 * 86400);
  c.keys('firstTime', m.firstTime, ['trainingPoints', 'timeLimitMult']);
  c.int('firstTime.trainingPoints', m.firstTime.trainingPoints, 0, 1e5);
  c.num('firstTime.timeLimitMult', m.firstTime.timeLimitMult, 1, 5);
  c.keys('daily', m.daily, ['count', 'trainingPoints', 'contributionPerRank']);
  c.int('daily.count', m.daily.count, 1, 10);
  c.int('daily.trainingPoints', m.daily.trainingPoints, 0, 1e5);
  c.int('daily.contributionPerRank', m.daily.contributionPerRank, 0, 1e4);
  c.keys('weekly', m.weekly, ['count', 'trainingPoints', 'contributionByRank']);
  c.int('weekly.count', m.weekly.count, 1, 100);
  c.int('weekly.trainingPoints', m.weekly.trainingPoints, 0, 1e5);
  c.nums('weekly.contributionByRank', m.weekly.contributionByRank, RANK_COUNT, 0, 1e5, { int: true, nonDecreasing: true });
  c.int('lowTierJumps', m.lowTierJumps, 0, 10);
  c.int('highTierJumps', m.highTierJumps, m.lowTierJumps, 20);
  if (!Array.isArray(m.tiersByRank) || m.tiersByRank.length !== RANK_COUNT) c.fail('tiersByRank', `必须有 ${RANK_COUNT} 个爵位级`);
  m.tiersByRank.forEach((t, i) => tierList(c, `tiersByRank[${i}]`, t));
  for (const t of TIERS) if (!m.tiersByRank.some((x) => x.includes(t))) c.fail('tiersByRank', `没有爵位能接 ${t} 阶任务`);
  return m;
}

/** 模板专用参数的校验（任务 9、12 按这些字段读） */
function checkTemplateParams(c: Checker, t: MissionTemplateDef, ctx: M4Context, tierCount: number): void {
  const p = (t.params ?? {}) as Record<string, unknown>;
  const k = (f: string): string => `${t.key}.params.${f}`;
  const goods5 = (f: string): void => {
    if (!Array.isArray(p[f]) || (p[f] as unknown[]).length !== 5) c.fail(k(f), '必须按 5 阶给出');
  };
  switch (t.key) {
    case 'eliminate':
      c.num(k('escapeHpRatio'), p.escapeHpRatio, 0, 1);
      break;
    case 'escort':
      c.range(k('convoy'), p.convoy, 1, 10, { int: true });
      c.range(k('jumps'), p.jumps, 1, 10, { int: true });
      c.range(k('ambushes'), p.ambushes, 0, 5, { int: true });
      if (!ctx.ships[c.str(k('convoyShip'), p.convoyShip)]) c.fail(k('convoyShip'), `引用了不存在的舰船 “${String(p.convoyShip)}”`);
      break;
    case 'defend':
      c.num(k('radiusM'), p.radiusM, 1000, 200000);
      c.int(k('leaveGraceS'), p.leaveGraceS, 1, 600);
      break;
    case 'pursue':
      c.int(k('relocations'), p.relocations, 0, 5);
      c.int(k('clueJumps'), p.clueJumps, 0, 5);
      break;
    case 'supply':
    case 'express':
      c.item(k('crateKey'), p.crateKey, ctx.items);
      c.range(k('jumps'), p.jumps, 1, 10, { int: true });
      c.nums(k('cargoM3ByTier'), p.cargoM3ByTier, 5, 0.01, 1e6, { nonDecreasing: true });
      if (!t.deposit?.perTier && t.deposit?.cargoValueRate === undefined) c.fail(`${t.key}.deposit`, '运输类必须有押金');
      if (t.key === 'express') {
        c.num(k('routeTimeMult'), p.routeTimeMult, 1, 5);
        c.bool(k('lowsecAllowed'), p.lowsecAllowed);
      }
      break;
    case 'harvest':
      c.nums(k('quantityM3ByTier'), p.quantityM3ByTier, 5, 1, 1e7, { nonDecreasing: true });
      goods5('goodsByTier');
      (p.goodsByTier as unknown[]).forEach((list, i) => {
        if (!Array.isArray(list) || list.length === 0) c.fail(k(`goodsByTier[${i}]`), '不能为空');
        list.forEach((g, j) => {
          const it = c.item(k(`goodsByTier[${i}][${j}]`), g, ctx.items);
          if (!['ore', 'mineral', 'material'].includes(it.category)) c.fail(k(`goodsByTier[${i}][${j}]`), '采集交付只能是矿石、冰、气体等原料');
        });
      });
      break;
    case 'deliverGoods':
      c.bool(k('tier1BlueprintCopy'), p.tier1BlueprintCopy);
      goods5('goodsByTier');
      (p.goodsByTier as unknown[]).forEach((list, i) => {
        if (!Array.isArray(list) || list.length === 0) c.fail(k(`goodsByTier[${i}]`), '不能为空');
        list.forEach((g, j) => {
          const r = c.keys(k(`goodsByTier[${i}][${j}]`), g, ['typeKey', 'quantity']);
          const it = c.item(k(`goodsByTier[${i}][${j}].typeKey`), r.typeKey, ctx.items);
          if (it.category !== 'ship' && it.category !== 'module') c.fail(k(`goodsByTier[${i}][${j}]`), '交付制造品只能是舰船或模块（弹药、燃料棒待补）');
          c.int(k(`goodsByTier[${i}][${j}].quantity`), r.quantity, 1, 1000);
        });
      });
      break;
    case 'deploy':
      c.nums(k('kitM3ByTier'), p.kitM3ByTier, 5, 1, 1e5, { nonDecreasing: true });
      c.nums(k('deployTimeS'), p.deployTimeS, 5, 10, 3600, { int: true, nonDecreasing: true });
      c.num(k('attackChance'), p.attackChance, 0, 1);
      break;
    case 'detect':
      c.nums(k('signalTierByMissionTier'), p.signalTierByMissionTier, 5, 1, tierCount, { int: true, nonDecreasing: true });
      break;
    case 'retrieve':
      if (!Array.isArray(p.siteKinds) || p.siteKinds.length === 0) c.fail(k('siteKinds'), '至少一种站点');
      (p.siteKinds as unknown[]).forEach((s, i) => c.oneOf(k(`siteKinds[${i}]`), s, ['data', 'relic'] as const));
      c.bool(k('firstFailNoLock'), p.firstFailNoLock);
      break;
    case 'survey':
      c.range(k('systems'), p.systems, 1, 10, { int: true });
      c.str(k('area'), p.area);
      break;
    default:
      break;
  }
}

function checkTemplates(rows: Row<MissionTemplateDef>[], ctx: M4Context, tutorialLen: number, tierCount: number): Record<string, MissionTemplateDef> {
  const out: Record<string, MissionTemplateDef> = {};
  for (const { file, row: t } of rows) {
    const c: Checker = new Checker(file);
    const key = c.oneOf('-', t?.key, MISSION_TEMPLATES);
    if (out[key]) c.fail(key, 'key 重复');
    c.keys(key, t, ['key', 'category', 'tiers', 'steps', 'failRules', 'titles', 'guide'], ['waves', 'timeLimitMult', 'deposit', 'params', 'later', 'targets', 'briefing']);
    if (t.category !== MISSION_CATEGORY_OF[key]) c.fail(`${key}.category`, `必须是 ${MISSION_CATEGORY_OF[key]}`);
    tierList(c, `${key}.tiers`, t.tiers);
    c.strs(`${key}.steps`, t.steps);
    if (t.steps.length > 3) c.fail(`${key}.steps`, '最多三步（4.1）');
    if (!Array.isArray(t.failRules) || t.failRules.length === 0) c.fail(`${key}.failRules`, '至少一个失败条件');
    t.failRules.forEach((r, i) => c.oneOf(`${key}.failRules[${i}]`, r, FAIL_RULES));
    if (t.waves) c.range(`${key}.waves`, t.waves, 1, 10, { int: true });
    if (t.timeLimitMult !== undefined) c.num(`${key}.timeLimitMult`, t.timeLimitMult, 0.1, 10);
    if (t.deposit) {
      c.keys(`${key}.deposit`, t.deposit, [], ['perTier', 'cargoValueRate']);
      if (t.deposit.perTier) c.nums(`${key}.deposit.perTier`, t.deposit.perTier, 5, 0, 1e9, { int: true, nonDecreasing: true });
      if (t.deposit.cargoValueRate !== undefined) c.num(`${key}.deposit.cargoValueRate`, t.deposit.cargoValueRate, 0, 2);
    }
    if (t.later !== undefined) c.bool(`${key}.later`, t.later);
    c.strs(`${key}.titles`, t.titles);
    const texts: [string, string][] = [
      ...t.steps.map((s, i): [string, string] => [`${key}.steps[${i}]`, s]),
      ...t.titles.map((s, i): [string, string] => [`${key}.titles[${i}]`, s]),
    ];
    if (t.targets !== undefined) texts.push(...c.strs(`${key}.targets`, t.targets).map((s, i): [string, string] => [`${key}.targets[${i}]`, s]));
    if (t.briefing !== undefined) {
      c.keys(`${key}.briefing`, t.briefing, ['goal', 'caution']);
      texts.push(...c.strs(`${key}.briefing.goal`, t.briefing.goal).map((s, i): [string, string] => [`${key}.briefing.goal[${i}]`, s]));
      texts.push(...c.strs(`${key}.briefing.caution`, t.briefing.caution).map((s, i): [string, string] => [`${key}.briefing.caution[${i}]`, s]));
    } else if (key !== 'story') c.fail(`${key}.briefing`, '缺少开场白的目标、注意事项句');
    for (const [k, s] of texts) c.placeholders(k, s, MISSION_PLACEHOLDERS);
    // 第一次的指引卡 3～5 步；故事线不另弹指引卡（4.3 #14）
    if (!Array.isArray(t.guide)) c.fail(`${key}.guide`, '必须是数组');
    if (key === 'story' ? t.guide.length !== 0 : t.guide.length < 3 || t.guide.length > 5) c.fail(`${key}.guide`, key === 'story' ? '故事线不弹指引卡' : '指引卡要 3～5 步（4.2）');
    t.guide.forEach((g: GuideStepDef, i) => {
      c.keys(`${key}.guide[${i}]`, g, ['text'], ['highlight', 'tutorialStep']);
      c.str(`${key}.guide[${i}].text`, g.text);
      if (g.highlight !== undefined) c.str(`${key}.guide[${i}].highlight`, g.highlight);
      if (g.tutorialStep !== undefined) c.int(`${key}.guide[${i}].tutorialStep`, g.tutorialStep, 1, tutorialLen);
    });
    checkTemplateParams(c, t, ctx, tierCount);
    out[key] = t;
  }
  for (const k of MISSION_TEMPLATES) if (!out[k]) throw new ConfigError('mission/templates.yaml', k, '缺少这种任务模板');
  return out;
}

function checkTutorial(rows: Row<TutorialStepDef>[], ctx: M4Context, faction: FactionConstants): TutorialStepDef[] {
  const keys = new Set<string>();
  let contribution = 0;
  rows.forEach(({ file, row: s }, i) => {
    const c: Checker = new Checker(file);
    const where = `step ${i + 1}`;
    c.keys(where, s, ['step', 'key', 'title', 'text', 'learn', 'contribution', 'trainingPoints'], ['coins', 'items', 'rankUp', 'params']);
    if (s.step !== i + 1) c.fail(where, `步骤编号必须从 1 连续（现为 ${String(s.step)}）`);
    if (keys.has(c.str(`${where}.key`, s.key))) c.fail(where, `key “${s.key}” 重复`);
    keys.add(s.key);
    c.str(`${where}.title`, s.title);
    c.str(`${where}.text`, s.text);
    c.str(`${where}.learn`, s.learn);
    contribution += c.int(`${where}.contribution`, s.contribution, 0, 10000);
    c.int(`${where}.trainingPoints`, s.trainingPoints, 0, 100000);
    if (s.coins !== undefined) c.int(`${where}.coins`, s.coins, 1, 1e8);
    (s.items ?? []).forEach((it, j) => {
      c.keys(`${where}.items[${j}]`, it, ['typeKey', 'quantity'], ['bound', 'runs']);
      const item = c.item(`${where}.items[${j}].typeKey`, it.typeKey, ctx.items);
      c.int(`${where}.items[${j}].quantity`, it.quantity, 1, 1000);
      if (it.bound !== undefined) c.bool(`${where}.items[${j}].bound`, it.bound);
      // 蓝图拷贝：runs = 拷贝次数，每份一行，所以数量只能是 1
      if (it.runs !== undefined) {
        c.int(`${where}.items[${j}].runs`, it.runs, 1, 100);
        if (item.category !== 'blueprint') c.fail(`${where}.items[${j}].runs`, '只有蓝图能写拷贝次数');
        if (it.quantity !== 1) c.fail(`${where}.items[${j}].quantity`, '蓝图拷贝每条只能 1 份');
      }
    });
    if (s.params !== undefined && !isObj(s.params)) c.fail(`${where}.params`, '必须是对象');
    if (s.rankUp !== undefined) {
      c.int(`${where}.rankUp`, s.rankUp, 1, RANK_COUNT - 1);
      if (i !== rows.length - 1) c.fail(where, '只有最后一步（毕业）升爵位');
      // 教程贡献合计要够得上毕业爵位的门槛，按累计贡献自动晋升时也能到
      if (contribution < faction.rankThresholds[s.rankUp]) c.fail(where, `教程贡献合计 ${contribution} 不到爵位 ${s.rankUp} 的门槛 ${faction.rankThresholds[s.rankUp]}`);
    }
  });
  if (rows.length === 0) throw new ConfigError('mission/tutorial.yaml', '-', '教程链不能为空');
  if (rows[rows.length - 1].row.rankUp === undefined) throw new ConfigError('mission/tutorial.yaml', '-', '最后一步必须升爵位（毕业到公民）');
  return rows.map((r) => r.row);
}

const NAME_SLOTS: Record<string, keyof NameRule | 'node'> = { title: 'titles', family: 'family', given: 'given', node: 'node' };

/** 取名规则能生成多少个不同的名字（头衔不算，节点号 10,000 种） */
export function nameCapacity(rule: NameRule): number {
  let n = 1;
  for (const m of rule.format.matchAll(/\{([^}]*)\}/g)) {
    const slot = m[1];
    if (slot === 'title') continue;
    if (slot === 'node') n *= 10000;
    else if (slot === 'family') n *= rule.family?.length ?? 0;
    else if (slot === 'given') n *= rule.given?.length ?? 0;
    else n *= rule.extra?.[slot]?.length ?? 0;
  }
  return n;
}

function checkAgentRules(a: AgentRules, starMap: StarMap | undefined, templates: Record<string, MissionTemplateDef>): AgentRules {
  const c: Checker = new Checker('agent/rules.yaml');
  c.keys('-', a, ['perStation', 'tiersByArea', 'deptWeights', 'deptTemplates', 'names', 'intros', 'wanxiang']);
  c.range('perStation', a.perStation, 1, 20, { int: true });
  const areas = ['newbie', 'core', 'fief', 'capital', 'border'] as const;
  c.exactKeys('tiersByArea', a.tiersByArea, areas);
  for (const k of areas) tierList(c, `tiersByArea.${k}`, a.tiersByArea[k]);
  c.exactKeys('deptWeights', a.deptWeights, AGENT_DEPTS);
  for (const d of AGENT_DEPTS) c.num(`deptWeights.${d}`, a.deptWeights[d], 0, 100);
  if (AGENT_DEPTS.every((d) => a.deptWeights[d] === 0)) c.fail('deptWeights', '权重不能全是 0');
  c.exactKeys('deptTemplates', a.deptTemplates, AGENT_DEPTS);
  const offered = new Set<string>();
  for (const d of AGENT_DEPTS) {
    const list = a.deptTemplates[d];
    if (!Array.isArray(list) || list.length === 0) c.fail(`deptTemplates.${d}`, '至少一种模板');
    list.forEach((t, i) => {
      c.oneOf(`deptTemplates.${d}[${i}]`, t, MISSION_TEMPLATES);
      if (t === 'story') c.fail(`deptTemplates.${d}[${i}]`, '代理人不发故事线模板');
      offered.add(t);
    });
    // M4a 每个部门都要有至少一种能正式做的模板
    if (list.every((t) => templates[t]?.later)) c.fail(`deptTemplates.${d}`, '至少要有一种本阶段能做的模板（不是 later）');
  }
  for (const t of MISSION_TEMPLATES) if (t !== 'story' && !offered.has(t)) c.fail('deptTemplates', `模板 ${t} 没有部门会发`);
  c.exactKeys('names', a.names, FACTIONS);
  c.exactKeys('intros', a.intros, FACTIONS);
  for (const f of FACTIONS) {
    const r = a.names[f];
    const k = `names.${f}`;
    c.keys(k, r, ['format'], ['family', 'given', 'titles', 'extra']);
    c.str(`${k}.format`, r.format);
    for (const pool of ['family', 'given', 'titles'] as const) if (r[pool] !== undefined) c.strs(`${k}.${pool}`, r[pool]);
    for (const [ek, ev] of Object.entries(r.extra ?? {})) c.strs(`${k}.extra.${ek}`, ev);
    for (const m of r.format.matchAll(/\{([^}]*)\}/g)) {
      const slot = m[1];
      const pool = NAME_SLOTS[slot];
      if (pool === 'node') continue;
      const ok = pool ? r[pool as 'family' | 'given' | 'titles']?.length : r.extra?.[slot]?.length;
      if (!ok) c.fail(`${k}.format`, `占位 {${slot}} 没有对应的名字池`);
    }
    if (!/\{(given|node)\}/.test(r.format)) c.fail(`${k}.format`, '必须含 {given} 或 {node}');
    // 名字全局唯一：取名池要够每个空间站放满代理人（留 3 倍余量）
    if (starMap) {
      const stations = Object.values(starMap.stations).filter((s) => s.ownerFaction === f).length;
      const need = stations * a.perStation.max * 3;
      const cap = nameCapacity(r);
      if (cap < need) c.fail(k, `取名池只能生成 ${cap} 个名字，${stations} 座空间站 × ${a.perStation.max} 名 × 3 倍余量需要 ${need} 个`);
    }
    c.strs(`intros.${f}`, a.intros[f], 3).forEach((s, i) => c.placeholders(`intros.${f}[${i}]`, s, MISSION_PLACEHOLDERS));
  }
  const w = a.wanxiang;
  c.keys('wanxiang', w, ['tiers', 'standingByTier', 'deptWeights', 'deptTemplates', 'names', 'intros']);
  tierList(c, 'wanxiang.tiers', w.tiers);
  if (!Array.isArray(w.standingByTier) || w.standingByTier.length < Math.max(...w.tiers)) c.fail('wanxiang.standingByTier', '每个可接的阶都要有声望门槛');
  w.standingByTier.forEach((v, i) => c.num(`wanxiang.standingByTier[${i}]`, v, -10, 10));
  for (const [d, list] of Object.entries(w.deptTemplates)) {
    c.oneOf(`wanxiang.deptTemplates.${d}`, d, AGENT_DEPTS);
    if (!(w.deptWeights[d as keyof typeof w.deptWeights]! > 0)) c.fail(`wanxiang.deptWeights.${d}`, '有模板的部门要有正权重');
    (list ?? []).forEach((t, i) => {
      c.oneOf(`wanxiang.deptTemplates.${d}[${i}]`, t, MISSION_TEMPLATES);
      if (t === 'story') c.fail(`wanxiang.deptTemplates.${d}[${i}]`, '代理人不发故事线模板');
    });
  }
  for (const d of Object.keys(w.deptWeights)) if (!w.deptTemplates[d as keyof typeof w.deptTemplates]?.length) c.fail(`wanxiang.deptTemplates.${d}`, '有权重的部门至少一种模板');
  c.keys('wanxiang.names', w.names, ['format'], ['family', 'given', 'titles', 'extra']);
  if (!/\{(given|node)\}/.test(w.names.format)) c.fail('wanxiang.names.format', '必须含 {given} 或 {node}');
  c.strs('wanxiang.intros', w.intros, 3).forEach((s, i) => c.placeholders(`wanxiang.intros[${i}]`, s, MISSION_PLACEHOLDERS));
  return a;
}

function checkNpcMessages(rows: Row<NpcMessageDef>[]): NpcMessageDef[] {
  const seen = new Set<string>();
  const speakers = [...FACTIONS, 'unflagged'] as const;
  for (const { file, row: m } of rows) {
    const c: Checker = new Checker(file);
    const ev = c.str('-', m?.event);
    if (seen.has(ev)) c.fail(ev, 'event 重复');
    seen.add(ev);
    c.keys(ev, m, ['event', 'channels', 'lines']);
    if (!Array.isArray(m.channels) || m.channels.length === 0) c.fail(`${ev}.channels`, '至少一个频道');
    m.channels.forEach((ch, i) => c.oneOf(`${ev}.channels[${i}]`, ch, MESSAGE_CHANNELS));
    if (!isObj(m.lines) || Object.keys(m.lines).length === 0) c.fail(`${ev}.lines`, '至少一方说话');
    for (const [who, lines] of Object.entries(m.lines)) {
      c.oneOf(`${ev}.lines.${who}`, who, speakers);
      // 每格 3～5 条（《故事线任务脚本》第 5 章）
      c.strs(`${ev}.lines.${who}`, lines, 3).forEach((s, i) => c.placeholders(`${ev}.lines.${who}[${i}]`, s, MESSAGE_PLACEHOLDERS));
      if ((lines as string[]).length > 5) c.fail(`${ev}.lines.${who}`, '每格最多 5 条');
    }
  }
  return rows.map((r) => r.row);
}

function checkFaction(f: FactionConstants): FactionConstants {
  const c: Checker = new Checker('faction/constants.yaml');
  c.keys('-', f, ['rankThresholds', 'rankNames', 'rejoinCooldownDays', 'strippedRestoreRatio', 'donation', 'deptStanding', 'factionStanding', 'restorationBonus', 'hireTiers', 'commonerHireRatio'], ['rankUnlocks']);
  c.nums('rankThresholds', f.rankThresholds, RANK_COUNT, 0, 1e9, { int: true, increasing: true });
  if (f.rankThresholds[0] !== 0) c.fail('rankThresholds', '平民门槛必须是 0');
  c.exactKeys('rankNames', f.rankNames, FACTIONS);
  for (const k of FACTIONS) {
    const names = c.strs(`rankNames.${k}`, f.rankNames[k]);
    if (names.length !== RANK_COUNT) c.fail(`rankNames.${k}`, `必须有 ${RANK_COUNT} 级叫法`);
    if (new Set(names).size !== names.length) c.fail(`rankNames.${k}`, '叫法重复');
  }
  c.int('rejoinCooldownDays', f.rejoinCooldownDays, 1, 365);
  c.num('strippedRestoreRatio', f.strippedRestoreRatio, 0, 1);
  c.keys('donation', f.donation, ['coinsPerPoint', 'weeklyCapPerRank', 'weeklyCapMax']);
  c.int('donation.coinsPerPoint', f.donation.coinsPerPoint, 1, 1e7);
  c.int('donation.weeklyCapPerRank', f.donation.weeklyCapPerRank, 1, 1e6);
  c.int('donation.weeklyCapMax', f.donation.weeklyCapMax, f.donation.weeklyCapPerRank, 1e7);
  c.keys('deptStanding', f.deptStanding, ['max', 'rewardPerLevel', 'gainByTier', 'failPenalty']);
  c.int('deptStanding.max', f.deptStanding.max, 1, 100);
  c.num('deptStanding.rewardPerLevel', f.deptStanding.rewardPerLevel, 0, 0.2);
  c.nums('deptStanding.gainByTier', f.deptStanding.gainByTier, 5, 0.001, f.deptStanding.max, { nonDecreasing: true });
  c.num('deptStanding.failPenalty', f.deptStanding.failPenalty, 0, f.deptStanding.max);
  const s = f.factionStanding;
  c.keys('factionStanding', s, ['originInitial', 'gainByTier', 'leavePenalty', 'min', 'max', 'dailyRecover', 'brokerDiscountPerStanding', 'brokerDiscountCap',
    'serviceMin', 'hostileAt', 'anomalyGain', 'killPenalty', 'aggressionPenalty', 'declaringWar', 'peaceFloor']);
  c.num('factionStanding.min', s.min, -100, -0.001);
  c.num('factionStanding.max', s.max, 0.001, 100);
  c.num('factionStanding.originInitial', s.originInitial, s.min, s.max);
  c.nums('factionStanding.gainByTier', s.gainByTier, 5, 0.0001, s.max, { increasing: true });
  c.num('factionStanding.leavePenalty', s.leavePenalty, 0, s.max - s.min);
  c.num('factionStanding.dailyRecover', s.dailyRecover, 0, 1);
  for (const key of ['brokerDiscountPerStanding', 'brokerDiscountCap', 'anomalyGain', 'killPenalty', 'aggressionPenalty'] as const) c.num(`factionStanding.${key}`, s[key], 0, 1);
  c.num('factionStanding.serviceMin', s.serviceMin, s.min, 0);
  c.num('factionStanding.hostileAt', s.hostileAt, s.min, s.serviceMin);
  c.num('factionStanding.declaringWar', s.declaringWar, s.min, s.hostileAt);
  c.num('factionStanding.peaceFloor', s.peaceFloor, s.hostileAt, 0);
  c.keys('restorationBonus', f.restorationBonus, ['rate', 'ageDays']);
  c.num('restorationBonus.rate', f.restorationBonus.rate, 0, 10);
  c.int('restorationBonus.ageDays', f.restorationBonus.ageDays, 1, 365);
  if (!Array.isArray(f.hireTiers)) c.fail('hireTiers', '必须是数组');
  const tierKeys = ['escort', 'squadron', 'fleet', 'grandFleet'] as const;
  if (f.hireTiers.length !== tierKeys.length) c.fail('hireTiers', '必须正好 4 档：escort、squadron、fleet、grandFleet');
  f.hireTiers.forEach((h, i) => {
    const k = `hireTiers[${i}]`;
    c.keys(k, h, ['key', 'minRank', 'strengthCap', 'contributionPerDay', 'coinsPerDay']);
    if (h.key !== tierKeys[i]) c.fail(`${k}.key`, `第 ${i + 1} 档必须是 ${tierKeys[i]}`);
    c.int(`${k}.minRank`, h.minRank, 0, RANK_COUNT - 1);
    c.int(`${k}.strengthCap`, h.strengthCap, 1, 1e5);
    c.int(`${k}.contributionPerDay`, h.contributionPerDay, 1, 1e6);
    c.int(`${k}.coinsPerDay`, h.coinsPerDay, 1, 1e10);
    if (i > 0) {
      const p = f.hireTiers[i - 1];
      if (!(h.minRank > p.minRank && h.strengthCap > p.strengthCap)) c.fail(k, '高档的爵位要求和兵力点上限都要更高');
    }
  });
  c.num('commonerHireRatio', f.commonerHireRatio, 0, 1);
  (f.rankUnlocks ?? []).forEach((u, i) => {
    c.keys(`rankUnlocks[${i}]`, u, ['rank', 'text'], ['later']);
    c.int(`rankUnlocks[${i}].rank`, u.rank, 0, RANK_COUNT - 1);
    c.str(`rankUnlocks[${i}].text`, u.text);
    if (u.later !== undefined) c.bool(`rankUnlocks[${i}].later`, u.later);
  });
  return f;
}

function checkShop(rows: Row<ShopRow>[], rules: ShopRules, ctx: M4Context, faction: FactionConstants): Record<string, FactionShopEntry> {
  const rc: Checker = new Checker('factionShop/rules.yaml');
  rc.keys('-', rules, ['coinsMult', 'shipByClass', 'unsellableClasses', 'implantContribution']);
  rc.num('coinsMult', rules.coinsMult, 0, 10);
  if (!isObj(rules.shipByClass) || Object.keys(rules.shipByClass).length === 0) rc.fail('shipByClass', '不能为空');
  for (const [cls, r] of Object.entries(rules.shipByClass)) {
    rc.keys(`shipByClass.${cls}`, r, ['minRank', 'contribution']);
    rc.int(`shipByClass.${cls}.minRank`, r.minRank, 0, RANK_COUNT - 1);
    rc.int(`shipByClass.${cls}.contribution`, r.contribution, 1, 1e7);
  }
  if (!Array.isArray(rules.unsellableClasses)) rc.fail('unsellableClasses', '必须是数组');
  rc.range('implantContribution', rules.implantContribution, 1, 1e6, { int: true });

  const out: Record<string, FactionShopEntry> = {};
  for (const { file, row: e } of rows) {
    const c: Checker = new Checker(file);
    const key = c.str('-', e?.key);
    if (out[key]) c.fail(key, 'key 重复');
    c.keys(key, e, ['key', 'faction', 'typeKey', 'quantity', 'contribution', 'minRank'], ['coins', 'dept', 'deptLevel']);
    if (e.faction !== 'all') c.oneOf(`${key}.faction`, e.faction, FACTIONS);
    const it = c.item(`${key}.typeKey`, e.typeKey, ctx.items);
    if (!it.tradable && it.category !== 'skillbook') c.fail(`${key}.typeKey`, '商店不卖不可交易的物品');
    c.int(`${key}.quantity`, e.quantity, 1, 10000);
    c.int(`${key}.contribution`, e.contribution, 0, 1e7);
    c.int(`${key}.minRank`, e.minRank, 0, RANK_COUNT - 1);
    let coins = e.coins;
    if (it.category === 'ship') {
      const cls = ctx.ships[it.key].class as string;
      if (rules.unsellableClasses.includes(cls)) c.fail(key, `${cls} 不在势力商店兑换（9.8）`);
      const rule = rules.shipByClass[cls];
      if (!rule) c.fail(key, `舰级 ${cls} 没有商店定价规则（factionShop/rules.yaml shipByClass）`);
      if (e.contribution !== rule.contribution || e.minRank !== rule.minRank) {
        c.fail(key, `${cls} 级舰船的贡献价和爵位必须是 ${rule.contribution} / ${rule.minRank}（9.8）`);
      }
      coins ??= Math.round(it.basePrice * rules.coinsMult);
    }
    if (it.category === 'implant') c.int(`${key}.contribution`, e.contribution, rules.implantContribution.min, rules.implantContribution.max);
    if (coins === undefined) c.fail(`${key}.coins`, '非舰船条目必须写 coins（没有游戏币部分写 0）');
    c.int(`${key}.coins`, coins, 0, 1e10);
    if (e.contribution + coins <= 0) c.fail(key, '贡献价和游戏币不能都是 0');
    if ((e.dept === undefined) !== (e.deptLevel === undefined)) c.fail(key, 'dept 和 deptLevel 要一起写');
    if (e.dept !== undefined) {
      c.oneOf(`${key}.dept`, e.dept, AGENT_DEPTS);
      c.int(`${key}.deptLevel`, e.deptLevel, 1, faction.deptStanding.max);
    }
    out[key] = { ...e, coins } as FactionShopEntry;
  }
  // 专属舰（任务 4b，ShipType.faction）：按舰级定价自动进本势力商店；超级旗舰不兑换（9.8）
  for (const s of Object.values(ctx.ships) as (ShipType & { faction?: FactionKey; npcOnly?: boolean })[]) {
    if (!s.faction || s.npcOnly || !ctx.items[s.key]) continue;
    const cls = s.class as string;
    if (rules.unsellableClasses.includes(cls)) continue;
    const rule = rules.shipByClass[cls];
    if (!rule) throw new ConfigError('factionShop/rules.yaml', s.key, `专属舰的舰级 ${cls} 没有商店定价规则（shipByClass）`);
    const key = `ship_${s.key}`;
    if (out[key]) throw new ConfigError('factionShop/shop.yaml', key, '与自动生成的专属舰条目重复');
    out[key] = { key, faction: s.faction, typeKey: s.key, quantity: 1, contribution: rule.contribution, coins: Math.round(ctx.items[s.key].basePrice * rules.coinsMult), minRank: rule.minRank };
  }
  // 技能书（任务 2）：sale = factionShop / factionShopOrWanxiang 的自动进商店；路线技能只进本势力
  for (const b of Object.values(ctx.skillBooks)) {
    if (b.sale !== 'factionShop' && b.sale !== 'factionShopOrWanxiang') continue;
    if (!ctx.items[b.key]) continue; // 物品缺失由任务 2 的校验报错
    const key = `book_${b.key}`;
    if (out[key]) throw new ConfigError('factionShop/shop.yaml', key, '与自动生成的技能书条目重复');
    const skill = ctx.skills[b.skill];
    out[key] = {
      key,
      faction: skill?.faction ?? 'all',
      typeKey: b.key,
      quantity: 1,
      contribution: b.currency === 'contribution' ? b.price : 0,
      coins: b.currency === 'coins' ? b.price : 0,
      minRank: b.minRank ?? skill?.minRank ?? 1,
    };
  }
  return out;
}

/** 故事线任务按模板必需的参数（只校验本阶段开放的章节） */
function checkStoryParams(c: Checker, k: string, task: StoryTaskDef, ctx: M4Context, tierCount: number, sites: Record<string, ExplorationSiteTemplate>): void {
  const p = (task.params ?? {}) as Record<string, unknown>;
  const key = (f: string): string => `${k}.params.${f}`;
  const allowed: Record<Exclude<MissionTemplateKey, 'story'>, string[]> = {
    clear: ['waves', 'enemy', 'targetName', 'gang'],
    eliminate: ['targetName', 'targetKind', 'npc', 'enemy', 'escorts', 'gang', 'fromPreviousSignal'],
    escort: ['convoy', 'ambushes', 'destination', 'from', 'enemy', 'gang', 'targetName'],
    defend: ['waves', 'enemy', 'targetName', 'gang'],
    pursue: ['targetName', 'npc', 'enemy', 'gang'],
    supply: ['cargoName', 'from', 'carryFromPrevious', 'carryCount'],
    express: ['cargoName', 'from'],
    harvest: ['typeKey', 'quantityM3'],
    deliverGoods: ['typeKey', 'quantity'],
    deploy: ['kitName'],
    detect: ['signalTier', 'band', 'siteKey', 'revealOnly', 'signalCount'],
    retrieve: ['siteKind', 'itemName', 'handover'],
    survey: ['systems', 'area', 'route'],
  };
  const shared = ['rival', 'followBranch'];
  for (const f of Object.keys(p)) if (!shared.includes(f) && !allowed[task.template].includes(f)) c.fail(key(f), `模板 ${task.template} 不用这个参数`);
  if (p.rival !== undefined) c.oneOf(key('rival'), p.rival, FACTIONS);
  if (p.followBranch !== undefined) c.bool(key('followBranch'), p.followBranch);
  const enemy = (): void => {
    c.oneOf(key('enemy'), p.enemy, ENEMY_GROUPS);
    if (p.gang === undefined) return;
    if (p.enemy !== 'unflagged') c.fail(key('gang'), '只有无旗者可以指定团伙');
    c.oneOf(key('gang'), p.gang, ['redCrow', 'brokenAnchor', 'ashBrotherhood'] as const);
  };
  switch (task.template) {
    case 'clear':
    case 'defend':
      c.int(key('waves'), p.waves, 1, 10);
      enemy();
      if (p.targetName !== undefined) c.str(key('targetName'), p.targetName);
      break;
    case 'eliminate':
      c.str(key('targetName'), p.targetName);
      c.oneOf(key('targetKind'), p.targetKind, ['ship', 'structure'] as const);
      enemy();
      if (p.npc !== undefined) c.npc(key('npc'), p.npc, ctx.npcs);
      if (p.escorts !== undefined) c.waveEntries(key('escorts'), p.escorts, ctx.npcs);
      if (p.fromPreviousSignal !== undefined) c.bool(key('fromPreviousSignal'), p.fromPreviousSignal);
      break;
    case 'escort':
      c.int(key('convoy'), p.convoy, 1, 10);
      c.int(key('ambushes'), p.ambushes, 0, 5);
      c.oneOf(key('destination'), p.destination, STORY_LOCATIONS);
      if (p.from !== undefined) c.oneOf(key('from'), p.from, STORY_LOCATIONS);
      if (p.targetName !== undefined) c.str(key('targetName'), p.targetName);
      if (p.enemy !== undefined || p.gang !== undefined) enemy();
      break;
    case 'pursue':
      c.str(key('targetName'), p.targetName);
      if (p.npc !== undefined) c.npc(key('npc'), p.npc, ctx.npcs);
      if (p.enemy !== undefined || p.gang !== undefined) enemy();
      break;
    case 'supply':
    case 'express':
      c.str(key('cargoName'), p.cargoName);
      if (p.from !== undefined) c.oneOf(key('from'), p.from, STORY_LOCATIONS);
      if (p.carryFromPrevious !== undefined) c.bool(key('carryFromPrevious'), p.carryFromPrevious);
      if (p.carryCount !== undefined) c.int(key('carryCount'), p.carryCount, 1, 3);
      break;
    case 'harvest': {
      const it = c.item(key('typeKey'), p.typeKey, ctx.items);
      if (!['ore', 'mineral', 'material'].includes(it.category)) c.fail(key('typeKey'), '采集交付只能是原料');
      c.num(key('quantityM3'), p.quantityM3, 1, 1e7);
      break;
    }
    case 'deliverGoods':
      c.item(key('typeKey'), p.typeKey, ctx.items);
      c.int(key('quantity'), p.quantity, 1, 1000);
      break;
    case 'deploy':
      c.str(key('kitName'), p.kitName);
      break;
    case 'detect':
      c.int(key('signalTier'), p.signalTier, 1, tierCount);
      c.oneOf(key('band'), p.band, SIGNAL_BANDS);
      if (p.siteKey !== undefined) {
        const siteKey = c.str(key('siteKey'), p.siteKey);
        if (!sites[siteKey]) c.fail(key('siteKey'), `引用了不存在的探索站点 “${siteKey}”`);
      }
      if (p.revealOnly !== undefined) c.bool(key('revealOnly'), p.revealOnly);
      if (p.signalCount !== undefined) c.int(key('signalCount'), p.signalCount, 1, 5);
      break;
    case 'retrieve':
      c.oneOf(key('siteKind'), p.siteKind, ['data', 'relic'] as const);
      c.str(key('itemName'), p.itemName);
      if (p.handover !== undefined) c.bool(key('handover'), p.handover);
      break;
    case 'survey':
      c.int(key('systems'), p.systems, 1, 10);
      if (p.area !== 'nullsec') c.oneOf(key('area'), p.area, STORY_LOCATIONS);
      if (p.route !== undefined) {
        if (!Array.isArray(p.route) || !p.route.length) c.fail(key('route'), '必须提供星域类型列表');
        for (const zone of p.route as unknown[]) c.oneOf(key('route'), zone, ['core', 'fief', 'nearWild', 'deepWild', 'wanxiang'] as const);
      }
      break;
  }
}

function checkStorylines(rows: Row<StoryChapterDef>[], ctx: M4Context, templates: Record<string, MissionTemplateDef>, tierCount: number, sites: Record<string, ExplorationSiteTemplate>): Record<string, StoryChapterDef> {
  const out: Record<string, StoryChapterDef> = {};
  for (const { file, row: ch } of rows) {
    const c: Checker = new Checker(file);
    const key = c.str('-', ch?.key);
    if (out[key]) c.fail(key, 'key 重复');
    c.keys(key, ch, ['key', 'faction', 'chapter', 'title', 'unlockRank', 'agent', 'titleReward', 'tasks'], ['agentLocation', 'later', 'bonusItems']);
    c.oneOf(`${key}.faction`, ch.faction, FACTIONS);
    c.int(`${key}.chapter`, ch.chapter, 1, 5);
    if (key !== `${ch.faction}_${ch.chapter}`) c.fail(key, `key 必须是 ${ch.faction}_${ch.chapter}`);
    if (ch.unlockRank !== STORY_CHAPTER_RANK[ch.chapter]) c.fail(`${key}.unlockRank`, `第 ${ch.chapter} 章在爵位 ${STORY_CHAPTER_RANK[ch.chapter]} 解锁（5.1）`);
    c.str(`${key}.title`, ch.title);
    c.str(`${key}.agent`, ch.agent);
    c.str(`${key}.titleReward`, ch.titleReward);
    if (ch.bonusItems !== undefined) {
      if (!Array.isArray(ch.bonusItems)) c.fail(`${key}.bonusItems`, '必须是奖励物品列表');
      const seen = new Set<string>();
      for (const item of ch.bonusItems) {
        c.keys(`${key}.bonusItems`, item, ['typeKey', 'quantity']);
        c.item(`${key}.bonusItems.typeKey`, item.typeKey, ctx.items);
        c.int(`${key}.bonusItems.quantity`, item.quantity, 1, 1000);
        if (seen.has(item.typeKey)) c.fail(`${key}.bonusItems`, '奖励物品重复');
        seen.add(item.typeKey);
      }
    }
    if (ch.agentLocation !== undefined) c.oneOf(`${key}.agentLocation`, ch.agentLocation, STORY_LOCATIONS);
    if (ch.later !== undefined) c.bool(`${key}.later`, ch.later);
    const open = !ch.later;
    // 每章 4～8 个任务（脚本里最短的章 4 个），序号从 1 连续，串成一条链
    if (!Array.isArray(ch.tasks) || ch.tasks.length < 4 || ch.tasks.length > 8) c.fail(`${key}.tasks`, '每章 4～8 个任务');
    const branchKeys = new Set<string>();
    ch.tasks.forEach((t, i) => {
      const k = `${key}.tasks[${i}]`;
      c.keys(k, t, ['index', 'template', 'goal', 'location', 'line'], ['params', 'branch', 'simplified', 'simplifiedGoal', 'simplifiedStayS', 'continueAt', 'tier']);
      if (t.index !== i + 1) c.fail(`${k}.index`, `任务序号必须从 1 连续（现为 ${String(t.index)}），故事线才能串起来`);
      const tpl = c.oneOf(`${k}.template`, t.template, MISSION_TEMPLATES);
      if (tpl === 'story') c.fail(`${k}.template`, '故事线任务要用具体模板');
      c.str(`${k}.goal`, t.goal);
      c.oneOf(`${k}.location`, t.location, STORY_LOCATIONS);
      c.str(`${k}.line`, t.line);
      if (t.continueAt !== undefined) c.bool(`${k}.continueAt`, t.continueAt);
      if (t.tier !== undefined) c.int(`${k}.tier`, t.tier, 1, tierCount);
      if (t.params !== undefined && !isObj(t.params)) c.fail(`${k}.params`, '必须是对象');
      (t.branch ?? []).forEach((b, j) => {
        c.keys(`${k}.branch[${j}]`, b, ['key', 'text'], ['title', 'recipient']);
        if (branchKeys.has(c.str(`${k}.branch[${j}].key`, b.key))) c.fail(`${k}.branch[${j}]`, '分支 key 重复');
        branchKeys.add(b.key);
        c.str(`${k}.branch[${j}].text`, b.text);
        if (b.title !== undefined) c.str(`${k}.branch[${j}].title`, b.title);
        if (b.recipient !== undefined) c.str(`${k}.branch[${j}].recipient`, b.recipient);
      });
      if (t.branch && t.branch.length === 1) c.fail(`${k}.branch`, '分支至少两个选项');
      if (!open) return;
      // 本阶段开放的章节：参数齐全；M4a 做不了的探索模板必须写“前往并停留”的简化目标
      checkStoryParams(c, k, t, ctx, tierCount, sites);
      if (templates[tpl].later) {
        if (t.simplified !== true) c.fail(k, `模板 ${tpl} 本阶段还不能正式做，必须 simplified: true 并写简化目标（任务 12 说明）`);
        if (!c.str(`${k}.simplifiedGoal`, t.simplifiedGoal).includes('简化目标')) c.fail(`${k}.simplifiedGoal`, '文本里要标注“简化目标”');
        c.int(`${k}.simplifiedStayS`, t.simplifiedStayS, 10, 600);
      } else if (t.simplified || t.simplifiedGoal !== undefined || t.simplifiedStayS !== undefined) {
        c.fail(k, `模板 ${tpl} 本阶段能正式做，不要写简化目标`);
      }
    });
    out[key] = ch;
  }
  // 每个势力：第 1 章开放，章节从 1 连续
  for (const f of FACTIONS) {
    const chapters = Object.values(out)
      .filter((ch) => ch.faction === f)
      .map((ch) => ch.chapter)
      .sort((a, b) => a - b);
    if (!out[`${f}_1`]) throw new ConfigError('storyline', f, '缺少第 1 章');
    if (out[`${f}_1`].later) throw new ConfigError('storyline', `${f}_1`, '第 1 章本阶段必须开放（M4 拍板 3）');
    chapters.forEach((n, i) => {
      if (n !== i + 1) throw new ConfigError('storyline', f, `章节必须从 1 连续（缺第 ${i + 1} 章）`);
    });
  }
  return out;
}

function checkSignals(s: SignalConstants): SignalConstants {
  const c: Checker = new Checker('signal/constants.yaml');
  c.keys('-', s, ['hiddennessByTier', 'riftHiddenness', 'riftInnerBonus', 'perSystem', 'lifetimeH', 'completedLingerS', 'respawnDelayH', 'scan', 'minigames']);
  const n = c.nums('hiddennessByTier', s.hiddennessByTier, null, 1, 1000, { increasing: true }).length;
  c.num('riftHiddenness', s.riftHiddenness, 1, 1000);
  c.num('riftInnerBonus', s.riftInnerBonus, 0, 1000);
  const zones = ['newbie', 'core', 'fief', 'nearWild', 'deepWild'] as const;
  c.exactKeys('perSystem', s.perSystem, zones);
  for (const z of zones) {
    const r = c.keys(`perSystem.${z}`, s.perSystem[z], ['min', 'max', 'tiers']);
    c.range(`perSystem.${z}`, { min: r.min, max: r.max }, 0, 50, { int: true });
    const tiers = tierList(c, `perSystem.${z}.tiers`, r.tiers);
    for (const t of tiers) if (t > n) c.fail(`perSystem.${z}.tiers`, `站点等级 ${t} 超过隐匿度表的 ${n} 级`);
  }
  c.range('lifetimeH', s.lifetimeH, 0.1, 1000);
  c.int('completedLingerS', s.completedLingerS, 1, 86400);
  c.range('respawnDelayH', s.respawnDelayH, 0, 1000);
  const sc = s.scan;
  c.keys('scan', sc, ['systemDurationS', 'systemCooldownS', 'systemMaxStrength', 'probeScanS', 'probeLifetimeS', 'maxProbes', 'radiiAu', 'baseStrength', 'launcherMult', 'probeFactor', 'bandMult', 'capsByProbes', 'directional']);
  c.num('scan.systemDurationS', sc.systemDurationS, 0.1, 600);
  c.num('scan.systemCooldownS', sc.systemCooldownS, 0, 600);
  c.num('scan.systemMaxStrength', sc.systemMaxStrength, 0, 100);
  c.num('scan.probeScanS', sc.probeScanS, 0.1, 600);
  c.int('scan.probeLifetimeS', sc.probeLifetimeS, 60, 86400);
  c.int('scan.maxProbes', sc.maxProbes, 4, 32);
  c.nums('scan.radiiAu', sc.radiiAu, null, 0.01, 1000, { increasing: true });
  c.num('scan.baseStrength', sc.baseStrength, 1, 1000);
  c.exactKeys('scan.launcherMult', sc.launcherMult, ['standard', 'improved', 'advanced']);
  c.nums('scan.launcherMult', [sc.launcherMult.standard, sc.launcherMult.improved, sc.launcherMult.advanced], 3, 0.1, 10, { nonDecreasing: true });
  c.num('scan.probeFactor', sc.probeFactor, 0.1, 1000);
  c.exactKeys('scan.bandMult', sc.bandMult, ['wide', 'right', 'wrong']);
  for (const k of ['wide', 'right', 'wrong'] as const) c.num(`scan.bandMult.${k}`, sc.bandMult[k], 0.01, 10);
  if (!(sc.bandMult.right > sc.bandMult.wide && sc.bandMult.wrong < sc.bandMult.wide)) c.fail('scan.bandMult', '窄频选对要高于宽频、选错要低于宽频');
  const caps = c.nums('scan.capsByProbes', sc.capsByProbes, 4, 1, 100, { increasing: true });
  if (caps[caps.length - 1] !== 100) c.fail('scan.capsByProbes', '≥4 个探针时上限必须是 100');
  const d = sc.directional;
  c.keys('scan.directional', d, ['minAngleDeg', 'maxAngleDeg', 'minRangeAu', 'maxRangeAu', 'cooldownS']);
  c.range('scan.directional angle', { min: d.minAngleDeg, max: d.maxAngleDeg }, 1, 360);
  c.range('scan.directional range', { min: d.minRangeAu, max: d.maxRangeAu }, 0.001, 1000);
  c.num('scan.directional.cooldownS', d.cooldownS, 0, 600);
  const mg = s.minigames;
  c.keys('minigames', mg, ['spectrum', 'circuit', 'containerRangeM']);
  const sp = mg.spectrum;
  c.keys('minigames.spectrum', sp, ['byTier', 'baseAttempts', 'timeS', 'lockS', 'destroyAfterFailures']);
  if (!Array.isArray(sp.byTier) || sp.byTier.length !== n) c.fail('minigames.spectrum.byTier', `必须有 ${n} 级`);
  sp.byTier.forEach((t, i) => {
    c.keys(`minigames.spectrum.byTier[${i}]`, t, ['length', 'symbols']);
    c.int(`minigames.spectrum.byTier[${i}].length`, t.length, 2, 12);
    c.int(`minigames.spectrum.byTier[${i}].symbols`, t.symbols, 2, 16);
  });
  c.int('minigames.spectrum.baseAttempts', sp.baseAttempts, 1, 30);
  c.int('minigames.spectrum.timeS', sp.timeS, 10, 3600);
  c.int('minigames.spectrum.lockS', sp.lockS, 0, 86400);
  c.int('minigames.spectrum.destroyAfterFailures', sp.destroyAfterFailures, 1, 10);
  const ci = mg.circuit;
  c.keys('minigames.circuit', ci, ['byTier', 'stepMult', 'chargesPerActivation']);
  if (!Array.isArray(ci.byTier) || ci.byTier.length !== n) c.fail('minigames.circuit.byTier', `必须有 ${n} 级`);
  ci.byTier.forEach((t, i) => {
    const k = `minigames.circuit.byTier[${i}]`;
    c.keys(k, t, ['size', 'terminals', 'locked', 'damaged']);
    c.int(`${k}.size`, t.size, 3, 12);
    c.int(`${k}.terminals`, t.terminals, 1, 20);
    c.int(`${k}.locked`, t.locked, 0, 20);
    c.int(`${k}.damaged`, t.damaged, 0, 20);
    if (1 + t.terminals + t.locked + t.damaged > t.size * t.size) c.fail(k, '特殊格比盘面格子还多');
  });
  c.num('minigames.circuit.stepMult', ci.stepMult, 1, 5);
  c.int('minigames.circuit.chargesPerActivation', ci.chargesPerActivation, 0, 20);
  c.num('minigames.containerRangeM', mg.containerRangeM, 100, 100000);
  return s;
}

function checkSites(rows: Row<ExplorationSiteTemplate>[], ctx: M4Context, signals: SignalConstants): Record<string, ExplorationSiteTemplate> {
  const n = signals.hiddennessByTier.length;
  const out: Record<string, ExplorationSiteTemplate> = {};
  for (const { file, row: s } of rows) {
    const c: Checker = new Checker(file);
    const key = c.str('-', s?.key);
    if (out[key]) c.fail(key, 'key 重复');
    c.keys(key, s, ['key', 'kind', 'tier', 'band', 'names'], ['containers', 'guards', 'guardChance', 'resources', 'boss', 'riftOnly']);
    const kind = c.oneOf(`${key}.kind`, s.kind, ['data', 'relic', 'resource', 'combat', 'riftEntry'] as const);
    if (s.riftOnly !== undefined) c.bool(`${key}.riftOnly`, s.riftOnly);
    c.int(`${key}.tier`, s.tier, 1, kind === 'combat' || s.riftOnly ? Math.max(5, n) : n);
    if (s.band !== SITE_BAND[kind]) c.fail(`${key}.band`, `${kind} 站点的频段必须是 ${SITE_BAND[kind]}（3.2）`);
    c.strs(`${key}.names`, s.names);
    if (kind === 'data' || kind === 'relic') {
      const ct = s.containers;
      if (!ct) c.fail(`${key}.containers`, '数据、遗迹站点必须有容器');
      c.keys(`${key}.containers`, ct, ['count', 'minigame', 'rolls', 'loot']);
      c.range(`${key}.containers.count`, ct.count, 1, 10, { int: true });
      if (ct.minigame !== SITE_MINIGAME[kind]) c.fail(`${key}.containers.minigame`, `${kind} 站点用 ${SITE_MINIGAME[kind]}（3.3）`);
      c.int(`${key}.containers.rolls`, ct.rolls, 1, 10);
      c.loot(`${key}.containers.loot`, ct.loot, ctx.items);
    } else if (s.containers) c.fail(`${key}.containers`, '只有数据、遗迹站点有容器');
    if (kind === 'resource') {
      if (!Array.isArray(s.resources) || s.resources.length === 0) c.fail(`${key}.resources`, '资源点必须有资源');
      s.resources.forEach((r, i) => {
        c.keys(`${key}.resources[${i}]`, r, ['typeKey', 'units']);
        const it = c.item(`${key}.resources[${i}].typeKey`, r.typeKey, ctx.items);
        if (it.category !== 'ore' && it.category !== 'material') c.fail(`${key}.resources[${i}]`, '资源点只产矿石、冰、气体');
        c.int(`${key}.resources[${i}].units`, r.units, 1, 1e8);
      });
    } else if (s.resources) c.fail(`${key}.resources`, '只有资源点有资源');
    if (s.guards) c.waves(`${key}.guards`, s.guards, ctx.npcs);
    if (s.guardChance !== undefined) {
      c.num(`${key}.guardChance`, s.guardChance, 0, 1);
      if (!s.guards) c.fail(`${key}.guardChance`, '有守卫概率就要写守卫波次');
    }
    if (kind === 'combat') {
      if (!s.guards || s.guards.length < 1) c.fail(`${key}.guards`, '战斗点必须有敌人波次');
      if (s.guardChance !== undefined) c.fail(`${key}.guardChance`, '战斗点的敌人一定出现');
      const b = s.boss;
      if (!b) c.fail(`${key}.boss`, '战斗点必须有首领');
      c.keys(`${key}.boss`, b, ['npc', 'loot', 'clueChance'], ['escorts']);
      c.npc(`${key}.boss.npc`, b.npc, ctx.npcs);
      c.loot(`${key}.boss.loot`, b.loot, ctx.items);
      c.num(`${key}.boss.clueChance`, b.clueChance, 0, 1);
      if (b.escorts !== undefined) c.waveEntries(`${key}.boss.escorts`, b.escorts, ctx.npcs);
    } else if (s.boss) c.fail(`${key}.boss`, '只有战斗点有首领');
    out[key] = s;
  }
  // 信号刷新会出现的每种站点、每个等级都要有模板
  const tiers = new Set(Object.values(signals.perSystem).flatMap((z) => z.tiers));
  for (const kind of ['data', 'relic', 'resource', 'combat'] as const) {
    for (const t of tiers) {
      if (!Object.values(out).some((s) => !s.riftOnly && s.kind === kind && s.tier === t)) throw new ConfigError('site/exploration.yaml', `${kind} ${t} 级`, '缺少站点模板（信号刷新会用到）');
    }
  }
  return out;
}

function checkCorp(k: CorpConfig): CorpConfig {
  const c: Checker = new Checker('corp/constants.yaml');
  c.keys('-', k, [
    'createFee',
    'minRank',
    'memberMax',
    'nameLength',
    'tickerLength',
    'officeRentPerWeek',
    'rejoinCooldownS',
    'applicationExpireS',
    'disbandCooldownS',
    'tax',
    'leaderInactiveDays',
    'hangarLogDays',
    'walletLogDays',
    'roles',
  ]);
  c.int('createFee', k.createFee, 1, 1e10);
  c.int('minRank', k.minRank, 0, RANK_COUNT - 1);
  c.int('memberMax', k.memberMax, 1, 10000);
  c.range('nameLength', k.nameLength, 1, 64, { int: true });
  c.range('tickerLength', k.tickerLength, 1, 16, { int: true });
  c.int('officeRentPerWeek', k.officeRentPerWeek, 0, 1e10);
  c.int('rejoinCooldownS', k.rejoinCooldownS, 0, 30 * 86400);
  c.int('applicationExpireS', k.applicationExpireS, 60, 30 * 86400);
  c.int('disbandCooldownS', k.disbandCooldownS, 0, 30 * 86400);
  c.keys('tax', k.tax, ['default', 'max', 'contributionMax']);
  c.num('tax.max', k.tax.max, 0, 1);
  c.num('tax.default', k.tax.default, 0, k.tax.max);
  c.num('tax.contributionMax', k.tax.contributionMax, 0, 1);
  c.int('leaderInactiveDays', k.leaderInactiveDays, 1, 365);
  c.int('hangarLogDays', k.hangarLogDays, 1, 3650);
  c.int('walletLogDays', k.walletLogDays, 1, 3650);
  if (!Array.isArray(k.roles) || k.roles.length === 0) c.fail('roles', '至少一个预设职位');
  const seen = new Set<string>();
  k.roles.forEach((r, i) => {
    c.keys(`roles[${i}]`, r, ['key', 'name', 'permissions']);
    if (seen.has(c.str(`roles[${i}].key`, r.key))) c.fail(`roles[${i}]`, `key “${r.key}” 重复`);
    seen.add(r.key);
    c.str(`roles[${i}].name`, r.name);
    if (!Array.isArray(r.permissions)) c.fail(`roles[${i}].permissions`, '必须是数组');
    r.permissions.forEach((p, j) => {
      if (p !== '*' && !CORP_PERMISSIONS.includes(p)) c.fail(`roles[${i}].permissions[${j}]`, `未知的权限键 “${String(p)}”`);
    });
  });
  // 新成员加入时的默认职位（8.6）
  if (!seen.has('recruit')) c.fail('roles', '缺少新成员职位 recruit（加入时默认，8.6）');
  return k;
}

// ———————————————— 汇总 ————————————————

/** 校验原始数据并组装成数据包字段 */
export function buildM4Content(raw: M4Raw, ctx: M4Context): M4Content {
  const faction = checkFaction(raw.faction);
  const signals = checkSignals(raw.signals);
  const tierCount = signals.hiddennessByTier.length;
  const missionConstants = checkMissionConstants(raw.missionConstants);
  const tutorial = checkTutorial(raw.tutorial, ctx, faction);
  const missionTemplates = checkTemplates(raw.templates, ctx, tutorial.length, tierCount);
  const agentRules = checkAgentRules(raw.agentRules, ctx.starMap, missionTemplates);
  const npcMessages = checkNpcMessages(raw.npcMessages);
  const factionShop = checkShop(raw.shop, raw.shopRules, ctx, faction);
  const explorationSites = checkSites(raw.sites, ctx, signals);
  const storylines = checkStorylines(raw.storylines, ctx, missionTemplates, tierCount, explorationSites);
  const corp = checkCorp(raw.corp);
  return { missionTemplates, missionConstants, agentRules, factionShop, faction, storylines, explorationSites, signals, corp, tutorial, npcMessages };
}
