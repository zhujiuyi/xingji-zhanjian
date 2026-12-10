export const CORP_ANNOUNCEMENT_LIMIT = 5;
export const CORP_BOARD_TITLE_LIMIT = 60;
export const CORP_BOARD_BODY_LIMIT = 1000;
export const CORP_EVENT_RESPONSES = ['going', 'maybe', 'declined'] as const;
export type CorpEventResponse = typeof CORP_EVENT_RESPONSES[number];

export interface CorpAnnouncement {
  id: number;
  title: string;
  text: string;
  author: string;
  updatedAt: number;
}

export interface CorpCalendarEvent {
  id: number;
  title: string;
  text: string;
  systemId: number;
  startsAt: number;
  responses: { charId: number; name: string; response: CorpEventResponse }[];
}

export interface CorpBoardView {
  announcements: CorpAnnouncement[];
  events: CorpCalendarEvent[];
  canAnnounce: boolean;
  canSchedule: boolean;
}

export type CorpBoardAction =
  | { action: 'saveAnnouncement'; id?: number; title: string; text: string }
  | { action: 'removeAnnouncement'; id: number }
  | { action: 'saveEvent'; id?: number; title: string; text: string; systemId: number; startsAt: number }
  | { action: 'removeEvent'; id: number }
  | { action: 'respond'; id: number; response: CorpEventResponse };
