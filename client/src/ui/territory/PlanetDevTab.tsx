import { useEffect, useMemo, useRef, useState } from 'react';
import type { FactionKey } from '@xj/shared/config/types';
import type { CorpHangarItem } from '@xj/shared/corp/types';
import { fundedBuildTime } from '@xj/shared/formulas/nation';
import { canSpendNationPool, type NationView, type NationWarehouseView } from '@xj/shared/nation/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { DEV_DIRECTIONS, DEV_DIRECTION_NAME, type DevDirection, type PlanetDevelopResult, type PlanetDevListView, type PlanetDevView, type TerritoryView } from '@xj/shared/territory/types';
import { PLANET_KIND_NAME } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { itemName, pack, toastInfo, treq } from './territoryCommon';
import { autoMidPick, countdownText, devPreview, devProgress, durationText, fmtInt, fmtPct, stockOf, upkeepLine } from './territoryLogic';
import { useTerritoryVersion } from './territoryState';
import './territory.css';

interface Developer {
  canDevelop: boolean;
  hasWarehouse: boolean;
  corpFaction?: FactionKey;
  nation?: { pool: number; canFund: boolean };
}

/** “星球开发”页签：本军团直接持有的星球（四方向等级 / 上限、建设中、缺货），选中后看投入、进度、维持、产出并开工 */
export function PlanetDevTab({ tv, focusPlanet }: { tv: TerritoryView; focusPlanet: number | null }) {
  const stock = useWarehouseStock(tv);
  const developer = { canDevelop: tv.can.develop, hasWarehouse: !!tv.settings?.warehouse, corpFaction: tv.corp?.faction };
  return <PlanetDevPanel developer={developer} stock={stock} focusPlanet={focusPlanet} />;
}

export function NationPlanetDevTab({ v }: { v: NationView }) {
  const ver = useUi((s) => s.m6Version.nation);
  const [stock, setStock] = useState<Record<string, number> | null>(null);
  useEffect(() => {
    let active = true;
    void act.conn.request(MsgType.NationWarehouse, { action: 'query' }).then((r) => {
      if (active) setStock(r.ok ? Object.fromEntries((r.payload as NationWarehouseView).entries.map((entry) => [entry.typeKey, entry.quantity])) : null);
    });
    return () => { active = false; };
  }, [ver, v.nation?.id]);
  const developer = {
    canDevelop: v.me!.leader || v.me!.posts.includes('quartermaster'),
    hasWarehouse: v.nation?.core.state === 'online',
    nation: { pool: v.pool ?? 0, canFund: canSpendNationPool(v.me!) },
  };
  return <div className="tr"><PlanetDevPanel developer={developer} stock={stock} focusPlanet={null} /></div>;
}

