export const MAIL_RECIPIENT_LIMIT = 50;
export const MAIL_SUBJECT_LIMIT = 120;
export const MAIL_BODY_LIMIT = 10000;
export const MAIL_LABEL_LIMIT = 24;

export type MailFolder = 'inbox' | 'sent' | 'reports';

export interface MailPerson {
  charId: number;
  name: string;
}

export interface MailSummary {
  id: number;
  sender: MailPerson;
  recipients: MailPerson[];
  folder: Exclude<MailFolder, 'reports'>;
  subject: string;
  kind: 'player' | 'offlineChat' | 'system';
  at: number;
  readAt: number | null;
  labels: string[];
}

export interface MailDetail extends MailSummary {
  body: string;
}

export interface MailReport {
  id: number;
  title: string;
  systemId: number;
  at: number;
}

export interface MailQueryRequest {
  folder?: MailFolder;
  label?: string;
  search?: string;
  before?: number;
}

export interface MailQueryResult {
  items: MailSummary[];
  reports: MailReport[];
  unread: number;
  labels: string[];
  hasMore: boolean;
}

export interface MailSendRequest {
  recipients: { kind: 'characters'; ids: number[] } | { kind: 'corp' } | { kind: 'alliance' } | { kind: 'group'; groupId: number };
  subject: string;
  body: string;
}

export interface MailReadRequest {
  id: number;
  folder: Exclude<MailFolder, 'reports'>;
}

export interface MailReadResult {
  mail: MailDetail;
  unread: number;
}

export type MailMarkRequest = MailReadRequest & (
  | { action: 'read' | 'unread' | 'delete' }
  | { action: 'addLabel' | 'removeLabel'; label: string }
);

export interface MailArrivedPayload {
  id: number;
  unread: number;
}
