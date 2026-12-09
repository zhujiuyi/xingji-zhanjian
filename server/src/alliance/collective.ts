import { bail } from '../asset/assetService';
import type { Effects } from '../contract/common';
import type { CorpRow } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { nationOf } from '../nation/index';
import { factionById, openApplicationOfCorp, closeApplication, upsertNationCorp } from '../nation/nationServiceRepo';
import { structuresOf } from '../structure/index';
import { territoryOf, type FiefChange } from '../territory/index';

/** 随行按整团加入换算，原 NPC 封地收回，再由新势力分封。调用方已锁军团和联盟。 */
export async function joinCollective(game: GameServer, q: Queryable, fx: Effects, corp: CorpRow, factionId: number, now: number): Promise<void> {
  const faction = await factionById(q, factionId, true);
  if (!faction || faction.status !== 'active') return bail('ILLEGAL_TARGET', { reason: 'nationUnavailable' });
  const nation = nationOf(game);
  const fiefs = territoryOf(game).fiefs;
  const changes: FiefChange[] = [];
  for (const fief of await fiefs.fiefsOfHolder(q, { type: 'corp', id: corp.id }, true)) {
    changes.push(await fiefs.releaseFief(q, fief.id, 'revoked'));
  }
  const app = await openApplicationOfCorp(q, corp.id, true);
  if (app) await closeApplication(q, app.id, app.faction_id === factionId ? 'approved' : 'cancelled', now);
  const converted = await nation.founding.convertCorp(q, fx, corp, factionId, corp.leader_id, 'deputy', now);
  await upsertNationCorp(q, corp.id, factionId, 'vassal', now);
  fx.note(corp.leader_id, 'important', `你的军团已随联盟加入「${faction.name}」，成为附庸军团`);
  fx.after(() => {
    fiefs.publish(changes);
    void nation.service.track(structuresOf(game).reloadRelations());
    nation.service.push(factionId, ['corps', 'pool', 'org'], converted.map(({ charId }) => charId));
  });
}
