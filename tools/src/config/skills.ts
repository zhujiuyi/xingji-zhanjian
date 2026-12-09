/**
 * 技能配置的读取与校验（M4 任务 2）：`config/skill/` → ConfigPack 的 skills、skillBooks、training，
 * 并把每本技能书作为物品（category = skillbook）追加进物品表。
 *
 * 规格：《成长、探索与 PvE 设计》1.2、1.3、1.5～1.10、6.1；《技能与配方全表》第 1 章。
 * 构建校验：前置链无环、D 在 1～16、每级效果字段合法（舰船属性名或 SKILL_EFFECT_KEYS 里的“组.名”）、引用的技能都存在。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { ItemType, ShipAttributes, ShipType, SkillBookDef, SkillDef, SkillEffect, TrainingConstants, TrainingSourceRule } from '@xj/shared/config/types';
import { FACTIONS } from '@xj/shared/config/types';
import type { SkillCategory, TrainingSource } from '@xj/shared/skills/types';
import { SKILL_CATEGORIES, SKILL_CATEGORY_NAME, SKILL_MAX_LEVEL, SKILL_QUEUE_MAX } from '@xj/shared/skills/types';
import { ConfigError } from '../configBuilder';

// ———————————————— 效果键清单（任务 8、10 等按它读取）————————————————

/** 一种非舰船效果的说明：op 固定；when 给出时只能取这些值（whenRequired 为真时必须写）。 */
export interface SkillEffectKeySpec {
  op: 'add' | 'pct';
  desc: string;
  when?: readonly string[];
  whenRequired?: boolean;
}

/**
 * 舰级 key（`ship.pilot` 和舰船属性效果的 when）。M0～M2 已有 frigate、destroyer、cruiser、industrial、mining；
 * 其余是任务 4 补齐舰船时要用的舰级（写法以本表为准，任务 4 的 ShipClassKey 若不同需同步）。
 */
export const SKILL_SHIP_CLASSES = [
  'frigate',
  'destroyer',
  'cruiser',
  'battlecruiser',
  'battleship',
  'capital',
  'supercapital',
  'industrial',
  'mining',
  'transport',
  'freighter',
  'miningCapital',
] as const;

/** 势力路线 key（《舰船与装备清单》第 2 章），`route.pilot` / `route.bonus` 的 when。 */
export const SKILL_ROUTES = ['tiebi', 'yinglei', 'huidun', 'xiangwei', 'huoti', 'chongqun', 'qianwang', 'zhixie'] as const;

/** 武器尺寸（`weaponDamage:<尺寸>`、`weaponTracking:<尺寸>`）：S 小型、M 中型、L 大型、XL 旗舰级、U 通用。 */
export const SKILL_WEAPON_SIZES = ['S', 'M', 'L', 'XL', 'U'] as const;

/** 研究、发明、遗物逆向的类别（舰体 / 武器 / 推进 / 电子工程） */
const RESEARCH_FIELDS = ['hull', 'weapon', 'propulsion', 'electronics'] as const;

/**
 * 舰船属性以外的技能效果（“组.名”）。实际效果 = value × 技能等级；同一 stat 来自多个技能时按各自文档的公式组合
 * （一般相加；探测强度 scan.strength 按 3.2 每个技能各成一项相乘）。pct 的 value 是百分数（5 = +5%，−4 = −4%）。
 * 名字以 `Level` 结尾的是“等级查表”：每级 +1，读取方按等级查规格里的表。
 */
