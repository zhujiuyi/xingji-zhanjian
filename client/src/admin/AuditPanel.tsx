import { useEffect, useState } from 'react';
import type { GmAuditView } from '@xj/shared/admin/types';
import { LEDGER_CODE_LABEL } from '@xj/shared/formulas/economy';
import { dateText, request } from './api';

const ACTIONS: Record<string, string> = {
  activate:'激活账号',resetPassword:'重置密码',renameCharacter:'修改角色名',rescueShip:'救援座舰',issueInvite:'生成邀请码',revokeInvite:'作废邀请码',inviteRead:'查看邀请码',backup:'创建数据库备份',
  login: '登录', logout: '登出', accountSearch: '查询账号', characterRead: '查看角色', currency: '调整游戏币',
  grant: '发放物品', reclaim: '回收物品', ban: '调整封禁状态', announce: '发布公告', maintenance:'计划维护',mapEdit: '保存星图草稿',
  mapExport: '导出星图', leagueCreate: '创建联赛', leagueEnter: '登记报名', leaguePair: '安排对阵', leagueResult: '录入比分', leagueClose: '关闭联赛',
  auditRead: '读取审计', mapRead: '查看星图', leagueRead: '查看联赛', sessionRead: '查看会话', passwordChange: '修改密码', catalogRead: '查找物品',
};
const utcDay = (day: number) => new Date(day * 86_400_000).toISOString().slice(0, 10);

export function AuditPanel({ reportError }: { reportError: (e: unknown) => void }) {
  const [view, setView] = useState<GmAuditView | null>(null);
  const [params, setParams] = useState('');
  const [actor, setActor] = useState('');
  const [char, setChar] = useState('');
  const [item, setItem] = useState('');
  const [from, setFrom] = useState('');
  const [until, setUntil] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let current = true;
    void request<GmAuditView>(`audit?${params}`).then((value) => { if (current) setView(value); }).catch((e) => { if (current) reportError(e); });
    return () => { current = false; };
  }, [params, refresh]);

  return <div className="gm-stack">
    <section className="gm-card">
      <h3>GM 操作日志</h3>
      <form className="gm-toolbar" onSubmit={(e) => {
        e.preventDefault();
        const p = new URLSearchParams();
        if (actor) p.set('actor', actor);
        if (char) p.set('char', char);
        if (item) p.set('item', item);
        if (from) p.set('from', String(Date.parse(`${from}T00:00:00Z`)));
        if (until) p.set('until', String(Date.parse(`${until}T23:59:59.999Z`)));
        setParams(p.toString());
        setRefresh((n) => n + 1);
      }}>
        <input aria-label="GM 账号编号" placeholder="GM 账号编号" type="number" min="1" value={actor} onChange={(e) => setActor(e.target.value)} />
        <input aria-label="角色编号" placeholder="角色编号" type="number" min="1" value={char} onChange={(e) => setChar(e.target.value)} />
        <input aria-label="物品编号" placeholder="物品编号" type="number" min="1" value={item} onChange={(e) => setItem(e.target.value)} />
        <label>起始日 <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label>截止日 <input type="date" value={until} onChange={(e) => setUntil(e.target.value)} /></label>
        <button type="submit">查询</button>
      </form>
      {view && <>
        <div className="gm-table-wrap"><table><thead><tr><th>记录</th><th>时间</th><th>操作人</th><th>操作</th><th>目标</th><th>明细</th></tr></thead>
          <tbody>{view.operations.map((r) => <tr key={r.id}><td>#{r.id}</td><td>{dateText(r.at)}</td><td>#{r.actorId}</td><td>{ACTIONS[r.action] ?? r.action}</td>
            <td>{r.targetKind && `${r.targetKind} #${r.targetId}`}</td><td><details><summary>{'error' in r.result ? '失败' : '查看'}</summary>
              <pre>{JSON.stringify({ 参数: r.params, 结果: r.result }, null, 2)}</pre></details></td></tr>)}</tbody>
        </table></div>
        {view.nextId && <button onClick={async () => {
          try {
            const page = await request<GmAuditView>(`audit?${params}${params ? '&' : ''}before=${view.nextId}`);
            setView((current) => current && { ...current, operations: [...current.operations, ...page.operations], nextId: page.nextId });
          } catch (error) { reportError(error); }
        }}>更多记录</button>}
      </>}
    </section>
    {view && <>
      <section className="gm-card">
        <h3>审计告警</h3>
        {view.latestCheck && <p className={view.latestCheck.ok ? 'gm-success' : 'gm-error'}>{dateText(view.latestCheck.at)} · {view.latestCheck.ok ? '最近一次检查通过' : `${view.latestCheck.alerts} 项异常`}</p>}
        {!view.alerts.length && <p className="gm-muted">没有待处理告警</p>}
        {view.alerts.map((a) => <details key={a.id}><summary>#{a.id} {a.kind} · {a.target}</summary><pre>{JSON.stringify(a.details, null, 2)}</pre></details>)}
      </section>
      <EconomyTable title="游戏币流水（UTC）" rows={view.economy} />
      <EconomyTable title="物品流水（UTC）" rows={view.itemEconomy} />
    </>}
  </div>;
}

function EconomyTable({ title, rows }: { title: string; rows: (GmAuditView['economy'][number] & { typeKey?: string })[] }) {
  return <details className="gm-card"><summary>{title} · {rows.length} 条</summary><div className="gm-table-wrap"><table>
    <thead><tr><th>日期</th><th>流水代码</th><th>物品类型</th><th>合计</th><th>笔数</th></tr></thead>
    <tbody>{rows.map((r) => <tr key={`${r.day}-${r.code}-${r.typeKey ?? ''}`}><td>{utcDay(r.day)}</td><td>{LEDGER_CODE_LABEL[r.code] ?? r.code} · {r.code}</td>
      <td>{r.typeKey}</td><td className="mono">{r.total.toLocaleString()}</td><td className="mono">{r.count.toLocaleString()}</td></tr>)}</tbody>
  </table></div></details>;
}
