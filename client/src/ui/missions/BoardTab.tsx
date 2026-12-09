import { useEffect, useState } from 'react';
import { MsgType } from '@xj/shared/protocol/messages';
import type { TaskBoardEntryView, TaskBoardKind } from '@xj/shared/war/types';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { systemName } from '../battle/battleLogic';
import { countdown } from '../faction/NationTab';
import { runGoto } from '../notify/goto';

export const BOARD_KIND_NAME: Record<TaskBoardKind, string> = {
  borderCampaign: '边境战役',
  defense: '防御事件',
  procurement: '采购合同',
  expansion: '开疆',
  restore: '复国',
  nationTask: '势力任务',
};

/**
 * 任务窗口“势力任务板”页签（M6 任务 22；《成长、探索与 PvE 设计》5.8，工程决定 20）：本势力的边境战役、防御事件、玩家势力系统任务；
 * 参加 / 退出、共享进度、预计奖励、前往。消息 TaskBoardQuery 530、TaskBoardJoin 531，收到 WarUpdate 251 时刷新。
 */
export function BoardTab() {
  const ver = useUi((s) => s.m6Version.war);
  const [rows, setRows] = useState<TaskBoardEntryView[]>([]);
  const load = () => void act.conn.request(MsgType.TaskBoardQuery, {}).then((r) => r.ok && setRows((r.payload as { entries: TaskBoardEntryView[] }).entries));
  useEffect(load, [ver]);
  const join = async (entryId: number, leave: boolean) => {
    if ((await act.req(MsgType.TaskBoardJoin, { entryId, leave })).ok) load();
  };
  const now = Date.now();
  if (!rows.length) return <div className="ms-msg">本势力任务板上暂时没有条目（边境战役、防御事件、采购合同、玩家势力系统任务会自动出现）</div>;
  return (
    <div className="ms-pad">
      {rows.map((e) => (
        <div key={e.id} className="ms-card">
          <div className="row">
            <span className="ms-tag">{BOARD_KIND_NAME[e.kind]}</span>
            <b>{e.title}</b>
            {e.expiresAt != null && <span className="dim">{countdown(e.expiresAt, now)}后到期</span>}
          </div>
          <div className="row">
            进度 <div className="ms-bar" style={{ width: 160, display: 'inline-block' }}><div style={{ width: `${Math.round(e.progress * 100)}%` }} /></div> {Math.round(e.progress * 100)}%
            <span className="dim">{e.kind === 'procurement' ? `已预留 ${e.participants} 份` : `参加 ${e.participants} 人`}</span>
            <span className="mono">
              奖励 贡献 {e.reward.contribution.toLocaleString('zh-CN')}
              {e.reward.coins > 0 && ` · ${e.reward.coins.toLocaleString('zh-CN')} 币`}（{e.kind === 'procurement' ? '每份' : '按份额分'}）
            </span>
          </div>
          <div className="row">
            {e.systemId != null && <button onClick={() => runGoto(`system:${e.systemId}`)}>前往 {systemName(e.systemId)}</button>}
            {e.joined ? <button onClick={() => void join(e.id, true)}>{e.kind === 'procurement' ? '放弃预留' : '退出'}</button> : <button onClick={() => void join(e.id, false)}>{e.kind === 'procurement' ? '预留 1 份' : '参加'}</button>}
            {e.kind === 'procurement' && <button onClick={() => runGoto('window:faction:procure')}>查看交付</button>}
          </div>
        </div>
      ))}
    </div>
  );
}
