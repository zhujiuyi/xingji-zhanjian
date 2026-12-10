import type { FittedSlots } from '../formulas/fitting';

export const MESSAGE_REFERENCE_TYPE = 'application/x-xj-reference';
export type ReferenceKind = 'system' | 'item' | 'ship' | 'character' | 'corp' | 'fitting';
export type Reference = { kind: ReferenceKind; id: string };
export interface FittingShare { name: string; shipType: string; slots: FittedSlots }

const REFERENCE = /\[\[(system|item|ship|character|corp|fitting):([a-zA-Z0-9_-]{1,96})\]\]/g;

export function referenceText(ref: Reference): string {
  return `[[${ref.kind}:${ref.id}]]`;
}

export function putMessageReference(data: { setData(type: string, text: string): void }, ref: Reference): void {
  data.setData(MESSAGE_REFERENCE_TYPE, referenceText(ref));
}

export function appendReference(value: string, token: string, limit: number): string {
  const next = value && !/\s$/.test(value) ? `${value} ${token}` : value + token;
  return next.length <= limit ? next : value;
}

export function splitReferences(text: string): (string | Reference)[] {
  const parts: (string | Reference)[] = [];
  let offset = 0;
  for (const match of text.matchAll(REFERENCE)) {
    const at = match.index;
    if (at > offset) parts.push(text.slice(offset, at));
    parts.push({ kind: match[1] as ReferenceKind, id: match[2] });
    offset = at + match[0].length;
  }
  if (text.length > offset) parts.push(text.slice(offset));
  return parts;
}

/** 仅接收本游戏提供的引用负载，保留输入中的普通文字拖放。 */
export function droppedReference(data: { getData(type: string): string }): string | null {
  const token = data.getData(MESSAGE_REFERENCE_TYPE);
  const parts = splitReferences(token);
  return parts.length === 1 && typeof parts[0] !== 'string' ? token : null;
}
