import {techText} from '@xj/shared/tech/spec';
import {statLine} from '@xj/shared/tech/display';
import type { ShipMountedItemView } from '@xj/shared/asset/types';
import type { ConfigPack, Modifier, ShipAttributes } from '@xj/shared/config/types';
import { FACTION_NAME } from '@xj/shared/config/types';
import { depositKind } from '@xj/shared/resource/config';

/**
 * “查看信息”窗口的内容（《操作与界面设计》3.7、3.11 查看信息）：按页签分组的属性表，纯函数，测试直接用。
 * 类型配置与可见的实例数据一起生成页签，没有内容的页签不出现。
 */

export interface InfoSection {
  key: string;
  title: string;
  rows: [string, string][];
}

type Pack = Pick<ConfigPack, 'items' | 'modules' | 'ships' | 'names' | 'recipes' | 'skills' | 'fusion' | 'resourceCatalog'>
  & Partial<Pick<ConfigPack, 'skillBooks' | 'itemDescriptions'>>;

export interface ItemInfoInstance {
  ownerName?: string;
  createdAt?: number;
  bound?: boolean;
  mounted?: readonly ShipMountedItemView[];
}

export const CATEGORY_NAME: Record<string, string> = {
  ship: '舰船',
  module: '模块',
  ore: '矿石',
  mineral: '矿物',
  material: '材料',
  blueprint: '蓝图原件',
  crate: '密封货箱',
  skillbook: '技能书',
  implant: '植入体',
  planetary: '行星产品',
  structureKit: '建筑套件',
};

export function rawResourceLabel(typeKey: string, p: Pick<ConfigPack, 'resourceCatalog'>): string | undefined {
  if (!p.resourceCatalog) return undefined;
  const kind = depositKind(p.resourceCatalog, typeKey);
  if (kind === 'ice') return '冰块';
  if (kind === 'gas') return '气体';
  return undefined;
}

export const SHIP_CLASS_NAME: Record<string, string> = {
  frigate: '护卫舰',
  destroyer: '驱逐舰',
  cruiser: '巡洋舰',
  industrial: '工业舰',
  mining: '采矿舰',
  battlecruiser: '战列巡洋舰',
  battleship: '战列舰',
  carrier: '航母',
  dreadnought: '无畏舰',
  supercarrier: '超级航母',
  titan: '超级无畏舰',
  transport: '运输舰',
  freighter: '货舰',
  miningCapital: '矿业母舰',
  capsule: '逃生舱',
};

export const SLOT_TYPE_NAME: Record<string, string> = { weapon: '武器槽', active: '主动槽', passive: '被动槽', rig: '改装件槽', bay: '舱位' };
export const GRADE_NAME: Record<string, string> = { std: '标准型', imp: '改进型', adv: '先进型', anc: '远古科技型', faction: '派系型' };
const NPC_TRADE: Record<string, string> = { buySell: 'NPC 可买可卖', buyOnly: 'NPC 只收购', none: 'NPC 不经营' };

/** 舰船属性：键 → [名称, 单位] */
export const SHIP_ATTR: [keyof ShipAttributes, string, string][] = [
  ['shieldHp', '护盾', 'HP'],
  ['shieldRechargeTime', '护盾回充时间', 's'],
  ['armorHp', '装甲', 'HP'],
  ['structureHp', '结构', 'HP'],
  ['energyMax', '能量容量', ''],
  ['energyRegen', '能量回充', '/s'],
  ['maxSpeed', '最大速度', 'm/s'],
  ['mass', '质量', 'kg'],
  ['agility', '灵活度', ''],
  ['alignTime', '对准时间', 's'],
  ['warpSpeed', '跃迁速度', 'AU/s'],
  ['lockRange', '锁定距离', 'm'],
  ['lockTimeBase', '基础锁定时间', 's'],
  ['maxLocks', '最大锁定数', ''],
  ['signature', '信号半径', 'm'],
  ['cpu', 'CPU', ''],
  ['power', '能源', ''],
  ['cargo', '货舱', 'm³'],
  ['scanStrength', '扫描强度', ''],
  ['warpStability', '跃迁稳定度', ''],
  ['rigCapacity', '改装容量', ''],
  ['droneBay', '无人机舱', 'm³'],
  ['droneBandwidth', '无人机带宽', ''],
  ['hangarSlots', '舰载机中队', ''],
  ['deployBay', '部署舱', 'm³'],
  ['hatchBay', '孵化舱', ''],
  ['uavBay', '无人舰上限', ''],
  ['intrusionStrength', '入侵强度', ''],
];

