import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { FactionKey, Fitting, ImplantSpec, ItemType, ModuleType, RouteKey, ShipType, SkillDef, SkillRequirement } from '@xj/shared/config/types';
import { FACTIONS } from '@xj/shared/config/types';
import { moduleSizeAllowed } from '@xj/shared/formulas/fitting';
import { ConfigError } from '../configBuilder';

/**
 * M4 任务 4（舰船与装备补齐）的构建校验和派生（configBuilder 在技能表读完之后调用一次）：
 * - 舰船、模块的 M4 字段：科技等级、低一级成品、专属（势力 / 路线 / 爵位档）、职能标签、机制参数、技能需求（技能表为空时跳过技能引用校验）；
 * - 标准装配的改装件（尺寸、改装容量）、舱位物品（无人机舱容量和带宽、机库中队、部署舱、无人舰舱）、职能限制、同类限装、专属装备只装本路线专属舰；
 * - 物品：模块图标 / 体积覆盖、专属物品标势力、专属蓝图绑定（不可交易）；
 * - 植入体（config/itemType/implant/*.yaml，物品分类 implant）。
 */

/** 路线 → 势力（《舰船装配与战斗设计》4.2）。 */
export const ROUTE_FACTION: Record<RouteKey, FactionKey> = {
  tiebi: 'xuanqiong',
  yinglei: 'xuanqiong',
  huidun: 'yaoguang',
  xiangwei: 'yaoguang',
  huoti: 'oseria',
  chongqun: 'oseria',
  qianwang: 'nomos',
  zhixie: 'nomos',
};
const GRADES = ['std', 'imp', 'adv', 'anc', 'faction'];
const LIMIT_GROUPS = ['propulsion', 'cloak', 'damageControl', 'interdictionField', 'jumpDrive'];
/** 采集船（harvestOnly）武器槽能装的模块族：采集器、打捞器、牵引光束（《舰船与装备清单》1.2） */
export const HARVEST_ONLY_FAMILIES = ['miner', 'salvager', 'tractorBeam'];

interface ImplantRow extends ImplantSpec {
  key: string;
  icon: string;
  basePrice: number;
  faction?: FactionKey;
  bound?: boolean;
}

export interface M4EquipmentCtx {
  ships: Record<string, ShipType>;
  modules: Record<string, ModuleType>;
  fittings: Record<string, Fitting>;
  items: Record<string, ItemType>;
  itemFile: Record<string, string>;
  productFile: Record<string, string>;
  fittingFile: (key: string) => string;
  names: Record<string, string>;
  skills: Record<string, SkillDef>;
}

const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function checkSkills(file: string, key: string, reqs: SkillRequirement[] | undefined, skills: Record<string, SkillDef>): void {
  if (reqs === undefined) return;
  if (!Array.isArray(reqs)) throw new ConfigError(file, key, 'requiredSkills 必须是数组');
  const seen = new Set<string>();
  for (const r of reqs) {
    if (!r || typeof r.skill !== 'string' || !Number.isInteger(r.level) || r.level < 1 || r.level > 5) throw new ConfigError(file, key, 'requiredSkills 每项写成 { skill, level }，等级 1～5');
    if (seen.has(r.skill)) throw new ConfigError(file, key, `requiredSkills 里 ${r.skill} 重复`);
    seen.add(r.skill);
    // 技能表为空（任务 2 未合入）时跳过引用校验
    if (Object.keys(skills).length && !skills[r.skill]) throw new ConfigError(file, key, `技能需求引用了不存在的技能 “${r.skill}”`);
  }
}

function checkParams(file: string, key: string, params: Record<string, number> | undefined, mechanics: string[] | undefined): void {
  if (params !== undefined) {
    if (!params || typeof params !== 'object') throw new ConfigError(file, key, 'params 必须是对象');
    for (const [k, v] of Object.entries(params)) if (!isNum(v)) throw new ConfigError(file, key, `params.${k} 必须是数字`);
  }
  if (mechanics !== undefined && (!Array.isArray(mechanics) || mechanics.some((m) => typeof m !== 'string' || !m))) throw new ConfigError(file, key, 'mechanics 必须是非空字符串数组');
}

