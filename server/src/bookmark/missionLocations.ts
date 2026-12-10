import { v3 } from '@xj/shared/math/vec3';
import type { BookmarkView } from '@xj/shared/world/bookmark';
import { layoutFromMap } from '@xj/shared/world/systemLayout';
import type { GameServer } from '../game';
import { missionsOf } from '../missions/index';
import { taskById, tasksOf, type TaskRow } from '../missions/repo';
import type { PlayerSession } from '../net/session';
import { canSeeEntity } from '../space/entity';

function missionBookmark(game: GameServer, viewer: PlayerSession, task: TaskRow): BookmarkView | null {
  if (task.character_id !== viewer.characterId || task.status !== 'active' || (task.expires_at != null && task.expires_at <= game.now())) return null;
  const mission = missionsOf(game).view(task);
  const location = mission.location;
  if (!location || !game.map.systems[location.systemId]) return null;
  const base = { id: -task.id, name: mission.title, systemId: location.systemId, mission: true as const };

  if (location.entityId != null && viewer.systemId === location.systemId) {
    const entity = game.universe.systems.get(location.systemId)?.get(location.entityId);
    if (entity && canSeeEntity(entity, viewer.characterId)) return { ...base, pos: entity.pos, radius: entity.radius };
  }
  if (location.stationId != null && game.map.stations[location.stationId]?.systemId === location.systemId) {
    const station = layoutFromMap(game.map, game.pack, location.systemId).celestials.find((e) => e.staticId === location.stationId);
    if (station) return { ...base, pos: station.pos, radius: station.radius, stationId: location.stationId };
  }
  // 未定位的任务信号不能通过书签提前传播坐标。
  return { ...base, pos: v3(), radius: 0, systemOnly: true };
}

export async function missionBookmarks(game: GameServer, viewer: PlayerSession): Promise<BookmarkView[]> {
  const rows = await tasksOf(game.db, viewer.characterId, ['active']);
  return rows.flatMap((row) => {
    const location = missionBookmark(game, viewer, row);
    return location ? [location] : [];
  });
}

export async function findMissionBookmark(game: GameServer, viewer: PlayerSession, id: number): Promise<BookmarkView | null> {
  const row = await taskById(game.db, -id);
  return row ? missionBookmark(game, viewer, row) : null;
}
