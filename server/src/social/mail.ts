import { type Fail, fail } from '@xj/shared/protocol/errors';
import {
  MAIL_BODY_LIMIT,
  MAIL_LABEL_LIMIT,
  MAIL_RECIPIENT_LIMIT,
  MAIL_SUBJECT_LIMIT,
  type MailArrivedPayload,
  type MailDetail,
  type MailMarkRequest,
  type MailPerson,
  type MailQueryRequest,
  type MailQueryResult,
  type MailReadRequest,
  type MailReadResult,
  type MailSendRequest,
  type MailSummary,
} from '@xj/shared/social/mail';
import { battlesOf } from '../battle/index';
import { corpOf } from '../corp/index';
import { membersOf } from '../corp/corpRepo';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { KeyedQueue } from '../util/keyedQueue';
import { blockedRecipients, communicationMembers, recordCommunicationReport } from './communicationRepo';
import { communicationText, positiveId } from './communicationText';
import * as R from './mailRepo';

const PAGE_SIZE = 40;

interface MailDelivery {
  id: number;
  sender: MailPerson;
  recipients: MailPerson[];
  subject: string;
}

const personOf = (p: MailPerson): MailPerson => ({ charId: p.charId, name: p.name });
const isStoredFolder = (folder: unknown): folder is R.StoredMailFolder => folder === 'inbox' || folder === 'sent';

export class MailService {
  private readonly arrivals = new KeyedQueue();

  constructor(private readonly game: GameServer, private readonly pushArrived: (id: number, payload: MailArrivedPayload) => void) {}

  async send(charId: number, req: MailSendRequest | undefined): Promise<{ id: number } | Fail> {
    const subject = communicationText(req?.subject, MAIL_SUBJECT_LIMIT);
    const body = communicationText(req?.body, MAIL_BODY_LIMIT, true);
    if (!subject || !body) return fail('INVALID_INPUT', { field: !subject ? 'subject' : 'body' });
    const to = req?.recipients;
    if (to?.kind !== 'corp' && (to?.kind !== 'characters' || !Array.isArray(to.ids) || to.ids.length < 1 || to.ids.length > MAIL_RECIPIENT_LIMIT || !to.ids.every(positiveId))) {
      return fail('INVALID_INPUT', { field: 'recipients' });
    }
    const result = await this.game.db.tx(async (q) => {
      const now = this.game.now();
      let ids: number[];
      if (to.kind === 'corp') {
        const self = await corpOf(this.game).myView(q, charId, now);
        if (!self.corp || !self.myPermissions.includes('comm.mail')) return fail('NO_PERMISSION', { permission: 'comm.mail' });
        ids = (await membersOf(q, self.corp.id)).map((p) => p.character_id).filter((id) => id !== charId);
      } else {
        ids = [...new Set(to.ids)];
      }
      const people = await communicationMembers(q, [...new Set([charId, ...ids])], true);
      const sender = people.find((p) => p.charId === charId);
      if (!sender) return fail('NO_PERMISSION');
      const desired = new Set(ids);
      const blocked = await blockedRecipients(q, charId, ids, true);
      const recipients = people.filter((p) => desired.has(p.charId) && !blocked.has(p.charId));
      if (!recipients.length || (to.kind === 'characters' && recipients.length !== ids.length)) {
        return fail('NO_PERMISSION', { reason: 'recipientsUnavailable' });
      }
      return this.store(q, sender, recipients, subject, body, 'player', now);
    });
    if ('code' in result) return result;
    await this.publish(result);
    return { id: result.id };
  }

  /** 私聊事务已锁住两方角色并核对屏蔽关系。 */
  storeOfflineChat(q: Queryable, sender: MailPerson, peer: MailPerson, text: string, now: number): Promise<MailDelivery | Fail> {
    return this.store(q, sender, [peer], `离线私聊 · ${sender.name}`, text, 'offlineChat', now);
  }

  private async store(q: Queryable, sender: MailPerson, recipients: MailPerson[], subject: string, body: string, kind: MailSummary['kind'], now: number): Promise<MailDelivery | Fail> {
    if (!await R.makeInboxRoom(q, recipients.map((p) => p.charId), now)) return fail('NO_PERMISSION', { reason: 'inboxFull' });
    const to = recipients.map(personOf);
    const id = await R.insertMail(q, { sender_id: sender.charId, sender_name: sender.name, recipients: to, subject, body, kind, sent_at: now });
    return { id, sender: personOf(sender), recipients: to, subject };
  }

