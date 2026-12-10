export type CommunicationGroupKind = 'chat' | 'mail';
export type CommunicationGroupAccess = 'public' | 'invite' | 'password';
export type CommunicationGroupRole = 'owner' | 'moderator' | 'member';

export interface CommunicationGroupView {
  id: number;
  kind: CommunicationGroupKind;
  name: string;
  access: CommunicationGroupAccess;
  retentionDays: number;
  role: CommunicationGroupRole | null;
  invited: boolean;
  members?: { charId: number; name: string; role: CommunicationGroupRole; muted: boolean }[];
}

export interface CommunicationGroupsView {
  groups: CommunicationGroupView[];
  mentor: boolean;
}

export type CommunicationGroupAction =
  | { action: 'mentor'; on: boolean }
  | { action: 'create'; kind: CommunicationGroupKind; name: string; access: CommunicationGroupAccess; password?: string; retentionDays?: number }
  | { action: 'join'; id: number; password?: string }
  | { action: 'leave' | 'delete'; id: number }
  | { action: 'invite' | 'kick'; id: number; charId: number }
  | { action: 'mute' | 'moderator'; id: number; charId: number; on: boolean };
