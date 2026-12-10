import type { SiteWaveEntry } from '@xj/shared/config/types';
import { LEARNING_EXERCISES, type LearningExercise } from '@xj/shared/missions/learning';
import type { MissionLocation } from '@xj/shared/missions/types';
import { bail, whereIs } from '../asset/assetService';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { controlOf } from '../territory/control';
import { cloneStationOf } from './repo';
import { nearbySystems } from './templates/impls';
import type { TemplateCreated } from './templates';

export function isLearningExercise(key: unknown): key is LearningExercise {
  return typeof key === 'string' && Object.hasOwn(LEARNING_EXERCISES, key);
}

export async function planExercise(game: GameServer, q: Queryable, charId: number, key: LearningExercise): Promise<{
  stationId: number;
  task: TemplateCreated;
  steps: string[];
}> {
  const { ship, docked } = await whereIs(q, charId);
  const stationId = docked ?? ship?.station_id ?? null;
  const originSystemId = ship?.system_id ?? (stationId != null ? game.map.stations[stationId]?.systemId : null);
  if (originSystemId == null || controlOf(game).securityInfo(originSystemId).band !== 'high') {
    return bail('NO_PERMISSION', { reason: 'learningHighSec' });
  }
  const title = LEARNING_EXERCISES[key].name;
  const location: MissionLocation = { systemId: originSystemId };
  if (LEARNING_EXERCISES[key].template === 'supply') {
    if (docked == null) return bail('NOT_DOCKED');
    const stations = Object.values(game.map.stations);
    const dest = nearbySystems(game.map, originSystemId, 2, true)
      .filter(({ hops, id }) => hops > 0 && controlOf(game).securityInfo(id).band === 'high')
      .map(({ id }) => stations.find((station) => station.systemId === id))
      .find((station) => station != null);
    if (!dest) return bail('NO_PERMISSION', { reason: 'learningRouteUnavailable' });
    return {
      stationId: docked,
      task: {
        location: { systemId: dest.systemId, stationId: dest.id, originStationId: docked, originSystemId },
        params: { cargo: 'mission_training_crate', quantity: 1, origin: docked },
        target: title,
      },
      steps: [
        `在${game.map.stations[docked].name}把训练货箱移入座舰货舱`,
        `驾驶座舰抵达${dest.name}并在任务中点击“交付”`,
      ],
    };
  }
  const waves = key === 'border' ? 2 : 3;
  const guard = key === 'border';
  const exerciseWaves: SiteWaveEntry[][] = Array.from({ length: waves }, () => [{ npc: 'npc_story_training_raider', count: 1 }]);
  return {
    stationId: stationId ?? await cloneStationOf(q, charId),
    task: {
      location,
      params: { waves, exerciseWaves, storyGuard: guard, holdRadius: guard ? 20_000 : null },
      target: title,
    },
    steps: [
      '离站后跃迁到任务地点',
      guard ? '在信标 20 公里内击退两波来袭舰船' : '依次击毁三艘劫掠艇。Ctrl + 左键锁定，接近至 5 公里内，F1 和 F2 开火',
    ],
  };
}
