import { useEffect, useState } from 'react';
import type { InventoryView } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { FACTION_NAME } from '@xj/shared/config/types';
import { CORP_PERMISSIONS_LATER, type CorpDirectoryEntry, type CorpHangarItem, type CorpMemberView, type MyCorpView, type WalletDivision } from '@xj/shared/corp/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { corpPartyKey } from '@xj/shared/war/types';
import * as act from '../../game/actions';
import { toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { AllianceTab } from './AllianceTab';
import { CorpRoles } from './CorpRoles';
import { CorpBoardPanel } from './CorpBoardPanel';
import { WarPeacePanel } from './WarPeacePanel';
import './corp.css';

const pack = loadConfigPack();
const fmt = (n: number | null) => (n == null ? '—' : Math.round(n).toLocaleString('zh-CN'));

/** 权限键的显示（后续版本的权限标灰） */
export const permText = (p: string) => ((CORP_PERMISSIONS_LATER as readonly string[]).includes(p) ? `${p}（后续版本）` : p);

type Tab = 'overview' | 'members' | 'roles' | 'wallet' | 'hangar' | 'recruit' | 'directory' | 'alliance' | 'calendar' | 'war';

/** 军团窗口（M4 任务 19；Alt + O，960×640）：概况与设置、成员与职位、钱包与贡献池、仓库、招募与申请、军团名录 / 创建。 */
export function CorpWindow() {
  const ver = useUi((s) => s.dataVersion.corp);
  const [v, setV] = useState<MyCorpView | null>(null);
  const [tab, setTab] = useState<Tab>('overview');
  const load = () => void act.conn.request(MsgType.CorpQuery, { kind: 'mine' }).then((r) => r.ok && setV(r.payload as MyCorpView));
  useEffect(load, [ver]);
  const tabs: [Tab, string][] = v?.corp
    ? [
        ['overview', '概况'],
        ['calendar', '活动日历'],
        ...(v.myPermissions.includes('diplo.war') ? [['war', '战事'] as [Tab, string]] : []),
        ['members', '成员'],
        ['roles', '职位'],
        ['wallet', '钱包'],
        ['hangar', '仓库'],
        ['recruit', '招募'],
        ['directory', '名录'],
        ['alliance', '联盟'],
      ]
    : [['directory', '名录与创建']];
  const cur = v?.corp ? tab : 'directory';
  return (
    <Window id="corp-m4" title="军团" def={{ x: 190, y: 85, w: 960, h: 640 }} extra={<button onClick={() => toggleWindowKey('corp')}>×</button>}>
      <div className="cp">
        <div className="tabs">
          {tabs.map(([k, l]) => (
            <button key={k} className={cur === k ? 'active' : ''} onClick={() => setTab(k)}>
              {l}
            </button>
          ))}
          {v?.corp && (
            <span className="cp-sum">
              [{v.corp.ticker}] {v.corp.name} · {FACTION_NAME[v.corp.faction]} · {v.corp.memberCount} / {v.corp.memberMax} 人
            </span>
          )}
        </div>
        <div className="cp-body">
          {!v && <div className="cp-msg">读取中…</div>}
          {v?.corp && cur === 'overview' && <>
            <CorpBoardPanel key={`announcement-${v.corp.id}`} version={ver} />
            <Overview v={v} reload={load} />
          </>}
          {v?.corp && cur === 'calendar' && <CorpBoardPanel key={`calendar-${v.corp.id}`} version={ver} calendar />}
          {v?.corp && cur === 'war' && <WarPeacePanel party={corpPartyKey(v.corp.id)} />}
          {v && cur === 'members' && <Members v={v} reload={load} />}
          {v && cur === 'roles' && <CorpRoles v={v} reload={load} />}
          {v && cur === 'wallet' && <Wallet v={v} reload={load} />}
          {v && cur === 'hangar' && <Hangar v={v} />}
          {v && cur === 'recruit' && <Recruit v={v} reload={load} />}
          {v && cur === 'directory' && <Directory v={v} reload={load} />}
          {v?.corp && cur === 'alliance' && <AllianceTab corpId={v.corp.id} version={ver} />}
        </div>
      </div>
    </Window>
  );
}

async function run(type: MsgType, payload: unknown, reload: () => void, ok?: string) {
  const r = await act.req(type, payload);
  if (r.ok) {
    if (ok) useUi.getState().toast(ok, 'info');
    reload();
  }
  return r.ok;
}

function Overview({ v, reload }: { v: MyCorpView; reload: () => void }) {
  const c = v.corp!;
  const [desc, setDesc] = useState(c.description);
  const [tax, setTax] = useState(Math.round(c.taxRate * 100));
  return (
    <div className="cp-pad">
      <div className="row">军团长：{c.leaderName}</div>
      <div className="row">
        <textarea value={desc} onChange={(e) => setDesc(e.target.value)} rows={3} style={{ width: 480 }} />
        <button onClick={() => void run(MsgType.CorpSettings, { description: desc }, reload, '已保存')}>保存简介</button>
      </div>
      <div className="row">
        成员税（任务、赏金游戏币）
        <input type="number" min={0} max={50} value={tax} onChange={(e) => setTax(Math.max(0, Math.min(50, Number(e.target.value) || 0)))} style={{ width: 60 }} />%
        <button disabled={!v.myPermissions.includes('wallet.tax')} onClick={() => void run(MsgType.CorpSettings, { taxRate: tax / 100 }, reload, '税率已更新')}>
          设置
        </button>
        <span className="dim">贡献税 {Math.round(c.contributionTaxRate * 100)}%</span>
      </div>
      <div className="row">
        <label>
          <input type="checkbox" checked={c.recruiting} onChange={(e) => void run(MsgType.CorpSettings, { recruiting: e.target.checked }, reload)} />
          在名录里招募
        </label>
        <label>
          <input type="checkbox" checked={c.autoAccept} onChange={(e) => void run(MsgType.CorpSettings, { autoAccept: e.target.checked }, reload)} />
          同势力申请自动通过
        </label>
      </div>
      <h4>办公室（军团仓库所在空间站，周租 {fmt(pack.corp.officeRentPerWeek)} 币）</h4>
      {c.offices.map((o) => (
        <div key={o.stationId} className="dim">
          #{o.stationId} · 租金付到 {new Date(o.rentPaidUntil).toLocaleDateString('zh-CN')}
        </div>
      ))}
      <button onClick={() => void run(MsgType.CorpSettings, { openOffice: true }, reload, '已在当前空间站开设办公室')}>在当前空间站开办公室</button>
      <h4>我的权限</h4>
      <div className="dim">{v.isLeader ? '军团长（全部权限）' : v.myPermissions.map(permText).join('、') || '新成员（只能存入）'}</div>
      {v.isLeader && (
        <div className="row" style={{ marginTop: 12 }}>
          {c.disbandAt ? (
            <>
              <span className="warn">将于 {new Date(c.disbandAt).toLocaleString('zh-CN')} 解散</span>
              <button onClick={() => void run(MsgType.CorpDisband, { cancel: true }, reload, '已撤销解散')}>撤销</button>
            </>
          ) : (
            <button className="danger" onClick={() => confirm('解散军团？24 小时冷静期内可以撤销。') && void run(MsgType.CorpDisband, {}, reload)}>
              解散军团
            </button>
          )}
        </div>
      )}
      {!v.isLeader && (
        <button className="danger" onClick={() => confirm('退出军团？') && void run(MsgType.CorpMemberAction, { kind: 'leave' }, reload, '已退出军团')}>
          退出军团
        </button>
      )}
    </div>
  );
}

function Members({ v, reload }: { v: MyCorpView; reload: () => void }) {
  const [list, setList] = useState<CorpMemberView[]>([]);
  useEffect(() => void act.conn.request(MsgType.CorpQuery, { kind: 'members' }).then((r) => r.ok && setList(r.payload as CorpMemberView[])), [v]);
  const can = (p: string) => v.myPermissions.includes(p as never);
  return (
    <div className="cp-pad">
      {v.canSucceedLeader && <button className="primary" onClick={() => {
        if (confirm('军团长已超过规定时间未上线。确认接任军团长？')) void run(MsgType.CorpMemberAction, { kind: 'succeedLeader' }, reload, '已接任军团长');
      }}>接任军团长</button>}
      <table className="grid">
        <thead>
          <tr>
            <th>成员</th>
            <th>职位</th>
            <th>贡献池转入</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.map((m) => (
            <tr key={m.charId}>
              <td>
                {m.name}
                {m.isLeader && ' （军团长）'}
              </td>
              <td>
                {can('member.role') && !m.isLeader ? (
                  <select
                    value={m.roleIds[0] ?? ''}
                    onChange={(e) => void run(MsgType.CorpMemberAction, { kind: 'setRoles', charId: m.charId, roleIds: e.target.value ? [Number(e.target.value)] : [] }, reload)}
                  >
                    <option value="">无</option>
                    {v.roles.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  m.roleIds.map((id) => v.roles.find((r) => r.id === id)?.name).join('、')
                )}
              </td>
              <td className="mono">{fmt(m.poolContributed)}</td>
              <td>
                {can('member.kick') && !m.isLeader && (
                  <button onClick={() => confirm(`开除 ${m.name}？`) && void run(MsgType.CorpMemberAction, { kind: 'kick', charId: m.charId }, reload)}>开除</button>
                )}
                {v.isLeader && !m.isLeader && (
                  <button onClick={() => confirm(`把军团长转给 ${m.name}？`) && void run(MsgType.CorpMemberAction, { kind: 'transferLeader', charId: m.charId }, reload)}>转让军团长</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Wallet({ v, reload }: { v: MyCorpView; reload: () => void }) {
  const [amount, setAmount] = useState(100_000);
  const [div, setDiv] = useState<WalletDivision>(1);
  const [pool, setPool] = useState(100);
  const c = v.corp!;
  return (
    <div className="cp-pad">
      <table className="grid">
        <tbody>
          {c.walletDivisions.map((d) => (
            <tr key={d.division} className={div === d.division ? 'sel' : ''} onClick={() => setDiv(d.division)}>
              <td>
                {d.division}. {d.name}
              </td>
              <td className="mono">{fmt(d.balance)} 币</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row">
        金额 <input type="number" min={1} value={amount} onChange={(e) => setAmount(Math.max(1, Math.floor(Number(e.target.value) || 1)))} style={{ width: 120 }} />
        <button onClick={() => void run(MsgType.CorpWalletTransfer, { kind: 'deposit', division: div, amount }, reload, '已存入')}>存入第 {div} 分部</button>
        <button disabled={!v.myPermissions.includes(`wallet.take.${div}` as never)} onClick={() => void run(MsgType.CorpWalletTransfer, { kind: 'withdraw', division: div, amount }, reload, '已取出')}>
          取出
        </button>
      </div>
      <h4>贡献池：{fmt(c.pool)}（只进不出；个人累计贡献和爵位不受影响）</h4>
      <div className="row">
        <input type="number" min={1} value={pool} onChange={(e) => setPool(Math.max(1, Math.floor(Number(e.target.value) || 1)))} style={{ width: 100 }} />
        <button onClick={() => void run(MsgType.CorpPoolTransfer, { amount: pool }, reload, '已转入贡献池')}>转入可用贡献</button>
      </div>
    </div>
  );
}

function Hangar({ v }: { v: MyCorpView }) {
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const inv = useUi((s) => s.dataVersion.inventory);
  const [items, setItems] = useState<CorpHangarItem[]>([]);
  const [mine, setMine] = useState<InventoryView['items']>([]);
  const [division, setDivision] = useState(1);
  const [showLog, setShowLog] = useState(false);
  const [log, setLog] = useState<{ id: number; division: number; character_name: string | null; type_key: string; quantity: number; direction: 'in' | 'out'; at: number }[]>([]);
  const load = () => {
    if (stationId == null) return;
    void act.conn.request(MsgType.CorpQuery, { kind: 'hangar', stationId }).then((r) => r.ok && setItems(r.payload as CorpHangarItem[]));
    void act.conn.request(MsgType.InventoryQuery, { location: { kind: 'hangar', stationId } }).then((r) => r.ok && setMine((r.payload as InventoryView).items.filter((i) => !i.bound)));
  };
  useEffect(load, [stationId, inv]);
  useEffect(() => {
    if (stationId == null || !showLog) return;
    let active = true;
    setLog([]);
    void act.conn.request(MsgType.CorpQuery, { kind: 'hangarLog', stationId }).then((r) => { if (r.ok && active) setLog(r.payload as typeof log); });
    return () => { active = false; };
  }, [stationId, showLog, inv]);
  if (stationId == null) return <div className="cp-msg">停靠在有军团办公室的空间站才能存取仓库。</div>;
  const names = v.corp!.hangarDivisions;
  return (
    <div className="cp-pad">
      <div className="dim">存入：所有成员都可以；取出需要对应分区的取出权限。每次存取都记日志。</div>
      <h4>
        个人机库 → 存入
        <select value={division} onChange={(e) => setDivision(Number(e.target.value))}>
          {names.map((n) => (
            <option key={n.division} value={n.division}>
              {n.division}. {n.name}
            </option>
          ))}
        </select>
      </h4>
      <table className="grid">
        <tbody>
          {mine.map((it) => (
            <tr key={it.id}>
              <td data-acquire={it.typeKey}>{pack.names[it.typeKey] ?? it.typeKey}</td>
              <td className="mono">{fmt(it.quantity)}</td>
              <td>
                <button
                  onClick={async () => {
                    if ((await act.req(MsgType.CorpHangarMove, { itemId: it.id, quantity: it.quantity, to: 'corp', division })).ok) load();
                  }}
                >
                  存入
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h4>军团仓库</h4>
      <table className="grid">
        <tbody>
          {items.map((it) => (
            <tr key={it.id}>
              <td>{names.find((n) => n.division === it.division)?.name ?? it.division}</td>
              <td data-acquire={it.typeKey}>{pack.names[it.typeKey] ?? it.typeKey}</td>
              <td className="mono">{fmt(it.quantity)}</td>
              <td>
                <button
                  disabled={!v.myPermissions.includes(`hangar.take.${it.division}` as never)}
                  onClick={async () => {
                    if ((await act.req(MsgType.CorpHangarMove, { itemId: it.id, quantity: it.quantity, to: 'hangar' })).ok) load();
                  }}
                >
                  取到个人机库
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!items.length && <div className="dim">这里的军团仓库是空的（或你没有查看权限）。</div>}
      {names.some((n) => v.myPermissions.includes(`hangar.view.${n.division}` as never)) && <details onToggle={(e) => setShowLog(e.currentTarget.open)}>
        <summary>仓库存取日志</summary>
        {log.length ? <table className="grid"><thead><tr><th>时间</th><th>成员</th><th>分区</th><th>物品</th><th>数量</th></tr></thead>
          <tbody>{log.map((row) => <tr key={row.id}>
            <td>{new Date(row.at).toLocaleString('zh-CN')}</td><td>{row.character_name ?? '系统'}</td>
            <td>{names.find((n) => n.division === row.division)?.name ?? row.division}</td>
            <td data-acquire={row.type_key}>{pack.names[row.type_key] ?? row.type_key}</td><td>{row.direction === 'in' ? '+' : '-'}{fmt(row.quantity)}</td>
          </tr>)}</tbody></table> : <div className="dim">暂无可查看的仓库日志</div>}
      </details>}
    </div>
  );
}

function Recruit({ v, reload }: { v: MyCorpView; reload: () => void }) {
  const [name, setName] = useState('');
  return (
    <div className="cp-pad">
      <div className="row">
        <input placeholder="角色名" value={name} onChange={(e) => setName(e.target.value)} />
        <button disabled={!name.trim() || !v.myPermissions.includes('member.recruit')} onClick={() => void run(MsgType.CorpRecruit, { kind: 'invite', charName: name.trim() }, reload, '已发出邀请')}>
          邀请
        </button>
      </div>
      <h4>入团申请</h4>
      {v.applications.map((a) => (
        <div key={a.id} className="row">
          {a.charName} <span className="dim">{a.message}</span>
          <button onClick={() => void run(MsgType.CorpRecruit, { kind: 'decide', applicationId: a.id, accept: true }, reload)}>通过</button>
          <button onClick={() => void run(MsgType.CorpRecruit, { kind: 'decide', applicationId: a.id, accept: false }, reload)}>拒绝</button>
        </div>
      ))}
      {!v.applications.length && <div className="dim">没有待处理的申请。</div>}
    </div>
  );
}

function Directory({ v, reload }: { v: MyCorpView; reload: () => void }) {
  const [list, setList] = useState<CorpDirectoryEntry[]>([]);
  const [name, setName] = useState('');
  const [ticker, setTicker] = useState('');
  useEffect(() => void act.conn.request(MsgType.CorpQuery, { kind: 'directory' }).then((r) => r.ok && setList(r.payload as CorpDirectoryEntry[])), [v]);
  return (
    <div className="cp-pad">
      {!v.corp && (
        <>
          {v.invites.map((i) => (
            <div key={i.id} className="row">
              「{i.corpName}」邀请你加入
              <button onClick={() => void run(MsgType.CorpRecruit, { kind: 'respond', applicationId: i.id, accept: true }, reload, '已加入')}>接受</button>
              <button onClick={() => void run(MsgType.CorpRecruit, { kind: 'respond', applicationId: i.id, accept: false }, reload)}>拒绝</button>
            </div>
          ))}
          <h4>创建军团（勋士以上、停靠在 NPC 空间站，创建费 {fmt(pack.corp.createFee)} 币）</h4>
          <div className="row">
            <input placeholder="全称（2～16 字）" value={name} onChange={(e) => setName(e.target.value)} />
            <input placeholder="简称（2～5 个字符）" value={ticker} onChange={(e) => setTicker(e.target.value)} style={{ width: 120 }} />
            <button className="primary" disabled={!name.trim() || !ticker.trim()} onClick={() => void run(MsgType.CorpCreate, { name, ticker }, reload, '军团已创建')}>
              创建
            </button>
          </div>
        </>
      )}
      <h4>军团名录（正在招募）</h4>
      <table className="grid">
        <tbody>
          {list.map((c) => (
            <tr key={c.id}>
              <td>
                [{c.ticker}] {c.name}
              </td>
              <td>{FACTION_NAME[c.faction]}</td>
              <td className="mono">{c.memberCount} 人</td>
              <td className="dim">{c.description}</td>
              <td>{!v.corp && <button onClick={() => void run(MsgType.CorpApply, { corpId: c.id }, reload, '已申请')}>申请加入</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