export const SKILL_EFFECT_KEYS: Record<string, SkillEffectKeySpec> = {
  // —— 战斗 ——
  'weapon.damage': { op: 'pct', desc: '某类武器伤害（when：kinetic 动能炮 / energy 能量武器 / missile 导弹 / corrosive 腐蚀武器 / siege 攻城主炮）', when: ['kinetic', 'energy', 'missile', 'corrosive', 'siege'], whenRequired: true },
  'weapon.rateOfFire': { op: 'pct', desc: '全部武器射速（循环时间 ÷ (1 + 值)）' },
  'weapon.tracking': { op: 'pct', desc: '全部武器命中追踪（各尺寸 weaponTracking 同乘）' },
  'weapon.heat': { op: 'pct', desc: '超载产生的热量' },
  'drone.control': { op: 'add', desc: '可同时操控的无人机数（基础 0，最多 5）' },
  'drone.damage': { op: 'pct', desc: '无人机伤害' },
  'drone.hp': { op: 'pct', desc: '无人机耐久' },
  'fighter.damage': { op: 'pct', desc: '舰载机伤害' },
  'superweapon.cooldown': { op: 'pct', desc: '超级主炮冷却' },
  'ewar.strength': { op: 'pct', desc: '干扰、减速、能量抽取模块效果' },
  'ewar.disruptRange': { op: 'pct', desc: '阻止跃迁模块作用距离' },
  // —— 舰船操控 ——
  'ship.pilot': { op: 'add', desc: '舰级驾驶等级（when = 舰级）：≥1 可驾驶标准型、改进型，≥4 可驾驶先进型；舰体加成 perLevel 按此等级', when: SKILL_SHIP_CLASSES, whenRequired: true },
  'propulsion.bonus': { op: 'pct', desc: '推进器的速度加成（乘在模块的 maxSpeed 修正值上）' },
  'jump.range': { op: 'pct', desc: '跳跃距离' },
  'jump.fuel': { op: 'pct', desc: '跳跃燃料消耗' },
  // —— 舰船工程 ——
  'targeting.locks': { op: 'add', desc: '锁定数的技能上限（基础 2，两项练满 12；实际取 min(舰船 maxLocks, 技能上限)）' },
  'rig.drawback': { op: 'pct', desc: '改装件副作用' },
  'repair.remote': { op: 'pct', desc: '远程维修器、远程能量传输器修复量' },
  'repair.damageControl': { op: 'pct', desc: '损管单元、自适应抗性增幅器效果' },
  // —— 工业 ——
  'mining.yield': { op: 'pct', desc: '采集产量（无 when = 全部矿石；rare 稀有矿 / ice 冰矿 / gas 气云另加）', when: ['rare', 'ice', 'gas'] },
  'refine.yield': { op: 'pct', desc: '精炼收率（相对值，产率 = 空间站基础 × (1 + 值)；rare = 稀有矿另加）', when: ['rare'] },
  'industry.time': { op: 'pct', desc: '制造时间' },
  'industry.lines': { op: 'add', desc: '同时制造线（基础 economy.industry.linesBase）' },
  'industry.remoteLevel': { op: 'add', desc: '远程开工等级，查 economy.industry.remoteJumpsByLevel' },
  'planet.colonies': { op: 'add', desc: '可经营的行星殖民地数' },
  'planet.devSpeed': { op: 'pct', desc: '星球开发速度' },
  'salvage.chance': { op: 'pct', desc: '打捞成功率' },
  'structure.deployTime': { op: 'pct', desc: '建筑部署时间' },
  // —— 贸易 ——
  'market.orderLimit': { op: 'add', desc: '同时挂单数（基础 economy.market.orderLimitBase = 5）' },
  'market.brokerFee': { op: 'pct', desc: '挂单费率（相对基础费率，下限 brokerFeeMinRate）' },
  'market.salesTax': { op: 'pct', desc: '交易税率（相对基础税率，下限 salesTaxMin）' },
  'market.remoteOrderLevel': { op: 'add', desc: '远程挂单等级：1 跳 / 5 跳 / 本星域 / 相邻星域 / 全宇宙' },
  'contract.limit': { op: 'add', desc: '同时持有的合同数（基础 economy.contract.limitBase）' },
  'contract.courierCollateral': { op: 'pct', desc: '运输合同押金上限' },
  // —— 科研 ——
  'research.time': { op: 'pct', desc: '蓝图研究时间' },
  'research.lines': { op: 'add', desc: '研究线' },
  'research.meSpeed': { op: 'pct', desc: '材料效率研究速度' },
  'research.copyTime': { op: 'pct', desc: '蓝图复制时间' },
  'invention.chance': { op: 'pct', desc: '发明成功率（按比例，乘在基础成功率上；when = 产品类别）', when: RESEARCH_FIELDS },
  'relic.reverseChance': { op: 'add', desc: '遗物逆向成功率（绝对值，百分点；when = 遗物类别）', when: RESEARCH_FIELDS },
  'relic.identifyTime': { op: 'pct', desc: '远古遗物鉴定时间' },
  // —— 探索 ——
  'scan.strength': { op: 'pct', desc: '探测强度（3.2：每个技能各成一项相乘）' },
  'scan.time': { op: 'pct', desc: '单次扫描时间' },
  'hacking.spectrumLevel': { op: 'add', desc: '频谱解码增益等级（3.4：2、4 级尝试 +1；3 级揭示 1 位、5 级揭示 2 位）' },
  'hacking.circuitSteps': { op: 'add', desc: '回路复原步数预算加成（3.5）' },
  'rift.penalty': { op: 'pct', desc: '裂隙环境负面效果' },
  'rift.depthLevel': { op: 'add', desc: '可进入的裂隙深度等级：1 浅层、3 中层、5 深层' },
  'cloak.speedPenalty': { op: 'pct', desc: '隐身时的速度惩罚' },
  // —— 指挥 ——
  'command.linkBonus': { op: 'pct', desc: '自己开启的指挥链路效果（编队加成）' },
  'command.attack': { op: 'add', desc: '玩家进攻指挥属性（满级 10，与 NPC 指挥官同刻度）' },
  'command.defense': { op: 'add', desc: '玩家防御指挥属性' },
  'command.mobility': { op: 'add', desc: '玩家机动指挥属性' },
  'command.logistics': { op: 'add', desc: '玩家后勤指挥属性' },
  'command.tacticsLevel': { op: 'add', desc: '战术指挥等级：可用战术数 = min(等级, 4)，5 级再用冷却 −15%' },
  'hire.cost': { op: 'pct', desc: '雇佣 NPC 的费用' },
  'fleet.supply': { op: 'pct', desc: '舰队补给消耗' },
  // —— 神经科学与势力路线 ——
  'implant.gradeLevel': { op: 'add', desc: '可安装的植入体档位等级：1 基础、3 精制、5 卓越' },
  'booster.sideEffect': { op: 'pct', desc: '强化剂副作用几率' },
  'clone.jumpClones': { op: 'add', desc: '跳跃克隆上限（基础 1）' },
  'route.pilot': { op: 'add', desc: '势力路线驾驶等级（when = 路线）：专属舰护卫、驱逐要 1，巡洋到战列要 3，旗舰级以上要 5', when: SKILL_ROUTES, whenRequired: true },
  'route.bonus': { op: 'pct', desc: '对应路线加成（when = 路线）', when: SKILL_ROUTES, whenRequired: true },
};

