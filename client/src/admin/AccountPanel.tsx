import { useEffect, useState } from 'react';
import type { GmAccountSearch, GmAccountStatus, GmAccountView, GmCharacterDetail, GmItemView } from '@xj/shared/admin/types';
import { dateText, request } from './api';
import type { Mutate } from './main';

const STATUS: Record<GmAccountStatus, string> = { pending: '待激活', active: '正常', banned: '已封禁', deleting: '删除中' };
const ROLE = { player: '玩家', gmAdmin: '管理员', gmObserver: '观察员' };

export function AccountPanel({ editable, pending, mutate, reportError }: {
  editable: boolean; pending: boolean; mutate: Mutate; reportError: (e: unknown) => void;
}) {
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState({ query: '', status: '' });
  const [status, setStatus] = useState('');
  const [list, setList] = useState<GmAccountSearch>({ accounts: [] });
  const [picked, setPicked] = useState<GmAccountView | null>(null);
  const [detail, setDetail] = useState<GmCharacterDetail | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [banReason, setBanReason] = useState('');
  const [secret,setSecret]=useState(''),[newName,setNewName]=useState('');
  const [invites,setInvites]=useState<{id:number;expires:number;used:boolean}[]|null>(null);
  const loadInvites=()=>request<{id:number;expires:number;used:boolean}[]>('invites').then(setInvites).catch(reportError);
  const charId = picked?.character?.id;

  const listPath = (before?: number) => `accounts?${new URLSearchParams({ q: scope.query, ...(scope.status ? { status: scope.status } : {}), ...(before ? { before: String(before) } : {}) })}`;
  useEffect(() => {
    let current = true;
    void request<GmAccountSearch>(listPath()).then((result) => { if (current) setList(result); }).catch((e) => { if (current) reportError(e); });
    return () => { current = false; };
  }, [scope, refresh]);

  useEffect(() => {
    let current = true;
    setDetail(null);
    if (charId) void request<GmCharacterDetail>(`character?id=${charId}`).then((value) => { if (current) setDetail(value); }).catch((e) => { if (current) reportError(e); });
    return () => { current = false; };
  }, [charId, refresh]);

  const reload = () => setRefresh((x) => x + 1);
  const ban = async () => {
    if (!picked) return;
    const banned = picked.status === 'active';
    if (!window.confirm(`${banned ? '封禁' : '解封'}账号 ${picked.email}？`)) return;
    if (await mutate({ kind: 'ban', accountId: picked.id, banned, reason: banReason || undefined })) {
      setPicked((current) => current?.id === picked.id ? { ...current, status: banned ? 'banned' : 'active' } : current);
      setBanReason('');
      reload();
    }
  };

  return (
    <div className="gm-account-layout">
      <section className="gm-card" aria-label="账号列表">
        <details onToggle={e=>{if(e.currentTarget.open)void loadInvites();}}><summary>邀请码</summary>
          {editable&&<button disabled={pending} onClick={async()=>{
            const r=await mutate({kind:'issueInvite'});if(r){setSecret(r.oneTimeValue?'邀请码 '+r.oneTimeValue:'请重新生成以取得新码');await loadInvites();}
          }}>生成邀请码</button>}
          {invites?.map(i=><div key={i.id}>#{i.id} · {i.used?'已使用':i.expires<=Date.now()?'已失效':dateText(i.expires)+' 到期'}{' '}
            {editable&&!i.used&&i.expires>Date.now()&&<button disabled={pending} onClick={async()=>{if(await mutate({kind:'revokeInvite',inviteId:i.id}))await loadInvites();}}>作废</button>}</div>)}
        </details>
        {secret&&<div><label>仅本次显示<input readOnly value={secret} onFocus={e=>e.currentTarget.select()}/></label><button onClick={()=>setSecret('')}>收起</button></div>}
        <form className="gm-toolbar" onSubmit={(e) => { e.preventDefault(); setScope({ query: query.trim(), status }); }}>
          <input aria-label="邮箱、角色名或编号" placeholder="邮箱、角色名或编号" value={query} onChange={(e) => setQuery(e.target.value)} />
          <select value={status} aria-label="账号状态" onChange={(e) => setStatus(e.target.value)}>
            <option value="">全部状态</option>{Object.entries(STATUS).map(([key, name]) => <option value={key} key={key}>{name}</option>)}
          </select>
          <button type="submit">搜索</button>
        </form>
        <div className="gm-account-results">
          {list.accounts.map((a) => <button className={`gm-record${picked?.id === a.id ? ' active' : ''}`} key={a.id} onClick={() => { setPicked(a); setBanReason(''); }}>
            <strong>{a.character?.name ?? a.email}</strong><span>{a.character ? `${a.email} · ` : ''}#{a.id} · {STATUS[a.status]}</span>
          </button>)}
          {!list.accounts.length && <p className="gm-muted">没有匹配的账号</p>}
        </div>
        {list.nextId && <button onClick={async () => {
          try { const page = await request<GmAccountSearch>(listPath(list.nextId)); setList((current) => ({ ...page, accounts: [...current.accounts, ...page.accounts] })); }
          catch (error) { reportError(error); }
        }}>下一页</button>}
      </section>
      <section className="gm-card gm-account-detail" aria-label="账号详情">
        {picked ? <>
          <div className="gm-subhead"><h3>{picked.character?.name ?? picked.email}</h3><span className="gm-muted">{ROLE[picked.role]} · {STATUS[picked.status]}</span></div>
          <dl className="gm-facts"><div><dt>邮箱</dt><dd>{picked.email}</dd></div><div><dt>注册</dt><dd>{dateText(picked.createdAt)}</dd></div></dl>
          {editable&&<div className="gm-toolbar">
            {picked.status==='pending'&&<button disabled={pending} onClick={async()=>{if(await mutate({kind:'activate',accountId:picked.id})){setPicked({...picked,status:'active'});setRefresh(n=>n+1);}}}>激活账号</button>}
            <button disabled={pending} onClick={async()=>{
              if(!window.confirm('重置此账号密码并结束现有登录？'))return;
              const r=await mutate({kind:'resetPassword',accountId:picked.id});
              if(r)setSecret(r.oneTimeValue?'新密码 '+r.oneTimeValue:'这次重试没有生成新密码');
            }}>重置密码</button>
            {charId!=null&&<><input aria-label="新角色名" maxLength={12} value={newName} onChange={e=>setNewName(e.target.value)}/>
            <button disabled={pending||!newName.trim()} onClick={async()=>{
              if(!window.confirm('确认改名？在线玩家需要重新登录。'))return;
              if(await mutate({kind:'renameCharacter',charId,name:newName.trim()})){setNewName('');setRefresh(n=>n+1);}
            }}>角色改名</button><button disabled={pending} onClick={async()=>{
              if(window.confirm('将当前座舰连同货舱移到最近的常设空间站？')&&await mutate({kind:'rescueShip',charId}))setRefresh(n=>n+1);
            }}>救援座舰</button></>}
          </div>}
          {editable && (picked.status === 'active' || picked.status === 'banned') && (
            <div className="gm-toolbar"><input aria-label="封禁或解封原因" placeholder="操作理由（选填）" value={banReason} maxLength={240} onChange={(e) => setBanReason(e.target.value)} />
              <button className={picked.status === 'active' ? 'gm-danger-button' : ''} disabled={pending} onClick={() => void ban()}>{picked.status === 'active' ? '封禁账号' : '解封账号'}</button></div>
          )}
          {detail && <>
            <dl className="gm-facts">
              <div><dt>角色编号</dt><dd>#{detail.character.id} · {detail.online ? '在线' : '离线'}</dd></div>
              <div><dt>克隆基地</dt><dd>{detail.baseStationName}</dd></div><div><dt>游戏币</dt><dd className="mono">{detail.balance.toLocaleString()}</dd></div>
              <div><dt>可用贡献</dt><dd className="mono">{detail.availableContribution.toLocaleString()}</dd></div><div><dt>爵位等级</dt><dd>{detail.rank}</dd></div>
              <div><dt>交易状态</dt><dd>{detail.tradeFrozen ? '冻结' : '正常'}</dd></div>
            </dl>
            <CharacterInventory key={detail.character.id} {...{ detail, editable, pending, mutate, reload, reportError }} onMore={async () => {
              try {
                const page = await request<GmCharacterDetail>(`character?id=${detail.character.id}&before=${detail.nextItemId}`);
                setDetail((current) => current?.character.id === detail.character.id ? { ...page, items: [...current.items, ...page.items] } : current);
              } catch (error) { reportError(error); }
            }} />
          </>}
        </> : <p className="gm-muted">选择一个账号查看详情</p>}
      </section>
    </div>
  );
}

