import { useEffect, useState } from 'react';
import {
  CORP_ANNOUNCEMENT_LIMIT, CORP_BOARD_BODY_LIMIT, CORP_BOARD_TITLE_LIMIT, CORP_EVENT_RESPONSES,
  type CorpAnnouncement, type CorpBoardAction, type CorpBoardView, type CorpCalendarEvent, type CorpEventResponse,
} from '@xj/shared/corp/board';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { setDestination } from '../../map/routeActions';
import { useUi } from '../../state/store';

const map = loadStarMap();
const systems = Object.values(map.systems).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
const RESPONSE: Record<CorpEventResponse, string> = { going: '参加', maybe: '可能参加', declined: '不参加' };

function inputTime(ms: number): string {
  const date = new Date(ms);
  return new Date(ms - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function BoardEditor({ entry, calendar, busy, cancel, save }: {
  entry: CorpAnnouncement | CorpCalendarEvent | null;
  calendar: boolean;
  busy: boolean;
  cancel: () => void;
  save: (request: CorpBoardAction) => Promise<void>;
}) {
  const here = useUi((s) => s.location?.systemId);
  const event = entry && 'startsAt' in entry ? entry : null;
  const [title, setTitle] = useState(entry?.title ?? '');
  const [text, setText] = useState(entry?.text ?? '');
  const [systemId, setSystemId] = useState(event?.systemId ?? (here && map.systems[here] ? here : systems[0].id));
  const [startsAt, setStartsAt] = useState(event ? inputTime(event.startsAt) : '');
  return (
    <form className="cp-box cp-board-editor" onSubmit={(e) => {
      e.preventDefault();
      if (busy || !title.trim() || !text.trim()) return;
      const common = { id: entry?.id, title, text };
      void save(calendar ? { ...common, action: 'saveEvent', systemId, startsAt: new Date(startsAt).getTime() } : { ...common, action: 'saveAnnouncement' });
    }}>
      <label>标题 <input required maxLength={CORP_BOARD_TITLE_LIMIT} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      {calendar && <>
        <label>开始时间 <input required type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} /></label>
        <label>地点 <select value={systemId} onChange={(e) => setSystemId(Number(e.target.value))}>
          {systems.map((s) => <option value={s.id} key={s.id}>{s.name}</option>)}
        </select></label>
      </>}
      <label>{calendar ? '活动说明' : '公告正文'} <textarea required maxLength={CORP_BOARD_BODY_LIMIT} value={text} onChange={(e) => setText(e.target.value)} /></label>
      <div className="btns">
        <button className="primary" disabled={busy || !title.trim() || !text.trim()}>保存</button>
        <button type="button" onClick={cancel}>取消</button>
      </div>
    </form>
  );
}

export function CorpBoardPanel({ version, calendar = false }: { version: number; calendar?: boolean }) {
  const me = useUi((s) => s.characterId);
  const [board, setBoard] = useState<CorpBoardView | null>(null);
  const [failed, setFailed] = useState(false);
  const [editor, setEditor] = useState<CorpAnnouncement | CorpCalendarEvent | 'new' | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let mounted = true;
    void act.conn.request(MsgType.CorpBoardQuery).then((r) => {
      if (!mounted) return;
      setFailed(!r.ok);
      if (r.ok) setBoard(r.payload as CorpBoardView);
    });
    return () => { mounted = false; };
  }, [version]);

  const submit = async (action: CorpBoardAction) => {
    if (busy) return;
    setBusy(true);
    try {
      if ((await act.req(MsgType.CorpBoardAction, action)).ok) setEditor(null);
    } finally {
      setBusy(false);
    }
  };
  if (!board) return <div className="cp-msg">{failed ? '无法读取军团公告和活动' : '读取军团公告和活动…'}</div>;
  const canEdit = calendar ? board.canSchedule : board.canAnnounce;
  const list = calendar ? board.events : board.announcements;
  const full = !calendar && list.length >= CORP_ANNOUNCEMENT_LIMIT;

  return (
    <section className="cp-box cp-board">
      <div className="cp-board-head">
        <h3>{calendar ? '活动日历' : '置顶公告'}</h3>
        {canEdit && <button disabled={busy || full} title={full ? '已达 5 条公告上限' : undefined} onClick={() => setEditor('new')}>
          {calendar ? '创建活动' : '发布公告'}
        </button>}
      </div>
      {editor && <BoardEditor key={editor === 'new' ? 'new' : editor.id} entry={editor === 'new' ? null : editor}
        calendar={calendar} busy={busy} cancel={() => setEditor(null)} save={submit} />}
      {list.length === 0 && <div className="cp-msg">{calendar ? '暂无即将开始的活动' : '暂无公告'}</div>}
      {list.map((entry) => (
        <article key={entry.id} className="cp-board-entry">
          <div className="cp-board-head">
            <strong>{entry.title}</strong>
            {canEdit && <div className="btns">
              <button disabled={busy} onClick={() => setEditor(entry)}>编辑</button>
              <button disabled={busy} onClick={() => {
                if (window.confirm(`删除「${entry.title}」？`)) void submit({ action: calendar ? 'removeEvent' : 'removeAnnouncement', id: entry.id });
              }}>删除</button>
            </div>}
          </div>
          {'startsAt' in entry ? <>
            <div className="cp-msg">{new Date(entry.startsAt).toLocaleString('zh-CN')} · {map.systems[entry.systemId]?.name}
              {' '}<button onClick={() => void setDestination(entry.systemId)}>设为目的地</button>
            </div>
            <p>{entry.text}</p>
            <div className="btns">
              {CORP_EVENT_RESPONSES.map((response) => {
                const members = entry.responses.filter((r) => r.response === response);
                return <button key={response} disabled={busy} className={members.some((r) => r.charId === me) ? 'active' : ''}
                  title={members.map((r) => r.name).join('、')} onClick={() => void submit({ action: 'respond', id: entry.id, response })}>
                  {RESPONSE[response]} {members.length}
                </button>;
              })}
            </div>
          </> : <>
            <div className="cp-msg">{entry.author} · {new Date(entry.updatedAt).toLocaleString('zh-CN')}</div>
            <p>{entry.text}</p>
          </>}
        </article>
      ))}
    </section>
  );
}
