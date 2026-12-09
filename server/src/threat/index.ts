import { MsgType } from '@xj/shared/protocol/messages';
import type { ThreatQueryResult } from '@xj/shared/pve/types';
import type { GameServer } from '../game';

class ThreatService {
  constructor(private readonly game: GameServer) {}

  query(): ThreatQueryResult {
    const { npcs, names } = this.game.pack;
    return { units: Object.values(npcs).map((unit) => ({ key: unit.key, name: names[unit.key] ?? unit.key, faction: unit.group })) };
  }
}

const modules = new WeakMap<GameServer, ThreatService>();

export function threatOf(game: GameServer): ThreatService {
  const service = modules.get(game);
  if (!service) throw new Error('威胁模块还没有登记');
  return service;
}

export function register(game: GameServer): void {
  const service = new ThreatService(game);
  modules.set(game, service);
  game.registerHandler(MsgType.ThreatQuery, async () => ({ err: null, payload: service.query() }), { readOnly: true });
}