const HOLD_NAME: Record<string, string> = { ore: '矿舱', ice: '冰舱', gas: '气舱', fuel: '燃料舱', biomass: '生物质舱', transfer: '中转舱' };

const num = (n: number): string => (Number.isInteger(n) ? n.toLocaleString('en-US') : (Math.round(n * 100) / 100).toLocaleString('en-US'));
const withUnit = (n: number, unit: string): string => (unit ? `${num(n)} ${unit}` : num(n));
const km = (m: number): string => `${(m / 1000).toFixed(1)} km`;

const ATTR_LABEL: Record<string, string> = Object.fromEntries(SHIP_ATTR.map(([k, n]) => [k, n]));

/** 修正器 → “护盾 +5%（每级技能）” */
export function modifierText(m: Modifier): string {
  const attr = m.attr.startsWith('weaponDamage:')
    ? `${m.attr.slice(13)} 型武器伤害`
    : m.attr.startsWith('weaponTracking:')
      ? `${m.attr.slice(15)} 型武器跟踪`
      : m.attr === 'hpAll'
        ? '三层血量'
        : (ATTR_LABEL[m.attr] ?? m.attr);
  const v = m.op === 'pct' ? `${m.value > 0 ? '+' : ''}${m.value}%` : `${m.value >= 0 ? '+' : ''}${num(m.value)}`;
  return `${attr} ${v}${m.perLevel ? '（每级技能）' : ''}`;
}

const skillText = (p: Pack, reqs: { skill: string; level: number }[] | undefined): [string, string][] =>
  (reqs ?? []).map((r) => ['技能', `${p.skills?.[r.skill]?.name ?? p.names[r.skill] ?? r.skill} ${r.level} 级`]);