function checkExclusive(file: string, key: string, o: { faction?: FactionKey; route?: RouteKey; rankRequired?: number }, needRoute: boolean): void {
  if (o.faction !== undefined && !FACTIONS.includes(o.faction)) throw new ConfigError(file, key, `faction “${o.faction}” 不是四大势力之一`);
  if (o.route !== undefined) {
    if (!ROUTE_FACTION[o.route]) throw new ConfigError(file, key, `route “${o.route}” 不是八条路线之一`);
    if (ROUTE_FACTION[o.route] !== o.faction) throw new ConfigError(file, key, `路线 ${o.route} 属于 ${ROUTE_FACTION[o.route]}，faction 写的是 ${o.faction}`);
  }
  if (needRoute && o.faction && !o.route) throw new ConfigError(file, key, '专属舰必须写 route');
  if (o.rankRequired !== undefined && (!Number.isInteger(o.rankRequired) || o.rankRequired < 0 || o.rankRequired > 7)) throw new ConfigError(file, key, 'rankRequired 是爵位级 0～7');
  if (o.route && o.rankRequired === undefined) throw new ConfigError(file, key, '专属物品必须写 rankRequired（随哪一级专属舰蓝图发放）');
}

/** 读 config/skill 一类目录时用：目录下（含子目录）所有 .yaml 文件。 */
function yamlFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const f of readdirSync(dir).sort()) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) out.push(...yamlFiles(p));
    else if (f.endsWith('.yaml')) out.push(p);
  }
  return out;
}

