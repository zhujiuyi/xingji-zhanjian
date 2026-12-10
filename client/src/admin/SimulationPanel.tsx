import { useEffect, useState } from 'react';
import type { GmSimulationView } from '@xj/shared/admin/types';
import { FACTION_NAME, FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import { dateText, request } from './api';

const map = loadStarMap();
const number = (n: number): string => Number(n).toLocaleString('zh-CN');
const percent = (n: number, base: number): string => base > 0 ? `${(100 * n / base).toFixed(1)}%` : '—';

export function SimulationPanel({ reportError }: { reportError: (error: unknown) => void }) {
  const [faction, setFaction] = useState('');
  const [from, setFrom] = useState('');
  const [until, setUntil] = useState('');
  const [view, setView] = useState<GmSimulationView | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    if (busy) return;
    const query = new URLSearchParams();
    if (faction) query.set('faction', faction);
    if (from) query.set('from', String(Date.parse(from)));
    if (until) query.set('until', String(Date.parse(until)));
    setBusy(true);
    try { setView(await request<GmSimulationView>(`simulation?${query}`)); }
    catch (error) { reportError(error); }
    finally { setBusy(false); }
  };
  useEffect(() => { void refresh(); }, []);

  const economy = view?.economy;
  return <>
    <form className="gm-toolbar" onSubmit={(event) => { event.preventDefault(); void refresh(); }}>
      <label>势力 <select value={faction} onChange={(event) => setFaction(event.target.value)}>
        <option value="">全部势力</option>{FACTIONS.map((key) => <option key={key} value={key}>{FACTION_NAME[key]}</option>)}
      </select></label>
      <label>起始时间 <input type="datetime-local" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
      <label>截止时间 <input type="datetime-local" value={until} onChange={(event) => setUntil(event.target.value)} /></label>
      <button disabled={busy}>查询</button>
    </form>
    {economy && <div className="gm-card">
      <dl>
        <dt>当前货币余额</dt><dd>{number(economy.money)} 币</dd>
        <dt>期间产出 / 回收</dt><dd>{number(economy.produced)} / {number(economy.recycled)} 币</dd>
        <dt>赏金与任务产出占比</dt><dd>{percent(economy.bountyAndMission, economy.produced)}</dd>
        <dt>NPC 收购占货币产出</dt><dd>{percent(economy.npcPurchase, economy.produced)}</dd>
        <dt>NPC 参与成交</dt><dd>笔数 {percent(economy.npcTransactions, economy.transactions)} · 金额 {percent(economy.npcVolume, economy.totalVolume)}</dd>
        <dt>前 10% 角色持有的个人钱包游戏币</dt><dd>{percent(economy.richestTenth, economy.wealth)}</dd>
        {economy.sampledHourly.map((row) => <div key={row.activity}>
          <dt>{row.activity === 'mission' ? '任务' : '运输委托'}每单用时毛收入</dt>
          <dd>{row.hours > 0 ? `${number(Math.round(row.income / row.hours))} 币／小时（${row.completed} 单）` : '本期暂无可计时的完成记录'}</dd>
        </div>)}
      </dl>
      <h3>NPC 物资库短缺</h3>
      <table className="gm-table"><thead><tr><th>物资库</th><th>星域</th><th>品类</th><th>短缺率</th></tr></thead>
        <tbody>{economy.shortages.map((row) => <tr key={`${row.owner}:${row.regionId}:${row.category}`}>
          <td>{FACTION_NAME[row.owner as FactionKey] ?? row.owner}</td><td>{map.regions[row.regionId]?.name ?? row.regionId}</td><td>{row.category}</td><td>{percent(row.ratio, 1)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {view && <div className="gm-card">
      <h3>战略 AI 日志</h3>
      {!view.logs.length && <p>这个时间内没有匹配的战略记录。</p>}
      <table className="gm-table"><thead><tr><th>时间</th><th>势力</th><th>行动</th></tr></thead>
        <tbody>{view.logs.map((log) => <tr key={log.id}>
          <td>{dateText(log.at)}</td><td>{FACTION_NAME[log.faction as FactionKey] ?? log.faction}</td>
          <td><details><summary>{log.text}</summary><pre style={{ whiteSpace: 'pre-wrap' }}>{JSON.stringify(log.data, null, 2)}</pre></details></td>
        </tr>)}</tbody>
      </table>
    </div>}
  </>;
}
