import { useEffect, useState } from 'react';
import { request } from './api';
import type { Mutate } from './main';

interface Word { word: string; updatedAt: number }

export function SensitiveWordsPanel({ editable, pending, mutate, reportError }: {
  editable: boolean;
  pending: boolean;
  mutate: Mutate;
  reportError: (error: unknown) => void;
}) {
  const [rows, setRows] = useState<Word[]>([]);
  const [word, setWord] = useState('');
  const [reason, setReason] = useState('');
  const refresh = () => { void request<Word[]>('sensitive-words').then(setRows).catch(reportError); };
  useEffect(refresh, []);
  const save = async (kind: 'sensitiveWordSet' | 'sensitiveWordRemove', value: string) => {
    if (await mutate({ kind, word: value, reason: reason.trim() || undefined })) {
      setWord('');
      refresh();
    }
  };
  return <div>
    {editable && <form className="gm-row" onSubmit={(e) => { e.preventDefault(); if (word.trim()) void save('sensitiveWordSet', word.trim()); }}>
      <label>词条<input required maxLength={64} value={word} onChange={(e) => setWord(e.target.value)} /></label>
      <label>原因<input maxLength={240} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <button disabled={pending || !word.trim()}>保存词条</button>
    </form>}
    {rows.length ? <table className="gm-table"><thead><tr><th>词条</th><th>更新</th>{editable && <th>操作</th>}</tr></thead>
      <tbody>{rows.map((row) => <tr key={row.word}>
        <td>{row.word}</td><td>{new Date(row.updatedAt).toLocaleString('zh-CN')}</td>
        {editable && <td><button disabled={pending} onClick={() => { if (confirm(`删除词条「${row.word}」？`)) void save('sensitiveWordRemove', row.word); }}>删除</button></td>}
      </tr>)}</tbody></table> : <p className="gm-muted">暂无敏感词词条</p>}
  </div>;
}
