import { useEffect, useRef, useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import { MAIL_LABEL_LIMIT, MAIL_SUBJECT_LIMIT, type MailDetail, type MailFolder, type MailMarkRequest, type MailQueryResult, type MailReadRequest, type MailReadResult } from '@xj/shared/social/mail';
import { conn, req } from '../../game/actions';
import { openWindowIntent, takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { ReportControl, communicationDate } from './controls';
import { MailCompose, type MailDraft } from './MailCompose';
import { MessageText } from './MessageReferences';
import { mailboxChanged, updateUnread, useCommunications } from './state';
import './communications.css';

const FOLDERS: Record<MailFolder, string> = { inbox: '收件箱', sent: '已发送', reports: '战报' };
const EMPTY: MailQueryResult = { items: [], reports: [], unread: 0, labels: [], hasMore: false };

export function MailWindow() {
  const intent = useUi((s) => s.windowIntent.mail);
  const unread = useCommunications((s) => s.mailUnread);
  const mailRevision = useCommunications((s) => s.mailRevision);
  const militaryRevision = useUi((s) => s.dataVersion.military);
  const [folder, setFolder] = useState<MailFolder>('inbox');
  const [label, setLabel] = useState('');
  const [search, setSearch] = useState('');
  const [searchDraft, setSearchDraft] = useState('');
  const [view, setView] = useState(EMPTY);
  const [read, setRead] = useState<MailReadRequest | null>(null);
  const [detail, setDetail] = useState<MailDetail | null>(null);
  const [labelDraft, setLabelDraft] = useState('');
  const [compose, setCompose] = useState<MailDraft | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [marking, setMarking] = useState(false);
  const listGeneration = useRef(0);

  useEffect(() => {
    if (!intent) return;
    takeWindowIntent('mail');
    setFolder('inbox');
    setLabel('');
    setSearch('');
    setSearchDraft('');
    setCompose(null);
    setRead(intent.id == null ? null : { id: intent.id, folder: 'inbox' });
  }, [intent]);

  useEffect(() => {
    const generation = ++listGeneration.current;
    setLoading(true);
    void conn.request(MsgType.MailQuery, { folder, label: label || undefined, search: search || undefined }).then((r) => {
      if (generation !== listGeneration.current) return;
      setLoading(false);
      if (!r.ok) return;
      const reply = r.payload as MailQueryResult;
      setView(reply);
      if (label && !reply.labels.includes(label)) setLabel('');
      updateUnread(reply.unread, mailRevision);
    });
    return () => { listGeneration.current++; };
  }, [folder, label, search, mailRevision, refresh, militaryRevision]);

  useEffect(() => {
    setDetail(null);
    setLabelDraft('');
    if (!read) return;
    let current = true;
    const revision = useCommunications.getState().mailRevision;
    void req(MsgType.MailRead, read).then((r) => {
      if (!r.ok || !current) return;
      const reply = r.payload as MailReadResult;
      setDetail(reply.mail);
      mailboxChanged(reply.unread, revision);
      setView((v) => ({ ...v, items: v.items.map((m) => m.id === reply.mail.id && m.folder === reply.mail.folder ? reply.mail : m) }));
    });
    return () => { current = false; };
  }, [read]);

  const selectFolder = (next: MailFolder) => {
    setFolder(next);
    setRead(null);
    setCompose(null);
    setLabel('');
    setSearch('');
    setSearchDraft('');
  };
  const loadMore = async () => {
    const before = view.items.at(-1)?.id;
    if (before == null) return;
    const generation = listGeneration.current;
    const r = await req(MsgType.MailQuery, { folder, label: label || undefined, search: search || undefined, before });
    if (!r.ok || generation !== listGeneration.current) return;
    const page = r.payload as MailQueryResult;
    setView((v) => ({ ...page, items: [...new Map([...v.items, ...page.items].map((m) => [m.id, m])).values()] }));
    updateUnread(page.unread, mailRevision);
  };
  const mark = async (change: MailMarkRequest) => {
    if (marking) return;
    setMarking(true);
    const revision = useCommunications.getState().mailRevision;
    const r = await req(MsgType.MailMark, change);
    setMarking(false);
    if (!r.ok) return;
    mailboxChanged((r.payload as { unread: number }).unread, revision);
    if (change.action === 'delete' || change.action === 'unread') {
      setRead((current) => current?.id === change.id && current.folder === change.folder ? null : current);
    }
    else if (change.action === 'addLabel') {
      const label = change.label.trim();
      setDetail((mail) => mail?.id === change.id ? { ...mail, labels: [...new Set([...mail.labels, label])] } : mail);
      setLabelDraft('');
    } else if (change.action === 'removeLabel') {
      setDetail((mail) => mail?.id === change.id ? { ...mail, labels: mail.labels.filter((p) => p !== change.label) } : mail);
    }
  };

  return (
    <Window id="mail-m7" title="游戏内邮件" def={{ x: 148, y: 98, w: 792, h: 567 }} extra={<button aria-label="关闭邮件" onClick={() => toggleWindowKey('mail')}>×</button>}>
      <div className="comms comms-mail">
        <div className="comms-row comms-wrap" aria-label="邮箱文件夹">
          {(Object.keys(FOLDERS) as MailFolder[]).map((p) => <button className={!compose && p === folder ? 'active' : ''} key={p} onClick={() => selectFolder(p)}>{FOLDERS[p]}{p === 'inbox' && unread > 0 ? ` (${unread})` : ''}</button>)}
          <button className="comms-end" onClick={() => { setRead(null); setCompose({}); }}>写邮件</button>
        </div>
        {compose ? <MailCompose draft={compose} onCancel={() => setCompose(null)} onSent={() => { selectFolder('sent'); setRefresh((n) => n + 1); }} />
          : folder === 'reports' ? <div className="comms-scroll" aria-label="战报文件夹">
            {!loading && !view.reports.length && <span className="comms-dim">暂无战报</span>}
            {view.reports.map((r) => <button className="comms-mail-row" key={r.id} onClick={() => openWindowIntent('battleReports', { reportId: r.id })}><b>{r.title}</b><span>{communicationDate(r.at)}</span></button>)}
          </div> : <>
            <form className="comms-row" onSubmit={(e) => { e.preventDefault(); setSearch(searchDraft.trim()); }}>
              <select aria-label="邮件标签" value={label} onChange={(e) => setLabel(e.target.value)}>
                <option value="">全部标签</option>
                {view.labels.map((p) => <option value={p} key={p}>{p}</option>)}
              </select>
              <input aria-label="搜索邮件" placeholder="搜索邮件" value={searchDraft} maxLength={MAIL_SUBJECT_LIMIT} onChange={(e) => setSearchDraft(e.target.value)} />
              <button type="submit">搜索</button>
            </form>
            <div className="comms-mail-body">
              <div className="comms-scroll" aria-label={FOLDERS[folder]}>
                {!loading && !view.items.length && <span className="comms-dim">暂无邮件</span>}
                {!loading && view.items.map((mail) => (
                  <button key={mail.id} className={`comms-mail-row${read?.id === mail.id ? ' active' : ''}${mail.readAt == null ? ' unread' : ''}`}
                    onClick={() => setRead({ id: mail.id, folder })}>
                    <b>{mail.subject}</b><span>{folder === 'sent' ? mail.recipients.map((p) => p.name).join('、') : mail.sender.name} · {communicationDate(mail.at)}</span>
                  </button>
                ))}
                {!loading && view.hasMore && <button onClick={() => void loadMore()}>更早的邮件</button>}
              </div>
              {detail && detail.id === read?.id && detail.folder === folder && <MailDetailPane key={detail.id} {...{ detail, labelDraft, setLabelDraft, marking, mark }} onReply={() => {
                setRead(null);
                setCompose({ to: detail.sender, subject: `回复 ${detail.subject}`.slice(0, MAIL_SUBJECT_LIMIT) });
              }} />}
            </div>
          </>}
      </div>
    </Window>
  );
}

function MailDetailPane({ detail, labelDraft, setLabelDraft, marking, mark, onReply }: {
  detail: MailDetail;
  labelDraft: string;
  setLabelDraft: (label: string) => void;
  marking: boolean;
  mark: (change: MailMarkRequest) => Promise<void>;
  onReply: () => void;
}) {
  const box = { folder: detail.folder, id: detail.id };
  return (
    <article className="comms-mail-detail comms-scroll">
      <h3>{detail.subject}</h3>
      <div className="comms-dim">发件人 {detail.sender.name} · {communicationDate(detail.at)}</div>
      <div className="comms-dim">收件人 {detail.kind==='system'?'全服角色':detail.recipients.map((p) => p.name).join('、')}</div>
      <div className="comms-row comms-wrap">
        {detail.folder === 'inbox' && <>
          {detail.kind!=='system'&&<button onClick={onReply}>回复</button>}
          <button disabled={marking} onClick={() => void mark({ ...box, action: 'unread' })}>标为未读</button>
          <ReportControl source="mail" id={detail.id} />
        </>}
        <button disabled={marking} onClick={() => { if (window.confirm('删除这封邮件？')) void mark({ ...box, action: 'delete' }); }}>删除</button>
      </div>
      <div className="comms-mail-text"><MessageText text={detail.body} /></div>
      <div className="comms-row comms-wrap">
        {detail.labels.map((p) => <button key={p} aria-label={`移除标签${p}`} disabled={marking} onClick={() => void mark({ ...box, action: 'removeLabel', label: p })}>{p} ×</button>)}
      </div>
      <form className="comms-row" onSubmit={(e) => {
        e.preventDefault();
        if (labelDraft.trim()) void mark({ ...box, action: 'addLabel', label: labelDraft });
      }}>
        <input aria-label="新标签" placeholder="新标签" value={labelDraft} maxLength={MAIL_LABEL_LIMIT} onChange={(e) => setLabelDraft(e.target.value)} />
        <button type="submit" disabled={!labelDraft.trim() || marking}>添加标签</button>
      </form>
    </article>
  );
}