/** ShipAttributes 的全部键（舰船属性效果的合法 stat；任务 4 新增的属性从舰船表里自动补进来）。 */
const SHIP_ATTRIBUTE_KEYS = [
  'shieldHp',
  'shieldRechargeTime',
  'armorHp',
  'structureHp',
  'energyMax',
  'energyRegen',
  'maxSpeed',
  'mass',
  'agility',
  'alignTime',
  'warpSpeed',
  'lockRange',
  'lockTimeBase',
  'maxLocks',
  'signature',
  'cpu',
  'power',
  'cargo',
] as const satisfies readonly (keyof ShipAttributes)[];

/** 训练点来源的运行时清单（与 TrainingSource 一一对应，漏写或多写都过不了类型检查）。 */
const TRAINING_SOURCE_SET: Record<TrainingSource, true> = {
  realtime: true,
  mission: true,
  daily: true,
  weekly: true,
  anomaly: true,
  raid: true,
  site: true,
  scan: true,
  mining: true,
  industry: true,
  trade: true,
  courier: true,
  pvp: true,
  worldEvent: true,
  war: true,
  tutorial: true,
  achievement: true,
  mentor: true,
  firstTemplate: true,
  starter: true,
  purchase: true,
  apply: true,
  idleApply: true,
  gm: true,
};

/** 角色背景（server/src/character/characterService.ts 的 BackgroundKey） */
export const SKILL_BACKGROUNDS = ['military', 'artisan', 'wanderer'] as const;

const BOOK_SALES: readonly SkillBookDef['sale'][] = ['anyStation', 'coreAndWanxiang', 'factionShop', 'factionShopOrWanxiang'];
const BOOK_CURRENCIES: readonly SkillBookDef['currency'][] = ['coins', 'contribution'];
/** 爵位级 0～7（shared/src/faction/types.ts 的 RankLevel） */
const MAX_RANK = 7;

// ———————————————— 训练点公式（给构建校验和测试用；服务器、客户端用 shared/src/formulas/skills.ts，任务 5）————————————————

/** 第 L 级所需训练点 P(L) = levelBase × D × levelMult^(L−1)（1.2） */
export function skillLevelPoints(t: Pick<TrainingConstants, 'levelBase' | 'levelMult'>, difficulty: number, level: number): number {
  return t.levelBase * difficulty * t.levelMult ** (level - 1);
}

/** 从 0 练到 L 级的累计训练点 */
export function skillTotalPoints(t: Pick<TrainingConstants, 'levelBase' | 'levelMult'>, difficulty: number, level: number): number {
  let sum = 0;
  for (let l = 1; l <= level; l++) sum += skillLevelPoints(t, difficulty, l);
  return sum;
}

// ———————————————— 原始配置 ————————————————

/** config/skill/skills/<分类>.yaml 的一行（category 由文件名决定） */
export type SkillRow = Omit<SkillDef, 'category'> & { category?: SkillCategory };

export interface SkillFile {
  /** 报错用的文件名（相对 config/） */
  file: string;
  category: string;
  rows: SkillRow[];
}

export interface BookRules {
  keyPrefix: string;
  nameSuffix: string;
  volume: number;
  general: { maxDifficulty: number; currency: SkillBookDef['currency']; perDifficulty: number; sale: SkillBookDef['sale']; minRank?: number }[];
  faction: { currency: SkillBookDef['currency']; perDifficulty: number; sale: SkillBookDef['sale']; minRank?: number };
  overrides?: Record<string, { currency: SkillBookDef['currency']; price: number; sale: SkillBookDef['sale']; minRank?: number }>;
  contributionCoinRate: number;
}

export type TrainingRaw = Omit<TrainingConstants, 'starterSkills' | 'starterQueue'>;
export type StarterRaw = Pick<TrainingConstants, 'starterSkills' | 'starterQueue'>;

