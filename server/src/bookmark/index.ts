import { MsgType, type MoveCmd } from '@xj/shared/protocol/messages';
import { BOOKMARK_NAME_MAX, isBookmarkSource } from '@xj/shared/world/bookmark';
import type { GameServer, Reply } from '../game';
import type { PlayerSession } from '../net/session';
import { canSeeEntity } from '../space/entity';
import { createBookmark, deleteBookmark, findBookmark, listBookmarks, renameBookmark } from './repo';
import { findMissionBookmark, missionBookmarks } from './missionLocations';

const invalid = (field: string): Reply => ({ err: { code: 'INVALID_INPUT', params: { field } } });
const missing: Reply = { err: { code: 'ILLEGAL_TARGET', params: { reason: 'bookmarkMissing' } } };
const inSpaceRequired: Reply = { err: { code: 'MUST_BE_IN_SPACE' } };
const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function shipInSpace(game: GameServer, session: PlayerSession) {
  if (session.closed || session.shipId == null || session.dockedStationId != null) return null;
  const found = game.universe.locate(session.shipId);
  return found && !found.ship.destroyed && found.sys.layout.systemId === session.systemId ? found : null;
}

export function register(game: GameServer): void {
  game.registerHandler(MsgType.BookmarkQuery, async (s) => {
    const personal = await listBookmarks(game.db, s.characterId);
    return { err: null, payload: [...await missionBookmarks(game, s), ...personal] };
  }, { readOnly: true });

  game.registerHandler(MsgType.BookmarkSave, async (s, p) => {
    if (p.action === 'rename') {
      if (!isId(p.id)) return invalid('id');
      const name = typeof p.name === 'string' ? p.name.trim() : '';
      if (!name || name.length > BOOKMARK_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) return invalid('name');
      return await renameBookmark(game.db, s.characterId, p.id, name) ? { err: null } : missing;
    }
    if (p.action !== 'create') return invalid('action');
    const found = shipInSpace(game, s);
    if (!found) return inSpaceRequired;
    const { sys, ship } = found;
    const system = game.universe.map.systems[s.systemId];
    if (!system) return { err: { code: 'NO_PERMISSION', params: { reason: 'bookmarkInstance' } } };

    const target = p.target == null ? ship : isId(p.target) ? sys.get(p.target) : undefined;
    if (!target || (p.target != null && (!isBookmarkSource(target.kind) || !canSeeEntity(target, s.characterId)))) return { err: { code: 'ILLEGAL_TARGET' } };
    const bookmark = await createBookmark(game.db, s.characterId, {
      systemId: system.id,
      name: (p.target == null ? `${system.name} · 当前位置` : target.name).slice(0, BOOKMARK_NAME_MAX),
      pos: target.pos,
      radius: p.target == null ? 0 : target.radius,
    });
    return { err: null, payload: bookmark };
  });

  game.registerHandler(MsgType.BookmarkDelete, async (s, p) => {
    if (!isId(p.id)) return invalid('id');
    return await deleteBookmark(game.db, s.characterId, p.id) ? { err: null } : missing;
  });

  game.registerHandler(MsgType.BookmarkNavigate, async (s, p) => {
    if (typeof p.id !== 'number' || !Number.isSafeInteger(p.id) || p.id === 0) return invalid('id');
    if (p.action !== 'align' && p.action !== 'warp') return invalid('action');
    const start = shipInSpace(game, s);
    if (!start) return inSpaceRequired;
    const visit = s.systemVisit;
    const order = ++s.manualMoveRequested;
    const book = p.id < 0 ? await findMissionBookmark(game, s, p.id) : await findBookmark(game.db, s.characterId, p.id);
    if (!book) return missing;
    const found = shipInSpace(game, s);
    if (!found || found.ship !== start.ship) return inSpaceRequired;
    if (s.systemVisit !== visit || book.systemId !== s.systemId) return { err: { code: 'ILLEGAL_TARGET', params: { reason: 'bookmarkOtherSystem' } } };
    if (book.systemOnly) return { err: { code: 'INVALID_INPUT', params: { reason: 'bookmarkNeedsLocation' } } };

    const bookmark = { id: book.id, pos: book.pos, radius: book.radius };
    const cmd: MoveCmd = p.action === 'warp' ? { kind: 'warp', bookmark, landing: (p.landing as number) ?? 0 } : { kind: 'align', bookmark };
    return game.issueManualMove(s, cmd, order);
  });
}
