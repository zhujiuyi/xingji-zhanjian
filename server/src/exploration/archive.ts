import { WEAVER_RECORD, type ArchiveView } from '@xj/shared/exploration/archive';
import type { Queryable } from '../db/db';

const COLLECTIBLES = new Set(['star_chart_intel', 'story_fragment', 'appearance_collectible']);

/** 从探索容器或故事章节获得物品时，与实物入库在同一事务登记。 */
export async function recordExplorationFind(q: Queryable, charId: number, typeKey: string, quantity: number, sourceKey: string, now: number): Promise<void> {
  if (!COLLECTIBLES.has(typeKey) || quantity <= 0) return;
  await q.query('select id from character where id=$1 for update', [charId]);
  const added = await q.query(`insert into exploration_find (character_id,source_key,type_key,quantity,at) values ($1,$2,$3,$4,$5)
    on conflict do nothing returning character_id`, [charId, sourceKey, typeKey, quantity, now]);
  if (!added.length || typeKey !== 'story_fragment') return;
  const [progress] = await q.query<{ pages: number }>('select count(*)::int as pages from archive_fragment where character_id=$1 and collection_key=$2', [charId, WEAVER_RECORD.key]);
  const next = Math.min(WEAVER_RECORD.pages.length, progress.pages + quantity);
  for (let index = progress.pages; index < next; index++) {
    await q.query('insert into archive_fragment values ($1,$2,$3,$4)', [charId, WEAVER_RECORD.key, index, now]);
  }
  if (next === WEAVER_RECORD.pages.length) await q.query('insert into archive_discovery values ($1,$2,$3) on conflict do nothing', [WEAVER_RECORD.key, charId, now]);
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
