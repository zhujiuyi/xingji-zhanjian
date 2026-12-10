import type { BookmarkView } from '@xj/shared/world/bookmark';
import type { Queryable } from '../db/db';

type Row = { id: number; system_id: number; name: string; x: number; y: number; z: number; radius: number };

function view(row: Row): BookmarkView {
  return { id: row.id, systemId: row.system_id, name: row.name, pos: { x: row.x, y: row.y, z: row.z }, radius: row.radius };
}

export async function listBookmarks(q: Queryable, owner: number): Promise<BookmarkView[]> {
  return (await q.query<Row>('select * from character_bookmark where character_id = $1 order by id desc', [owner])).map(view);
}

export async function createBookmark(q: Queryable, owner: number, bookmark: Omit<BookmarkView, 'id'>): Promise<BookmarkView> {
  const { systemId, name, pos, radius } = bookmark;
  const [row] = await q.query<Row>(
    `insert into character_bookmark (character_id, system_id, name, x, y, z, radius)
     values ($1, $2, $3, $4, $5, $6, $7) returning *`,
    [owner, systemId, name, pos.x, pos.y, pos.z, radius],
  );
  return view(row);
}

export async function findBookmark(q: Queryable, owner: number, id: number): Promise<BookmarkView | null> {
  const [row] = await q.query<Row>('select * from character_bookmark where character_id = $1 and id = $2', [owner, id]);
  return row ? view(row) : null;
}

export async function renameBookmark(q: Queryable, owner: number, id: number, name: string): Promise<boolean> {
  const rows = await q.query('update character_bookmark set name = $3 where character_id = $1 and id = $2 returning id', [owner, id, name]);
  return rows.length > 0;
}

export async function deleteBookmark(q: Queryable, owner: number, id: number): Promise<boolean> {
  const rows = await q.query('delete from character_bookmark where character_id = $1 and id = $2 returning id', [owner, id]);
  return rows.length > 0;
}