export interface SkillConfigRaw {
  skillFiles: SkillFile[];
  books: BookRules;
  training: TrainingRaw;
  starter: StarterRaw;
}

/** 构建器上下文：舰船表（取舰级和舰船属性名），物品表、物品来源文件、中文名表（技能书会追加进去） */
export interface SkillBuildContext {
  ships: Record<string, ShipType>;
  items: Record<string, ItemType>;
  itemFile?: Record<string, string>;
  names: Record<string, string>;
}

export interface SkillConfig {
  skills: Record<string, SkillDef>;
  skillBooks: Record<string, SkillBookDef>;
  training: TrainingConstants;
}

const SKILL_DIR = 'skill';
const F_BOOKS = `${SKILL_DIR}/books.yaml`;
const F_TRAINING = `${SKILL_DIR}/training.yaml`;
const F_STARTER = `${SKILL_DIR}/starter.yaml`;

function readYaml<T>(configDir: string, rel: string): T {
  let text: string;
  try {
    text = readFileSync(join(configDir, rel), 'utf8');
  } catch {
    throw new ConfigError(rel, '-', '文件不存在');
  }
  const data = parse(text) as T | null;
  if (data === null || typeof data !== 'object') throw new ConfigError(rel, '-', '文件内容为空或格式不对');
  return data;
}

/** 读 config/skill/ 下的原始配置（不校验）。 */
export function loadSkillConfigRaw(configDir: string): SkillConfigRaw {
  const dir = join(configDir, SKILL_DIR, 'skills');
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort();
  } catch {
    throw new ConfigError(`${SKILL_DIR}/skills`, '-', '目录不存在');
  }
  const skillFiles: SkillFile[] = files.map((f) => {
    const rel = `${SKILL_DIR}/skills/${f}`;
    const rows = (parse(readFileSync(join(dir, f), 'utf8')) ?? []) as SkillRow[];
    if (!Array.isArray(rows)) throw new ConfigError(rel, '-', '文件内容必须是数组');
    return { file: rel, category: f.slice(0, -'.yaml'.length), rows };
  });
  return {
    skillFiles,
    books: readYaml<BookRules>(configDir, F_BOOKS),
    training: readYaml<TrainingRaw>(configDir, F_TRAINING),
    starter: readYaml<StarterRaw>(configDir, F_STARTER),
  };
}

/** 读取并校验技能配置，技能书物品和中文名追加进 ctx.items / ctx.names。 */
export function readSkillConfig(configDir: string, ctx: SkillBuildContext): SkillConfig {
  return buildSkillConfig(loadSkillConfigRaw(configDir), ctx);
}

// ———————————————— 校验 ————————————————

const isInt = (v: unknown): v is number => Number.isInteger(v);
const isPosInt = (v: unknown): v is number => isInt(v) && (v as number) > 0;
const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const inRange = (v: unknown, min: number, max: number): v is number => isInt(v) && (v as number) >= min && (v as number) <= max;

/** 校验一条效果；返回错误说明，合法返回 null。 */
export function checkSkillEffect(e: SkillEffect, ships: Record<string, ShipType>): string | null {
  if (!e || typeof e.stat !== 'string' || !e.stat) return '效果缺少 stat';
  if (e.op !== 'add' && e.op !== 'pct') return `效果 ${e.stat} 的 op 必须是 add 或 pct`;
  if (typeof e.value !== 'number' || !Number.isFinite(e.value) || e.value === 0) return `效果 ${e.stat} 的 value 必须是非零数字`;
  if (e.when !== undefined && (typeof e.when !== 'string' || !e.when)) return `效果 ${e.stat} 的 when 必须是非空字符串`;
  const spec = SKILL_EFFECT_KEYS[e.stat];
  if (spec) {
    if (e.op !== spec.op) return `效果 ${e.stat} 的 op 必须是 ${spec.op}`;
    if (spec.whenRequired && e.when === undefined) return `效果 ${e.stat} 必须写 when（${spec.when!.join(' / ')}）`;
    if (e.when !== undefined) {
      if (!spec.when) return `效果 ${e.stat} 不能写 when`;
      if (!spec.when.includes(e.when)) return `效果 ${e.stat} 的 when “${e.when}” 不合法（${spec.when.join(' / ')}）`;
    }
    return null;
  }
  // 舰船属性：ShipAttributes 的键（含舰船表里出现的）、hpAll、weaponDamage:<尺寸>、weaponTracking:<尺寸>
  const shipAttrs = new Set<string>(SHIP_ATTRIBUTE_KEYS);
  for (const s of Object.values(ships)) for (const k of Object.keys(s.attributes ?? {})) shipAttrs.add(k);
  const weapon = /^weapon(Damage|Tracking):(.+)$/.exec(e.stat);
  const isShipStat = shipAttrs.has(e.stat) || e.stat === 'hpAll' || (!!weapon && (SKILL_WEAPON_SIZES as readonly string[]).includes(weapon[2]));
  if (!isShipStat) return `效果字段 “${e.stat}” 不是舰船属性，也不在技能效果键清单里`;
  if (e.when !== undefined) {
    const classes = new Set<string>(SKILL_SHIP_CLASSES);
    for (const s of Object.values(ships)) classes.add(s.class);
    if (!classes.has(e.when)) return `舰船属性效果 ${e.stat} 的 when “${e.when}” 不是舰级`;
  }
  return null;
}

