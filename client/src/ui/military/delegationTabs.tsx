import { useEffect, useState } from 'react';
import type { DefensePlan, Delegation, DelegationOrganization, DelegationOverview, DelegationPreset, ShipyardQueryResult } from '@xj/shared/military/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { DelegationStructureRules } from './DelegationStructure';
import type { MilitaryCtx } from './MilitaryWindow';
import { DURATIONS, PRESET_DESC, PRESET_NAME, searchSystems, systemName } from './militaryLogic';

const fmtTime = (t: number) => new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const map = loadStarMap();
const shipPack = loadConfigPack();
const recruitTypes = Object.values(shipPack.ships).filter((hull) => !hull.npcOnly);
const ORG = { corp: '军团', playerFaction: '玩家势力' } as const;

/** 多选舰队（复选框） */
function FleetPick({ ctx, value, onChange }: { ctx: MilitaryCtx; value: number[]; onChange: (v: number[]) => void }) {
  return (
    <div className="pick">
      {ctx.data.fleets.map((f) => (
        <label key={f.id}>
          <input type="checkbox" checked={value.includes(f.id)} onChange={(e) => onChange(e.target.checked ? [...value, f.id] : value.filter((x) => x !== f.id))} />
          {f.name}
        </label>
      ))}
      {!ctx.data.fleets.length && <span className="dim">没有舰队</span>}
    </div>
  );
}

// —— 防御预案 ——

interface PlanDraft {
  systemId: number | null;
  stationId: number | null;
  garrisonFleetIds: number[];
  reinforceFleetIds: number[];
  protectFleetIds: number[];
  retreat: 'holdOut' | 'preserve';
}

/**
 * 防御预案（《舰队指挥与战略层设计》7.1；M3 挂在驻守点）：每个星系一份。保存时驻军去驻守；这里一开战就按增援规则调兵；
 * 死守 = 驻军在本星系交战不撤退。
 */
