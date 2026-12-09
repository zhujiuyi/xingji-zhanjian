import { MsgType } from '@xj/shared/protocol/messages';
import type { RaidQueryResult } from '@xj/shared/pve/types';
import type { GameServer } from '../game';

interface RaidRow {
  id: number;
  template_key: string;
  system_id: number;
  stage: number;
  status: string;
}

class RaidService {
  constructor(private readonly game: GameServer) {}

  async query(charId: number): Promise<RaidQueryResult> {
    const rows = await this.game.db.query<RaidRow>(
      `select id, template_key, system_id, stage, status from raid_instance
        where participants @> jsonb_build_array($1::bigint)
        order by id`,
      [charId],
    );
    return {
      instances: rows.map((row) => ({
        id: Number(row.id),
        templateKey: row.template_key,
        systemId: Number(row.system_id),
        stage: row.stage,
        status: row.status,
      })),
    };
  }
}

const modules = new WeakMap<GameServer, RaidService>();

export function raidOf(game: GameServer): RaidService {
  const service = modules.get(game);
  if (!service) throw new Error('团队空间模块还没有登记');
  return service;
}

export function register(game: GameServer): void {
  const service = new RaidService(game);
  modules.set(game, service);
  game.registerHandler(MsgType.RaidQuery, async (session) => ({ err: null, payload: await service.query(session.characterId) }), { readOnly: true });
}