function PlanetDevPanel({ developer, stock, focusPlanet }: { developer: Developer; stock: Record<string, number> | null; focusPlanet: number | null }) {
  const ver = useTerritoryVersion('planetDev', 'fiefs');
  const nation = !!developer.nation;
  const nationVer = useUi((s) => nation ? s.m6Version.nation : 0);
  const [mine, setMine] = useState<PlanetDevView[] | null>(null);
  const [extra, setExtra] = useState<PlanetDevView | null>(null);
  const [sel, setSel] = useState<number | null>(focusPlanet);
  const seq = useRef(0);
  useEffect(() => {
    const my = ++seq.current;
    void act.conn.request(MsgType.PlanetDevQuery, nation ? { scope: 'nation' } : {}).then((r) => my === seq.current && r.ok && setMine((r.payload as PlanetDevListView).planets));
  }, [ver, nation, nationVer]);
  useEffect(() => {
    if (focusPlanet != null) setSel(focusPlanet);
  }, [focusPlanet]);
  // 选中的星球不在本军团直辖列表里（星图右键“查看领地”带来的）：单独查一次，只读显示
  const heldIds = useMemo(() => new Set((mine ?? []).map((p) => p.planetId)), [mine]);
  useEffect(() => {
    if (sel == null || !mine || heldIds.has(sel)) return setExtra(null);
    void act.conn.request(MsgType.PlanetDevQuery, { planetId: sel }).then((r) => r.ok && setExtra((r.payload as PlanetDevListView).planets[0] ?? null));
  }, [sel, mine, ver]);
  useUi((s) => s.tick);
  const now = Date.now();

  if (!mine) return <div className="tr-msg">读取中…</div>;
  const cur = (sel != null && (mine.find((p) => p.planetId === sel) ?? (extra?.planetId === sel ? extra : null))) || null;
  return (
    <div className="tr-split">
      <div className="tr-main">
        {mine.length === 0 ? (
          <div className="tr-msg">{nation ? '本势力暂无直辖星球。' : '本军团还没有直接持有的星球。赢下封地后，封地里没有单独封出的星球都由本军团直接开发。'}</div>
        ) : (
          <table className="grid">
            <thead>
              <tr>
                <th>星球</th>
                <th>类型</th>
                {DEV_DIRECTIONS.map((d) => (
                  <th key={d}>{DEV_DIRECTION_NAME[d]}</th>
                ))}
                <th>建设中</th>
                <th>维持</th>
              </tr>
            </thead>
            <tbody>
              {mine.map((p) => {
                const short = DEV_DIRECTIONS.filter((d) => p.upkeep[d].shortDays > 0 || p.upkeep[d].paused);
                return (
                  <tr key={p.planetId} className={sel === p.planetId ? 'sel' : ''} onClick={() => setSel(p.planetId)}>
                    <td>{p.name}</td>
                    <td className="dim">{PLANET_KIND_NAME[p.type] ?? p.type}</td>
                    {DEV_DIRECTIONS.map((d) => (
                      <td key={d} className="mono">
                        {p.levels[d]}/{p.caps[d]}
                      </td>
                    ))}
                    <td className="mono">{p.project ? `${DEV_DIRECTION_NAME[p.project.direction]} ${p.project.targetLevel} 级 · ${countdownText(p.project.endsAt, now)}` : '—'}</td>
                    <td className={short.length ? 'bad' : 'dim'}>{short.length ? `${short.map((d) => DEV_DIRECTION_NAME[d]).join('、')}缺货` : '正常'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      <div className="tr-side">
        {cur ? <PlanetDetail key={cur.planetId} p={cur} held={heldIds.has(cur.planetId)} developer={developer} stock={stock} now={now} onStarted={(v) => setMine((m) => (m ? m.map((x) => (x.planetId === v.planetId ? v : x)) : m))} /> : <div className="dim">选择左侧星球查看开发详情。</div>}
      </div>
    </div>
  );
}

/** 领地仓库库存（物品 key → 数量）；没设仓库或没有查看权限时为 null */
function useWarehouseStock(tv: TerritoryView): Record<string, number> | null {
  const wh = tv.settings?.warehouse ?? null;
  const corpVer = useUi((s) => s.dataVersion.corp);
  const invVer = useUi((s) => s.dataVersion.inventory);
  const ver = useTerritoryVersion('planetDev', 'tribute', 'settings');
  const [stock, setStock] = useState<Record<string, number> | null>(null);
  useEffect(() => {
    if (!wh) return setStock(null);
    void act.conn.request(MsgType.CorpQuery, { kind: 'hangar', stationId: wh.stationId }).then((r) => setStock(r.ok ? stockOf(r.payload as CorpHangarItem[], wh.division) : null));
  }, [wh?.stationId, wh?.division, corpVer, invVer, ver]);
  return stock;
}

function PlanetDetail({ p, held, developer, stock, now, onStarted }: { p: PlanetDevView; held: boolean; developer: Developer; stock: Record<string, number> | null; now: number; onStarted: (v: PlanetDevView) => void }) {
  const pd = pack.planetDev;
  const firstOpen = DEV_DIRECTIONS.find((d) => p.nextCost[d]) ?? 'pop';
  const [dir, setDir] = useState<DevDirection>(firstOpen);
  const [mid, setMid] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [accelerate, setAccelerate] = useState(false);
  const cost = p.nextCost[dir];
  useEffect(() => setMid(cost && stock ? autoMidPick(cost.midQty, pd.midItems, stock) : {}), [dir, cost?.midQty, stock == null]);
  const nation = developer.nation;
  const canFund = !!nation?.canFund && developer.canDevelop;
  const usePool = canFund && accelerate;
  const funding = pack.nation.publicProjects;
  const points = (cost?.specialQty ?? 0) * funding.pointsPerDevelopmentMaterial;
  const opts = { held, canDevelop: developer.canDevelop, hasWarehouse: developer.hasWarehouse, nation: !!nation };
  const pv = devPreview(p, dir, mid, stock, pd, pack.names, opts);
  const o = p.output;
  return (
    <div>
      <h4>
        {p.name} · {PLANET_KIND_NAME[p.type] ?? p.type}
        {!held && <span className="dim">（非本军团直辖，只读）</span>}
      </h4>
      <table className="grid">
        <thead>
          <tr>
            <th>方向</th>
            <th>潜力</th>
            <th>等级</th>
            <th>维持</th>
          </tr>
        </thead>
        <tbody>
          {DEV_DIRECTIONS.map((d) => {
            const u = upkeepLine(p.upkeep[d], pack.names, pd.shortageDemoteDays);
            return (
              <tr key={d} className={dir === d ? 'sel' : ''} onClick={() => setDir(d)}>
                <td>{DEV_DIRECTION_NAME[d]}</td>
                <td className="tr-star">{'★'.repeat(p.potentials[d]) || '—'}</td>
                <td className="mono">
                  {p.levels[d]} / {p.caps[d]}
                </td>
                <td className={u.warn ? 'bad' : 'dim'} title={u.warn ? `${u.text}；${u.warn}` : u.text}>
                  {u.warn ?? u.text}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {p.project && (
        <>
          <h4>
            建设中：{DEV_DIRECTION_NAME[p.project.direction]} {p.project.targetLevel} 级
          </h4>
          <div className="tr-bar">
            <div style={{ width: `${devProgress(p.project, now) * 100}%` }} />
          </div>
          <div className="dim">
            {Math.floor(devProgress(p.project, now) * 100)}% · 剩余 {countdownText(p.project.endsAt, now)} · 完工 {new Date(p.project.endsAt).toLocaleString('zh-CN')}
          </div>
        </>
      )}

      <h4>
        投入：{DEV_DIRECTION_NAME[dir]} {cost ? `→ ${cost.targetLevel} 级` : ''}
      </h4>
      {cost ? (
        <>
          <div className="kv">
            <span>{itemName(cost.specialItem)}</span>
            <b>
              {fmtInt(cost.specialQty)}
              {stock && <span className="dim">（仓库 {fmtInt(stock[cost.specialItem] ?? 0)}）</span>}
            </b>
            <span>中级品（任选）</span>
            <b className={pv.midOk ? '' : 'warn'}>
              {fmtInt(pv.midTotal)} / {fmtInt(cost.midQty)}
            </b>
            <span>游戏币</span>
            <b>{fmtInt(cost.coins)}（{nation ? '势力金库' : '先扣建设分部，不足用主账户'}）</b>
            <span>建设时间</span>
            <b>{durationText(usePool ? fundedBuildTime(funding, cost.buildTimeS) : cost.buildTimeS)}（已按领地治理折算）</b>
          </div>
          {nation && developer.canDevelop && (
            <div className="row">
              {canFund && <label><input type="checkbox" checked={usePool} onChange={(e) => setAccelerate(e.target.checked)} /> 使用公共贡献加速 · {fmtInt(points)} 点</label>}
              <span className="dim">公共贡献库 {fmtInt(nation.pool)} 点{!canFund && ' · 使用时需兼任金库'}</span>
              {usePool && nation.pool < points && <span className="warn">公共贡献库余额不足</span>}
            </div>
          )}
          <div className="tr-mid">
            {pd.midItems.map((k) => (
              <label key={k}>
                <span>{itemName(k)}</span>
                <input type="number" min={0} value={mid[k] ?? 0} onChange={(e) => setMid({ ...mid, [k]: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} />
                <span className="dim">{stock ? fmtInt(stock[k] ?? 0) : '?'}</span>
              </label>
            ))}
          </div>
          <div className="row">
            <button disabled={!stock} onClick={() => stock && setMid(autoMidPick(cost.midQty, pd.midItems, stock))}>
              按库存自动分配
            </button>
            <button
              className="primary"
              disabled={!pv.canStart || busy || (usePool && (nation?.pool ?? 0) < points)}
              onClick={async () => {
                const poolText = usePool ? `、${fmtInt(points)} 公共贡献点` : '';
                if (!confirm(`开工 ${p.name} ${DEV_DIRECTION_NAME[dir]} ${cost.targetLevel} 级？物资、${fmtInt(cost.coins)} 币${poolText}一次扣清，开工后不能取消。`)) return;
                setBusy(true);
                try {
                  const midItems = Object.fromEntries(Object.entries(mid).filter(([, n]) => n > 0));
                  const r = await treq(MsgType.PlanetDevelop, { planetId: p.planetId, direction: dir, midItems, targetLevel: cost.targetLevel, useContributionPool: usePool }, developer.corpFaction ?? null);
                  if (r.ok) {
                    toastInfo(`已开工：${DEV_DIRECTION_NAME[dir]} ${cost.targetLevel} 级`);
                    setAccelerate(false);
                    onStarted((r.payload as PlanetDevelopResult).planet);
                  }
                } finally {
                  setBusy(false);
                }
              }}
            >
              开工
            </button>
          </div>
          {pv.blocked && <div className="warn">{pv.blocked}</div>}
          {!pv.blocked && !pv.midOk && <div className="warn">中级品合计要正好 {fmtInt(cost.midQty)}</div>}
          {!pv.blocked && pv.missing.length > 0 && <div className="warn">领地仓库不够：{pv.missing.join('，')}</div>}
          {!pv.blocked && stock == null && <div className="dim">看不到领地仓库库存（没有该分区的查看权限），以服务器校验为准。</div>}
        </>
      ) : (
        <div className="dim">{pv.blocked}</div>
      )}

      <h4>产出与加成</h4>
      <div className="kv">
        <span>人口税收</span>
        <b>{fmtInt(o.taxPerDay)} 币 / 天（每小时发到{nation ? '势力金库' : '军团主账户'}）</b>
        <span>科研数据</span>
        <b>{fmtInt(o.researchDataPerDay)} 点 / 天（进{nation ? '势力仓库' : '领地仓库'}）</b>
        <span>产业加成</span>
        <b>
          殖民地开采 +{fmtPct(o.industry.colonyYield)}，制造时间 −{fmtPct(o.industry.manufactureTime)}，精炼产率 +{fmtPct(o.industry.refineYield)}
        </b>
        <span>科研加成</span>
        <b>
          研究时间 −{fmtPct(o.research.researchTime)}，发明成功率 +{fmtPct(o.research.inventionChance)}
        </b>
        <span>防御</span>
        <b>
          护盾 {fmtInt(o.defense.shieldEhp)} EHP，重炮台 {o.defense.heavyTurrets}，防空炮台 {o.defense.aaTurrets}，驻守上限 {fmtInt(o.defense.garrisonCap)}（星球系数 {o.defense.planetCoef}）
        </b>
      </div>
      <div className="dim">加成只作用于本星球的殖民地和本星球（及卫星）上的玩家建筑，NPC 空间站不吃。防御数值本版本只计算和显示。</div>
    </div>
  );
}
