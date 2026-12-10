import { loadConfigPack } from '@xj/shared/config/pack';
import { INVASION_LABEL, INVASION_STAGE_LABEL } from '@xj/shared/formulas/worldEvent';
import type { ENEMY_GROUPS } from '@xj/shared/missions/types';
import type { AnomalyFleetView, AnomalyQueryResult, ThreatDropView, ThreatQueryResult, WorldEventQueryResult } from '@xj/shared/pve/types';
import type { WorldEventPrizeView } from '@xj/shared/pve/worldEventView';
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
    columns: ['事件', '阶段', '涉及星系', '阶段结束', '我的积分'],
    empty: '当前没有世界事件。',
  },
  raid: {
    label: '团队空间',
    empty: '你还没有参加团队空间。',
  },
} as const;

export type PveTab = keyof typeof PVE_TABS;
export type PveTableTab = Exclude<PveTab, 'raid'>;
export interface PveRow {
  key: string | number;
  cells: string[];
  beaconId?: number;
  event?: WorldEventQueryResult['events'][number];
}

export interface PvePanelData {
  rows: PveRow[];
  anomalyFleets?: AnomalyFleetView;
  spoils?: ThreatDropView[];
  prizes?: WorldEventPrizeView[];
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
const eventNames: Partial<Record<string, string>> = { ...INVASION_LABEL,
  weaverEcho: '织网回响', meteorShower: '富矿流星群', supplyCrisis: '补给危机', pirateBlockade: '海盗封锁',
  oreBoom: '矿脉爆发', relicSurge: '遗迹现世',
};
const eventStages: Partial<Record<string, string>> = INVASION_STAGE_LABEL;

export const worldEventName = (key: string): string => eventNames[key] ?? nameOf(key);
export const systemName = (id: number): string => systems[id]?.name ?? `星系 #${id}`;
export const formatPveTime = (time: number): string => time > 0
  ? new Date(time).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
  : '—';

/** 每个页签独立查询服务器，网络错误与服务器返回的空列表分别显示。 */
export async function loadPvePanel(tab: PveTableTab, request: Connection['request']): Promise<PvePanelData | null> {
  const result = await request(PVE_TABS[tab].message);
  if (!result.ok) return null;
  switch (tab) {
    case 'threat': {
      const { units, spoils } = result.payload as ThreatQueryResult;
      return {
        rows: units.map((unit) => ({
          key: unit.key,
          cells: [unit.boss ? `${unit.name}（首领）` : unit.name, factionNameOf(unit.faction), unit.role ? THREAT_ROLE[unit.role] : '—', unit.bounty == null ? '—' : `${unit.bounty.toLocaleString('zh-CN')} 币`],
        })),
        spoils,
      };
    }
    case 'anomaly': {
      const { sites, fleets } = result.payload as AnomalyQueryResult;
      return {
        rows: sites.map((site) => ({
          key: site.id,
          cells: [site.name, systemName(site.systemId), `${site.tier} 级`],
          ...(site.beaconId == null ? {} : { beaconId: site.beaconId }),
        })),
        anomalyFleets: fleets,
      };
    }
    case 'worldEvent': {
      const { events, prizes } = result.payload as WorldEventQueryResult;
      return {
        rows: events.map((event) => ({
          key: event.id,
          cells: [
            worldEventName(event.kind),
            eventStages[event.stage] ?? nameOf(event.stage),
            event.systemIds.map(systemName).join('、') || '—',
            formatPveTime(event.stageEndsAt),
            event.score == null ? '—' : event.score.toLocaleString('zh-CN', { maximumFractionDigits: 2 }),
          ],
          ...(event.startsAt || event.fronts?.length || event.targets?.length ? { event } : {}),
        })),
        prizes,
      };
    }
  }
}
