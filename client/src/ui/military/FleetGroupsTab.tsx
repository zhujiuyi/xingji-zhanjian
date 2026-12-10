import { useEffect, useState } from 'react';
import type { MilitaryFleetGroup } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import type { MilitaryCtx } from './MilitaryWindow';

export function useFleetGroups(): MilitaryFleetGroup[] {
  const [groups, set] = useState<MilitaryFleetGroup[]>([]);
  const revision = useUi((s) => s.dataVersion.military);
  useEffect(() => {
    let live = true;
    void act.conn.request(MsgType.FleetGroupsQuery).then((reply) => {
      if (live && reply.ok) set((reply.payload as { groups: MilitaryFleetGroup[] }).groups);
    });
    return () => {
      live = false;
    };
  }, [revision]);
  return groups;
}

export function FleetGroupsTab({ ctx }: { ctx: MilitaryCtx }) {
  const groups = useFleetGroups();
  const [draft, setDraft] = useState<MilitaryFleetGroup>({ id: 0, name: '', fleetIds: [] });
  const [busy, setBusy] = useState(false);
  async function submit(action: 'save' | 'delete', id = draft.id) {
    if (busy) return;
    setBusy(true);
    try {
      const result = await act.req(
        MsgType.FleetGroupEdit,
        action === 'save' ? { action, id: id || undefined, name: draft.name, fleetIds: draft.fleetIds } : { action, id },
      );
      if (result.ok) {
        setDraft({ id: 0, name: '', fleetIds: [] });
        ctx.reload();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mil-tab">
      <p>在战略地图选择舰队群，即可对成员舰队下达同一指令或安排协同到达。</p>
      {groups.map((group) => (
        <div className="row" key={group.id}>
          <span>
            {group.name} · {group.fleetIds.length} 支舰队
          </span>
          <button disabled={busy} onClick={() => setDraft(group)}>
            编辑
          </button>
          <button
            disabled={busy}
            onClick={() => {
              if (confirm(`解散舰队群「${group.name}」？`)) void submit('delete', group.id);
            }}
          >
            解散
          </button>
        </div>
      ))}
      <fieldset disabled={busy}>
        <legend>{draft.id ? '编辑舰队群' : '新建舰队群'}</legend>
        <label>
          群名 <input maxLength={40} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </label>
        <div>
          {ctx.data.fleets.map((fleet) => (
            <label className="row" key={fleet.id}>
              <input
                type="checkbox"
                checked={draft.fleetIds.includes(fleet.id)}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    fleetIds: e.target.checked ? [...draft.fleetIds, fleet.id] : draft.fleetIds.filter((id) => id !== fleet.id),
                  })
                }
              />
              {fleet.name}
            </label>
          ))}
        </div>
        <button
          disabled={!draft.name.trim() || draft.fleetIds.length < 2 || draft.fleetIds.length > 50}
          onClick={() => void submit('save')}
        >
          保存舰队群
        </button>
        {draft.id > 0 && <button onClick={() => setDraft({ id: 0, name: '', fleetIds: [] })}>取消编辑</button>}
      </fieldset>
    </div>
  );
}
