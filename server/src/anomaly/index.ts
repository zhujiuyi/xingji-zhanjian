import { MsgType } from '@xj/shared/protocol/messages';
import type { AnomalyQueryResult } from '@xj/shared/pve/types';
import type { GameServer } from '../game';

class AnomalyService {
  constructor(private readonly game: GameServer) {}

  query(systemId: number): AnomalyQueryResult {
    const system = this.game.universe.systems.get(systemId);
    const sites: AnomalyQueryResult['sites'] = [];
    if (!system) return { sites };
    for (const site of system.sites.list()) {
      if (site.cleared) continue;
      const beacon = system.get(site.beaconId);
      if (beacon?.kind !== 'beacon' || beacon.privateTo != null) continue;
      const template = this.game.pack.sites[beacon.typeKey];
      if (template) sites.push({ id: site.id, systemId, name: beacon.name, tier: template.tier });
    }
    return { sites };
  }
}

const modules = new WeakMap<GameServer, AnomalyService>();

export function anomalyOf(game: GameServer): AnomalyService {
  const service = modules.get(game);
  if (!service) throw new Error('异常空间模块还没有登记');
  return service;
}

export function register(game: GameServer): void {
  const service = new AnomalyService(game);
  modules.set(game, service);
  game.registerHandler(MsgType.AnomalyQuery, async (session) => ({ err: null, payload: service.query(session.systemId) }), { readOnly: true });
}
