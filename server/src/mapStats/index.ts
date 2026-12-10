import { MsgType } from '@xj/shared/protocol/messages';
import { MAP_KILL_WINDOW_MS, type MapStatsView } from '@xj/shared/world/mapStats';
import type { GameServer } from '../game';
import type { Queryable } from '../db/db';
import { worldEventOf } from '../worldEvent/index';

export async function killCounts(q: Queryable, now: number): Promise<[number, number][]> {
  const rows = await q.query<{ system_id: number; count: number }>(
    `select system_id, count(*)::int as count from player_ship_loss where destroyed_at between $1 and $2 group by system_id order by system_id`,
    [now - MAP_KILL_WINDOW_MS, now],
  );
  return rows.map((r) => [Number(r.system_id), Number(r.count)]);
}

/** 在线角色按所在星系计数（systemId 0 = 还没进入星系） */
export function onlineCounts(systemIds: Iterable<number>): [number, number][] {
  const m = new Map<number, number>();
  for (const id of systemIds) if (id > 0) m.set(id, (m.get(id) ?? 0) + 1);
  return [...m];
}

/**
 * 星图数据层统计（MapStatsQuery = 550，只读）：在线玩家、近 1 小时击毁。
 * 在线人数读会话表，击毁数读已提交的玩家舰船损失记录。
 */
export function register(game: GameServer): void {
  game.registerHandler(MsgType.SystemDiscoveriesQuery, async (s, p) => {
    const systemId = Number(p?.systemId);
    if (!game.map.systems[systemId]) return { err: { code: 'INVALID_INPUT' } };
    const discoveries = await game.db.query<{ label: string; characterName: string; at: number }>(`select d.label,c.name as "characterName",d.discovered_at as at
      from archive_discovery d join character c on c.id=d.character_id where d.system_id=$1 and d.label is not null
      order by d.discovered_at desc limit 15`, [systemId]);
    const events = (await worldEventOf(game).query(s.characterId, systemId)).events.filter((event) => event.systemIds.includes(systemId))
      .map(({ id, kind, stage, stageEndsAt }) => ({ id, kind, stage, at: stageEndsAt }));
    return { err: null, payload: { discoveries, events } };
  }, { readOnly: true });
  game.registerHandler(
    MsgType.MapStatsQuery,
    async () => {
      const now = game.now();
      const systemIds = [...game.sessions.values()].map((s) => s.systemId).filter((id) => game.map.systems[id]);
      const kills = (await killCounts(game.db, now)).filter(([id]) => game.map.systems[id]);
      const view: MapStatsView = { online: onlineCounts(systemIds), kills, at: now };
      return { err: null, payload: view };
    },
    { readOnly: true },
  );
}
