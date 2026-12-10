import type { GmAction, GmMapEdit } from '@xj/shared/admin/types';
import type { ErrorCode } from '@xj/shared/protocol/errors';

export class GmError extends Error {
  constructor(readonly status: number, readonly code: ErrorCode, readonly detail?: string) { super(detail ?? code); }
}

export function invalid(detail: string): never { throw new GmError(400, 'INVALID_INPUT', detail); }
export function missing(detail: string): never { throw new GmError(404, 'INVALID_INPUT', detail); }
export function conflict(detail: string): never { throw new GmError(409, 'ALREADY_TAKEN', detail); }
export function forbidden(): never { throw new GmError(403, 'NO_PERMISSION'); }

export function text(value: unknown, max: number, label: string, optional = false): string {
  if (optional && (value == null || value === '')) return '';
  if (typeof value !== 'string' || value.length > max * 2 + 16) return invalid(label);
  const result = value.trim();
  if ((!optional && !result) || Array.from(result).length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(result)) return invalid(label);
  return result;
}

export function integer(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return invalid(label);
  return value;
}

export const id = (value: unknown, label = '编号') => integer(value, 1, Number.MAX_SAFE_INTEGER, label);

export function queryId(value: string | null): number | null {
  if (!value) return null;
  if (!/^\d+$/.test(value)) return invalid('编号');
  return id(Number(value));
}

export function mapVersion(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}$/.test(value)) return invalid('星图版本');
  return value;
}

export const revision = (value: unknown) => integer(value, 0, 0x7fffffff, '草稿版本');

function mapEdit(value: unknown): GmMapEdit {
  if (!value || typeof value !== 'object') return invalid('星图修改');
  const edit = value as Record<string, unknown>;
  const target = id(edit.id);
  const name = text(edit.name, 40, '名称');
  if (/[\r\n\t]/u.test(name)) return invalid('名称');
  if (edit.kind === 'system') {
    const py = text(edit.py, 48, '星图搜索缩写', true).toLowerCase();
    if (!/^[a-z0-9]*$/.test(py)) return invalid('星图搜索缩写');
    return { kind: edit.kind, id: target, name, py, skybox: text(edit.skybox, 100, '天空盒') };
  }
  if (edit.kind === 'planet') return { kind: edit.kind, id: target, name, visual: text(edit.visual, 100, '行星贴图') };
  if (edit.kind === 'station') return { kind: edit.kind, id: target, name };
  return invalid('星图对象');
}

export function actionOf(p: Record<string, unknown>): GmAction {
  const reason = text(p.reason, 240, '操作理由', true) || undefined;
  const kind = p.kind;
  switch (kind) {
    case 'sensitiveWordSet':
    case 'sensitiveWordRemove': {
      const word = text(p.word, 64, '敏感词');
      if (/[\u0000-\u001f\u007f]/u.test(word)) return invalid('敏感词');
      return { kind, word, reason };
    }
    case 'currency': {
      const amount = integer(p.amount, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, '游戏币金额');
      if (!amount) return invalid('游戏币金额');
      return { kind, charId: id(p.charId), amount, reason };
    }
    case 'grant': return { kind, charId: id(p.charId), typeKey: text(p.typeKey, 100, '物品类型'), quantity: integer(p.quantity, 1, Number.MAX_SAFE_INTEGER, '物品数量'), reason };
    case 'reclaim': return { kind, charId: id(p.charId), itemId: id(p.itemId), quantity: integer(p.quantity, 1, Number.MAX_SAFE_INTEGER, '物品数量'), reason };
    case 'ban': {
      if (typeof p.banned !== 'boolean') return invalid('封禁状态');
      return { kind, accountId: id(p.accountId), banned: p.banned, reason };
    }
    case 'maintenance': {
      if(typeof p.cancel!=='boolean')return invalid('维护操作');
      return {kind,cancel:p.cancel,reason};
    }
    case 'activate': case 'resetPassword': return {kind,accountId:id(p.accountId),reason};
    case 'renameCharacter': return {kind,charId:id(p.charId),name:text(p.name,12,'角色名'),reason};
    case 'rescueShip': return {kind,charId:id(p.charId),reason};
    case 'issueInvite': return {kind,reason};
    case 'backup': return {kind,reason};
    case 'systemMail': return {kind,title:text(p.title,120,'主题'),text:text(p.text,10000,'正文'),reason};
    case 'revokeInvite': return {kind,inviteId:id(p.inviteId),reason};
    case 'announce': {
      if (p.level !== 'important' && p.level !== 'urgent') return invalid('公告级别');
      return { kind, title: text(p.title, 100, '公告标题'), text: text(p.text, 1000, '公告正文'), level: p.level, reason };
    }
    case 'mapEdit': return { kind, baseVersion: mapVersion(p.baseVersion), revision: revision(p.revision), edit: mapEdit(p.edit), reason };
    case 'leagueCreate': return { kind, name: text(p.name, 64, '联赛名称'), reason };
    case 'leagueEnter': return { kind, leagueId: id(p.leagueId), charId: id(p.charId), reason };
    case 'leaguePair': return { kind, leagueId: id(p.leagueId), firstId: id(p.firstId), secondId: id(p.secondId), at: integer(p.at, 0, 8_640_000_000_000_000, '对阵时间'), reason };
    case 'leagueResult': return { kind, leagueId: id(p.leagueId), matchId: id(p.matchId), firstScore: integer(p.firstScore, 0, 0x7fffffff, '比分'), secondScore: integer(p.secondScore, 0, 0x7fffffff, '比分'), reason };
    case 'leagueClose': return { kind, leagueId: id(p.leagueId), reason };
    default: return invalid('GM 操作');
  }
}