/** 前置链找环：返回一条环上的技能 key（首尾相同），无环返回 null。 */
export function findPrerequisiteCycle(skills: Record<string, Pick<SkillDef, 'prerequisites'>>): string[] | null {
  const state: Record<string, 1 | 2> = {};
  const stack: string[] = [];
  const visit = (k: string): string[] | null => {
    if (state[k] === 2) return null;
    if (state[k] === 1) return [...stack.slice(stack.indexOf(k)), k];
    state[k] = 1;
    stack.push(k);
    for (const p of skills[k]?.prerequisites ?? []) {
      if (!skills[p.skill]) continue;
      const c = visit(p.skill);
      if (c) return c;
    }
    stack.pop();
    state[k] = 2;
    return null;
  };
  for (const k of Object.keys(skills).sort()) {
    const c = visit(k);
    if (c) return c;
  }
  return null;
}

function checkSkills(raw: SkillConfigRaw, ctx: SkillBuildContext): { skills: Record<string, SkillDef>; fileOf: Record<string, string> } {
  const skills: Record<string, SkillDef> = {};
  const fileOf: Record<string, string> = {};
  for (const { file, category, rows } of raw.skillFiles) {
    if (!(SKILL_CATEGORIES as readonly string[]).includes(category)) {
      throw new ConfigError(file, '-', `文件名必须是技能大类（${SKILL_CATEGORIES.join(' / ')}）`);
    }
    for (const row of rows) {
      const key = row?.key;
      if (!key) throw new ConfigError(file, '-', '缺少 key');
      if (!/^[a-z][a-z0-9_]*$/.test(key)) throw new ConfigError(file, key, 'key 只能用小写字母、数字和下划线');
      if (skills[key]) throw new ConfigError(file, key, `key 重复（另见 ${fileOf[key]}）`);
      if (row.category !== undefined && row.category !== category) throw new ConfigError(file, key, `category 与文件名不一致（${row.category}）`);
      if (typeof row.name !== 'string' || !row.name.trim()) throw new ConfigError(file, key, '缺少中文名 name');
      if (!inRange(row.difficulty, 1, 16)) throw new ConfigError(file, key, `难度系数 D 必须是 1～16 的整数（现为 ${String(row.difficulty)}）`);
      if (!Array.isArray(row.prerequisites)) throw new ConfigError(file, key, 'prerequisites 必须是数组（没有写 []）');
      if (!Array.isArray(row.effects)) throw new ConfigError(file, key, 'effects 必须是数组（没有写 []）');
      for (const e of row.effects) {
        const err = checkSkillEffect(e, ctx.ships);
        if (err) throw new ConfigError(file, key, err);
      }
      for (const u of row.unlocks ?? []) {
        if (!inRange(u?.level, 1, SKILL_MAX_LEVEL)) throw new ConfigError(file, key, `解锁说明的等级必须是 1～${SKILL_MAX_LEVEL}`);
        if (typeof u.text !== 'string' || !u.text.trim()) throw new ConfigError(file, key, '解锁说明 text 不能为空');
      }
      if (row.faction !== undefined) {
        if (!FACTIONS.includes(row.faction)) throw new ConfigError(file, key, `faction “${String(row.faction)}” 不是势力`);
        if (row.minRank === undefined || row.minRank < 1) throw new ConfigError(file, key, '势力路线技能必须写 minRank（至少公民 1）');
      }
      if (row.minRank !== undefined && !inRange(row.minRank, 0, MAX_RANK)) throw new ConfigError(file, key, `minRank 必须是 0～${MAX_RANK}`);
      const { category: _c, ...rest } = row;
      void _c;
      skills[key] = { ...rest, category: category as SkillCategory };
      fileOf[key] = file;
    }
  }
  // 引用存在、等级合法、不重复、不引用自己
  for (const s of Object.values(skills)) {
    const seen = new Set<string>();
    for (const p of s.prerequisites) {
      if (!p || typeof p.skill !== 'string') throw new ConfigError(fileOf[s.key], s.key, '前置写法应为 { skill, level }');
      if (p.skill === s.key) throw new ConfigError(fileOf[s.key], s.key, '前置不能是自己');
      if (!skills[p.skill]) throw new ConfigError(fileOf[s.key], s.key, `前置引用了不存在的技能 “${p.skill}”`);
      if (!inRange(p.level, 1, SKILL_MAX_LEVEL)) throw new ConfigError(fileOf[s.key], s.key, `前置 ${p.skill} 的等级必须是 1～${SKILL_MAX_LEVEL}`);
      if (seen.has(p.skill)) throw new ConfigError(fileOf[s.key], s.key, `前置 ${p.skill} 重复`);
      seen.add(p.skill);
    }
  }
  const cycle = findPrerequisiteCycle(skills);
  if (cycle) throw new ConfigError(fileOf[cycle[0]], cycle[0], `前置链有环：${cycle.join(' → ')}`);
  return { skills, fileOf };
}

