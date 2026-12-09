import { useEffect, useState } from 'react';
import type { ContactsView } from '@xj/shared/social/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../game/actions';
import { useUi } from '../state/store';
import { escortCandidates, issue, useStrategic } from './strategicState';

const map = loadStarMap();

/** 战略指令栏里的护航对象选择（点“护航”后出现）：选对象 → 确认护航（Shift 排入队列）。 */
export function EscortPicker() {
  const me = useUi((s) => s.characterId);
  const fleets = useStrategic((s) => s.fleets);
  const escort = useStrategic((s) => s.escortCharId);
  const set = useStrategic((s) => s.set);
  const [contacts, setContacts] = useState<ContactsView['contacts']>([]);
  useEffect(() => {
    void act.conn.request(MsgType.ContactsQuery).then((r) => r.ok && setContacts((r.payload as ContactsView).contacts));
  }, []);
  const list = escortCandidates(me, fleets, contacts, (id) => map.systems[id]?.name ?? '');
  const cur = escort != null && list.some((c) => c.charId === escort) ? escort : (list[0]?.charId ?? null);
  return (
    <>
      <span className="map-dim">护航对象</span>
      <select value={cur ?? ''} onChange={(e) => set({ escortCharId: Number(e.target.value) })}>
        {list.map((c) => (
          <option key={c.charId} value={c.charId}>
            {c.label}
          </option>
        ))}
      </select>
      <button
        disabled={cur == null}
        onClick={(e) => {
          set({ escortCharId: cur });
          void issue('escort', null, e.shiftKey);
        }}
      >
        确认护航
      </button>
    </>
  );
}
