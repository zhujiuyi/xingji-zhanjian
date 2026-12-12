import { useEffect, useMemo, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { researchDataFunding } from '@xj/shared/formulas/nation';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import type { ShipyardQueryResult } from '@xj/shared/military/types';
import type { FusionListView, ReplicaBlueprintView, ReplicaFinishedItemView } from '@xj/shared/nation/fusion';
import { canSpendNationPool, type NationView, type NationWarehouseView } from '@xj/shared/nation/types';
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
export function ShipyardPanel({ v }: { v: NationView }) {
  const ver = useUi((s) => s.m6Version.nation);
  const militaryVer = useUi((s) => s.dataVersion.military);
  const docked = useUi((s) => s.location?.stationId ?? null);
  const initialShips = useMemo(() => recruitableShips(pack), []);
  const [{ jobs, fleets, templates = [] }, setShipyard] = useState<ShipyardQueryResult>({ jobs: [], fleets: [] });
  const [wh, setWh] = useState<number | null>(null);
  const [f, setF] = useState({ station: '', typeKey: initialShips[0] ?? '', count: '1', fleetId: '', quota: false });
  const load = () => {
    void act.conn.request(MsgType.ShipyardRecruit, {}).then((r) => r.ok && setShipyard(r.payload as ShipyardQueryResult));
    void act.conn.request(MsgType.NationWarehouse, { action: 'query' }).then((r) => r.ok && setWh((r.payload as NationWarehouseView).stationId));
  };
  useEffect(load, [ver, militaryVer]);
  const station = f.station.trim() ? Number(f.station) : (docked ?? wh);
  const coreId = v.nation?.core.structureId;
  const superShipyard = coreId != null && station === playerStationIdOf(coreId) && v.superShipyard?.state === 'online';
  const ships = useMemo(() => recruitableShips(pack, superShipyard), [superShipyard]);
  const typeKey = ships.includes(f.typeKey) ? f.typeKey : ships[0] ?? '';
  const options = fleets.filter((fleet) => fleet.stationId === station && fleet.quota === f.quota);
  const selected = options.find((fleet) => String(fleet.id) === f.fleetId);
  const targetUnavailable = f.fleetId !== '' && !selected;
  const est = recruitEstimate(pack, typeKey, Math.floor(Number(f.count)));
  const now = Date.now();
  const recruit = async () => {
    if (station == null || !Number.isSafeInteger(station) || targetUnavailable) return;
    const p = { stationId: station, typeKey, count: Math.floor(Number(f.count)), fleetId: selected?.id, ...(f.quota ? { quota: true } : {}) };
    if ((await act.req(MsgType.ShipyardRecruit, p)).ok) useUi.getState().toast('已下船坞招募', 'info');
    load();
  };
  return (
    <div>
      <div className="dim">
        在势力核心或本势力军团带船坞的玩家空间站（所在星球归本势力控制）招募 NPC 舰船：船体成品先从该站势力仓库取、不够再从你在该站的机库取；
        另付招募费（船体基准价 × {Math.round(pack.nation.recruit.feeRate * 100)}%）和 NPC 装配包（× 80%），用时 = 制造时间 × {pack.nation.recruit.timeRatio}。旗舰级招募需要势力核心上的超级船坞处于运行状态。
      </div>
      <div className="row">
        空间站编号 <input className="num" value={f.station} placeholder={station != null ? String(station) : ''} onChange={(e) => setF({ ...f, station: e.target.value, fleetId: '' })} />
        <select data-acquire={typeKey} value={typeKey} onChange={(e) => setF({ ...f, typeKey: e.target.value })}>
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
      {selected && <div className="row">
        <label>自动补员模板{' '}
          <select aria-label="自动补员模板" value={selected.autoTemplateId ?? ''} onChange={async (event) => {
            const templateId = event.target.value ? Number(event.target.value) : null;
            if (templateId != null && !window.confirm('停靠时将按模板自动消耗组织船体、招募费和装配包费用。启用自动补员？')) return;
            if ((await act.req(MsgType.ShipyardAutoReplenish, { fleetId: selected.id, templateId })).ok) load();
          }}>
            <option value="">关闭</option>
            {selected.autoTemplateId != null && !templates.some((item) => item.id === selected.autoTemplateId)
              && <option value={selected.autoTemplateId} disabled>已启用 · 组织模板</option>}
            {templates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
          </select>
        </label>
        <button type="button" onClick={async () => {
          if (!window.confirm('按当前编制保存模板。停靠时将自动使用组织船体和资金补员。继续？')) return;
          if ((await act.req(MsgType.ShipyardAutoReplenish, { fleetId: selected.id, templateId: null, capture: true })).ok) load();
        }}>保存当前编制并启用</button>
      </div>}
      <h4>进行中的招募</h4>
      {!jobs.length && <div className="dim">没有进行中的招募</div>}
      <table className="fc-table">
        <tbody>
          {jobs.map((j) => (
            <tr key={j.id} data-acquire={j.typeKey}>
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
  const inventoryVer = useUi((s) => s.dataVersion.inventory);
  const ships = useMemo(() => replicableShips(pack), []);
  const [{ projects: list, blueprints, finishedItems }, setList] = useState<{
    projects: ReplicaProjectView[]; blueprints: ReplicaBlueprintView[]; finishedItems: ReplicaFinishedItemView[];
  }>({ projects: [], blueprints: [], finishedItems: [] });
  const [fusion, setFusion] = useState<FusionListView | null>(null);
  const [pick, setPick] = useState(ships[0] ?? '');
  const [working, setWorking] = useState(false);
  const load = () => {
    void act.conn.request(MsgType.PlayerFactionAction, { action: 'replicaList' }).then((r) => {
      if (r.ok) setList(r.payload as { projects: ReplicaProjectView[]; blueprints: ReplicaBlueprintView[]; finishedItems: ReplicaFinishedItemView[] });
    });
    void act.conn.request(MsgType.PlayerFactionAction, { action: 'fusionList' }).then((r) => {
      if (r.ok) setFusion(r.payload as FusionListView);
    });
  };
  useEffect(load, [ver, inventoryVer]);
  const can = v.me!.leader || v.me!.posts.includes('tech');
  const canFund = can && canSpendNationPool(v.me!);
  const pool = v.pool ?? 0;
  const core = v.nation?.core.structureId;
  const warehouse = core == null ? null : playerStationIdOf(core);
  const call = async (p: object) => {
    if (working) return;
    setWorking(true);
    try {
      await act.req(MsgType.PlayerFactionAction, p);
      load();
    } finally {
      setWorking(false);
    }
  };
  const cost = pack.ships[pick] ? REPLICA_COST[pack.ships[pick].class] : undefined;
  const funding = cost && researchDataFunding(pack.nation.publicProjects, cost.data);
  const fac = (k: string) => FACTION_NAME[k as FactionKey] ?? k;
  return (
    <div>
      <div className="dim">
        从势力仓库投入研究数据和精密仪器，领取仿制舰体和同级专属装备的蓝图。仿制装备保留 85% 效果，融合路线选用的装备在对应舰体上发挥 70% 效果。
      </div>
      {can && <div className="row mono">公共贡献库 {fmt(pool)} 点{!canFund && ' · 使用时需兼任金库'}</div>}
      {can && (
        <div className="row">
          <select data-acquire={pick} value={pick} onChange={(e) => setPick(e.target.value)}>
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
          <button disabled={!pick || working} onClick={() => void call({ action: 'replicaStart', shipType: pick })}>
            立项
          </button>
          {canFund && funding && funding.points > 0 && (
            <button disabled={working || pool < funding.points} onClick={() => {
              if (confirm(`为「${nameOf(pick)}」立项并消耗 ${fmt(funding.points)} 公共贡献点？之后还需投入 ${fmt(funding.remaining)} 份研究数据及全部精密仪器。`)) {
                void call({ action: 'replicaStart', shipType: pick, useContributionPool: true });
              }
            }}>
              公费立项 · {fmt(funding.points)} 点 · 需 {fmt(funding.remaining)} 数据
            </button>
          )}
        </div>
      )}
      {!list.length && <div className="fc-msg">还没有仿制研发项目</div>}
      <table className="fc-table">
        <tbody>
          {list.map((p) => (
            <tr key={p.id} data-acquire={p.shipType}>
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
                  <span className="ok">已完成</span>
                ) : p.status === 'cancelled' ? (
                  <span className="dim">已取消</span>
                ) : (
                  can && <button disabled={working} onClick={() => void call({ action: 'replicaInvest', projectId: p.id })}>从仓库投入</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!!fusion?.projects.length && (
        <>
          <h4>融合路线</h4>
          <table className="fc-table">
            <tbody>
              {fusion.projects.map((project) => {
                const [first, second] = project.originals;
                const hasOriginals = first.itemId != null && second.itemId != null;
                const ready = hasOriginals && project.materials.every(({ need, have }) => have >= need);
                const fundedReady = hasOriginals && project.materials.every(({ fundedNeed, have }) => have >= fundedNeed);
                return (
                  <tr key={project.hull}>
                    <th scope="row">{nameOf(project.hull)}</th>
                    <td>
                      {project.originals.map((original) => (
                        <div key={original.hull} className={original.itemId == null ? 'dim' : 'ok'}>
                          {fac(original.faction)} · {nameOf(original.hull)}原件 {original.itemId == null ? '待入库' : '已入库'}
                        </div>
                      ))}
                    </td>
                    <td>
                      {project.materials.map((material) => (
                        <div key={material.typeKey} className={material.have < material.need ? 'dim' : ''}>
                          {nameOf(material.typeKey)} {fmt(material.have)} / {fmt(material.need)}
                          {canFund && material.fundedNeed < material.need && `（公费需 ${fmt(material.fundedNeed)}）`}
                        </div>
                      ))}
                    </td>
                    <td>
                      {project.researched ? <span className="ok">已解锁</span> : fusion.canResearch && (
                        <div className="row">
                          <button disabled={working || !ready} onClick={() => void call({ action: 'fusionResearch', hull: project.hull, originalIds: [first.itemId, second.itemId] })}>
                            消耗原件并融合
                          </button>
                          {canFund && project.poolCost > 0 && <button disabled={working || !fundedReady || pool < project.poolCost} onClick={() => {
                            if (confirm(`消耗 ${fmt(project.poolCost)} 公共贡献点、两份原件和折算后的材料，研发「${nameOf(project.hull)}」？`)) {
                              void call({ action: 'fusionResearch', hull: project.hull, originalIds: [first.itemId, second.itemId], useContributionPool: true });
                            }
                          }}>公费融合 · {fmt(project.poolCost)} 点</button>}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
      <h4>势力科技蓝图</h4>
      {!blueprints.length && <div className="dim">暂无势力科技蓝图</div>}
      <table className="fc-table">
        <tbody>
          {blueprints.map((blueprint) => (
            <tr key={blueprint.itemId}>
              <td>{nameOf(blueprint.product)}</td>
              <td>{blueprint.holder ? `借出：${blueprint.holder.name}${blueprint.locked ? '（作业中）' : ''}` : blueprint.stock ? '势力仓库' : blueprint.locked ? '作业中' : `站点 #${blueprint.stationId} 的机库`}</td>
              <td>{blueprint.holder ? (v.me!.leader && (
                <button disabled={working} onClick={() => confirm(`从 ${blueprint.holder!.name} 处强制收回这份原件？进行中的作业会取消、材料退回开工站。`) && void call({ action: 'replicaRecall', itemId: blueprint.itemId })}>收回</button>
              )) : can && !blueprint.locked && blueprint.stationId === warehouse && (
                <button disabled={working} onClick={() => void call({ action: blueprint.stock ? 'replicaCheckout' : 'replicaReturn', itemId: blueprint.itemId })}>
                  {blueprint.stock ? '领用' : '归还'}
                </button>
              )}</td>
            </tr>
          ))}
          {can && finishedItems.map((product) => (
            <tr key={product.itemId}>
              <td>{nameOf(product.typeKey)} × {product.quantity}</td><td>势力核心站个人机库</td>
              <td><button disabled={working} onClick={() => void call({ action: 'replicaReturn', itemId: product.itemId })}>移入势力仓库</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