function checkBooks(raw: SkillConfigRaw, skills: Record<string, SkillDef>, ctx: SkillBuildContext): Record<string, SkillBookDef> {
  const r = raw.books;
  const f = F_BOOKS;
  if (typeof r.keyPrefix !== 'string' || !/^[a-z][a-z0-9_]*$/.test(r.keyPrefix)) throw new ConfigError(f, 'keyPrefix', '必须是小写字母开头的 key 前缀');
  if (typeof r.nameSuffix !== 'string') throw new ConfigError(f, 'nameSuffix', '必须是字符串');
  if (!isPosNum(r.volume)) throw new ConfigError(f, 'volume', '体积必须是正数');
  if (!isPosNum(r.contributionCoinRate)) throw new ConfigError(f, 'contributionCoinRate', '必须是正数');
  const checkRule = (where: string, x: { currency: unknown; sale: unknown; minRank?: unknown }): void => {
    if (!BOOK_CURRENCIES.includes(x.currency as SkillBookDef['currency'])) throw new ConfigError(f, where, `currency 必须是 ${BOOK_CURRENCIES.join(' / ')}`);
    if (!BOOK_SALES.includes(x.sale as SkillBookDef['sale'])) throw new ConfigError(f, where, `sale 必须是 ${BOOK_SALES.join(' / ')}`);
    if (x.minRank !== undefined && !inRange(x.minRank, 0, MAX_RANK)) throw new ConfigError(f, where, `minRank 必须是 0～${MAX_RANK}`);
  };
  if (!Array.isArray(r.general) || !r.general.length) throw new ConfigError(f, 'general', '通用技能书定价档不能为空');
  let prev = 0;
  for (const g of r.general) {
    checkRule('general', g);
    if (!inRange(g.maxDifficulty, 1, 16) || g.maxDifficulty <= prev) throw new ConfigError(f, 'general', 'maxDifficulty 必须在 1～16 且逐档递增');
    if (!isPosInt(g.perDifficulty)) throw new ConfigError(f, 'general', 'perDifficulty 必须是正整数');
    prev = g.maxDifficulty;
  }
  if (prev !== 16) throw new ConfigError(f, 'general', '最后一档的 maxDifficulty 必须是 16（覆盖全部技能）');
  checkRule('faction', r.faction ?? ({} as BookRules['faction']));
  if (!isPosInt(r.faction.perDifficulty)) throw new ConfigError(f, 'faction', 'perDifficulty 必须是正整数');
  for (const [k, o] of Object.entries(r.overrides ?? {})) {
    if (!skills[k]) throw new ConfigError(f, k, 'overrides 引用了不存在的技能');
    checkRule(k, o);
    if (!isPosInt(o.price)) throw new ConfigError(f, k, 'price 必须是正整数');
  }

  const books: Record<string, SkillBookDef> = {};
  for (const s of Object.values(skills).sort((a, b) => (a.key < b.key ? -1 : 1))) {
    const key = `${r.keyPrefix}${s.key}`;
    const o = r.overrides?.[s.key];
    let def: SkillBookDef;
    if (o) {
      def = { key, skill: s.key, currency: o.currency, price: o.price, sale: o.sale, ...(o.minRank !== undefined ? { minRank: o.minRank } : {}) };
    } else if (s.faction) {
      const fr = r.faction;
      def = { key, skill: s.key, currency: fr.currency, price: fr.perDifficulty * s.difficulty, sale: fr.sale, minRank: Math.max(fr.minRank ?? 0, s.minRank ?? 0) };
    } else {
      const g = r.general.find((x) => s.difficulty <= x.maxDifficulty)!;
      def = { key, skill: s.key, currency: g.currency, price: g.perDifficulty * s.difficulty, sale: g.sale, ...(g.minRank !== undefined ? { minRank: g.minRank } : {}) };
    }
    if (ctx.items[key]) throw new ConfigError(f, key, '技能书物品 key 与已有物品重复');
    books[key] = def;
    ctx.items[key] = {
      key,
      category: 'skillbook',
      volume: r.volume,
      basePrice: def.currency === 'coins' ? def.price : Math.round(def.price * r.contributionCoinRate),
      stackable: true,
      icon: `技能书_${SKILL_CATEGORY_NAME[s.category]}`,
      // NPC 商店卖技能书走 SkillBookBuy（S05），不进 NPC 市场挂单；NPC 不收购技能书（《经济与产业设计》5.6）
      npcTrade: 'none',
      // 技能书可以在市场交易（1.5）
      tradable: true,
    };
    if (ctx.itemFile) ctx.itemFile[key] = f;
    ctx.names[key] ??= `${s.name}${r.nameSuffix}`;
  }
  return books;
}

