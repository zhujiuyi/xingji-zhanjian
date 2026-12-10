import { WEAVER_RECORD, type ArchiveView } from '@xj/shared/exploration/archive';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';

const COLLECTIBLES = new Set(['star_chart_intel', 'story_fragment', 'appearance_collectible']);

/** 从探索容器或故事章节获得物品时，与实物入库在同一事务登记。 */
export async function recordExplorationFind(q: Queryable, charId: number, typeKey: string, quantity: number, sourceKey: string, now: number,
  systemId?: number): Promise<boolean> {
  if (!COLLECTIBLES.has(typeKey) || quantity <= 0) return false;
  await q.query('select id from character where id=$1 for update', [charId]);
  const added = await q.query(`insert into exploration_find (character_id,source_key,type_key,quantity,at) values ($1,$2,$3,$4,$5)
    on conflict do nothing returning character_id`, [charId, sourceKey, typeKey, quantity, now]);
  if (!added.length || typeKey !== 'story_fragment') return false;
  const [progress] = await q.query<{ pages: number }>('select count(*)::int as pages from archive_fragment where character_id=$1 and collection_key=$2', [charId, WEAVER_RECORD.key]);
  const next = Math.min(WEAVER_RECORD.pages.length, progress.pages + quantity);
  for (let index = progress.pages; index < next; index++) {
    await q.query('insert into archive_fragment values ($1,$2,$3,$4)', [charId, WEAVER_RECORD.key, index, now]);
  }
  return next === WEAVER_RECORD.pages.length && claimDiscovery(q, WEAVER_RECORD.key, '织网档案', charId, systemId ?? null, now);
}

export async function claimDiscovery(q: Queryable, key: string, label: string, charId: number, systemId: number | null, now: number): Promise<boolean> {
  const [row] = await q.query(`insert into archive_discovery(collection_key,character_id,discovered_at,system_id,label)
    values ($1,$2,$3,$4,$5) on conflict do nothing returning collection_key`, [key, charId, now, systemId, label]);
  return !!row;
}

export async function announceDiscovery(game: GameServer, charId: number, label: string): Promise<void> {
  const player = await game.characterOf(charId);
  for (const id of game.sessions.keys()) {
    game.notify(id, 'important', `${player.name} 成为${label}的首个发现者。`);
    game.push(id, ['pve']);
  }
}

export async function readArchive(q: Queryable, charId: number): Promise<ArchiveView> {
  const pages = await q.query<{ fragment_index: number }>('select fragment_index from archive_fragment where character_id=$1 and collection_key=$2 order by fragment_index', [charId, WEAVER_RECORD.key]);
  const totals = await q.query<{ type_key: string; n: number }>('select type_key,sum(quantity)::int as n from exploration_find where character_id=$1 group by type_key', [charId]);
  const [first] = await q.query<{ name: string }>('select c.name from archive_discovery d join character c on c.id=d.character_id where d.collection_key=$1', [WEAVER_RECORD.key]);
  const quantities = new Map(totals.map((r) => [r.type_key, r.n]));
  return {
    pages: pages.map((r) => r.fragment_index), title: pages.length === WEAVER_RECORD.pages.length ? WEAVER_RECORD.title : null,
    firstDiscoverer: first?.name ?? null, appearances: quantities.get('appearance_collectible') ?? 0, chartIntel: quantities.get('star_chart_intel') ?? 0,
  };
}
