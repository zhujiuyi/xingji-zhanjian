import type { CloneBaseSetRequest, JumpCloneSwitchRequest } from '@xj/shared/clones/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer } from '../game';
import { skillsOf } from '../skills/index';
import { lockOccupiedShip } from './repo';
import { CloneService } from './service';

const services = new WeakMap<GameServer, CloneService>();

export function clonesOf(game: GameServer): CloneService {
  const service = services.get(game);
  if (!service) throw new Error('克隆模块未登记');
  return service;
}

export function register(game: GameServer): void {
  const service = new CloneService(game, game.pack.clones);
  services.set(game, service);
  game.registerHandler(MsgType.CloneQuery, async (s) => {
    const result = await service.query(s.characterId);
    return 'code' in result ? { err: result } : { err: null, payload: result };
  }, { readOnly: true });
  game.registerHandler(MsgType.CloneBaseSet, async (s, payload) => {
    const { stationId } = payload as unknown as CloneBaseSetRequest;
    const result = await service.setBase(s.characterId, stationId);
    return 'code' in result ? { err: result } : { err: null, payload: result };
  });
  game.registerHandler(MsgType.JumpCloneInstall, async (s) => {
    const result = await service.installJumpClone(s.characterId);
    return 'code' in result ? { err: result } : { err: null, payload: result };
  });
  game.registerHandler(MsgType.JumpCloneSwitch, async (s, payload) => {
    if (s.dockedStationId == null) return { err: { code: 'NOT_DOCKED' } };
    const { cloneId } = payload as unknown as JumpCloneSwitchRequest;
    const charId = s.characterId;
    const result = await game.assets.queue.run(charId, () => skillsOf(game).service.withBodyChange(
      charId,
      (q, now) => {
        const live = s.shipId == null ? null : game.universe.locate(s.shipId);
        const combatLocked = !!live && live.ship.combatTimerUntil > live.sys.time;
        return service.switchBody(q, charId, cloneId, now, combatLocked);
      },
      (q) => lockOccupiedShip(q, charId),
    ));
    if ('code' in result) return { err: result };
    const online = game.sessions.get(charId);
    if (online) {
      game.autopilot.onManualMove(charId);
      online.shipId = result.shipId;
      game.enterDocked(online, result.stationId);
      game.push(charId, ['inventory', 'ships', 'fittings']);
    }
    return { err: null, payload: result };
  });
}