function checkSourceRule(k: string, x: TrainingSourceRule): void {
  const f = F_TRAINING;
  const where = `sources.${k}`;
  if (!x || typeof x !== 'object') throw new ConfigError(f, where, '必须是对象');
  const has = x.amount !== undefined || x.perTier !== undefined || x.range !== undefined;
  if (!has) throw new ConfigError(f, where, '至少要有 amount、perTier、range 之一');
  if (x.amount !== undefined && !isPosInt(x.amount)) throw new ConfigError(f, where, 'amount 必须是正整数');
  if (x.perTier !== undefined && (!Array.isArray(x.perTier) || !x.perTier.length || !x.perTier.every(isPosInt))) throw new ConfigError(f, where, 'perTier 必须是正整数数组');
  if (x.per !== undefined && (!isPosNum(x.per) || x.amount === undefined)) throw new ConfigError(f, where, 'per 必须是正数，且要和 amount 一起写');
  if (x.range !== undefined && (!isPosInt(x.range.min) || !isPosInt(x.range.max) || x.range.min > x.range.max)) throw new ConfigError(f, where, 'range 必须是 min ≤ max 的正整数');
  if (x.dailyCap !== undefined && !isPosInt(x.dailyCap)) throw new ConfigError(f, where, 'dailyCap 必须是正整数');
}

