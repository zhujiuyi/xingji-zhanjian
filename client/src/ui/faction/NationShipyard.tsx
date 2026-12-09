import { useEffect, useMemo, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import type { ShipyardQueryResult } from '@xj/shared/military/types';
import type { NationView, NationWarehouseView } from '@xj/shared/nation/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { countdown } from './NationTab';
import { recruitableShips, recruitEstimate, REPLICA_COST, replicableShips, replicaProgress, type ReplicaProjectView } from './nationExtras';

const pack = loadConfigPack();
const fmt = (n: number) => Math.round(n).toLocaleString('zh-CN');
const nameOf = (k: string) => pack.names[k] ?? k;
const hours = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} 小时` : `${Math.ceil(s / 60)} 分`);

/**
 * 玩家势力“船坞”子页签（M6 任务 8、6 的界面，2026-12-09 补）：势力直属招募（领袖、军务、军需或军团 fleet.build）与配额招募
 * （本军团配额内，钱从本军团主账户出）；进行中的招募作业。消息 ShipyardRecruit 524（不带 typeKey = 查询作业）。
 */
export function ShipyardPanel() {
  const ver = useUi((s) => s.m6Version.nation);
  const militaryVer = useUi((s) => s.dataVersion.military);
  const docked = useUi((s) => s.location?.stationId ?? null);
  const ships = useMemo(() => recruitableShips(pack), []);
  const [{ jobs, fleets }, setShipyard] = useState<ShipyardQueryResult>({ jobs: [], fleets: [] });
  const [wh, setWh] = useState<number | null>(null);
  const [f, setF] = useState({ station: '', typeKey: ships[0] ?? '', count: '1', fleetId: '', quota: false });
  const load = () => {
    void act.conn.request(MsgType.ShipyardRecruit, {}).then((r) => r.ok && setShipyard(r.payload as ShipyardQueryResult));
    void act.conn.request(MsgType.NationWarehouse, { action: 'query' }).then((r) => r.ok && setWh((r.payload as NationWarehouseView).stationId));
  };
  useEffect(load, [ver, militaryVer]);
  const station = f.station.trim() ? Number(f.station) : (docked ?? wh);
  const options = fleets.filter((fleet) => fleet.stationId === station && fleet.quota === f.quota);
  const selected = options.find((fleet) => String(fleet.id) === f.fleetId);
  const targetUnavailable = f.fleetId !== '' && !selected;
  const est = recruitEstimate(pack, f.typeKey, Math.floor(Number(f.count)));
  const now = Date.now();
  const recruit = async () => {
    if (station == null || !Number.isSafeInteger(station) || targetUnavailable) return;
    const p = { stationId: station, typeKey: f.typeKey, count: Math.floor(Number(f.count)), fleetId: selected?.id, ...(f.quota ? { quota: true } : {}) };
    if ((await act.req(MsgType.ShipyardRecruit, p)).ok) useUi.getState().toast('已下船坞招募', 'info');
    load();
  };
  return (
    <div>
      <div className="dim">
        在势力核心或本势力军团带船坞的玩家空间站（所在星球归本势力控制）招募 NPC 舰船：船体成品先从该站势力仓库取、不够再从你在该站的机库取；
        另付招募费（船体基准价 × {Math.round(pack.nation.recruit.feeRate * 100)}%）和 NPC 装配包（× 80%），用时 = 制造时间 × {pack.nation.recruit.timeRatio}。旗舰级暂不开放。
      </div>
      <div className="row">
        空间站编号 <input className="num" value={f.station} placeholder={station != null ? String(station) : ''} onChange={(e) => setF({ ...f, station: e.target.value, fleetId: '' })} />
        <select value={f.typeKey} onChange={(e) => setF({ ...f, typeKey: e.target.value })}>
          {ships.map((k) => (
            <option key={k} value={k}>
              {nameOf(k)}
            </option>
          ))}
        </select>
        × <input className="num" value={f.count} onChange={(e) => setF({ ...f, count: e.target.value })} /> 艘
        <label>
          编入舰队{' '}
          <select aria-label="编入舰队" value={f.fleetId} onChange={(e) => setF({ ...f, fleetId: e.target.value })}>
            <option value="">新建舰队</option>
            {targetUnavailable && <option value={f.fleetId} disabled>所选舰队当前不可用</option>}
            {options.map((fleet) => <option key={fleet.id} value={fleet.id}>{fleet.name}（#{fleet.id}）</option>)}
          </select>
        </label>
        <label>
          <input type="checkbox" checked={f.quota} onChange={(e) => setF({ ...f, quota: e.target.checked, fleetId: '' })} /> 用本军团配额
        </label>
        <button disabled={!est || !Number.isSafeInteger(station) || targetUnavailable} onClick={() => void recruit()}>
          招募
        </button>
      </div>
      {est && (
        <div className="row mono">
          {f.quota ? '本军团主账户' : '势力金库'}支付 {fmt(est.total)} 币（招募费 {fmt(est.fee)} + 装配包 {fmt(est.packCost)}）· 用时 {hours(est.timeS)} · 占兵力 {est.strength} 点
        </div>
      )}
      <h4>进行中的招募</h4>
      {!jobs.length && <div className="dim">没有进行中的招募</div>}
      <table className="fc-table">
        <tbody>
          {jobs.map((j) => (
            <tr key={j.id}>
              <td>
                {nameOf(j.typeKey)} × {j.count}
              </td>
              <td className="mono">空间站 #{j.stationId}</td>
              <td className="mono">{fmt(j.fee)} 币</td>
              <td>{countdown(j.endsAt, now)}后完成</td>
              <td className="dim">{j.fleetId != null ? `编入舰队 #${j.fleetId}` : '完成时新建舰队'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * 玩家势力“科技”子页签（M6 任务 21 的界面，2026-12-09 补；工程决定 31）：仿制研发项目列表、立项（领袖或科技职务）、
 * 从势力仓库投入研究数据和精密仪器。消息 PlayerFactionAction 502 的 replicaList / replicaStart / replicaInvest。
 */
