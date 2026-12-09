import { useEffect, useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import { STANDING_TAG_NAME, type ContactSearchResult, type ContactsView, type ContactTargetType, type StandingTag } from '@xj/shared/social/types';
import * as act from '../../game/actions';
import { toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';

const TAGS: StandingTag[] = ['friendly', 'neutral', 'hostile'];
const TAG_COLOR: Record<StandingTag, string> = { friendly: 'var(--info)', neutral: 'var(--text2)', hostile: 'var(--danger)' };
const TARGET_NAME: Record<ContactTargetType, string> = { character: '角色', corp: '军团', alliance: '联盟', playerFaction: '玩家势力' };

/**
 * 通讯录（M4 任务 19；Alt + N，420×600）：联系人（个人标记、备注、在线状态）、军团标记、屏蔽名单、按名字搜索。
 * 托管授权要求双方互标友好（或同军团）；取消友好时两人之间的授权撤销。
 */
export function ContactsWindow() {
  const ver = useUi((s) => s.dataVersion.contacts);
  const [v, setV] = useState<ContactsView | null>(null);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<ContactSearchResult['results']>([]);
  const load = () => void act.conn.request(MsgType.ContactsQuery).then((r) => r.ok && setV(r.payload as ContactsView));
  useEffect(load, [ver]);
  const edit = async (p: unknown) => {
    if ((await act.req(MsgType.ContactEdit, p)).ok) load();
  };
  return (
    <Window id="contacts-m4" title="通讯录" def={{ x: 260, y: 110, w: 420, h: 600 }} extra={<button onClick={() => toggleWindowKey('contacts')}>×</button>}>
      <div style={{ padding: '8px 12px', fontSize: 13, overflow: 'auto', height: '100%' }}>
        <div style={{ display: 'flex', gap: 6 }}>
          <input placeholder="搜索联系人或组织" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1 }} />
          <button onClick={async () => setFound(((await act.req(MsgType.ContactSearch, { name: q })).payload as ContactSearchResult)?.results ?? [])}>搜索</button>
        </div>
        {found.map((f) => (
          <div key={`${f.targetType}-${f.targetId}`} style={{ display: 'flex', gap: 6, alignItems: 'center', margin: '4px 0' }}>
            <span style={{ flex: 1 }}>
              {f.name} <span style={{ color: 'var(--text3)' }}>{TARGET_NAME[f.targetType]}</span>
            </span>
            <button onClick={() => void edit({ owner: 'self', targetType: f.targetType, targetId: f.targetId, tag: 'friendly' })}>加为友好</button>
            <button onClick={() => void edit({ owner: 'self', targetType: f.targetType, targetId: f.targetId, tag: 'neutral' })}>加入通讯录</button>
            {v?.alliance?.canEdit && !v.alliance.tags.some((c) => c.targetType === f.targetType && c.targetId === f.targetId) &&
              <button onClick={() => void edit({ owner: 'alliance', targetType: f.targetType, targetId: f.targetId, tag: 'neutral' })}>添加联盟标记</button>}
          </div>
        ))}
        <h4 style={{ margin: '10px 0 4px', fontWeight: 'normal', color: 'var(--text2)' }}>联系人（{v?.contacts.length ?? 0} / {v?.max ?? 0}）</h4>
        {(v?.contacts ?? []).map((c) => (
          <div key={`${c.targetType}-${c.targetId}`} style={{ display: 'flex', gap: 6, alignItems: 'center', margin: '3px 0' }}>
            <span style={{ width: 8, height: 8, borderRadius: 4, background: c.online ? 'var(--ok)' : 'var(--text3)' }} />
            <span style={{ flex: 1, color: TAG_COLOR[c.tag] }}>
              {c.name}
              {c.note && <span style={{ color: 'var(--text3)' }}> · {c.note}</span>}
            </span>
            <select value={c.tag} onChange={(e) => void edit({ owner: 'self', targetType: c.targetType, targetId: c.targetId, tag: e.target.value })}>
              {TAGS.map((t) => (
                <option key={t} value={t}>
                  {STANDING_TAG_NAME[t]}
                </option>
              ))}
            </select>
            <button onClick={() => void edit({ owner: 'self', targetType: c.targetType, targetId: c.targetId, remove: true })}>删</button>
            {c.targetType === 'character' && (
              <button
                onClick={async () => {
                  if ((await act.req(MsgType.ContactBlock, { charId: c.targetId, blocked: true })).ok) load();
                }}
              >
                屏蔽
              </button>
            )}
          </div>
        ))}
        {(v?.corpTags.length ?? 0) > 0 && <h4 style={{ margin: '10px 0 4px', fontWeight: 'normal', color: 'var(--text2)' }}>军团标记</h4>}
        {(v?.corpTags ?? []).map((c) => (
          <div key={`c-${c.targetType}-${c.targetId}`} style={{ color: TAG_COLOR[c.tag] }}>
            {c.name}：{STANDING_TAG_NAME[c.tag]}
          </div>
        ))}
        {v?.alliance && <>
          <h4 style={{ margin: '10px 0 4px', fontWeight: 'normal', color: 'var(--text2)' }}>联盟标记 · {v.alliance.name}</h4>
          {v.alliance.tags.map((c) => <div key={`a-${c.targetType}-${c.targetId}`} style={{ display: 'flex', gap: 6, alignItems: 'center', margin: '3px 0' }}>
            <span style={{ flex: 1, color: TAG_COLOR[c.tag] }}>{c.name}</span>
            {v.alliance?.canEdit ? <>
              <select aria-label={`${c.name}的联盟标记`} value={c.tag} onChange={(e) => void edit({ owner: 'alliance', targetType: c.targetType, targetId: c.targetId, tag: e.target.value })}>
                {TAGS.map((tag) => <option key={tag} value={tag}>{STANDING_TAG_NAME[tag]}</option>)}
              </select>
              <button onClick={() => void edit({ owner: 'alliance', targetType: c.targetType, targetId: c.targetId, remove: true })}>删除</button>
            </> : <span>{STANDING_TAG_NAME[c.tag]}</span>}
          </div>)}
        </>}
        {(v?.blocked.length ?? 0) > 0 && <h4 style={{ margin: '10px 0 4px', fontWeight: 'normal', color: 'var(--text2)' }}>屏蔽名单</h4>}
        {(v?.blocked ?? []).map((b) => (
          <div key={b.charId} style={{ display: 'flex', gap: 6 }}>
            <span style={{ flex: 1 }}>{b.name}</span>
            <button
              onClick={async () => {
                if ((await act.req(MsgType.ContactBlock, { charId: b.charId, blocked: false })).ok) load();
              }}
            >
              取消屏蔽
            </button>
          </div>
        ))}
        <div style={{ marginTop: 10, color: 'var(--text3)', fontSize: 12 }}>托管授权要求双方互标友好（同军团免）；取消友好会撤销你们之间的授权。</div>
      </div>
    </Window>
  );
}
