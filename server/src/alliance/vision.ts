import { corpPartyKey } from '@xj/shared/war/types';
import { memberOf } from '../corp/corpRepo';
import type { GameServer } from '../game';
import { strategicOf } from '../strategic/index';
import { structuresOf } from '../structure/index';
import { warOf } from '../war/index';
import { corpCharacterIds } from './repo';
import type { AllianceService } from './service';

export function attachAllianceVision(game: GameServer, alliance: AllianceService): void {
  const strategic = strategicOf(game);
  const war = warOf(game);
  const alliedCorps = async (charId: number) => {
    const m = await memberOf(game.db, charId);
    if (!m || await alliance.allianceIdOf(game.db, charId) == null) return [];
    const allied = await alliance.alliedCorpIds(game.db, m.corp_id);
    return allied.filter((id) => !war.atWar(corpPartyKey(m.corp_id), corpPartyKey(id)));
  };

  const oldFriends = strategic.hooks.friendsOf;
  strategic.hooks.friendsOf = async (charId) => {
    const allies = await corpCharacterIds(game.db, await alliedCorps(charId));
    const friends = await oldFriends(charId);
    return [...new Set([...friends, ...allies.filter((id) => id !== charId)])];
  };

  const oldListening = strategic.hooks.listening;
  const structures = structuresOf(game);
  strategic.hooks.listening = async (charId) => {
    const ours = await oldListening(charId);
    if (!structures.cache.size) return ours;
    const allied = (await alliedCorps(charId)).map((corpId) => structures.listeningCoverage(corpId));
    return {
      systemIds: [...new Set([...ours.systemIds, ...allied.flatMap((v) => v.systemIds)])],
      sizeError: Math.max(ours.sizeError, ...allied.map((v) => v.sizeError)),
    };
  };
}
