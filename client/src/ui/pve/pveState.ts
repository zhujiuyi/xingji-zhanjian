import { loadConfigPack } from '@xj/shared/config/pack';
import type { ENEMY_GROUPS } from '@xj/shared/missions/types';
import type { AnomalyQueryResult, RaidQueryResult, ThreatQueryResult, WorldEventQueryResult } from '@xj/shared/pve/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import type { Connection } from '../../net/connection';

export const PVE_TABS = {
  threat: {
    label: '原住威胁',
    message: MsgType.ThreatQuery,
    columns: ['单位', '势力', '战斗职责', '基础赏金'],
    empty: '暂无已登记的原住威胁。',
  },
  anomaly: {
    label: '异常空间',
    message: MsgType.AnomalyQuery,
    columns: ['地点', '星系', '等级'],
    empty: '当前星系暂无异常空间。',
  },
  worldEvent: {
    label: '世界事件',
    message: MsgType.WorldEventQuery,
    columns: ['事件', '阶段', '涉及星系', '阶段结束'],
    empty: '当前没有世界事件。',
  },
  raid: {
    label: '团队空间',
    message: MsgType.RaidQuery,
    columns: ['团队空间', '星系', '阶段', '状态'],
    empty: '你还没有参加团队空间。',
  },
} as const;

export type PveTab = keyof typeof PVE_TABS;
export interface PveRow {
  key: string | number;
  cells: string[];
  beaconId?: number;
}

const names = loadConfigPack().names;
const systems = loadStarMap().systems;
const nativeFactionNames: Partial<Record<string, string>> = {
  unflagged: '无旗者',
  swarm: '荒巢',
  keeper: '守墓者',
} satisfies Record<(typeof ENEMY_GROUPS)[number], string>;
const nameOf = (key: string): string => names[key] ?? key;
const factionNameOf = (key: string): string => names[key] ?? nativeFactionNames[key] ?? key;
const THREAT_ROLE = { raider: '袭扰', tackler: '拦截', brawler: '近战', ranged: '远程', repair: '维修', electronic: '电子战', summoner: '增援', guard: '守卫' };
const systemName = (id: number): string => systems[id]?.name ?? `星系 #${id}`;
const stageEnd = (time: number): string => time > 0
  ? new Date(time).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
  : '—';

/** 每个页签独立查询服务器，网络错误与服务器返回的空列表分别显示。 */
export async function loadPveRows(tab: PveTab, request: Connection['request']): Promise<PveRow[] | null> {
  const result = await request(PVE_TABS[tab].message);
  if (!result.ok) return null;
  switch (tab) {
    case 'threat':
      return (result.payload as ThreatQueryResult).units.map((unit) => ({
        key: unit.key,
        cells: [unit.boss ? `${unit.name}（首领）` : unit.name, factionNameOf(unit.faction), unit.role ? THREAT_ROLE[unit.role] : '—', unit.bounty == null ? '—' : `${unit.bounty.toLocaleString('zh-CN')} 币`],
      }));
    case 'anomaly':
      return (result.payload as AnomalyQueryResult).sites.map((site) => ({
        key: site.id,
        cells: [site.name, systemName(site.systemId), `${site.tier} 级`],
        ...(site.beaconId == null ? {} : { beaconId: site.beaconId }),
      }));
    case 'worldEvent':
      return (result.payload as WorldEventQueryResult).events.map((event) => ({
        key: event.id,
        cells: [nameOf(event.kind), nameOf(event.stage), event.systemIds.map(systemName).join('、') || '—', stageEnd(event.stageEndsAt)],
      }));
    case 'raid':
      return (result.payload as RaidQueryResult).instances.map((raid) => ({
        key: raid.id,
        cells: [nameOf(raid.templateKey), systemName(raid.systemId), String(raid.stage), nameOf(raid.status)],
      }));
  }
}