/** 生成“查看信息”的各页签。 */
export function itemInfoSections(typeKey: string, p: Pack, instance?: ItemInfoInstance): InfoSection[] {
  const it = p.items[typeKey];
  const m = p.modules[typeKey];
  const s = p.ships[typeKey];
  const out: InfoSection[] = [];
  const book = p.skillBooks?.[typeKey];
  const desc = p.itemDescriptions?.[typeKey]
    ?? (it?.blueprintOf ? `在工业设施使用此蓝图制造「${p.names[it.blueprintOf] ?? it.blueprintOf}」。` : null)
    ?? (book ? `学习此技能书后可以训练「${p.skills[book.skill]?.name ?? book.skill}」。` : null);
  if (desc) out.push({ key: 'description', title: '描述', rows: [['用途', desc]] });

  // —— 概况 ——
  const basic: [string, string][] = [];
  if (it) {
    basic.push(['类别', rawResourceLabel(typeKey, p) ?? CATEGORY_NAME[it.category] ?? it.category]);
    basic.push(['单件体积', `${num(it.volume)} m³${it.category === 'ship' ? '（打包）' : ''}`]);
    basic.push(['基准价', `${num(it.basePrice)} 币`]);
    basic.push(['可堆叠', it.stackable ? '是' : '否']);
    basic.push(['交易', it.tradable ? `可上市场和合同 · ${NPC_TRADE[it.npcTrade] ?? ''}` : '不能交易（绑定）']);
  }
  const grade = s?.grade ?? m?.grade;
  if(it?.tech){
    const t=it.tech;
    basic.unshift(['等级与品质',techText(t)],['主属性',statLine(p,typeKey)],['装配限制',s?'最高可装 T'+t.tier+' 模块':'需要 T'+t.tier+' 或更高级舰船']);
    if(t.serial)basic.push(['生产来源',(t.serial[0]==='j'?'工业工单 ':'商行批次 ')+t.serial.slice(1)]);
    if(m?.sect)basic.push(['所属派系',m.sect]);
  }else if(it?.blueprintOf&&p.items[it.blueprintOf]?.tech)basic.unshift(['生产等级','T'+p.items[it.blueprintOf].tech!.tier+' · 可选全部五种品质']);
  else if (grade) basic.push(['科技等级', GRADE_NAME[grade] ?? grade]);
  const up = it?.tech ? undefined : s?.upgradeOf ?? m?.upgradeOf;
  if (basic.length) out.push({ key: 'basic', title: '概况', rows: basic });

  // —— 舰船 ——
  if (s) {
    const attrs: [string, string][] = [['舰级', SHIP_CLASS_NAME[s.class] ?? s.class]];
    for (const [k, name, unit] of SHIP_ATTR) {
      const v = s.attributes[k];
      if (v == null || (v === 0 && !['shieldHp', 'armorHp', 'structureHp', 'cargo', 'cpu', 'power'].includes(k))) continue;
      attrs.push([name, k === 'lockRange' ? km(v) : withUnit(v, unit)]);
    }
    for (const [k, v] of Object.entries(s.holds ?? {})) if (v) attrs.push([HOLD_NAME[k] ?? k, `${num(v)} m³`]);
    attrs.push(['舰长', `${num(s.lengthM)} m`]);
    out.push({ key: 'attrs', title: '属性', rows: attrs });

    const fit: [string, string][] = [['槽位', `武器 ${s.slots.weapon} · 主动 ${s.slots.active} · 被动 ${s.slots.passive} · 改装件 ${s.slots.rig}`]];
    if (s.harvestOnly) fit.push(['武器槽', '只能装采集器']);
    if (s.moduleSizes?.length) fit.push(['额外可装尺寸', s.moduleSizes.join('、')]);
    for (const b of s.bonuses ?? []) fit.push(['舰体加成', modifierText(b)]);
    if (s.mechanics?.length) fit.push(['特殊机制', s.mechanics.join('、')]);
    for (const mounted of instance?.mounted ?? []) {
      fit.push([`${SLOT_TYPE_NAME[mounted.slot] ?? mounted.slot} ${mounted.index + 1}`, p.names[mounted.typeKey] ?? mounted.typeKey]);
    }
    out.push({ key: 'fit', title: '装配', rows: fit });

    const req: [string, string][] = skillText(p, s.requiredSkills);
    if (s.roles?.length) req.push(['职能', s.roles.join('、')]);
    if (s.faction) req.push(['势力专属', `${FACTION_NAME[s.faction] ?? s.faction}${s.rankRequired ? ` · 爵位 ${s.rankRequired} 级发放蓝图` : ''}`]);
    if (s.npcOnly) req.push(['驾驶', '不能被玩家驾驶']);
    if (req.length) out.push({ key: 'req', title: '需求', rows: req });
  }

  // —— 模块 ——
  if (m) {
    const a: [string, string][] = [
      ['槽位', SLOT_TYPE_NAME[m.slotType] ?? m.slotType],
      ['尺寸', m.size],
      ['CPU / 能源', `${num(m.cpu)} / ${num(m.power)}`],
    ];
    if (m.cycleTime) a.push(['循环时间', `${num(m.cycleTime)} s`]);
    if (m.energyCost) a.push(['每周期能耗', num(m.energyCost)]);
    if (m.damage) {
      const d = m.damage;
      const total = d.kin + d.therm + d.exp + d.cor;
      a.push(['每发伤害', `${num(total)}（动能 ${num(d.kin)} · 热能 ${num(d.therm)} · 爆炸 ${num(d.exp)} · 腐蚀 ${num(d.cor)}）`]);
      if (m.cycleTime) a.push(['每秒伤害', num(total / m.cycleTime)]);
    }
    if (m.optimal != null) a.push(['最佳射程', km(m.optimal)]);
    if (m.falloff != null) a.push(['失准距离', km(m.falloff)]);
    if (m.tracking != null) a.push(['跟踪速度', num(m.tracking)]);
    if (m.weaponSig != null) a.push(['武器信号分辨率', `${num(m.weaponSig)} m`]);
    if (m.missile) {
      a.push(['导弹速度 / 飞行时间', `${num(m.missile.speed)} m/s / ${num(m.missile.flightTime)} s`]);
      a.push(['射程（约）', km(m.missile.speed * m.missile.flightTime)]);
      a.push(['爆炸半径 / 爆炸速度', `${num(m.missile.explosionRadius)} m / ${num(m.missile.explosionVelocity)} m/s`]);
    }
    if (m.harvest) {
      a.push(['每循环产量', `${num(m.harvest.m3)} m³`]);
      a.push(['采集距离', km(m.harvest.range)]);
      if (m.harvest.kind && m.harvest.kind !== 'ore') a.push(['采集对象', { deep: '稀有矿', ice: '冰', gas: '气体' }[m.harvest.kind] ?? m.harvest.kind]);
    }
    for (const x of m.modifiers ?? []) a.push(['效果', modifierText(x)]);
    if (m.limitGroup) a.push(['限装', '同类只能装 1 个']);
    out.push({ key: 'attrs', title: '属性', rows: a });

    const req: [string, string][] = skillText(p, m.requiredSkills);
    if (m.requiresRole?.length) req.push(['舰体职能', m.requiresRole.join(' 或 ')]);
    if (m.faction) req.push(['势力专属', `${FACTION_NAME[m.faction] ?? m.faction}${m.rankRequired ? ` · 爵位 ${m.rankRequired} 级` : ''}`]);
    if (m.sect) req.push(['派系', m.sect]);
    if (req.length) out.push({ key: 'req', title: '需求', rows: req });
  }

  // —— 其他物品 ——
  if (it?.refine) {
    out.push({
      key: 'refine',
      title: '精炼',
      rows: [['每批', `${num(it.refine.batch)} 单位`], ...Object.entries(it.refine.outputs).map(([k, n]): [string, string] => [p.names[k] ?? k, num(n)])],
    });
  }
  const extra: [string, string][] = [];
  if (it?.blueprintOf) extra.push(['产品', p.names[it.blueprintOf] ?? it.blueprintOf]);
  if (it?.implant) {
    extra.push(['植入槽位', `${it.implant.slot} 号`], ['神经适配', `${it.implant.neuralLevel} 级`]);
    for (const e of it.implant.effects) extra.push(['效果', `${e.stat} ${e.value > 0 ? '+' : ''}${e.value}`]);
  }
  if (it?.planetaryTier != null) extra.push(['行星产品等级', `P${it.planetaryTier}`]);
  if (it?.structureType) extra.push(['建筑', p.names[it.structureType] ?? it.structureType]);
  if (extra.length) out.push({ key: 'extra', title: '用途', rows: extra });

  // —— 制造 ——
  const r = p.recipes[typeKey];
  if (r) {
    const rows: [string, string][] = [
      ['每批产量', num(r.outputQuantity)],
      ['标准时间', r.timeS >= 3600 ? `${(r.timeS / 3600).toFixed(1)} 小时` : `${Math.round(r.timeS / 60)} 分钟`],
      ...Object.entries(r.inputs).map(([k, n]): [string, string] => [p.names[k] ?? k, num(n)]),
    ];
    if (r.facility === 'shipyard') rows.push(['设施', '船坞']);
    rows.push(...skillText(p, r.requiredSkills));
    out.push({ key: 'recipe', title: '制造', rows });
  }

  const ownership: [string, string][] = [];
  if (instance?.ownerName) ownership.push(['持有者', instance.ownerName]);
  const faction = it?.faction ?? s?.faction ?? m?.faction;
  if (faction) ownership.push(['专属势力', FACTION_NAME[faction] ?? faction]);
  if (it?.faction) ownership.push(['持有限制', '须效忠该势力']);
  if (instance?.bound) ownership.push(['绑定状态', '已绑定']);
  if (ownership.length) out.push({ key: 'ownership', title: '归属', rows: ownership });

  const history: [string, string][] = [];
  if (instance?.createdAt != null && Number.isFinite(instance.createdAt)) {
    history.push([instance.mounted ? '舰船组装' : '物品建立', new Date(instance.createdAt).toLocaleString('zh-CN')]);
  }
  if (up) history.push(['改进自', p.names[up] ?? up]);
  const nextTypes = it?.tech?[]:Object.values(s ? p.ships : m ? p.modules : {}).filter((type) => type.upgradeOf === typeKey);
  for (const next of nextTypes) history.push(['衍生型号', p.names[next.key] ?? next.key]);
  for (const { hull } of p.fusion?.designs[typeKey]?.components ?? []) history.push(['融合来源', p.names[hull] ?? hull]);
  if (history.length) out.push({ key: 'history', title: '历史', rows: history });
  return out;
}
