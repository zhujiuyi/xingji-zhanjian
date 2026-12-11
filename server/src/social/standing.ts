import type { ChatMember, ChatStanding } from '@xj/shared/social/chat';
import type { GameServer } from '../game';
import type { PlayerSession } from '../net/session';
import { warOf } from '../war/index';
import { socialOf } from './index';
import { playerGroupsOf } from './playerGroups';

export async function localMembers(game: GameServer, viewer: PlayerSession, members: PlayerSession[]): Promise<ChatMember[]> {
  const db = game.db;
  const war = warOf(game).state;
  await war.ensureLoaded();
  const parties = await war.partiesOfCharacters(db, [viewer.characterId, ...members.map((member) => member.characterId)]);
  const ours = parties.get(viewer.characterId) ?? [];
  const group = playerGroupsOf(game).groupOf(viewer.characterId);
  const located = viewer.shipId != null ? game.universe.locate(viewer.shipId) : null;
  const ship = located?.ship ?? null;
  // 受击时刻记在星系时钟上（降速星系慢于宇宙时钟）
  const simTime = located?.sys.time ?? game.universe.time;
  return Promise.all(members.map(async (member) => {
    const id = member.characterId;
    if (id === viewer.characterId) return { charId: id, name: member.name };
    const tag = await socialOf(game).tagOf(db, viewer.characterId, id);
    const theirs = parties.get(id) ?? [];
    const damageAt = ship?.damageBy.get(id)?.at;
    const mark = game.security.marks(id);
    let standing: ChatStanding = 'neutral';
    if (damageAt != null && simTime - damageAt <= 5) standing = 'attacking';
    else if (mark?.wanted || mark?.criminalUntil || mark?.suspectUntil) standing = 'illegal';
    else if (war.isHostileParties(ours, theirs)) standing = 'war';
    else if (tag === 'hostile') standing = 'hostile';
    else if (group != null && group === playerGroupsOf(game).groupOf(id)) standing = 'group';
    else if (ours.some((p) => p.startsWith('corp:') && theirs.includes(p))) standing = 'corp';
    else if (ours.some((p) => !p.startsWith('corp:') && theirs.includes(p))) standing = 'allied';
    else if (tag === 'friendly') standing = 'friendly';
    return { charId: id, name: member.name, tag, standing };
  }));
}