export function PlansTab({ ctx }: { ctx: MilitaryCtx }) {
  const [plans, setPlans] = useState<DefensePlan[]>([]);
  const [draft, setDraft] = useState<PlanDraft | null>(null);
  const [search, setSearch] = useState('');
  const me = useUi((s) => s.characterId);
  const load = () => void act.conn.request(MsgType.DefensePlanQuery).then((r) => r.ok && setPlans((r.payload as { plans: DefensePlan[] }).plans));
  useEffect(load, [ctx.data]);
  const fleetName = (id: number) => ctx.data.fleets.find((f) => f.id === id)?.name ?? `#${id}`;
  const save = async () => {
    if (!draft?.systemId) return;
    const r = await act.req(MsgType.DefensePlanSave, { ...draft, systemId: draft.systemId });
    if (r.ok) {
      useUi.getState().toast('预案已保存，驻军正在前往驻守', 'info');
      setDraft(null);
      ctx.reload();
      load();
    }
  };
  return (
    <div className="mil-pad">
      <div className="row">
        <button onClick={() => setDraft({ systemId: null, stationId: null, garrisonFleetIds: [], reinforceFleetIds: [], protectFleetIds: [], retreat: 'preserve' })}>新建预案</button>
        <span className="dim">驻军：常驻这里的舰队；增援：这里开战时从别处调来的舰队；优先保护：这些舰队在这里交战也触发增援。</span>
      </div>
      <table className="grid">
        <thead>
          <tr>
            <th>星系</th>
            <th>驻军</th>
            <th>增援</th>
            <th>撤退条件</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {plans.map((p) => (
            <tr key={p.id}>
              <td>
                {systemName(p.systemId)}
                {p.ownerId !== me && <span className="dim">（托管）</span>}
              </td>
              <td>{p.garrisonFleetIds.map(fleetName).join('、') || '—'}</td>
              <td>{p.reinforceFleetIds.map(fleetName).join('、') || '—'}</td>
              <td>{p.retreat === 'holdOut' ? '死守' : '保存兵力'}</td>
              <td>
                {p.ownerId === me && (
                  <button onClick={() => setDraft({ systemId: p.systemId, stationId: p.stationId, garrisonFleetIds: p.garrisonFleetIds, reinforceFleetIds: p.reinforceFleetIds, protectFleetIds: p.protectFleetIds, retreat: p.retreat })}>编辑</button>
                )}
                {p.ownerId === me && (
                  <button
                    onClick={async () => {
                      if ((await act.req(MsgType.DefensePlanDelete, { planId: p.id })).ok) load();
                    }}
                  >
                    删除
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!plans.length && <div className="dim">还没有防御预案。</div>}
      {draft && (
        <div className="mil-form">
          <div className="row">
            <b>星系</b>
            {draft.systemId != null ? (
              <span>
                {systemName(draft.systemId)} <button onClick={() => setDraft({ ...draft, systemId: null })}>换</button>
              </span>
            ) : (
              <>
                <input placeholder="星系名或拼音首字母" value={search} onChange={(e) => setSearch(e.target.value)} />
                {searchSystems(search).map((s) => (
                  <button key={s.id} onClick={() => setDraft({ ...draft, systemId: s.id })}>
                    {s.name}
                  </button>
                ))}
              </>
            )}
          </div>
          <div className="row">
            <b>驻军</b>
            <FleetPick ctx={ctx} value={draft.garrisonFleetIds} onChange={(v) => setDraft({ ...draft, garrisonFleetIds: v })} />
          </div>
          <div className="row">
            <b>增援</b>
            <FleetPick ctx={ctx} value={draft.reinforceFleetIds} onChange={(v) => setDraft({ ...draft, reinforceFleetIds: v })} />
          </div>
          <div className="row">
            <b>优先保护</b>
            <FleetPick ctx={ctx} value={draft.protectFleetIds} onChange={(v) => setDraft({ ...draft, protectFleetIds: v })} />
          </div>
          <div className="row">
            <b>撤退条件</b>
            <label>
              <input type="radio" checked={draft.retreat === 'preserve'} onChange={() => setDraft({ ...draft, retreat: 'preserve' })} />
              保存兵力（按各舰队自己的撤退条件）
            </label>
            <label>
              <input type="radio" checked={draft.retreat === 'holdOut'} onChange={() => setDraft({ ...draft, retreat: 'holdOut' })} />
              死守（驻军在这里交战不撤退）
            </label>
          </div>
          <div className="row">
            <button className="primary" disabled={draft.systemId == null} onClick={save}>
              保存
            </button>
            <button onClick={() => setDraft(null)}>取消</button>
          </div>
        </div>
      )}
    </div>
  );
}

// —— 托管授权 ——

/** 托管授权（《宇宙结构与社交设计》第 11 章）：给朋友授权指挥自己的舰队；收到的授权可以随时放弃。 */
export function DelegationTab({ ctx }: { ctx: MilitaryCtx }) {
  const [ov, setOv] = useState<DelegationOverview | null>(null);
  const [name, setName] = useState('');
  const [preset, setPreset] = useState<DelegationPreset>('guard');
  const [fleets, setFleets] = useState<number[]>([]);
  const [duration, setDuration] = useState<number | null>(DURATIONS[1].ms);
  const [onlyOffline, setOnlyOffline] = useState(false);
  const [organization, setOrganization] = useState<DelegationOrganization | ''>('');
  const [sys, setSys] = useState<number | null>(null);
  const [planet, setPlanet] = useState<number | null>(null);
  const [budget, setBudget] = useState('');
  const [recruiting, setRecruiting] = useState<Delegation | null>(null);
  const load = () => void act.conn.request(MsgType.DelegationQuery).then((r) => r.ok && setOv(r.payload as DelegationOverview));
  useEffect(load, [ctx.data]);
  const revoke = async (id: number) => {
    if ((await act.req(MsgType.DelegationRevoke, { delegationId: id })).ok) load();
  };
  const scope = (ids: number[]) => (ids.length ? ids.map((id) => ctx.data.fleets.find((f) => f.id === id)?.name ?? `#${id}`).join('、') : '全部舰队');
  const describeScope = (d: Delegation) => [
    d.organization ? ORG[d.organization.type] : '个人',
    d.planetId ? map.planets[d.planetId]?.name : d.systemId ? systemName(d.systemId) : null,
    scope(d.fleetIds),
  ].filter(Boolean).join(' · ');
  const orgFleets = ov?.organizationChoices?.find((choice) => choice.type === organization)?.fleets ?? [];
  return (
    <div className="mil-pad">
      <h4>授权给朋友</h4>
      <div className="mil-form">
        <div className="row">
          <input placeholder="角色名" value={name} onChange={(e) => setName(e.target.value)} />
          <select value={preset} onChange={(e) => setPreset(e.target.value as DelegationPreset)}>
            {(Object.keys(PRESET_NAME) as DelegationPreset[]).map((k) => (
              <option key={k} value={k}>
                {PRESET_NAME[k]}
              </option>
            ))}
          </select>
          <span className="dim">{PRESET_DESC[preset]}</span>
        </div>
        <div className="row">
          <b>授权身份</b>
          <select value={organization} onChange={(e) => { setOrganization(e.target.value as DelegationOrganization | ''); setFleets([]); }}>
            <option value="">个人</option>
            {ov?.organizationChoices?.map(({ type }) => <option value={type} key={type}>{ORG[type]}</option>)}
          </select>
          {organization && preset === 'full' && <label>补员游戏币上限 <input type="number" min={0} step={1} value={budget} placeholder="留空不限" onChange={(e) => setBudget(e.target.value)} /></label>}
        </div>
        <div className="row">
          <b>范围</b>
          {organization ? <div className="pick">{orgFleets.map((f) => <label key={f.id}>
            <input type="checkbox" checked={fleets.includes(f.id)} onChange={(e) => setFleets(e.target.checked ? [...fleets, f.id] : fleets.filter((id) => id !== f.id))} />{f.name}
          </label>)}</div> : <FleetPick ctx={ctx} value={fleets} onChange={setFleets} />}
          <span className="dim">不勾 = 全部舰队</span>
        </div>
        <div className="row">
          <label>星系 <select value={sys ?? ''} onChange={(e) => { setSys(Number(e.target.value) || null); setPlanet(null); }}>
            <option value="">不限</option>{Object.values(map.systems).map((s) => <option value={s.id} key={s.id}>{s.name}</option>)}
          </select></label>
          {sys != null && <label>星球 <select value={planet ?? ''} onChange={(e) => setPlanet(Number(e.target.value) || null)}>
            <option value="">全星系</option>{map.systems[sys]?.planetIds.map((id) => <option value={id} key={id}>{map.planets[id]?.name}</option>)}
          </select></label>}
        </div>
        <div className="row">
          <b>期限</b>
          <select value={duration ?? ''} onChange={(e) => setDuration(e.target.value === '' ? null : Number(e.target.value))}>
            {DURATIONS.map((d) => (
              <option key={d.label} value={d.ms ?? ''}>
                {d.label}
              </option>
            ))}
          </select>
          <label>
            <input type="checkbox" checked={onlyOffline} onChange={(e) => setOnlyOffline(e.target.checked)} />
            仅在我离线时生效
          </label>
          <button
            className="primary"
            disabled={!name.trim()}
            onClick={async () => {
              const r = await act.req(MsgType.DelegationGrant, { granteeName: name.trim(), preset, fleetIds: fleets, durationMs: duration, onlyOffline,
                organization: organization || undefined, systemId: sys ?? undefined, planetId: planet ?? undefined,
                recruitBudget: organization && preset === 'full' && budget !== '' ? Number(budget) : undefined });
              if (r.ok) {
                useUi.getState().toast(`已授权给 ${name.trim()}`, 'info');
                setName('');
                load();
              }
            }}
          >
            授权
          </button>
        </div>
        <div className="dim">授权不能转移资产、解雇舰队或指挥官；舰队可以在“舰队”页签锁成“仅本人指挥”。</div>
      </div>
      <h4>我给出的</h4>
      <table className="grid">
        <tbody>
          {(ov?.given ?? []).map((d) => (
            <tr key={d.id}>
              <td>{d.granteeName}</td>
              <td>{PRESET_NAME[d.preset]}</td>
              <td>{describeScope(d)}</td>
              <td>{d.expiresAt ? `至 ${fmtTime(d.expiresAt)}` : '直到撤销'}{d.onlyOffline ? '，仅离线时' : ''}</td>
              <td>
                <button onClick={() => revoke(d.id)}>撤销</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h4>我收到的</h4>
      <table className="grid">
        <tbody>
          {(ov?.received ?? []).map((d) => (
            <tr key={d.id}>
              <td>{d.grantorName}</td>
              <td>{PRESET_NAME[d.preset]}</td>
              <td>{describeScope(d)}</td>
              <td>{d.expiresAt ? `至 ${fmtTime(d.expiresAt)}` : '直到撤销'}</td>
              <td>
                <button onClick={() => revoke(d.id)}>放弃</button>
                {d.permissions.includes('recruit') && <button onClick={() => setRecruiting(d)}>安排补员</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {recruiting && <DelegatedRecruit key={recruiting.id} delegation={recruiting} close={() => { setRecruiting(null); load(); }} />}
      <DelegationStructureRules received={ov?.received ?? []} />
      <h4>托管记录</h4>
      <table className="grid">
        <tbody>
          {(ov?.log ?? []).map((l, i) => (
            <tr key={i}>
              <td className="mono">{fmtTime(l.at)}</td>
              <td>{l.granteeName}</td>
              <td>{l.action}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!ov?.log.length && <div className="dim">没有记录。</div>}
    </div>
  );
}

function DelegatedRecruit({ delegation, close }: { delegation: Delegation; close: () => void }) {
  const [data, setData] = useState<ShipyardQueryResult['fleets']>([]);
  const [fleetId, setFleetId] = useState<number | null>(null);
  const [ship, setShip] = useState('');
  const [count, setCount] = useState(1);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void act.conn.request(MsgType.ShipyardRecruit, { delegationId: delegation.id }).then((r) => {
      if (!r.ok) return;
      const fleets = (r.payload as ShipyardQueryResult).fleets;
      setData(fleets);
      setFleetId(fleets[0]?.id ?? null);
    });
  }, [delegation.id]);
  const fleet = data.find((f) => f.id === fleetId);
  return <form className="mil-form" onSubmit={async (e) => {
    e.preventDefault();
    if (!fleet || !ship || busy) return;
    setBusy(true);
    const r = await act.req(MsgType.ShipyardRecruit, { delegationId: delegation.id, fleetId: fleet.id, stationId: fleet.stationId, typeKey: ship, count });
    setBusy(false);
    if (r.ok) close();
  }}>
    <h4>托管补员</h4>
    {delegation.recruitBudget != null && <span>剩余额度 {(delegation.recruitBudget - (delegation.recruitSpent ?? 0)).toLocaleString()} 币</span>}
    <div className="row">
      <select aria-label="停靠舰队" value={fleetId ?? ''} onChange={(e) => setFleetId(Number(e.target.value) || null)}>
        {!data.length && <option value="">暂无可补员的停靠舰队</option>}
        {data.map((f) => <option value={f.id} key={f.id}>{f.name}</option>)}
      </select>
      <select aria-label="补员舰型" value={ship} onChange={(e) => setShip(e.target.value)}>
        <option value="">选择舰型</option>
        {recruitTypes.map((hull) => <option key={hull.key} value={hull.key}>{shipPack.names[hull.key] ?? hull.key}</option>)}
      </select>
      <input aria-label="补员数量" type="number" min={1} max={60} step={1} value={count} onChange={(e) => setCount(Number(e.target.value))} />
      <button className="primary" disabled={!fleet || !ship || busy}>下单</button>
      <button type="button" onClick={close}>关闭</button>
    </div>
  </form>;
}