export function ReplicaPanel({ v }: { v: NationView }) {
  const ver = useUi((s) => s.m6Version.nation);
  const ships = useMemo(() => replicableShips(pack), []);
  const [list, setList] = useState<ReplicaProjectView[]>([]);
  const [pick, setPick] = useState(ships[0] ?? '');
  const load = () => void act.conn.request(MsgType.PlayerFactionAction, { action: 'replicaList' }).then((r) => r.ok && setList((r.payload as { projects: ReplicaProjectView[] }).projects));
  useEffect(load, [ver]);
  const can = v.me!.leader || v.me!.posts.includes('tech');
  const call = async (p: object) => {
    if ((await act.req(MsgType.PlayerFactionAction, p)).ok) load();
  };
  const cost = pack.ships[pick] ? REPLICA_COST[pack.ships[pick].class] : undefined;
  const fac = (k: string) => FACTION_NAME[k as FactionKey] ?? k;
  return (
    <div>
      <div className="dim">
        仿制 NPC 势力专属舰：从势力仓库投入该势力的研究数据和精密仪器，投满得到绑定的仿制型蓝图原件（进势力仓库），造出的舰船只限本势力成员驾驶。
        研究数据来自攻占 NPC 星球和成员击毁专属舰。融合路线、仿制型专属装备留到后续。
      </div>
      {can && (
        <div className="row">
          <select value={pick} onChange={(e) => setPick(e.target.value)}>
            {ships.map((k) => (
              <option key={k} value={k}>
                {fac(pack.ships[k].faction ?? '')} · {nameOf(k)}
              </option>
            ))}
          </select>
          {cost && (
            <span className="mono">
              需要 {fmt(cost.data)} 研究数据 + {fmt(cost.instruments)} 精密仪器
            </span>
          )}
          <button disabled={!pick} onClick={() => void call({ action: 'replicaStart', shipType: pick })}>
            立项
          </button>
        </div>
      )}
      {!list.length && <div className="fc-msg">还没有仿制研发项目</div>}
      <table className="fc-table">
        <tbody>
          {list.map((p) => (
            <tr key={p.id}>
              <td>
                {fac(p.sourceFaction)} · {nameOf(p.shipType)}
              </td>
              <td className="mono">
                研究数据 {fmt(p.data.have)} / {fmt(p.data.need)} · 精密仪器 {fmt(p.instruments.have)} / {fmt(p.instruments.need)}
              </td>
              <td>
                <div className="fc-bar" style={{ width: 120 }}>
                  <div style={{ width: `${Math.round(replicaProgress(p) * 100)}%` }} />
                </div>
              </td>
              <td>
                {p.status === 'done' ? (
                  <span className="ok">已完成（原件在势力仓库）</span>
                ) : p.status === 'cancelled' ? (
                  <span className="dim">已取消</span>
                ) : (
                  can && <button onClick={() => void call({ action: 'replicaInvest', projectId: p.id })}>从仓库投入</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