function checkTraining(raw: SkillConfigRaw, skills: Record<string, SkillDef>): TrainingConstants {
  const t = raw.training;
  const f = F_TRAINING;
  if (!isPosInt(t.levelBase)) throw new ConfigError(f, 'levelBase', '必须是正整数');
  if (!isInt(t.levelMult) || t.levelMult < 2) throw new ConfigError(f, 'levelMult', '必须是 ≥ 2 的整数');
  if (!isPosInt(t.realtimePerHour)) throw new ConfigError(f, 'realtimePerHour', '必须是正整数');
  const nb = t.newbieBoost;
  if (!nb || !isPosInt(nb.days) || !isPosNum(nb.mult) || nb.mult < 1 || !inRange(nb.maxDifficulty, 1, 16) || !inRange(nb.maxLevel, 1, SKILL_MAX_LEVEL)) {
    throw new ConfigError(f, 'newbieBoost', 'days 正整数、mult ≥ 1、maxDifficulty 1～16、maxLevel 1～5');
  }
  if (!isPosInt(t.idleCapHours)) throw new ConfigError(f, 'idleCapHours', '必须是正整数');
  if (t.queueMax !== SKILL_QUEUE_MAX) throw new ConfigError(f, 'queueMax', `必须与 SKILL_QUEUE_MAX（${SKILL_QUEUE_MAX}）一致`);
  if (!isPosInt(t.weeklyEarnCap)) throw new ConfigError(f, 'weeklyEarnCap', '必须是正整数');
  if (!isPosInt(t.reserveCap) || t.reserveCap < t.weeklyEarnCap) throw new ConfigError(f, 'reserveCap', '必须是正整数且不小于周上限');
  const p = t.purchase;
  if (!p || !isPosInt(p.weeklyCap) || !Array.isArray(p.tiers) || !p.tiers.length) throw new ConfigError(f, 'purchase', 'weeklyCap 正整数，tiers 不能为空');
  let upTo = 0;
  for (const tier of p.tiers) {
    if (!isPosInt(tier.upTo) || tier.upTo <= upTo || !isPosInt(tier.price)) throw new ConfigError(f, 'purchase', 'tiers 的 upTo 必须逐档递增、price 为正整数');
    upTo = tier.upTo;
  }
  if (upTo !== p.weeklyCap) throw new ConfigError(f, 'purchase', '最后一档 upTo 必须等于 weeklyCap');
  const st = t.starter;
  if (!st || !isPosInt(st.perServerDay) || !isPosInt(st.cap) || st.cap < st.perServerDay || !inRange(st.maxDifficulty, 1, 16) || !inRange(st.maxLevel, 1, SKILL_MAX_LEVEL)) {
    throw new ConfigError(f, 'starter', 'perServerDay、cap 为正整数且 cap ≥ perServerDay，maxDifficulty 1～16，maxLevel 1～5');
  }
  const c = t.catchup;
  if (!c || !isPosNum(c.medianRatio) || c.medianRatio >= 1 || !isPosNum(c.earnCapMult) || !isPosNum(c.priceMult)) {
    throw new ConfigError(f, 'catchup', 'medianRatio 在 (0, 1)，earnCapMult、priceMult 为正数');
  }
  if (!t.sources || typeof t.sources !== 'object') throw new ConfigError(f, 'sources', '缺少游玩积累来源');
  for (const [k, rule] of Object.entries(t.sources)) {
    if (!(k in TRAINING_SOURCE_SET)) throw new ConfigError(f, `sources.${k}`, '不是训练点来源（shared/src/skills/types.ts 的 TrainingSource）');
    checkSourceRule(k, rule);
  }

  // 起步技能（6.1）
  const fs = F_STARTER;
  const s = raw.starter;
  const checkList = (where: string, list: { skill: string; level: number }[]): void => {
    if (!Array.isArray(list)) throw new ConfigError(fs, where, '必须是数组');
    const seen = new Set<string>();
    for (const x of list) {
      const sk = skills[x?.skill];
      if (!sk) throw new ConfigError(fs, where, `引用了不存在的技能 “${String(x?.skill)}”`);
      if (sk.faction) throw new ConfigError(fs, where, `起步技能不能是势力路线技能（${x.skill}）`);
      if (!inRange(x.level, 1, SKILL_MAX_LEVEL)) throw new ConfigError(fs, where, `${x.skill} 的等级必须是 1～5`);
      if (seen.has(x.skill)) throw new ConfigError(fs, where, `${x.skill} 重复`);
      seen.add(x.skill);
    }
  };
  if (!s?.starterSkills) throw new ConfigError(fs, 'starterSkills', '缺少起步技能');
  checkList('common', s.starterSkills.common);
  for (const bg of Object.keys(s.starterSkills.byBackground ?? {})) {
    if (!(SKILL_BACKGROUNDS as readonly string[]).includes(bg)) throw new ConfigError(fs, `byBackground.${bg}`, `不是背景（${SKILL_BACKGROUNDS.join(' / ')}）`);
  }
  for (const bg of SKILL_BACKGROUNDS) {
    const list = s.starterSkills.byBackground?.[bg];
    if (!list) throw new ConfigError(fs, `byBackground.${bg}`, '缺少该背景的起步技能');
    checkList(`byBackground.${bg}`, list);
    // 共有 + 背景合起来，每个技能的前置都已满足
    const levels: Record<string, number> = {};
    for (const x of [...s.starterSkills.common, ...list]) levels[x.skill] = Math.max(levels[x.skill] ?? 0, x.level);
    for (const k of Object.keys(levels)) {
      for (const pre of skills[k].prerequisites) {
        if ((levels[pre.skill] ?? 0) < pre.level) throw new ConfigError(fs, `byBackground.${bg}`, `${k} 的前置 ${pre.skill} ${pre.level} 没有满足`);
      }
    }
  }
  // 推荐队列：按“前置已达到，或已排在本项之前”（1.6）逐项检查，起点是所有背景共有的起步技能
  if (s.starterQueue !== undefined) {
    if (!Array.isArray(s.starterQueue) || s.starterQueue.length > SKILL_QUEUE_MAX) throw new ConfigError(fs, 'starterQueue', `必须是不超过 ${SKILL_QUEUE_MAX} 项的数组`);
    const lv: Record<string, number> = {};
    for (const x of s.starterSkills.common) lv[x.skill] = x.level;
    for (const [i, x] of s.starterQueue.entries()) {
      const where = `starterQueue[${i}]`;
      const sk = skills[x?.skill];
      if (!sk) throw new ConfigError(fs, where, `引用了不存在的技能 “${String(x?.skill)}”`);
      if (sk.faction) throw new ConfigError(fs, where, `不能是势力路线技能（${x.skill}）`);
      if (!inRange(x.level, 1, SKILL_MAX_LEVEL)) throw new ConfigError(fs, where, `${x.skill} 的等级必须是 1～5`);
      if ((lv[x.skill] ?? 0) < x.level - 1) throw new ConfigError(fs, where, `${x.skill} ${x.level} 之前要先排 ${x.level - 1} 级`);
      for (const pre of sk.prerequisites) {
        if ((lv[pre.skill] ?? 0) < pre.level) throw new ConfigError(fs, where, `${x.skill} 的前置 ${pre.skill} ${pre.level} 没有达到也没有排在前面`);
      }
      lv[x.skill] = Math.max(lv[x.skill] ?? 0, x.level);
    }
  }
  return { ...t, starterSkills: s.starterSkills, ...(s.starterQueue ? { starterQueue: s.starterQueue } : {}) };
}

/** 校验原始配置并生成 skills、skillBooks、training；技能书物品和中文名追加进 ctx。 */
export function buildSkillConfig(raw: SkillConfigRaw, ctx: SkillBuildContext): SkillConfig {
  const { skills } = checkSkills(raw, ctx);
  const training = checkTraining(raw, skills);
  const skillBooks = checkBooks(raw, skills, ctx);
  return { skills, skillBooks, training };
}
