import { loadConfigPack } from '@xj/shared/config/pack';
import type { DelegationPreset, FleetInfo, FleetStatus, HireOffer, MilitaryOverview, StrategicOrderKind } from '@xj/shared/military/types';
import { loadStarMap } from '@xj/shared/world/starMap';

const pack = loadConfigPack();
const map = loadStarMap();

export const STATUS_NAME: Record<FleetStatus, string> = { docked: '停靠', garrison: '驻守', marching: '行军中', combat: '交战中', retreating: '撤退中' };
export const ORDER_NAME: Record<StrategicOrderKind, string> = {
  move: '移动',
  attack: '进攻',
  siege: '围攻',
  garrison: '驻守',
  patrol: '巡逻',
  escort: '护航',
  follow: '跟随',
  retreat: '撤退',
  scout: '侦察',
};
export const STANCE_NAME = { aggressive: '激进', balanced: '均衡', cautious: '保守' } as const;
export const STANCE_DESC = {
  aggressive: '主动追击视野内敌人，适合主力强攻',
  balanced: '在射程内稳定交战并维持阵型，通用推荐',
  cautious: '不主动追击，优先保持安全距离与防线',
} as const;
export const PRIORITY_NAME = { large: '先打大船', small: '先打小船', logistics: '先打后勤' } as const;
export const FORMATION_NAME = { line: '线列', wedge: '楔形', sphere: '球形防御', spread: '散开' } as const;
export const FORMATION_DESC = {
  line: '横向展开，便于全队火力齐射',
  wedge: '锋矢阵型，适合穿透敌方前排',
  sphere: '360° 抱团防空，保护旗舰与后勤',
  spread: '拉开船距，减轻范围爆炸与集火损失',
} as const;
export const CREW_NAME = { recruit: '新兵', regular: '常备', veteran: '老兵', elite: '精锐' } as const;
export const STAT_NAME = { attack: '进攻', defense: '防御', mobility: '机动', logistics: '后勤' } as const;
export const PRESET_NAME: Record<DelegationPreset, string> = { observer: '观察员', guard: '守备官', full: '全权指挥' };
export const PRESET_DESC: Record<DelegationPreset, string> = {
  observer: '共享视野、查看预案',
  guard: '观察员 + 编辑预案、防御指令（驻守、巡逻、撤退、移动）、实时指挥',
  full: '守备官 + 进攻指令',
};
export const DURATIONS: { label: string; ms: number | null }[] = [
  { label: '8 小时', ms: 8 * 3_600_000 },
  { label: '24 小时', ms: 24 * 3_600_000 },
  { label: '7 天', ms: 7 * 86_400_000 },
  { label: '直到撤销', ms: null },
];

export const shipName = (k: string) => pack.names[k] ?? k;
export const systemName = (id: number | null | undefined) => (id != null ? (map.systems[id]?.name ?? `#${id}`) : '—');
export const stationName = (id: number | null | undefined) => (id != null ? (map.stations[id]?.name ?? `#${id}`) : '—');
export const traitName = (k: string) => pack.military.traits[k]?.name ?? k;
export const fmtCoins = (n: number) => Math.round(n).toLocaleString('zh-CN');

/** 舰队合计舰数 */
export const shipsOf = (f: FleetInfo) => f.squadrons.reduce((n, s) => n + s.count, 0);

/** 舰队一行的位置说明：停靠在某站 / 某星系驻守 / 行军到下一跳 */
export function whereText(f: FleetInfo): string {
  if (f.status === 'marching' && f.nextSystemId != null) return `${systemName(f.systemId)} → ${systemName(f.nextSystemId)}`;
  if (f.stationId != null) return stationName(f.stationId);
  return systemName(f.systemId);
}

/** 当前指令队列的说明 */
export function ordersText(f: FleetInfo): string {
  if (!f.orders.length) return '无指令';
  return f.orders
    .map((o) => {
      const where = o.systemId != null ? systemName(o.systemId) : o.systemIds ? o.systemIds.map(systemName).join('、') : '';
      return `${ORDER_NAME[o.kind]}${where ? ` ${where}` : ''}`;
    })
    .join(' → ');
}

