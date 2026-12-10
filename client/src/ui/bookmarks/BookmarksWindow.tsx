import { useState } from 'react';
import { BOOKMARK_NAME_MAX, type BookmarkView } from '@xj/shared/world/bookmark';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { toggleWindowKey, useUi } from '../../state/store';
import { setDestination } from '../../map/routeActions';
import { Window } from '../Window';

const map = loadStarMap();

function BookmarkRow({ bookmark }: { bookmark: BookmarkView }) {
  const loc = useUi((s) => s.location);
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const here = loc?.systemId === bookmark.systemId;
  return (
    <tr>
      <td>
        {name == null ? bookmark.name : (
          <form onSubmit={async (e) => {
            e.preventDefault();
            if (busy || !name.trim()) return;
            setBusy(true);
            if (await act.renameBookmark(bookmark.id, name)) setName(null);
            setBusy(false);
          }}>
            <input autoFocus aria-label="书签名称" maxLength={BOOKMARK_NAME_MAX} value={name} onChange={(e) => setName(e.target.value)} />{' '}
            <button disabled={busy || !name.trim()}>保存</button>{' '}
            <button type="button" disabled={busy} onClick={() => setName(null)}>取消</button>
          </form>
        )}
      </td>
      <td>{map.systems[bookmark.systemId]?.name ?? bookmark.systemId}</td>
      <td>
        <div className="btns" style={{ flexWrap: 'wrap' }}>
          {here && !bookmark.systemOnly && loc.stationId == null ? <>
            <button onClick={() => void act.alignBookmark(bookmark.id)}>对准</button>
            <button onClick={() => void act.warpBookmark(bookmark.id)}>跃迁</button>
          </> : <button disabled={!!loc?.rift || !!loc?.raid} onClick={() => void setDestination(bookmark.stationId ?? bookmark.systemId)}>设为目的地</button>}
          {bookmark.mission && <span style={{ color: 'var(--text2)' }}>{bookmark.systemOnly ? '任务地点待定位' : '任务'}</span>}
          {!bookmark.mission && name == null && <button onClick={() => setName(bookmark.name)}>改名</button>}
          {!bookmark.mission && <button disabled={busy} onClick={async () => {
            setBusy(true);
            await act.deleteBookmark(bookmark.id);
            setBusy(false);
          }}>删除</button>}
        </div>
      </td>
    </tr>
  );
}

export function BookmarksWindow() {
  const bookmarks = useUi((s) => s.bookmarks);
  const loc = useUi((s) => s.location);
  const [saving, setSaving] = useState(false);
  return (
    <Window id="bookmarks" title="地点" def={{ x: 92, y: 100, w: 650, h: 420 }}>
      <div style={{ padding: 10 }}>
        <div className="btns" style={{ marginBottom: 10 }}>
          <button disabled={saving || !loc || loc.stationId != null || !!loc.rift || !!loc.raid} onClick={async () => {
            setSaving(true);
            await act.saveBookmark();
            setSaving(false);
          }}>保存当前位置</button>
          <button onClick={() => toggleWindowKey('bookmarks')}>关闭</button>
        </div>
        {bookmarks.length === 0 ? <span style={{ color: 'var(--text2)' }}>没有已保存的书签</span> : (
          <table className="grid" style={{ overflowWrap: 'anywhere' }}>
            <thead><tr><th>书签</th><th>星系</th><th>操作</th></tr></thead>
            <tbody>{bookmarks.map((b) => <BookmarkRow key={b.id} bookmark={b} />)}</tbody>
          </table>
        )}
      </div>
    </Window>
  );
}
