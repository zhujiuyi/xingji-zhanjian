import { useEffect, useState } from 'react';
import type { MyCorpView } from '@xj/shared/corp/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { MAIL_BODY_LIMIT, MAIL_RECIPIENT_LIMIT, MAIL_SUBJECT_LIMIT, type MailPerson, type MailSendRequest } from '@xj/shared/social/mail';
import { req, conn } from '../../game/actions';
import { CharacterPicker } from './controls';

export interface MailDraft {
  to?: MailPerson;
  subject?: string;
}

export function MailCompose({ draft, onSent, onCancel }: { draft: MailDraft; onSent: () => void; onCancel: () => void }) {
  const [people, setPeople] = useState<MailPerson[]>(draft.to ? [draft.to] : []);
  const [corp, setCorp] = useState<string | null>(null);
  const [sendToCorp, setSendToCorp] = useState(false);
  const [subject, setSubject] = useState(draft.subject ?? '');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const ready = !busy && (sendToCorp || people.length > 0) && !!subject.trim() && !!body.trim();

  useEffect(() => {
    let current = true;
    void conn.request(MsgType.CorpQuery, { kind: 'mine' }).then((r) => {
      if (!r.ok || !current) return;
      const self = r.payload as MyCorpView;
      if (self.corp && self.myPermissions.includes('comm.mail')) setCorp(self.corp.name);
    });
    return () => { current = false; };
  }, []);

  return (
    <form className="comms-compose comms-scroll" onSubmit={async (e) => {
      e.preventDefault();
      if (!ready) return;
      setBusy(true);
      const recipients: MailSendRequest['recipients'] = sendToCorp ? { kind: 'corp' } : { kind: 'characters', ids: people.map((p) => p.charId) };
      const result = await req(MsgType.MailSend, { recipients, subject, body });
      setBusy(false);
      if (result.ok) onSent();
    }}>
      {corp && <label className="comms-row"><input type="checkbox" checked={sendToCorp} onChange={(e) => setSendToCorp(e.target.checked)} />发送给军团（{corp}）</label>}
      {!sendToCorp && <div className="comms-picker">
        <b>收件人 {people.length} / {MAIL_RECIPIENT_LIMIT}</b>
        <div className="comms-row comms-wrap">
          {people.map((p) => <button key={p.charId} type="button" onClick={() => setPeople((rows) => rows.filter((person) => person.charId !== p.charId))} aria-label={`移除收件人${p.name}`}>{p.name} ×</button>)}
        </div>
        {people.length < MAIL_RECIPIENT_LIMIT && <CharacterPicker buttonText="添加" excluded={people.map((p) => p.charId)}
          onPick={(person) => setPeople((rows) => rows.length < MAIL_RECIPIENT_LIMIT && !rows.some((p) => p.charId === person.charId) ? [...rows, person] : rows)} />}
      </div>}
      <label>主题<input value={subject} required maxLength={MAIL_SUBJECT_LIMIT} onChange={(e) => setSubject(e.target.value)} /></label>
      <label>正文<textarea required value={body} maxLength={MAIL_BODY_LIMIT} onChange={(e) => setBody(e.target.value)} rows={7} /></label>
      <div className="comms-row"><button type="submit" disabled={!ready}>发送</button><button type="button" onClick={onCancel} disabled={busy}>取消</button></div>
    </form>
  );
}