/**
 * 雇佣预览：费用（首日租金）、雇佣后的规模，以及超上限时的原因（null = 可以雇）。
 */
export function hirePreview(o: MilitaryOverview, offer: HireOffer | undefined, count: number): { cost: number; ships: number; strength: number; blocked: string | null } {
  if (!offer || !Number.isInteger(count) || count < 1) return { cost: 0, ships: o.used.ships, strength: o.used.strength, blocked: '数量要填正整数' };
  const ships = o.used.ships + count;
  const strength = o.used.strength + offer.strength * count;
  let blocked: string | null = null;
  if (ships > o.limits.ships) blocked = `舰船数会超过上限 ${o.limits.ships}`;
  else if (strength > o.limits.strength) blocked = `兵力点会超过上限 ${o.limits.strength}`;
  return { cost: offer.dailyRent * count, ships, strength, blocked };
}

/** 能雇佣、能加船的舰队：停在当前空间站的舰队 */
export const fleetsHere = (o: MilitaryOverview, stationId: number | null) => o.fleets.filter((f) => stationId != null && f.stationId === stationId && f.status === 'docked');

/** 有船坞（NPC 空间站有工业服务，且不在万象星域）。 */
export function hasShipyard(stationId: number | null): boolean {
  if (stationId == null) return false;
  const st = map.stations[stationId];
  if (!st) return false;
  const region = map.regions[map.systems[st.systemId].regionId];
  return !!pack.stations[st.stationType]?.services.includes('industry') && region.zone !== 'wanxiang';
}

export interface NearestShipyard {
  stationId: number;
  stationName: string;
  systemId: number;
  systemName: string;
  hops: number;
}

/** BFS 搜索离指定星系最近的可用 NPC 船坞空间站（带工业服务且不在万象星域），供玩家一键导航前往募兵。 */
export function findNearestShipyard(fromSystemId: number | null | undefined): NearestShipyard | null {
  const start = fromSystemId != null && map.systems[fromSystemId] ? fromSystemId : Number(Object.keys(map.systems)[0]);
  if (!map.systems[start]) return null;
  const stationsBySys = new Map<number, number[]>();
  for (const st of Object.values(map.stations)) {
    if (!hasShipyard(st.id)) continue;
    const list = stationsBySys.get(st.systemId) ?? [];
    list.push(st.id);
    stationsBySys.set(st.systemId, list);
  }
  const visited = new Set<number>([start]);
  const queue: { sys: number; hops: number }[] = [{ sys: start, hops: 0 }];
  while (queue.length) {
    const cur = queue.shift()!;
    const hit = stationsBySys.get(cur.sys);
    if (hit?.length) {
      const st = map.stations[hit[0]];
      return {
        stationId: st.id,
        stationName: st.name,
        systemId: cur.sys,
        systemName: map.systems[cur.sys]?.name ?? `#${cur.sys}`,
        hops: cur.hops,
      };
    }
    const sys = map.systems[cur.sys];
    if (!sys) continue;
    for (const gid of sys.gateIds) {
      const next = map.gates[gid]?.destSystemId;
      if (next != null && !visited.has(next)) {
        visited.add(next);
        queue.push({ sys: next, hops: cur.hops + 1 });
      }
    }
  }
  return null;
}

/** 指挥官当前可用的战术技能数（1～3 级 1 个，4～6 级 2 个，7～9 级 3 个，10 级 4 个） */
export const tacticSlots = (level: number) => (level >= 10 ? 4 : level >= 7 ? 3 : level >= 4 ? 2 : 1);

/** 按名字搜星系（名称或拼音首字母，最多 8 个） */
export function searchSystems(text: string): { id: number; name: string }[] {
  const t = text.trim().toLowerCase();
  if (!t) return [];
  return Object.values(map.systems)
    .filter((s) => s.name.includes(text.trim()) || s.py.startsWith(t))
    .slice(0, 8)
    .map((s) => ({ id: s.id, name: s.name }));
}
