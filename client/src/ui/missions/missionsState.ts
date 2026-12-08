import { create } from 'zustand';
import type { MissionsView, MissionUpdatePayload } from '@xj/shared/missions/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';

/** 任务视图（MissionsQuery 和 MissionUpdate 推送共用；任务窗口、追踪器、指引卡读它） */
export const useMissions = create<{ view: MissionsView | null; set: (v: MissionsView | null) => void }>((set) => ({ view: null, set: (view) => set({ view }) }));

export async function refreshMissions(): Promise<void> {
  const r = await act.conn.request(MsgType.MissionsQuery);
  if (r.ok) useMissions.getState().set(r.payload as MissionsView);
}

/** 推送合进当前视图；刚结束的任务弹提示 */
export function onMissionUpdate(p: MissionUpdatePayload): void {
  const cur = useMissions.getState().view;
  if (cur) {
    useMissions.getState().set({
      ...cur,
      missions: p.missions ?? cur.missions,
      daily: p.daily ?? cur.daily,
      weekly: p.weekly ?? cur.weekly,
      guide: p.guide === undefined ? cur.guide : p.guide,
      tutorial: p.tutorial === undefined ? cur.tutorial : p.tutorial,
    });
  } else void refreshMissions();
  for (const e of p.ended ?? []) {
    const text = e.result === 'completed' ? `任务完成：${e.title}${e.rewards ? `，+${e.rewards.coins.toLocaleString()} 币 / 贡献 +${e.rewards.contribution}` : ''}` : `任务${e.result === 'abandoned' ? '已放弃' : '失败'}：${e.title}`;
    useUi.getState().notify(e.result === 'completed' ? 'normal' : 'important', text);
  }
}

act.conn.on(MsgType.MissionUpdate, (p) => onMissionUpdate(p as MissionUpdatePayload));

/** 剩余时间文字 */
export function leftText(expiresAt: number | null, now: number): string {
  if (expiresAt == null) return '无时限';
  const s = Math.max(0, Math.round((expiresAt - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
