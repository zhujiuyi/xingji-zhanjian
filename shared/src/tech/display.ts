import type { ConfigPack } from '../config/types';
import { factor, roundStat, specimen, techText } from './spec';
type Pack = Pick<ConfigPack, 'items' | 'modules' | 'ships'>;

const fields: Record<string, string> = {
  shieldRepair: '护盾回充',
  armorRepair: '装甲修复',
  hullRepair: '结构修复',
  dps: '每秒伤害',
  alpha: '单次伤害',
  energy: '能量',
  transfer: '能量传输',
  repair: '维修量',
  shieldHp: '护盾',
  armorHp: '装甲',
  structureHp: '结构',
  range: '范围',
  lockRange: '锁定距离',
  maxSpeed: '最高速度',
  harvestYield: '采集效率',
  signature: '信号半径',
  jamStrength: '干扰强度',
  radius: '半径',
  alignTime: '对准时间',
  weaponRange: '射程',
  cloakStrength: '隐身强度',
  pullSpeed: '牵引速度',
  shieldRechargeTime: '护盾回充时间',
  capacity: '容量',
  armorResist: '装甲抗性',
  shieldResist: '护盾抗性',
  maxRangeAu: '扫描范围',
  agility: '惯性',
  tracking: '跟踪速度',
  durationS: '持续时间',
  shield: '护盾',
};

export function primaryValue(p: Pack, key: string): [string, number] {
  const s = p.ships[key],
    m = p.modules[key];
  if (s) return ['裸舰耐久', roundStat(s.attributes.shieldHp + s.attributes.armorHp + s.attributes.structureHp)];
  if (m?.damage) return ['单轮伤害', roundStat(Object.values(m.damage).reduce((a, b) => a + b, 0))];
  if (m?.harvest) return ['采集量', m.harvest.m3];
  const t = p.items[key]?.tech;
  if (!t) return ['', 0];
  const reference = p.modules[specimen(t.design, 4, 10000)],
    base = p.modules[t.design];
  const i = reference?.modifiers?.findIndex((v, i) => v.value !== base.modifiers?.[i].value) ?? -1;
  const mod = m?.modifiers?.[i];
  if (mod) return [fields[mod.attr] ?? '属性修正', mod.value];
  const k = Object.keys(reference?.params ?? {}).find((k) => base.params?.[k] !== reference.params?.[k]);
  if (k && m?.params) return [fields[k] ?? '效能', m.params[k]];
  return ['效能系数', roundStat(factor(t.tier, t.quality, t.roll))];
}

export function statLine(p: Pack, key: string) {
  const t = p.items[key]?.tech;
  if (!t) return '';
  const [label, v] = primaryValue(p, key);
  const at = (r: number) => primaryValue(p, specimen(t.design, t.quality, r))[1];
  return label + ' ' + v + '　区间 ' + at(0) + ' ～ ' + at(10000);
}
export function statTip(p: Pack, key: string, against?: string | null) {
  const t = p.items[key]?.tech;
  if (!t) return '';
  let text = techText(t) + '\n' + statLine(p, key);
  if (against && p.items[against]?.tech?.series === t.series) {
    const diff = roundStat(primaryValue(p, key)[1] - primaryValue(p, against)[1]);
    text += '\n与已装同系列相比 ' + (diff > 0 ? '+' : '') + diff;
  }
  return text;
}
