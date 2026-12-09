import type { WarView } from '@xj/shared/war/types';
import type { StarMap } from '@xj/shared/world/starMap';

/**
 * 导航模式里 M1 之后补上的数据层（《操作与界面设计》6.3）：每个星系一个数值，外圈按数值着色，悬停显示数值。
 * - online：在线玩家（MapStatsQuery）
 * - kills：近 1 小时击毁（MapStatsQuery）
 * - resources：资源分布（星图里的小行星带数，静态数据）
 * - price：商品价格（各星域的物价指数，基期 100；PriceIndexQuery）
 * - war：战争前线（进行中的战争里，与对方控制星系经星门相邻的己方控制星系；WarQuery + 领土控制层）
 */
export type ValueLayer = 'online' | 'kills' | 'resources' | 'price' | 'war';

export const VALUE_LAYERS: readonly ValueLayer[] = ['online', 'kills', 'resources', 'price', 'war'];

export const isValueLayer = (k: string): k is ValueLayer => (VALUE_LAYERS as readonly string[]).includes(k);

export const VALUE_LAYER_TITLE: Record<ValueLayer, string> = {
  online: '在线玩家（外圈越亮人越多）',
  kills: '近 1 小时击毁（外圈越红越多）',
  resources: '资源分布（小行星带数）',
  price: '商品价格（物价指数，基期 100）',
  war: '战争前线（势力交界，或军团近 1 小时有交战记录的星系）',
};

/** 无数据 / 0 时的外圈颜色 */
export const LAYER_NONE_COLOR = '#3A4250';

const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((x) => Math.round(Math.max(0, Math.min(255, x))).toString(16).padStart(2, '0')).join('')}`;
const mix = (a: [number, number, number], b: [number, number, number], t: number) => hex(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);

const LOW: Record<ValueLayer, [number, number, number]> = { online: [40, 80, 120], kills: [120, 70, 40], resources: [60, 90, 60], price: [48, 164, 108], war: [229, 72, 77] };
const HIGH: Record<ValueLayer, [number, number, number]> = { online: [110, 200, 255], kills: [229, 72, 77], resources: [140, 230, 120], price: [229, 72, 77], war: [229, 72, 77] };

/**
 * 外圈颜色。value 缺省或 0（物价指数缺省）→ 灰。
 * 物价按 80～120 映射（低于基期偏绿、高于偏红）；其他按 0～max 映射。
 */
export function valueLayerColor(layer: ValueLayer, value: number | undefined, max: number): string {
  if (value == null) return LAYER_NONE_COLOR;
  if (layer === 'price') {
    const t = Math.max(0, Math.min(1, (value - 80) / 40));
    const mid: [number, number, number] = [154, 164, 178];
    return t < 0.5 ? mix(LOW.price, mid, t * 2) : mix(mid, HIGH.price, (t - 0.5) * 2);
  }
  if (value <= 0) return LAYER_NONE_COLOR;
  if (layer === 'war') return hex(...HIGH.war);
  const t = max > 0 ? Math.min(1, value / max) : 1;
  return mix(LOW[layer], HIGH[layer], 0.25 + 0.75 * t);
}

/** 悬停提示里的一行 */
export function valueLayerText(layer: ValueLayer, value: number | undefined): string {
  const v = value ?? 0;
  switch (layer) {
    case 'online':
      return `在线玩家：${v}`;
    case 'kills':
      return `近 1 小时击毁：${v}`;
    case 'resources':
      return `小行星带：${v} 个`;
    case 'price':
      return value == null ? '物价指数：暂无数据' : `物价指数：${value.toFixed(1)}`;
    case 'war':
      return v > 0 ? `战争前线（${v} 场战争）` : '不在前线';
  }
}

/** [星系, 数量] 列表 → Map */
export const pairsToMap = (pairs: [number, number][]): Map<number, number> => new Map(pairs.filter(([, n]) => n > 0));

/** 资源分布：每个星系的小行星带数 */
export function resourceValues(map: Pick<StarMap, 'systems'>): Map<number, number> {
  const m = new Map<number, number>();
  for (const s of Object.values(map.systems)) if (s.beltIds.length) m.set(s.id, s.beltIds.length);
  return m;
}

/** 商品价格：星域物价指数 → 该星域每个星系 */
export function priceValues(map: Pick<StarMap, 'systems'>, byRegion: Map<number, number>): Map<number, number> {
  const m = new Map<number, number>();
  for (const s of Object.values(map.systems)) {
    const v = byRegion.get(s.regionId);
    if (v != null) m.set(s.id, v);
  }
  return m;
}

/**
 * 战争前线：每场进行中（active）的战争，双方各自控制的星系里，经星门与对方控制星系相邻的星系算前线；
 * 军团战以前一小时内双方交战的星系为前线。每个星系按战争去重。
 */
export function warFrontValues(
  graph: Map<number, number[]>,
  wars: Pick<WarView, 'a' | 'b' | 'status' | 'combatSystemIds'>[],
  control: Map<number, { controller: string | null }>,
): Map<number, number> {
  const m = new Map<number, number>();
  for (const w of wars) {
    if (w.status !== 'active') continue;
    const front = new Set<number>(w.combatSystemIds);
    for (const [sysId, c] of control) {
      const me = c.controller;
      if (me !== w.a && me !== w.b) continue;
      const enemy = me === w.a ? w.b : w.a;
      if ((graph.get(sysId) ?? []).some((n) => control.get(n)?.controller === enemy)) front.add(sysId);
    }
    for (const id of front) m.set(id, (m.get(id) ?? 0) + 1);
  }
  return m;
}

/** 数值层的最大值（着色归一用） */
export const maxValue = (m: Map<number, number>): number => {
  let x = 0;
  for (const v of m.values()) if (v > x) x = v;
  return x;
};
