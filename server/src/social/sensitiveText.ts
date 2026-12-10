import { referenceText, splitReferences } from '@xj/shared/social/references';
import type { Queryable } from '../db/db';

export interface SensitiveWord { word: string; updatedAt: number }

export function sensitiveWords(q: Queryable): Promise<SensitiveWord[]> {
  return q.query('select word, updated_at as "updatedAt" from sensitive_word order by word_key');
}

export async function storeSensitiveWord(q: Queryable, word: string, remove: boolean, now: number): Promise<void> {
  const key = word.toLowerCase();
  if (remove) await q.query('delete from sensitive_word where word_key = $1', [key]);
  else await q.query(`insert into sensitive_word (word_key, word, updated_at) values ($1, $2, $3)
    on conflict (word_key) do update set word = excluded.word, updated_at = excluded.updated_at`, [key, word, now]);
}

export async function sensitiveFilter(q: Queryable): Promise<(text: string, references?: boolean) => string> {
  const words = (await sensitiveWords(q)).map((r) => r.word).sort((a, b) => b.length - a.length);
  if (!words.length) return (value) => value;
  const pattern = new RegExp(words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu');
  const mask = (text: string) => text.replace(pattern, (word) => '*'.repeat(Array.from(word).length));
  return (text, references) => references
    ? splitReferences(text).map((part) => typeof part === 'string' ? mask(part) : referenceText(part)).join('')
    : mask(text);
}
