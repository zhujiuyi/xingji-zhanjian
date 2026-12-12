import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { FACTION_NAME } from '@xj/shared/config/types';
import { fundedBuildTime } from '@xj/shared/formulas/nation';
import {
  NATION_POST_NAME,
  NATION_POSTS,
  type FleetLoanListView,
  type ForceQuotaView,
  type NationFiefEntry,
  type NationFoundPreview,
  type NationMembershipView,
  type NationPoolLedgerView,
  type NationPost,
  type NationTreasuryView,
  type NationView,
  type NationWarehouseView,
} from '@xj/shared/nation/types';
import type { ProfileView } from '@xj/shared/profile/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { systemName } from '../battle/battleLogic';
import { NationPlanetDevTab } from '../territory/PlanetDevTab';
import { durationText } from '../territory/territoryLogic';
import { ReplicaPanel, ShipyardPanel } from './NationShipyard';

const pack = loadConfigPack();
const fmt = (n: number) => Math.round(n).toLocaleString('zh-CN');
const KIND_NAME = { planet: '星球', system: '星系', region: '星域' } as const;
const CORE_STATE = { deploying: '部署中', online: '在线', destroyed: '已被摧毁' } as const;
const BLOCK_NAME: Record<string, string> = {
  notCorpLeader: '要由军团长部署',
  rankTooLow: '军团长爵位要男爵以上',
  alreadyHasCore: '本军团已有势力核心',
  alreadyNation: '已经是玩家势力',
  planetNotUnowned: '星球不是无主星球',
  guardsPresent: '原住守卫还在',
  guardWindowExpired: '清除守卫已超过 7 天',
  notOwnFief: '不是本军团的封地星球',
  protectedZone: '新手星系或万象星域不能建国',
  slotTaken: '设施位已被占用',
};
/** 倒计时文字（剩余小时、分钟） */
export function countdown(at: number, now: number): string {
  const ms = Math.max(0, at - now);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分`;
}
const day = (t: number) => new Date(t).toLocaleDateString('zh-CN');

type Sub = 'overview' | 'fiefs' | 'org' | 'force' | 'shipyard' | 'tech' | 'development' | 'treasury';

/**
 * 势力窗口“玩家势力”页签（M6 任务 13）：身在玩家势力时显示概况、分封、组织（军团、职务、申请、爵位名称、价格）、兵力（配额、借用舰队）、
 * 船坞招募、科技（仿制研发）（2026-12-09 补）、金库与仓库；不在玩家势力时显示建国预览和申请加入。消息 NationQuery 500 ～ FleetLoan 507，收到 NationUpdate 250 时刷新。
 */
export function NationTab() {
  const ver = useUi((s) => s.m6Version.nation);
  const inventory = useUi((s) => s.dataVersion.inventory);
  const [v, setV] = useState<NationView | null>(null);
  const [sub, setSub] = useState<Sub>('overview');
  const load = () => void act.conn.request(MsgType.NationQuery, {}).then((r) => r.ok && setV(r.payload as NationView));
  useEffect(load, [ver, inventory]);
  if (!v) return <div className="fc-msg">读取中…</div>;
  if (!v.nation || !v.me) return <NoNation />;
  const subs: [Sub, string][] = [
    ['overview', '概况'],
    ['fiefs', '分封'],
    ['org', '组织'],
    ['force', '兵力'],
    ['shipyard', '船坞'],
    ['tech', '科技'],
    ['development', '直辖开发'],
    ['treasury', '金库与仓库'],
  ];
  return (
    <div className="fc-pad">
      <div className="tabs">
        {subs.map(([k, l]) => (
          <button key={k} className={sub === k ? 'active' : ''} onClick={() => setSub(k)}>
            {l}
          </button>
        ))}
      </div>
      {sub === 'overview' && <Overview v={v} reload={load} />}
      {sub === 'fiefs' && <Fiefs v={v} reload={load} />}
      {sub === 'org' && <Org v={v} reload={load} />}
      {sub === 'force' && <Force v={v} />}
      {sub === 'shipyard' && <ShipyardPanel v={v} />}
      {sub === 'tech' && <ReplicaPanel v={v} />}
      {sub === 'development' && <NationPlanetDevTab key={v.nation.id} v={v} />}
      {sub === 'treasury' && <Treasury v={v} />}
    </div>
  );
}

function Overview({ v, reload }: { v: NationView; reload: () => void }) {
  const n = v.nation!;
  const me = v.me!;
  const now = Date.now();
  const action = async (p: object) => {
    if ((await act.req(MsgType.PlayerFactionAction, p)).ok) reload();
  };
  return (
    <div>
      <h4>{n.name}</h4>
      <div className="row">
        领袖 <b>{n.leaderName}</b> · 成立 {day(n.foundedAt)} · {n.foundingKind === 'rebellion' ? `带地叛乱（原属${n.originFaction ? FACTION_NAME[n.originFaction] : ''}）` : '无主星球建国'} · 星球 {n.planetCount} 颗
      </div>
      <div className="row">
        我的爵位 <b>{me.rankName}</b>
        {me.leader && '（领袖）'}
        {me.posts.length > 0 && ` · 职务 ${me.posts.map((p) => NATION_POST_NAME[p]).join('、')}`}
      </div>
      <div className="row">势力核心：{n.core.state ? CORE_STATE[n.core.state] : '没有'}{v.superShipyard && ` · 超级船坞${v.superShipyard.state === 'online' ? '在线' : `加装中（${countdown(v.superShipyard.endsAt ?? now, now)}）`}`}</div>
      {me.leader && n.core.state === 'online' && !v.superShipyard && <SuperShipyardInstall v={v} onInstalled={reload} />}
      {v.restricted && <div className="row warn">势力核心被毁：在本势力星球上重建之前，不能宣战、不能新分封、不能建造超级旗舰</div>}
      <h4>财政</h4>
      <div className="row mono">
        金库 {fmt(v.treasury?.balance ?? 0)} 币{(v.treasury?.arrears ?? 0) > 0 && <span className="warn">（欠款 {fmt(v.treasury!.arrears)}，进账先抵欠款）</span>} · 公共贡献库 {fmt(v.pool ?? 0)} 点
      </div>
      <div className="row mono">
        每日领地维持费 {fmt(v.upkeepPerDay ?? 0)} 币 · 每日军饷约 {fmt(v.wagesPerDay ?? 0)} 币
      </div>
      <h4>兵力</h4>
      <div className="row mono">
        兵力上限 {v.force?.cap ?? 0} · 已用 {v.force?.used ?? 0} · 分给附庸的配额 {v.force?.quotaAllocated ?? 0}（兵力点）
      </div>
      {v.abdicate && (
        <div className="row">
          {me.leader ? `已向 ${v.abdicate.toName} 发起禅让，等待对方确认（${countdown(v.abdicate.expiresAt, now)}后过期）` : `领袖要把领袖之位禅让给你（${countdown(v.abdicate.expiresAt, now)}后过期）`}
          {!me.leader && (
            <>
              <button onClick={() => void action({ action: 'abdicateAccept' })}>接受</button>
              <button onClick={() => void action({ action: 'abdicateDecline' })}>拒绝</button>
            </>
          )}
        </div>
      )}
      {me.leader && (
        <div className="row">
          <button
            className="danger"
            onClick={() => {
              if (confirm('解散玩家势力：全部封地收回，金库转入主体军团，成员爵位冻结。确定解散？')) void action({ action: 'dissolve' });
            }}
          >
            解散势力
          </button>
        </div>
      )}
    </div>
  );
}

function SuperShipyardInstall({ v, onInstalled }: { v: NationView; onInstalled: () => void }) {
  const [busy, setBusy] = useState(false);
  const kit = v.superShipyardKit;
  if (!kit) return <div className="row dim">加装超级船坞需将套件放入势力仓库或核心站的领袖机库。</div>;
  const type = pack.structureTypes[pack.nation.superShipyardStructureType];
  const funding = pack.nation.publicProjects;
  const normal = durationText(type.deployTimeS);
  const funded = durationText(fundedBuildTime(funding, type.deployTimeS));
  const useKit = async (usePool: boolean) => {
    const cost = usePool ? `和 ${fmt(funding.superShipyardPoints)} 公共贡献点` : '';
    if (!confirm(`消耗一套超级船坞套件${cost}进行加装？工期 ${usePool ? funded : normal}。`)) return;
    setBusy(true);
    try {
      if ((await act.req(MsgType.PlayerFactionAction, { action: 'superShipyard', itemId: kit.itemId, useContributionPool: usePool })).ok) onInstalled();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="row">
      <span>超级船坞套件 · {kit.source === 'warehouse' ? '势力仓库' : '核心站领袖机库'}</span>
      <button disabled={busy} onClick={() => void useKit(false)}>加装 · {normal}</button>
      <button disabled={busy || (v.pool ?? 0) < funding.superShipyardPoints} onClick={() => void useKit(true)}>公费加装 · {funded} · {fmt(funding.superShipyardPoints)} 点</button>
    </div>
  );
}

function Fiefs({ v, reload }: { v: NationView; reload: () => void }) {
  const leader = v.me!.leader;
  const vassals = v.corps;
  const now = Date.now();
  const [pick, setPick] = useState<Record<string, number>>({});
  const [rate, setRate] = useState<Record<number, { c: string; s: string }>>({});
  const action = async (p: object) => {
    if ((await act.req(MsgType.PlayerFactionAction, p)).ok) reload();
  };
  const rows = v.fiefs ?? [];
  const keyOf = (f: NationFiefEntry) => `${f.kind}:${f.targetId}`;
  return (
    <div>
      <div className="dim">领袖直接分封（不竞拍），受封军团的军团长爵位要达到门槛（男爵星球、伯爵星系、公爵星域）；收回在 24 小时后生效。</div>
      <table className="fc-table">
        <thead>
          <tr>
            <th>领土</th>
            <th>受封军团</th>
            <th>每周贡献</th>
            <th>游戏币部分</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((f) => (
            <tr key={keyOf(f)}>
              <td>
                {KIND_NAME[f.kind]} {f.name}
              </td>
              <td>
                {f.holder ? `[${f.holder.ticker}] ${f.holder.name}` : <span className="dim">势力直辖</span>}
                {f.revokeAt != null && <span className="warn">（{countdown(f.revokeAt, now)}后收回）</span>}
              </td>
              <td className="mono">
                {fmt(f.tributeContribution)}
                <span className="dim">（标准 {fmt(f.standard)}）</span>
              </td>
              <td className="mono">{Math.round(f.coinShare * 100)}% 税收</td>
              <td>
                {leader && !f.holder && (
                  <>
                    <select value={pick[keyOf(f)] ?? ''} onChange={(e) => setPick({ ...pick, [keyOf(f)]: Number(e.target.value) })}>
                      <option value="">选择军团…</option>
                      {vassals.map((c) => (
                        <option key={c.corpId} value={c.corpId} disabled={c.leaderRank < f.minRank}>
                          [{c.ticker}] {c.name}（军团长 {c.leaderRank} 级）
                        </option>
                      ))}
                    </select>
                    <button disabled={!pick[keyOf(f)] || v.restricted} onClick={() => void action({ action: 'enfeoff', kind: f.kind, targetId: f.targetId, corpId: pick[keyOf(f)] })}>
                      分封
                    </button>
                  </>
                )}
                {leader && f.holder && f.revokeAt == null && <button onClick={() => void action({ action: 'revoke', fiefId: f.fiefId })}>收回</button>}
                {leader && f.fiefId != null && (
                  <>
                    <input
                      className="num"
                      placeholder={`${f.range.min}～${f.range.max}`}
                      value={rate[f.fiefId]?.c ?? ''}
                      onChange={(e) => setRate({ ...rate, [f.fiefId!]: { c: e.target.value, s: rate[f.fiefId!]?.s ?? '' } })}
                    />
                    <input
                      className="num"
                      placeholder="0～50%"
                      value={rate[f.fiefId]?.s ?? ''}
                      onChange={(e) => setRate({ ...rate, [f.fiefId!]: { c: rate[f.fiefId!]?.c ?? '', s: e.target.value } })}
                    />
                    <button
                      onClick={() =>
                        void action({
                          action: 'tributeRate',
                          fiefId: f.fiefId,
                          contribution: Number(rate[f.fiefId!]?.c || f.tributeContribution),
                          coinShare: Number(rate[f.fiefId!]?.s || Math.round(f.coinShare * 100)) / 100,
                        })
                      }
                    >
                      设费率
                    </button>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && <div className="fc-msg">本势力还没有可分封的领土</div>}
    </div>
  );
}

function Org({ v, reload }: { v: NationView; reload: () => void }) {
  const me = v.me!;
  const n = v.nation!;
  const [m, setM] = useState<NationMembershipView | null>(null);
  const [post, setPost] = useState<{ character: string; post: NationPost; limit: string }>({ character: '', post: 'military', limit: '' });
  const [appointing, setAppointing] = useState(false);
  const [names, setNames] = useState(n.rankNames.join(' '));
  const [prices, setPrices] = useState({ quota: String(v.prices?.quotaPerWeek ?? ''), loan: String(v.prices?.loanPerDay ?? '') });
  const [accent,setAccent]=useState(n.accent??'#D4A64A');
  const [deliveryPercent, setDeliveryPercent] = useState(String(Number(((v.prices?.materialDeliveryPayRatio ?? 0) * 100).toFixed(2))));
  const loadM = () => void act.conn.request(MsgType.NationMembership, { action: 'list' }).then((r) => r.ok && setM(r.payload as NationMembershipView));
  useEffect(loadM, [v]);
  const action = async (p: object) => {
    if ((await act.req(MsgType.PlayerFactionAction, p)).ok) reload();
  };
  const appoint = async () => {
    const character = post.character.trim();
    if (!character || appointing) return;
    setAppointing(true);
    try {
      let charId: number;
      if (character.startsWith('#')) {
        const id = character.slice(1);
        charId = Number(id);
        if (!/^\d+$/.test(id) || !Number.isSafeInteger(charId) || charId < 1) {
          useUi.getState().toast('请填写有效的 #编号');
          return;
        }
      } else {
        const profile = await act.req(MsgType.ProfileQuery, { character });
        if (!profile.ok) return;
        charId = (profile.payload as ProfileView).id;
      }
      await action({ action: 'appoint', charId, post: post.post, ...(post.post === 'treasury' ? { dailyLimit: Number(post.limit || 0) } : {}) });
    } finally {
      setAppointing(false);
    }
  };
  const member = async (p: object) => {
    if ((await act.req(MsgType.NationMembership, p)).ok) {
      loadM();
      reload();
    }
  };
  return (
    <div>
      <h4>军团</h4>
      <table className="fc-table">
        <tbody>
          {v.corps.map((c) => (
            <tr key={c.corpId}>
              <td>
                [{c.ticker}] {c.name}
              </td>
              <td>{c.role === 'main' ? '主体军团' : '附庸军团'}</td>
              <td>
                军团长 {c.leaderName}（{n.rankNames[c.leaderRank] ?? c.leaderRank}）
              </td>
              <td className="mono">{c.memberCount} 人</td>
              <td className="mono">配额 {c.quotaPoints}</td>
              <td>{me.leader && c.role === 'vassal' && <button onClick={() => void member({ action: 'kick', corpId: c.corpId })}>开除</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {me.leader && !!m?.applications.length && (
        <>
          <h4>加入申请</h4>
          {m.applications.map((a) => (
            <div key={a.id} className="row">
              [{a.ticker}] {a.corpName}（{a.leaderName}，{a.memberCount} 人）
              <button onClick={() => void member({ action: 'approve', corpId: a.corpId })}>批准</button>
              <button onClick={() => void member({ action: 'reject', corpId: a.corpId })}>拒绝</button>
            </div>
          ))}
        </>
      )}
      <h4>职务</h4>
      {v.posts.map((p) => (
        <div key={`${p.charId}:${p.post}`} className="row">
          {NATION_POST_NAME[p.post]}：{p.name}
          {p.dailyLimit != null && <span className="dim">（每日取款额度 {fmt(p.dailyLimit)}）</span>}
          {me.leader && <button onClick={() => void action({ action: 'dismiss', charId: p.charId, post: p.post })}>免职</button>}
        </div>
      ))}
      {me.leader && (
        <div className="row">
          <label>任命角色 <input style={{ width: 120 }} placeholder="角色名或 #编号" value={post.character} onChange={(e) => setPost({ ...post, character: e.target.value })} /></label>
          <select aria-label="职务" value={post.post} onChange={(e) => setPost({ ...post, post: e.target.value as NationPost })}>
            {NATION_POSTS.map((p) => (
              <option key={p} value={p}>
                {NATION_POST_NAME[p]}（爵位 ≥ {pack.nation.postMinRank[p]}）
              </option>
            ))}
          </select>
          {post.post === 'treasury' && <input className="num" placeholder="每日额度" value={post.limit} onChange={(e) => setPost({ ...post, limit: e.target.value })} />}
          <button disabled={appointing || !post.character.trim()} onClick={() => void appoint()}>任命</button>
        </div>
      )}
      {me.leader && (
        <>
          <h4>爵位名称（8 个，空格分隔）</h4>
          <div className="row">
            <input style={{ width: 420 }} value={names} onChange={(e) => setNames(e.target.value)} />
            <button onClick={() => void action({ action: 'rankNames', names: names.split(/\s+/).filter(Boolean) })}>保存</button>
          </div>
          <h4>价格</h4>
          <label>势力界面强调色 <input type="color" value={accent} onChange={e=>setAccent(e.target.value)}/></label>
          <button onClick={()=>void action({action:'accent',color:accent})}>保存颜色</button>
          <div className="row">
            兵力配额 <input className="num" value={prices.quota} onChange={(e) => setPrices({ ...prices, quota: e.target.value })} /> 点 / 兵力点 / 周（{pack.nation.quota.pricePerWeek.min}～{pack.nation.quota.pricePerWeek.max}）· 借用舰队{' '}
            <input className="num" value={prices.loan} onChange={(e) => setPrices({ ...prices, loan: e.target.value })} /> 点 / 兵力点 / 天（{pack.nation.loan.pricePerDay.min}～{pack.nation.loan.pricePerDay.max}）
            <button onClick={() => void action({ action: 'prices', quotaPerWeek: Number(prices.quota), loanPerDay: Number(prices.loan) })}>保存</button>
          </div>
          <div className="row">
            <label>
              物资交付额外付款（参考价）{' '}
              <input className="num" type="number" min={0} max={100} step="any" value={deliveryPercent} onChange={(e) => setDeliveryPercent(e.target.value)} />%
            </label>
            <button disabled={!deliveryPercent || Number(deliveryPercent) < 0 || Number(deliveryPercent) > 100} onClick={() => void action({ action: 'prices', materialDeliveryPayRatio: Number(deliveryPercent) / 100 })}>保存</button>
          </div>
        </>
      )}
      {!me.leader && (
        <div className="row">
          <button onClick={() => confirm('本军团退出玩家势力（受封的封地归势力直辖）？') && void member({ action: 'leave' })}>本军团退出势力</button>
        </div>
      )}
    </div>
  );
}

function Force(_: { v: NationView }) {
  const ver = useUi((s) => s.m6Version.nation);
  const [q, setQ] = useState<ForceQuotaView | null>(null);
  const [loans, setLoans] = useState<FleetLoanListView | null>(null);
  const [pts, setPts] = useState('');
  const [days, setDays] = useState<Record<number, string>>({});
  const load = () => {
    void act.conn.request(MsgType.ForceQuotaApply, { action: 'query' }).then((r) => setQ(r.ok ? (r.payload as ForceQuotaView) : null));
    void act.conn.request(MsgType.FleetLoan, { action: 'query' }).then((r) => r.ok && setLoans(r.payload as FleetLoanListView));
  };
  useEffect(load, [ver]);
  const call = async (type: MsgType, p: object) => {
    if ((await act.req(type, p)).ok) load();
  };
  const now = Date.now();
  return (
    <div>
      <h4>兵力配额（附庸军团的军团长申领，在配额内用本军团的钱在势力船坞招募和养兵）</h4>
      {q ? (
        <div className="row">
          本军团配额 <b className="mono">{q.points}</b> / 可申领上限 {q.maxPoints} 兵力点 · 周价 {q.pricePerWeek} 点 / 兵力点{q.paidUntil > now && ` · 付到 ${day(q.paidUntil)}`}
          <input className="num" value={pts} onChange={(e) => setPts(e.target.value)} placeholder="兵力点" />
          <button onClick={() => void call(MsgType.ForceQuotaApply, { action: 'apply', points: Number(pts) })}>申领（付一周）</button>
          {q.points > 0 && <button onClick={() => void call(MsgType.ForceQuotaApply, { action: 'release' })}>退还</button>}
        </div>
      ) : (
        <div className="dim">不在本势力的军团里</div>
      )}
      <h4>借用势力舰队（按天付可用贡献；军饷和补给仍由势力付）</h4>
      {loans && (
        <>
          <div className="dim">
            我可以借 {loans.maxPoints} 兵力点以内的舰队，单价 {loans.pricePerDay} 点 / 兵力点 / 天，最长 {loans.maxDays} 天
          </div>
          <table className="fc-table">
            <tbody>
              {loans.fleets.map((f) => (
                <tr key={f.fleetId}>
                  <td>{f.name}</td>
                  <td>{systemName(f.systemId)}</td>
                  <td className="mono">{f.strength} 兵力点</td>
                  <td className="mono">{fmt(f.strength * loans.pricePerDay)} 点 / 天</td>
                  <td>
                    <input className="num" value={days[f.fleetId] ?? '1'} onChange={(e) => setDays({ ...days, [f.fleetId]: e.target.value })} /> 天
                    <button disabled={f.strength > loans.maxPoints} onClick={() => void call(MsgType.FleetLoan, { action: 'borrow', fleetId: f.fleetId, days: Number(days[f.fleetId] ?? 1) })}>
                      借用
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {loans.loans
            .filter((l) => l.status === 'active')
            .map((l) => (
              <div key={l.id} className="row">
                {l.fleetName} 借给 {l.borrowerName}（{l.strength} 兵力点，日费付到 {new Date(l.paidUntil).toLocaleString('zh-CN')}）
                <button onClick={() => void call(MsgType.FleetLoan, { action: 'return', loanId: l.id })}>归还（借用人或领袖）</button>
              </div>
            ))}
        </>
      )}
    </div>
  );
}

function Treasury({ v }: { v: NationView }) {
  const ver = useUi((s) => s.m6Version.nation);
  const [t, setT] = useState<NationTreasuryView | null>(null);
  const [w, setW] = useState<NationWarehouseView | null>(null);
  const [poolLedger, setPoolLedger] = useState<NationPoolLedgerView | null>(null);
  const [older, setOlder] = useState(false);
  const [amount, setAmount] = useState('');
  const [ex, setEx] = useState<Record<string, string>>({});
  const loadPool = async (page?: number) => {
    const result = await act.conn.request(MsgType.NationTreasury, { action: 'poolLedger', page });
    if (result.ok) {
      setOlder(page != null);
      setPoolLedger(result.payload as NationPoolLedgerView);
    }
  };
  const load = () => {
    void act.conn.request(MsgType.NationTreasury, { action: 'query' }).then((r) => r.ok && setT(r.payload as NationTreasuryView));
    void act.conn.request(MsgType.NationWarehouse, { action: 'query' }).then((r) => r.ok && setW(r.payload as NationWarehouseView));
    void loadPool();
  };
  useEffect(load, [ver]);
  const call = async (type: MsgType, p: object) => {
    if ((await act.req(type, p)).ok) load();
  };
  return (
    <div>
      <h4>金库</h4>
      {t && (
        <>
          <div className="row mono">
            余额 {fmt(t.balance)} 币{t.arrears > 0 && ` · 欠款 ${fmt(t.arrears)}`}
            {t.remainingToday != null && ` · 今天还能取 ${fmt(t.remainingToday)}`}
          </div>
          <div className="row">
            <input className="num" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="金额" />
            <button onClick={() => void call(MsgType.NationTreasury, { action: 'deposit', amount: Number(amount) })}>存入</button>
            {(v.me!.leader || v.me!.posts.includes('treasury')) && <button onClick={() => void call(MsgType.NationTreasury, { action: 'withdraw', amount: Number(amount) })}>取出</button>}
          </div>
          <table className="fc-table">
            <tbody>
              {t.log.slice(0, 20).map((l) => (
                <tr key={l.id}>
                  <td>{new Date(l.at).toLocaleString('zh-CN')}</td>
                  <td>{l.charName ?? '系统'}</td>
                  <td>{l.kind === 'materialDelivery' ? '物资交付额外付款' : l.kind === 'taskReward' ? '势力任务奖励' : ''}</td>
                  <td className="mono">{l.amount > 0 ? `+${fmt(l.amount)}` : fmt(l.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      <h4>公共贡献库</h4>
      <div className="row mono">余额 {fmt(poolLedger?.available ?? v.pool ?? 0)} 点</div>
      {poolLedger && (poolLedger.entries.length ? (
        <>
          <table className="fc-table">
            <thead><tr><th>时间</th><th>用途</th><th>变动</th><th>变动后余额</th></tr></thead>
            <tbody>
              {poolLedger.entries.map((entry) => (
                <tr key={entry.id}>
                  <td>{new Date(entry.at).toLocaleString('zh-CN')}</td>
                  <td>{poolEntryName(entry)}{entry.refId != null && ` #${entry.refId}`}</td>
                  <td className="mono">{entry.deltaAvailable > 0 ? '+' : ''}{fmt(entry.deltaAvailable)}</td>
                  <td className="mono">{fmt(entry.availableAfter)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row">
            {older && <button onClick={() => void loadPool()}>最新流水</button>}
            {poolLedger.more && <button onClick={() => void loadPool(poolLedger.entries.at(-1)?.id)}>较早流水</button>}
          </div>
        </>
      ) : <div className="dim">暂无公共贡献流水</div>)}
      <h4>势力仓库（兑换价 = 可用贡献，可另加游戏币）</h4>
      {w && !w.stationId && <div className="dim">势力核心被毁，仓库暂时不可用</div>}
      {w && w.stationId != null && (
        <>
          <div className="dim">
            本周捐献 {fmt(w.donation.weekUsed)} / {fmt(w.donation.weekCap)} 点
          </div>
          <table className="fc-table">
            <tbody>
              {w.entries.map((e) => (
                <tr key={e.typeKey}>
                  <td data-acquire={e.typeKey}>{pack.names[e.typeKey] ?? e.typeKey}</td>
                  <td className="mono">× {fmt(e.quantity)}</td>
                  <td className="mono">{e.price ? `${fmt(e.price.contribution)} 点${e.price.coins ? ` + ${fmt(e.price.coins)} 币` : ''}` : <span className="dim">未标价（参考 {fmt(e.refPrice)} 点）</span>}</td>
                  <td>
                    <input className="num" value={ex[e.typeKey] ?? '1'} onChange={(x) => setEx({ ...ex, [e.typeKey]: x.target.value })} />
                    <button disabled={!e.price} onClick={() => void call(MsgType.NationWarehouse, { action: 'exchange', typeKey: e.typeKey, quantity: Number(ex[e.typeKey] ?? 1) })}>
                      兑换
                    </button>
                    {w.canPrice && (
                      <button
                        onClick={() => {
                          const c = prompt(`「${pack.names[e.typeKey] ?? e.typeKey}」的兑换价（可用贡献，参考价的 100%～300%：${fmt(e.refPrice)}～${fmt(e.refPrice * 3)}）`, String(e.price?.contribution ?? e.refPrice));
                          if (c != null) void call(MsgType.NationWarehouse, { action: 'setPrice', typeKey: e.typeKey, contribution: Number(c), coins: e.price?.coins ?? 0 });
                        }}
                      >
                        标价
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row">
            捐献游戏币 <input className="num" value={amount} onChange={(e) => setAmount(e.target.value)} />
            <button onClick={() => void call(MsgType.NationWarehouse, { action: 'donate', coins: Number(amount) })}>捐献（一半进金库）</button>
          </div>
        </>
      )}
    </div>
  );
}

function poolEntryName(entry: NationPoolLedgerView['entries'][number]): string {
  switch (entry.refType) {
    case 'replica': return '仿制研发';
    case 'fusion': return '融合研发';
    case 'planetDev': return '直辖开发加速';
    case 'superShipyard': return '超级船坞加装加速';
    default: return entry.source === 'founding' ? '建国结转' : entry.deltaAvailable > 0 ? '贡赋入库' : '项目支出';
  }
}

/** 不在玩家势力里：建国预览、申请加入 */
function NoNation() {
  const [planet, setPlanet] = useState('');
  const [pv, setPv] = useState<NationFoundPreview | null>(null);
  const [fid, setFid] = useState('');
  const preview = async () => {
    const r = await act.req(MsgType.NationFoundPreview, { planetId: Number(planet) });
    setPv(r.ok ? (r.payload as NationFoundPreview) : null);
  };
  return (
    <div className="fc-pad">
      <h4>独立建国</h4>
      <div className="dim">
        军团长男爵以上，在无主星球（原住守卫已清除且在 7 天窗口内）或本军团的封地星球上部署势力核心；部署完成即建国。在封地上建核心是带地叛乱，会立即与原势力开战。
      </div>
      <div className="row">
        星球编号 <input className="num" value={planet} onChange={(e) => setPlanet(e.target.value)} />
        <button onClick={() => void preview()}>预览建国</button>
      </div>
      {pv && (
        <div>
          <div className="row">
            {pv.kind === 'rebellion' ? '带地叛乱' : '无主星球建国'} · 势力核心造价 {fmt(pv.price)} 币 · 部署 {Math.round(pv.deployTimeS / 3600)} 小时 · 原军团贡献池 {fmt(pv.poolBalance)} 点转入公共贡献库
          </div>
          {pv.blocks.length > 0 ? <div className="row warn">还不能建国：{pv.blocks.map((b) => BLOCK_NAME[b] ?? b).join('；')}</div> : <div className="row ok">条件满足：在该星球设施位部署势力核心套件即可开始</div>}
          <table className="fc-table">
            <thead>
              <tr>
                <th>成员</th>
                <th>保底爵位</th>
                <th>历史转入贡献池</th>
                <th>建国后爵位</th>
              </tr>
            </thead>
            <tbody>
              {pv.members.map((m) => (
                <tr key={m.charId}>
                  <td>{m.name}</td>
                  <td className="mono">{m.floorRank}</td>
                  <td className="mono">{fmt(m.poolInflow)}</td>
                  <td className="mono">{m.rank}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {pv.carriedFiefs.length > 0 && <div className="row">带走的封地：{pv.carriedFiefs.map((f) => f.name).join('、')}</div>}
          {pv.revokedFiefs.length > 0 && <div className="row warn">将被原势力收回的封地：{pv.revokedFiefs.map((f) => f.name).join('、')}</div>}
        </div>
      )}
      <h4>加入玩家势力</h4>
      <div className="row">
        势力编号 <input className="num" value={fid} onChange={(e) => setFid(e.target.value)} />
        <button onClick={() => void act.req(MsgType.NationMembership, { action: 'apply', factionId: Number(fid) })}>本军团申请加入</button>
        <button onClick={() => void act.req(MsgType.NationMembership, { action: 'cancel' })}>撤回申请</button>
      </div>
    </div>
  );
}
