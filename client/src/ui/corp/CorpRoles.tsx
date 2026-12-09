import { useEffect, useState } from 'react';
import type { CorpMemberView, MyCorpView } from '@xj/shared/corp/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { newRoleDraft, permGroups, permName, roleDraftOf, roleDraftProblem, roleEditPayload, roleHolders, togglePerm, ROLE_NAME_MAX, type RoleDraft } from './roleLogic';

/**
 * 军团窗口“职位”页签（CorpRoleEdit 455；《宇宙结构与社交设计》8.2）：
 * 左侧职位列表（名称、权限数、担任人数），右侧勾选权限编辑；只有军团长能新建、修改、删除，其他成员只读。
 * 给成员授予职位在“成员”页签。
 */
export function CorpRoles({ v, reload }: { v: MyCorpView; reload: () => void }) {
  const [members, setMembers] = useState<CorpMemberView[]>([]);
  const [draft, setDraft] = useState<RoleDraft | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => void act.conn.request(MsgType.CorpQuery, { kind: 'members' }).then((r) => r.ok && setMembers(r.payload as CorpMemberView[])), [v]);
  const editable = v.isLeader;
  const problem = draft ? roleDraftProblem(draft, v.roles) : null;
  const payload = draft && !problem ? roleEditPayload(draft, v.roles) : null;

  const save = async () => {
    if (!payload || busy) return;
    setBusy(true);
    const r = await act.req(MsgType.CorpRoleEdit, payload);
    setBusy(false);
    if (r.ok) {
      useUi.getState().toast(payload.kind === 'create' ? `已新建职位「${draft!.name.trim()}」` : '职位已保存', 'info');
      setDraft(null);
      reload();
    }
  };
  const remove = async (roleId: number, name: string) => {
    const n = roleHolders(members, roleId);
    if (!confirm(`删除职位「${name}」？${n ? `担任这个职位的 ${n} 名成员会失去它。` : ''}`)) return;
    if ((await act.req(MsgType.CorpRoleEdit, { kind: 'delete', roleId })).ok) {
      useUi.getState().toast(`已删除职位「${name}」`, 'info');
      if (draft?.roleId === roleId) setDraft(null);
      reload();
    }
  };

  return (
    <div className="cp-pad cp-roles">
      <div className="cp-roles-list">
        <div className="row">
          <h4 style={{ margin: 0 }}>职位（{v.roles.length}）</h4>
          {editable && <button onClick={() => setDraft(newRoleDraft())}>新建职位</button>}
        </div>
        <table className="grid">
          <tbody>
            {v.roles.map((r) => (
              <tr key={r.id} className={draft?.roleId === r.id ? 'sel' : ''} onClick={() => setDraft(roleDraftOf(r))} style={{ cursor: 'pointer' }}>
                <td>
                  {r.name}
                  {r.preset && <span className="dim">（预设）</span>}
                </td>
                <td className="dim">{r.permissions.length} 项权限</td>
                <td className="dim">{roleHolders(members, r.id)} 人</td>
                <td>
                  {editable && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void remove(r.id, r.name);
                      }}
                    >
                      删除
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!editable && <div className="dim">只有军团长能编辑职位。</div>}
      </div>
      <div className="cp-roles-edit">
        {!draft ? (
          <div className="dim">选中左侧职位查看权限{editable ? '，或新建职位' : ''}。</div>
        ) : (
          <>
            <div className="row">
              职位名
              <input value={draft.name} maxLength={ROLE_NAME_MAX} disabled={!editable} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              <span className="dim">{draft.permissions.length} 项权限</span>
            </div>
            {permGroups().map((g) => (
              <div key={g.title}>
                <h4>{g.title}</h4>
                <div className="cp-perms">
                  {g.perms.map((p) => (
                    <label key={p} title={p}>
                      <input type="checkbox" disabled={!editable} checked={draft.permissions.includes(p)} onChange={(e) => setDraft({ ...draft, permissions: togglePerm(draft.permissions, p, e.target.checked) })} />
                      {permName(p)}
                    </label>
                  ))}
                </div>
              </div>
            ))}
            {editable && (
              <div className="row" style={{ marginTop: 10 }}>
                <button className="primary" disabled={!!problem || !payload || busy} title={problem ?? (payload ? '' : '没有改动')} onClick={() => void save()}>
                  {draft.roleId == null ? '新建' : '保存'}
                </button>
                <button onClick={() => setDraft(null)}>取消</button>
                {problem && <span className="warn">{problem}</span>}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
