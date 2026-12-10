import { useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import type { FleetGroupAction } from '@xj/shared/social/playerGroup';
import { req, warpTo } from '../../game/actions';
import { refreshGroup, usePlayerGroup } from '../../game/playerGroups';
import { toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';

const names = loadConfigPack().names;
const map = loadStarMap();

export function PlayerGroupWindow() {
  const { group, invites, broadcast } = usePlayerGroup();
  const me = useUi((s) => s.characterId);
  const selected = useUi((s) => s.selectedId);
  const location = useUi((s) => s.location);
  const [name, setName] = useState('');
  const leader = group?.leaderId === me;
  const action = async (p: FleetGroupAction) => {
    if ((await req(MsgType.FleetGroupAction, p)).ok) await refreshGroup();
  };
  const invite = async () => {
    if ((await req(MsgType.FleetGroupInvite, { name: name.trim() })).ok) {
      setName('');
      await refreshGroup();
    }
  };
  return (
    <Window
      id="player-group"
      title="编队"
      def={{ x: 145, y: 118, w: 360, h: 480 }}
      extra={
        <button aria-label="关闭编队" onClick={() => toggleWindowKey('group')}>
          ×
        </button>
      }
    >
      <div style={{ padding: 10, overflow: 'auto', height: '100%' }}>
        {!group && <button onClick={() => void action({ action: 'create' })}>创建编队</button>}
        {invites.map((i) => (
          <p key={i.groupId}>
            {i.leader} 邀请你加入编队
            <button onClick={() => void action({ action: 'accept', groupId: i.groupId })}>接受</button>
            <button onClick={() => void action({ action: 'decline', groupId: i.groupId })}>拒绝</button>
          </p>
        ))}
        {(!group || leader) && (
          <p>
            <input value={name} placeholder="队员角色名" onChange={(e) => setName(e.target.value)} />
            <button disabled={!name.trim()} onClick={() => void invite()}>
              邀请
            </button>
          </p>
        )}
        {group && (
          <>
            {group.members.map((m) => (
              <section key={m.charId} style={{ borderBottom: '1px solid var(--border)', padding: '6px 0' }}>
                <strong>{m.name}</strong>
                {m.charId === group.leaderId && ' · 编队长'} · {m.online ? (map.systems[m.systemId!]?.name ?? '在线') : '离线'}
                {m.links.length > 0 && <div>指挥链路：{m.links.map((k) => names[k] ?? k).join('、')}</div>}
                {m.charId !== me && (
                  <div>
                    {m.shipId != null && m.systemId === location?.systemId && location?.stationId == null && (
                      <button onClick={() => void warpTo(m.shipId!, 0)}>跃迁至队员</button>
                    )}
                    {leader && (
                      <>
                        <button onClick={() => void action({ action: 'transfer', charId: m.charId })}>移交队长</button>
                        <button onClick={() => void action({ action: 'kick', charId: m.charId })}>移出</button>
                      </>
                    )}
                  </div>
                )}
              </section>
            ))}
            {broadcast && (
              <p>
                广播目标：<button onClick={() => useUi.getState().set({ selectedId: broadcast.target })}>{broadcast.name}</button>
              </p>
            )}
            {leader && (
              <p>
                <button
                  disabled={selected == null || location?.stationId != null}
                  onClick={() => void action({ action: 'broadcast', target: selected! })}
                >
                  广播选中目标
                </button>
                <button
                  disabled={selected == null || location?.stationId != null}
                  onClick={() => void action({ action: 'warp', target: selected! })}
                >
                  统一跃迁
                </button>
              </p>
            )}
            <button onClick={() => void action({ action: 'leave' })}>退出编队</button>
            {leader && (
              <button
                onClick={() => {
                  if (window.confirm('解散当前编队？')) void action({ action: 'disband' });
                }}
              >
                解散编队
              </button>
            )}
          </>
        )}
      </div>
    </Window>
  );
}
