import { useEffect, useState } from 'react';
import type { MyCorpView } from '@xj/shared/corp/types';
import type { AllianceQueryResult } from '@xj/shared/alliance/types';
import type { CommunicationGroupView } from '@xj/shared/social/rooms';
import { appendReference, droppedReference, MESSAGE_REFERENCE_TYPE } from '@xj/shared/social/references';
import { MsgType } from '@xj/shared/protocol/messages';
import { MAIL_BODY_LIMIT, MAIL_RECIPIENT_LIMIT, MAIL_SUBJECT_LIMIT, type MailPerson, type MailSendRequest } from '@xj/shared/social/mail';
import { req, conn } from '../../game/actions';
import { CharacterPicker } from './controls';
import { GroupRegistry } from './GroupRegistry';
import { ReferenceInsert } from './MessageReferences';

export interface MailDraft {
  to?: MailPerson;
  subject?: string;
}

export function MailCompose({ draft, onSent, onCancel }: { draft: MailDraft; onSent: () => void; onCancel: () => void }) {
  const [people, setPeople] = useState<MailPerson[]>(draft.to ? [draft.to] : []);
  const [corp, setCorp] = useState<string | null>(null);
  const [alliance, setAlliance] = useState<string | null>(null);
  const [mailGroup, setMailGroup] = useState<CommunicationGroupView | null>(null);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [recipientKind, setRecipientKind] = useState<MailSendRequest['recipients']['kind']>('characters');
  const [subject, setSubject] = useState(draft.subject ?? '');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const ready = !busy && (recipientKind !== 'characters' || people.length > 0) && !!subject.trim() && !!body.trim();
  const insert = (token: string) => setBody((current) => appendReference(current, token, MAIL_BODY_LIMIT));

  useEffect(() => {
    let current = true;
    void conn.request(MsgType.CorpQuery, { kind: 'mine' }).then((r) => {
      if (!r.ok || !current) return;
      const self = r.payload as MyCorpView;
      if (self.corp && self.myPermissions.includes('comm.mail')) setCorp(self.corp.name);
    });
    void conn.request(MsgType.AllianceQuery).then((r) => {
      if (!r.ok || !current) return;
      const self = (r.payload as AllianceQueryResult).alliance;
      if (self && self.permission !== 'member') setAlliance(self.name);
    });
    return () => { current = false; };
  }, []);

  return (
    <form className="comms-compose comms-scroll" onSubmit={async (e) => {
      e.preventDefault();
      if (!ready) return;
      setBusy(true);
      let recipients: MailSendRequest['recipients'];
      if (recipientKind === 'characters') recipients = { kind: 'characters', ids: people.map((p) => p.charId) };
      else if (recipientKind === 'group') {
        if (!mailGroup) { setBusy(false); return; }
        recipients = { kind: 'group', groupId: mailGroup.id };
      } else recipients = { kind: recipientKind };
      const result = await req(MsgType.MailSend, { recipients, subject, body });
      setBusy(false);
      if (result.ok) onSent();
    }}>
      {(corp || alliance || mailGroup) && <label>发送给 <select value={recipientKind} onChange={(e) => setRecipientKind(e.target.value as MailSendRequest['recipients']['kind'])}>
        <option value="characters">指定角色</option>
        {corp && <option value="corp">军团（{corp}）</option>}
        {alliance && <option value="alliance">联盟（{alliance}）</option>}
        {mailGroup && <option value="group">邮件组（{mailGroup.name}）</option>}
      </select></label>}
      <div><button type="button" aria-expanded={groupsOpen} onClick={() => setGroupsOpen(!groupsOpen)}>邮件组</button></div>
      {groupsOpen && <GroupRegistry kind="mail" pick={(group) => { setMailGroup(group); setRecipientKind('group'); setGroupsOpen(false); }} />}
      {recipientKind === 'characters' && <div className="comms-picker">
        <b>收件人 {people.length} / {MAIL_RECIPIENT_LIMIT}</b>
        <div className="comms-row comms-wrap">
          {people.map((p) => <button key={p.charId} type="button" onClick={() => setPeople((rows) => rows.filter((person) => person.charId !== p.charId))} aria-label={`移除收件人${p.name}`}>{p.name} ×</button>)}
        </div>
        {people.length < MAIL_RECIPIENT_LIMIT && <CharacterPicker buttonText="添加" excluded={people.map((p) => p.charId)}
          onPick={(person) => setPeople((rows) => rows.length < MAIL_RECIPIENT_LIMIT && !rows.some((p) => p.charId === person.charId) ? [...rows, person] : rows)} />}
      </div>}
      <label>主题<input value={subject} required maxLength={MAIL_SUBJECT_LIMIT} onChange={(e) => setSubject(e.target.value)} /></label>
      <label>正文<textarea required value={body} maxLength={MAIL_BODY_LIMIT} onChange={(e) => setBody(e.target.value)} rows={7}
        onDragOver={(e) => { if (e.dataTransfer.types.includes(MESSAGE_REFERENCE_TYPE)) e.preventDefault(); }} onDrop={(e) => {
          const token = droppedReference(e.dataTransfer);
          if (token) { e.preventDefault(); insert(token); }
        }} /></label>
      <ReferenceInsert append={insert} />
      <div className="comms-row"><button type="submit" disabled={!ready}>发送</button><button type="button" onClick={onCancel} disabled={busy}>取消</button></div>
    </form>
  );
}