function CharacterInventory({ detail, editable, pending, mutate, reload, reportError, onMore }: {
  detail: GmCharacterDetail; editable: boolean; pending: boolean; mutate: Mutate; reload: () => void; reportError: (e: unknown) => void; onMore: () => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  const [currency, setCurrency] = useState('');
  const [direction, setDirection] = useState(1);
  const [typeKey, setTypeKey] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [catalog, setCatalog] = useState<{ typeKey: string; name: string }[]>([]);
  const [reclaim, setReclaim] = useState<GmItemView | null>(null);
  const [reclaimCount, setReclaimCount] = useState('1');
  const charId = detail.character.id;
  useEffect(() => {
    if (!editable || !typeKey.trim()) return;
    let current = true;
    const timer = window.setTimeout(() => void request<typeof catalog>(`items?q=${encodeURIComponent(typeKey.trim())}`).then((value) => { if (current) setCatalog(value); })
      .catch((e) => { if (current) reportError(e); }), 250);
    return () => { current = false; window.clearTimeout(timer); };
  }, [typeKey, editable]);

  return <>
    {editable && <div className="gm-asset-tools">
      <label>变更理由 <input placeholder="选填" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={240} /></label>
      <form className="gm-toolbar" onSubmit={async (e) => {
        e.preventDefault();
        if (await mutate({ kind: 'currency', charId, amount: direction * Number(currency), reason })) { setCurrency(''); reload(); }
      }}>
        <select aria-label="游戏币操作" value={direction} onChange={(e) => setDirection(Number(e.target.value))}><option value={1}>发放游戏币</option><option value={-1}>扣除游戏币</option></select>
        <input aria-label="游戏币金额" type="number" required min="1" step="1" placeholder="金额" value={currency} onChange={(e) => setCurrency(e.target.value)} />
        <button type="submit" disabled={pending}>确认</button>
      </form>
      <form className="gm-toolbar" onSubmit={async (e) => {
        e.preventDefault();
        if (await mutate({ kind: 'grant', charId, typeKey: typeKey.trim(), quantity: Number(quantity), reason })) { setTypeKey(''); reload(); }
      }}>
        <input aria-label="物品类型" placeholder="搜索物品名称或类型键" list="gm-item-types" required value={typeKey} onChange={(e) => setTypeKey(e.target.value)} />
        <datalist id="gm-item-types">{catalog.map((it) => <option key={it.typeKey} value={it.typeKey}>{it.name}</option>)}</datalist>
        <input aria-label="发放数量" type="number" min="1" step="1" required value={quantity} onChange={(e) => setQuantity(e.target.value)} />
        <button type="submit" disabled={pending}>发放物品</button>
      </form>
    </div>}
    <h3>角色物品</h3>
    {reclaim && <form className="gm-toolbar" onSubmit={async (e) => {
      e.preventDefault();
      if (await mutate({ kind: 'reclaim', charId, itemId: reclaim.id, quantity: Number(reclaimCount), reason })) { setReclaim(null); reload(); }
    }}><label>回收 {reclaim.name} #{reclaim.id} <input aria-label="回收数量" required type="number" min="1" max={reclaim.quantity} value={reclaimCount} onChange={(e) => setReclaimCount(e.target.value)} /></label>
      <button type="submit" className="gm-danger-button" disabled={pending}>确认回收</button><button type="button" onClick={() => setReclaim(null)}>取消</button></form>}
    {!detail.items.length ? <p className="gm-muted">暂无物品</p> : <div className="gm-table-wrap"><table>
      <thead><tr><th>物品</th><th>数量</th><th>位置</th>{editable && <th>操作</th>}</tr></thead>
      <tbody>{detail.items.map((it) => <tr key={it.id}><td>{it.name}<small>#{it.id} · {it.typeKey}</small></td><td className="mono">{it.quantity.toLocaleString()}</td>
        <td>{it.stationName ?? `${it.locationType} #${it.locationId}`}</td>{editable && <td>{it.reclaimable && <button disabled={pending} onClick={() => { setReclaim(it); setReclaimCount('1'); }}>回收</button>}</td>}</tr>)}</tbody>
    </table></div>}
    {detail.nextItemId && <button onClick={() => void onMore()}>更多物品</button>}
  </>;
}