export function applyM4Equipment(configDir: string, ctx: M4EquipmentCtx): void {
  const { ships, modules, fittings, items, itemFile, productFile, names, skills } = ctx;

  // —— 舰船 ——
  for (const s of Object.values(ships)) {
    const file = productFile[s.key];
    if (!Array.isArray(s.bonuses)) throw new ConfigError(file, s.key, 'bonuses 必须是数组（没有加成写 []）');
    if (s.grade !== undefined && !GRADES.includes(s.grade)) throw new ConfigError(file, s.key, `grade “${s.grade}” 不合法`);
    if (s.upgradeOf !== undefined && !ships[s.upgradeOf]) throw new ConfigError(file, s.key, `upgradeOf 引用了不存在的舰船 “${s.upgradeOf}”`);
    checkSkills(file, s.key, s.requiredSkills, skills);
    checkExclusive(file, s.key, s, true);
    checkParams(file, s.key, s.params, s.mechanics);
    if (s.roles !== undefined && (!Array.isArray(s.roles) || s.roles.some((r) => typeof r !== 'string'))) throw new ConfigError(file, s.key, 'roles 必须是字符串数组');
    for (const k of ['scanStrength', 'warpStability', 'rigCapacity', 'droneBay', 'droneBandwidth', 'hangarSlots', 'deployBay', 'hatchBay', 'uavBay', 'intrusionStrength'] as const) {
      const v = s.attributes[k];
      if (v !== undefined && !(isNum(v) && v >= 0)) throw new ConfigError(file, s.key, `attributes.${k} 必须是非负数`);
    }
    for (const [h, v] of Object.entries(s.holds ?? {})) if (!isPosNum(v)) throw new ConfigError(file, s.key, `holds.${h} 必须是正数`);
  }

  // —— 模块 ——
  for (const m of Object.values(modules)) {
    const file = productFile[m.key];
    if (m.grade !== undefined && !GRADES.includes(m.grade)) throw new ConfigError(file, m.key, `grade “${m.grade}” 不合法`);
    if (m.upgradeOf !== undefined && !modules[m.upgradeOf]) throw new ConfigError(file, m.key, `upgradeOf 引用了不存在的模块 “${m.upgradeOf}”`);
    if ((m.grade === 'imp' || m.grade === 'adv' || m.grade === 'faction') && !m.upgradeOf) throw new ConfigError(file, m.key, `${m.grade} 必须写 upgradeOf（低一级成品 / 对应的标准型）`);
    if (m.limitGroup !== undefined && !LIMIT_GROUPS.includes(m.limitGroup)) throw new ConfigError(file, m.key, `limitGroup “${m.limitGroup}” 不合法`);
    if (m.skillFreeOn !== undefined) for (const k of m.skillFreeOn) if (!ships[k]) throw new ConfigError(file, m.key, `skillFreeOn 引用了不存在的舰船 “${k}”`);
    checkSkills(file, m.key, m.requiredSkills, skills);
    checkExclusive(file, m.key, m, false);
    checkParams(file, m.key, m.params, m.mechanics);
    if (m.slotType === 'bay') {
      if (!m.bay || !['drone', 'hangar', 'deploy'].includes(m.bay)) throw new ConfigError(file, m.key, '舱位物品（slotType = bay）必须写 bay：drone / hangar / deploy');
    } else if (m.bay) throw new ConfigError(file, m.key, '只有 slotType = bay 的物品能写 bay');
    if (m.slotType === 'rig') {
      if (!isPosNum(m.rigCost)) throw new ConfigError(file, m.key, '改装件必须写正数 rigCost');
      if (m.size !== 'S' && m.size !== 'M' && m.size !== 'L') throw new ConfigError(file, m.key, '改装件尺寸只有小、中、大');
    }
    if (m.harvest?.kind !== undefined && !['ore', 'deep', 'ice', 'gas'].includes(m.harvest.kind)) throw new ConfigError(file, m.key, 'harvest.kind 必须是 ore / deep / ice / gas');
    if (m.volume !== undefined && !isPosNum(m.volume)) throw new ConfigError(file, m.key, 'volume 必须是正数');
  }

  // —— 标准装配：改装件、舱位、职能、同类限装、专属装备 ——
  for (const fit of Object.values(fittings)) {
    const file = ctx.fittingFile(fit.key);
    const ship = ships[fit.shipType];
    const roles = new Set(ship.roles ?? []);
    const groups: Record<string, number> = {};
    for (const key of fit.modules) {
      const m = modules[key];
      if (m.slotType === 'rig' || m.slotType === 'bay') throw new ConfigError(file, fit.key, `${key} 是${m.slotType === 'rig' ? '改装件' : '舱位物品'}，要写在 ${m.slotType === 'rig' ? 'rigs' : 'bays'} 里`);
      if (m.requiresRole && !m.requiresRole.some((r) => roles.has(r))) throw new ConfigError(file, fit.key, `${key} 只能装在职能为 ${m.requiresRole.join(' / ')} 的舰体上`);
      if (m.forbidRole && m.forbidRole.some((r) => roles.has(r))) throw new ConfigError(file, fit.key, `${key} 不能装在职能为 ${m.forbidRole.join(' / ')} 的舰体上`);
      if (m.limitGroup && (groups[m.limitGroup] = (groups[m.limitGroup] ?? 0) + 1) > 1) throw new ConfigError(file, fit.key, `${m.limitGroup} 类模块限装 1 个`);
      if (m.route && m.route !== ship.route) throw new ConfigError(file, fit.key, `路线专属装备 ${key}（${m.route}）只能装在该路线的专属舰上`);
      if (ship.harvestOnly && m.slotType === 'weapon' && !HARVEST_ONLY_FAMILIES.includes(m.family)) throw new ConfigError(file, fit.key, `采集船 ${ship.key} 的武器槽只能装采集器、打捞器、牵引光束`);
    }
    const rigs = fit.rigs ?? [];
    if (!Array.isArray(rigs)) throw new ConfigError(file, fit.key, 'rigs 必须是数组');
    if (rigs.length > ship.slots.rig) throw new ConfigError(file, fit.key, `改装件装了 ${rigs.length} 个，舰船只有 ${ship.slots.rig} 个改装件槽`);
    let rigCost = 0;
    for (const key of rigs) {
      const m = modules[key];
      if (!m) throw new ConfigError(file, fit.key, `rigs 引用了不存在的模块 “${key}”`);
      if (m.slotType !== 'rig') throw new ConfigError(file, fit.key, `${key} 不是改装件`);
      if (!moduleSizeAllowed(ship, m)) throw new ConfigError(file, fit.key, `改装件 ${key} 的尺寸 ${m.size} 不适合 ${ship.class}`);
      rigCost += m.rigCost ?? 0;
    }
    const cap = ship.attributes.rigCapacity;
    if (cap !== undefined && rigCost > cap) throw new ConfigError(file, fit.key, `改装件占用 ${rigCost} 超过改装容量 ${cap}`);
    const bay = { drone: 0, bandwidth: 0, hangar: 0, deploy: 0, uav: 0 };
    for (const [key, n] of Object.entries(fit.bays ?? {})) {
      if (!Number.isInteger(n) || n <= 0) throw new ConfigError(file, fit.key, `bays.${key} 的数量必须是正整数`);
      const uav = ships[key];
      if (uav) {
        if (!uav.npcOnly || uav.route !== ship.route) throw new ConfigError(file, fit.key, `bays 里只能放本路线的无人舰（${key}）`);
        bay.uav += n;
        continue;
      }
      const m = modules[key];
      if (!m) throw new ConfigError(file, fit.key, `bays 引用了不存在的物品 “${key}”`);
      if (m.slotType !== 'bay') throw new ConfigError(file, fit.key, `${key} 不是舱位物品`);
      if (m.route && m.route !== ship.route) throw new ConfigError(file, fit.key, `路线专属物品 ${key} 只能放在该路线的专属舰上`);
      if (m.requiresRole && !m.requiresRole.some((r) => roles.has(r))) throw new ConfigError(file, fit.key, `${key} 只能放在职能为 ${m.requiresRole.join(' / ')} 的舰体上`);
      const vol = (m.volume ?? 0) * n;
      if (m.bay === 'drone') {
        bay.drone += vol;
        bay.bandwidth += (m.params?.bandwidth ?? 0) * Math.min(n, 5);
      } else if (m.bay === 'hangar') bay.hangar += n;
      else bay.deploy += vol;
    }
    const a = ship.attributes;
    if (bay.drone > (a.droneBay ?? 0)) throw new ConfigError(file, fit.key, `无人机 ${bay.drone} m³ 超过无人机舱 ${a.droneBay ?? 0} m³`);
    if (bay.bandwidth > (a.droneBandwidth ?? 0)) throw new ConfigError(file, fit.key, `放出 5 架无人机的带宽 ${bay.bandwidth} 超过控制带宽 ${a.droneBandwidth ?? 0}`);
    if (bay.hangar > (a.hangarSlots ?? 0) * 6) throw new ConfigError(file, fit.key, `舰载机 ${bay.hangar} 架超过机库 ${a.hangarSlots ?? 0} 个中队 × 6 架`);
    if (bay.deploy > (a.deployBay ?? 0)) throw new ConfigError(file, fit.key, `部署件 ${bay.deploy} m³ 超过部署舱 ${a.deployBay ?? 0} m³`);
    if (bay.uav > (a.uavBay ?? 0)) throw new ConfigError(file, fit.key, `无人舰 ${bay.uav} 艘超过无人舰舱上限 ${a.uavBay ?? 0}`);
  }

  // —— 物品：图标、体积覆盖；专属物品标势力；专属蓝图绑定 ——
  for (const m of Object.values(modules)) {
    const it = items[m.key];
    if (m.icon) it.icon = m.icon;
    if (m.volume !== undefined) it.volume = m.volume;
    if (m.faction) it.faction = m.faction;
  }
  for (const s of Object.values(ships)) if (s.faction) items[s.key].faction = s.faction;
  for (const it of Object.values(items)) {
    if (it.category !== 'blueprint' || !it.blueprintOf) continue;
    const p = ships[it.blueprintOf] ?? modules[it.blueprintOf];
    // 专属舰、路线专属装备的蓝图按爵位发放、绑定角色，不能交易（《经济与产业设计》4.8）
    if (p && (p as { route?: string }).route) {
      it.tradable = false;
      it.faction = p.faction;
    }
  }

  // —— 植入体 ——
  for (const path of yamlFiles(join(configDir, 'itemType', 'implant'))) {
    const file = `itemType/implant/${path.split(/[\\/]/).pop()}`;
    const rows = (parse(readFileSync(path, 'utf8')) ?? []) as ImplantRow[];
    if (!Array.isArray(rows)) throw new ConfigError(file, '-', '文件内容必须是数组');
    for (const r of rows) {
      if (!r.key) throw new ConfigError(file, '-', '缺少 key');
      if (items[r.key]) throw new ConfigError(file, r.key, 'key 与已有物品重复');
      if (!Number.isInteger(r.slot) || r.slot < 1 || r.slot > 6) throw new ConfigError(file, r.key, '槽位 slot 是 1～6');
      if (!['basic', 'refined', 'superior'].includes(r.grade)) throw new ConfigError(file, r.key, 'grade 必须是 basic / refined / superior');
      if (!Number.isInteger(r.neuralLevel) || r.neuralLevel < 1 || r.neuralLevel > 5) throw new ConfigError(file, r.key, 'neuralLevel 是 1～5');
      if (!isPosNum(r.basePrice)) throw new ConfigError(file, r.key, '基准价必须是正数');
      if (!Array.isArray(r.effects) || !r.effects.length || r.effects.some((e) => typeof e.stat !== 'string' || !isNum(e.value))) throw new ConfigError(file, r.key, 'effects 每项写成 { stat, value }');
      if (typeof r.lostOnDeath !== 'boolean') throw new ConfigError(file, r.key, '必须写 lostOnDeath');
      if (!isNum(r.dropChance) || r.dropChance < 0 || r.dropChance > 1) throw new ConfigError(file, r.key, 'dropChance 在 0～1');
      if (r.faction !== undefined && !FACTIONS.includes(r.faction)) throw new ConfigError(file, r.key, `faction “${r.faction}” 不合法`);
      if (r.setBonus && (r.slot !== 6 || !r.set)) throw new ConfigError(file, r.key, '只有 6 号槽套装核心能写 setBonus');
      const implant: ImplantSpec = {
        slot: r.slot,
        grade: r.grade,
        neuralLevel: r.neuralLevel,
        effects: r.effects,
        ...(r.set ? { set: r.set } : {}),
        ...(r.setBonus ? { setBonus: r.setBonus } : {}),
        lostOnDeath: r.lostOnDeath,
        dropChance: r.dropChance,
      };
      items[r.key] = {
        key: r.key,
        category: 'implant',
        volume: 1,
        basePrice: r.basePrice,
        stackable: true,
        icon: r.icon,
        npcTrade: 'none',
        tradable: !r.bound,
        implant,
        ...(r.faction ? { faction: r.faction } : {}),
      };
      itemFile[r.key] = file;
      if (!names[r.key]) throw new ConfigError(file, r.key, '缺少中文名称');
    }
  }
  // 学识类植入体要有 training.speed（任务 5 按它算训练速度）
  for (const it of Object.values(items)) {
    if (it.implant?.slot === 1 && !it.implant.effects.some((e) => e.stat === 'training.speed')) throw new ConfigError(itemFile[it.key], it.key, '学识类植入体必须有 training.speed 效果');
  }
}
