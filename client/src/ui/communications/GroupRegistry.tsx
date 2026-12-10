import { useEffect, useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import type { CommunicationGroupAccess, CommunicationGroupAction, CommunicationGroupKind, CommunicationGroupView, CommunicationGroupsView } from '@xj/shared/social/rooms';
import { conn, req } from '../../game/actions';
import { CharacterPicker } from './controls';

const ACCESS: Record<CommunicationGroupAccess, string> = { public: '公开', invite: '邀请', password: '密码' };

export function GroupRegistry({ kind, pick }: { kind: CommunicationGroupKind; pick: (group: CommunicationGroupView) => void }) {
  const [data, setData] = useState<CommunicationGroupsView | null>(null);
  const [name, setName] = useState('');
  const [access, setAccess] = useState<CommunicationGroupAccess>('public');
  const [password, setPassword] = useState('');
  const [retentionDays, setRetention] = useState(0);
  const [joinPassword, setJoinPassword] = useState('');
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    const result = await conn.request(MsgType.CommunicationGroupsQuery, { kind });
    if (result.ok) setData(result.payload as CommunicationGroupsView);
  };
  useEffect(() => { void refresh(); }, [kind]);

  const write = async (action: CommunicationGroupAction) => {
    if (busy) return false;
    setBusy(true);
    try {
      if (!(await req(MsgType.CommunicationGroupAction, action)).ok) return false;
      await refresh();
      return true;
    } finally {
      setBusy(false);
    }
  };

  const group = data?.groups.find((g) => g.id === selected);
  return <div className="comms-scroll comms-groups">
    {kind === 'chat' && data && <label className="comms-row">
      <input type="checkbox" checked={data.mentor} disabled={busy} onChange={(e) => void write({ action: 'mentor', on: e.target.checked })} /> 自愿加入新手频道担任导师
    </label>}
    <div className="comms-row comms-wrap">
      <select aria-label={kind === 'chat' ? '自建频道' : '邮件组'} value={selected ?? ''} onChange={(e) => {
        setSelected(Number(e.target.value) || null); setJoinPassword('');
      }}>
        <option value="">{kind === 'chat' ? '选择自建频道' : '选择邮件组'}</option>
        {data?.groups.map((g) => <option value={g.id} key={g.id}>{g.name} · {g.role ? '已加入' : g.invited ? '已受邀' : ACCESS[g.access]}</option>)}
      </select>
      <button type="button" disabled={busy} onClick={() => void refresh()}>刷新</button>
      {group?.role && <button type="button" onClick={() => pick(group)}>{kind === 'chat' ? '打开频道' : '发送给本组'}</button>}
      {group?.role && group.role !== 'owner' && <button type="button" disabled={busy} onClick={() => void write({ action: 'leave', id: group.id })}>退出</button>}
      {group?.role === 'owner' && <button type="button" disabled={busy} onClick={() => {
        if (window.confirm(`解散「${group.name}」？`)) void write({ action: 'delete', id: group.id });
      }}>解散</button>}
      {group && !group.role && <>
        {group.access === 'password' && !group.invited && <input type="password" aria-label="加入密码" value={joinPassword} maxLength={64} onChange={(e) => setJoinPassword(e.target.value)} />}
        <button type="button" disabled={busy} onClick={async () => {
          if (await write({ action: 'join', id: group.id, password: joinPassword })) setJoinPassword('');
        }}>加入</button>
      </>}
    </div>
    {group?.members && <details>
      <summary>管理成员</summary>
      <CharacterPicker buttonText="邀请" excluded={group.members.map((m) => m.charId)} onPick={(p) => void write({ action: 'invite', id: group.id, charId: p.charId })} />
      {group.members.filter((m) => m.role === 'member' || (m.role === 'moderator' && group.role === 'owner')).map((member) => (
        <div className="comms-row comms-wrap" key={member.charId}>
          <span>{member.name}{member.role === 'moderator' ? ' · 管理员' : ''}</span>
          <button type="button" disabled={busy} onClick={() => void write({ action: 'kick', id: group.id, charId: member.charId })}>移出</button>
          {kind === 'chat' && <button type="button" disabled={busy} onClick={() => void write({ action: 'mute', id: group.id, charId: member.charId, on: !member.muted })}>{member.muted ? '取消禁言' : '禁言'}</button>}
          {group.role === 'owner' && <button type="button" disabled={busy} onClick={() => void write({ action: 'moderator', id: group.id, charId: member.charId, on: member.role !== 'moderator' })}>
            {member.role === 'moderator' ? '撤销管理员' : '设为管理员'}
          </button>}
        </div>
      ))}
    </details>}
    <details>
      <summary>{kind === 'chat' ? '创建频道' : '创建邮件组'}</summary>
      <div className="comms-row comms-wrap">
        <input aria-label="名称" value={name} maxLength={32} onChange={(e) => setName(e.target.value)} />
        <select aria-label="加入方式" value={access} onChange={(e) => setAccess(e.target.value as CommunicationGroupAccess)}>
          <option value="public">公开加入</option><option value="invite">邀请加入</option>{kind === 'chat' && <option value="password">密码加入</option>}
        </select>
        {access === 'password' && <input type="password" aria-label="频道密码" value={password} maxLength={64} onChange={(e) => setPassword(e.target.value)} />}
        {kind === 'chat' && <label>保留天数 <input aria-label="保留天数" type="number" min={0} max={7} value={retentionDays} onChange={(e) => setRetention(Number(e.target.value))} /></label>}
        <button type="button" disabled={busy || !name.trim()} onClick={async () => {
          if (await write({ action: 'create', kind, name, access, password, retentionDays })) {
            setName(''); setPassword('');
          }
        }}>创建</button>
      </div>
    </details>
  </div>;
}
