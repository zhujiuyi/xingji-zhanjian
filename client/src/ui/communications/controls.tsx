import { useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import { REPORT_LIMIT, type CommunicationReportRequest } from '@xj/shared/social/chat';
import type { MailPerson } from '@xj/shared/social/mail';
import type { ContactSearchResult } from '@xj/shared/social/types';
import { req } from '../../game/actions';
import { useUi } from '../../state/store';

export const communicationDate = (at: number) => new Date(at).toLocaleString('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

export function CharacterPicker({ onPick, buttonText, excluded = [] }: {
  onPick: (person: MailPerson) => void;
  buttonText: string;
  excluded?: readonly number[];
}) {
  const self = useUi((s) => s.characterId);
  const [name, setName] = useState('');
  const [matches, setMatches] = useState<MailPerson[] | null>(null);
  const search = async () => {
    if (!name.trim()) return;
    const result = await req(MsgType.ContactSearch, { name: name.trim() });
    if (!result.ok) return;
    const rows = (result.payload as ContactSearchResult).results;
    setMatches(rows.filter((p) => p.targetType === 'character' && p.targetId !== self && !excluded.includes(p.targetId))
      .slice(0, 8).map((p) => ({ charId: p.targetId, name: p.name })));
  };
  return (
    <div className="comms-picker">
      <div className="comms-row">
        <input aria-label="角色名" placeholder="搜索角色名" value={name} onChange={(e) => { setName(e.target.value); setMatches(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void search(); } }} />
        <button type="button" onClick={() => void search()} disabled={!name.trim()}>查找</button>
      </div>
      {matches?.map((p) => (
        <div key={p.charId} className="comms-row comms-spread">
          <span>{p.name}</span>
          <button type="button" onClick={() => { onPick(p); setMatches(null); setName(''); }}>{buttonText}</button>
        </div>
      ))}
      {matches?.length === 0 && <div className="comms-dim">没有匹配的角色</div>}
    </div>
  );
}

export function ReportControl({ source, id }: Pick<CommunicationReportRequest, 'source' | 'id'>) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [submitted, setSubmitted] = useState(false);
  if (submitted) return <span className="comms-dim">已举报</span>;
  if (!open) return <button type="button" onClick={() => setOpen(true)}>举报</button>;
  return (
    <form className="comms-row" onSubmit={async (e) => {
      e.preventDefault();
      if ((await req(MsgType.ChatReport, { source, id, reason })).ok) setSubmitted(true);
    }}>
      <input autoFocus aria-label="举报原因" placeholder="举报原因" required maxLength={REPORT_LIMIT} value={reason} onChange={(e) => setReason(e.target.value)} />
      <button type="submit" disabled={!reason.trim()}>提交</button>
      <button type="button" onClick={() => setOpen(false)}>取消</button>
    </form>
  );
}
