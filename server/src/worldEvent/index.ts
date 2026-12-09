import { MsgType } from '@xj/shared/protocol/messages';
import type { WorldEventQueryResult } from '@xj/shared/pve/types';
import type { GameServer } from '../game';

interface WorldEventRow {
  id: number;
  kind: string;
  stage: string;
  system_ids: number[];
  stage_ends_at: number;
}

class WorldEventService {
  constructor(private readonly game: GameServer) {}

  async query(): Promise<WorldEventQueryResult> {
    const rows = await this.game.db.query<WorldEventRow>(
      `select id, kind, stage, system_ids, stage_ends_at from world_event
        where starts_at <= $1 and completed_at is null
        order by id`,
      [this.game.now()],
    );
    return {
      events: rows.map((row) => ({
        id: Number(row.id),
        kind: row.kind,
        stage: row.stage,
        systemIds: row.system_ids,
        stageEndsAt: Number(row.stage_ends_at),
      })),
    };
  }
}

const modules = new WeakMap<GameServer, WorldEventService>();

export function worldEventOf(game: GameServer): WorldEventService {
  const service = modules.get(game);
  if (!service) throw new Error('世界事件模块还没有登记');
  return service;
}

export function register(game: GameServer): void {
  const service = new WorldEventService(game);
  modules.set(game, service);
  game.registerHandler(MsgType.WorldEventQuery, async () => ({ err: null, payload: await service.query() }), { readOnly: true });
}
