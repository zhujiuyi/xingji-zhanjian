import type { JumpBeaconRef, JumpStructureSettingsRequest } from '@xj/shared/capital/types';
import type { Fail } from '@xj/shared/protocol/errors';
import { MsgType } from '@xj/shared/protocol/messages';
import { bail } from '../asset/assetService';
import { corpById } from '../corp/corpRepo';
import type { GameServer, Reply } from '../game';
import { strategicOf } from '../strategic';
import { structuresOf } from '../structure';
import { StrategicMarch } from './march';
import { restoreNpcCapitalCompositions } from './npcCompositions';
import { JumpService } from './service';

const mods = new WeakMap<GameServer, JumpService>();

export const jumpOf = (game: GameServer): JumpService | undefined => mods.get(game);

export function jumpReply<T extends object>(r: Fail | T): Reply {
  return 'code' in r ? { err: r as Fail } : { err: null, payload: r };
}

export function registerCapital(game: GameServer): JumpService {
  const svc = new JumpService(game);
  mods.set(game, svc);
  strategicOf(game).hooks.capital = new StrategicMarch(game, svc);

  for (const typeKey of ['jumpBridge', 'beaconTower']) {
    structuresOf(game).deployHooks.set(typeKey, {
      check: async (q, ctx) => {
        const corp = await corpById(q, ctx.corpId);
        await svc.structures.onDeploy(q, ctx.systemId, ctx.corpId, corp?.faction_key ?? '');
        if (typeKey === 'jumpBridge' && await svc.structures.bridgeAlreadyBuilt(q, ctx.systemId)) bail('ALREADY_TAKEN', { reason: 'jumpBridgeSystem' });
        return ctx.gateId != null;
      },
    });
  }

  const placed = game.universe.onShipPlaced;
  game.universe.onShipPlaced = (sys, ship, row) => {
    placed?.(sys, ship, row);
    svc.onShipPlaced(sys, ship);
  };
  game.onBoot('jumpBeacons', ({ now }) => svc.refreshBeacons(now));
  game.onBoot('capitalCompositions', () => restoreNpcCapitalCompositions(game));
  game.scheduler.every('jumpBeacons', 5_000, () => svc.refreshBeacons());
  game.events.on('daily', () => restoreNpcCapitalCompositions(game));

  game.registerHandler(MsgType.JumpQuery, async s => ({ err: null, payload: await svc.query(s.characterId) }), { readOnly: true });
  game.registerHandler(MsgType.JumpBeaconDeploy, async (s, p) => jumpReply(await svc.deployBeacon(s.characterId, p.slot as number | undefined)));
  game.registerHandler(MsgType.JumpDrive, async (s, p) => jumpReply(await svc.drive(s.characterId, p.beacon as JumpBeaconRef,p.confirmed===true)));
  game.registerHandler(MsgType.JumpBridgeCross, async (s, p) => jumpReply(await svc.acrossBridge(s.characterId, p.structureId as number,p.confirmed===true)));
  game.registerHandler(MsgType.JumpStructureSettings, async (s, p) => jumpReply(await svc.manage(s.characterId, p as unknown as JumpStructureSettingsRequest)));
  game.registerHandler(MsgType.JumpBridgePair, async (s, p) => jumpReply(await svc.pair(s.characterId, p.from as number, p.to == null ? null : p.to as number)));
  game.registerHandler(MsgType.JumpBridgeFuel, async (s, p) => jumpReply(await svc.fuel(s.characterId, p.structureId as number, p.amount as number)));
  return svc;
}
