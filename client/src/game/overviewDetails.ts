import { create } from 'zustand';
import { MsgType } from '@xj/shared/protocol/messages';
import type { OverviewDetail } from '@xj/shared/settings/interface';
import { conn } from './actions';

export const useOverviewDetails = create(() => ({ rows: new Map<number, OverviewDetail>() }));

export function watchVisibleShips(): () => void {
  let active = true,
    busy = false;
  async function load() {
    if (busy) return;
    busy = true;
    try {
      const reply = await conn.request(MsgType.OverviewDetails);
      if (active && reply.ok) {
        const { rows } = reply.payload as { rows: OverviewDetail[] };
        useOverviewDetails.setState({ rows: new Map(rows.map((r) => [r.id, r])) });
      }
    } finally {
      busy = false;
    }
  }
  void load();
  const timer = window.setInterval(load, 2000);
  return () => {
    active = false;
    window.clearInterval(timer);
    useOverviewDetails.setState({ rows: new Map() });
  };
}
