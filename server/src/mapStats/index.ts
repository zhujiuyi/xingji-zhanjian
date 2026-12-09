import { MsgType } from '@xj/shared/protocol/messages';
import { MAP_KILL_WINDOW_MS, type MapStatsView } from '@xj/shared/world/mapStats';
import type { GameServer } from '../game';

/** 近 1 小时击毁记录（内存，停机清空；只记玩家舰船被毁 shipDestroyed） */
export class KillLog {
  private list: { systemId: number; at: number }[] = [];
  add(systemId: number, at: number): void {
    this.list.push({ systemId, at });
  }
  /** 时间窗内各星系的击毁数（顺便丢掉过期记录） */
  counts(now: number): [number, number][] {
    const from = now - MAP_KILL_WINDOW_MS;
    this.list = this.list.filter((k) => k.at >= from);
    const m = new Map<number, number>();
    for (const k of this.list) m.set(k.systemId, (m.get(k.systemId) ?? 0) + 1);
    return [...m];
  }
}

/** 在线角色按所在星系计数（systemId 0 = 还没进入星系） */
export function onlineCounts(systemIds: Iterable<number>): [number, number][] {
  const m = new Map<number, number>();
  for (const id of systemIds) if (id > 0) m.set(id, (m.get(id) ?? 0) + 1);
  return [...m];
}

/**
 * 星图数据层统计（MapStatsQuery = 550，只读）：在线玩家、近 1 小时击毁。
 * 不改其他模块：在线人数读会话表，击毁数听 shipDestroyed 事件。
 */
export function register(game: GameServer): void {
  const kills = new KillLog();
  game.events.on('shipDestroyed', (e) => kills.add(e.systemId, game.now()));
  game.registerHandler(
    MsgType.MapStatsQuery,
    async () => {
      const now = game.now();
      const view: MapStatsView = { online: onlineCounts([...game.sessions.values()].map((s) => s.systemId)), kills: kills.counts(now), at: now };
      return { err: null, payload: view };
    },
    { readOnly: true },
  );
}