  /** 发信和离线私聊共同走站内通知中心。 */
  async publish(sent: MailDelivery): Promise<void> {
    await Promise.all(sent.recipients.map((p) => this.arrivals.run(p.charId, async () => {
      const session = this.game.sessions.get(p.charId);
      if (!session?.helloDone || session.closed) return;
      const unread = await this.unread(p.charId);
      if (this.game.sessions.get(p.charId) === session && !session.closed) this.pushArrived(p.charId, { id: sent.id, unread });
    })));
    await this.game.events.emit('notifyEvent', {
      type: 'mailReceived', recipients: sent.recipients.map((p) => ({ kind: 'character', id: p.charId })),
      title: `收到${sent.sender.name}的邮件`, text: sent.subject, goto: `window:mail:${sent.id}`,
    });
  }

  unread(id: number): Promise<number> {
    return R.unreadMail(this.game.db, id, this.game.now());
  }

  async query(charId: number, req: MailQueryRequest | undefined): Promise<MailQueryResult | Fail> {
    const folder = req?.folder ?? 'inbox';
    if (folder !== 'reports' && !isStoredFolder(folder)) return fail('INVALID_INPUT', { field: 'folder' });
    if (req?.before != null && !positiveId(req.before)) return fail('INVALID_INPUT', { field: 'before' });
    const label = req?.label == null ? undefined : communicationText(req.label, MAIL_LABEL_LIMIT);
    const search = req?.search == null ? undefined : communicationText(req.search, MAIL_SUBJECT_LIMIT);
    if (label === null || search === null) return fail('INVALID_INPUT', { field: label === null ? 'label' : 'search' });
    const unread = await this.unread(charId);
    if (folder === 'reports') {
      const reports = (await battlesOf(this.game).reportList(charId)).map((r) => ({
        id: r.id, systemId: r.systemId, at: r.endedAt, title: `${this.game.map.systems[r.systemId]?.name ?? `#${r.systemId}`}战报`,
      }));
      return { items: [], reports, unread, labels: [], hasMore: false };
    }
    const now = this.game.now();
    const [rows, labels] = await Promise.all([
      R.listMail(this.game.db, charId, folder, now, { before: req?.before, label, search, limit: PAGE_SIZE + 1 }),
      R.mailLabels(this.game.db, charId, folder, now),
    ]);
    return { items: rows.slice(0, PAGE_SIZE).map(this.view), reports: [], unread, labels, hasMore: rows.length > PAGE_SIZE };
  }

  async read(charId: number, req: MailReadRequest | undefined): Promise<MailReadResult | Fail> {
    if (!positiveId(req?.id) || !isStoredFolder(req?.folder)) return fail('INVALID_INPUT', { field: 'mail' });
    return this.game.db.tx(async (q) => {
      const now = this.game.now();
      await R.lockMailbox(q, charId);
      const row = await R.mailById(q, charId, req.id, req.folder, now, true);
      if (!row) return fail('NO_PERMISSION');
      if (row.read_at == null) {
        await R.markMail(q, charId, { ...req, action: 'read' }, now);
        row.read_at = now;
      }
      const mail: MailDetail = { ...this.view(row), body: row.body };
      return { mail, unread: await R.unreadMail(q, charId, now) };
    });
  }

  async mark(charId: number, req: MailMarkRequest | undefined): Promise<{ unread: number } | Fail> {
    if (!positiveId(req?.id) || !isStoredFolder(req?.folder)) return fail('INVALID_INPUT', { field: 'mail' });
    if (!['read', 'unread', 'delete', 'addLabel', 'removeLabel'].includes(req.action)) return fail('INVALID_INPUT', { field: 'action' });
    if (req.action === 'addLabel' || req.action === 'removeLabel') {
      const label = communicationText(req.label, MAIL_LABEL_LIMIT);
      if (!label) return fail('INVALID_INPUT', { field: 'label' });
      req = { ...req, label };
    }
    const mark = req;
    return this.game.db.tx(async (q) => {
      const now = this.game.now();
      await R.lockMailbox(q, charId);
      if (!await R.mailById(q, charId, mark.id, mark.folder, now, true)) return fail('NO_PERMISSION');
      await R.markMail(q, charId, mark, now);
      return { unread: await R.unreadMail(q, charId, now) };
    });
  }

  async report(charId: number, id: number, reason: string): Promise<{ reported: boolean } | Fail> {
    const now = this.game.now();
    const row = await R.mailById(this.game.db, charId, id, 'inbox', now);
    if (!row || row.sender_id === charId) return fail('NO_PERMISSION');
    const evidence = { subject: row.subject, body: row.body, at: row.sent_at, sender: row.sender_name };
    return { reported: await recordCommunicationReport(this.game.db, charId, 'mail', id, row.sender_id, reason, evidence, now) };
  }

  private view(row: Omit<R.MailRow, 'body'>): MailSummary {
    return {
      id: row.id, sender: { charId: row.sender_id, name: row.sender_name }, recipients: row.recipients,
      folder: row.folder, subject: row.subject, kind: row.kind, at: row.sent_at, readAt: row.read_at, labels: row.labels,
    };
  }
}
