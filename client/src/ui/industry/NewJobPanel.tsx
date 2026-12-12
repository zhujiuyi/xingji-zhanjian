import { GradeControls } from '../TechPicker';
import {specimen, designOf, QUALITY_NAMES, type Quality} from '@xj/shared/tech/spec';
import {statLine} from '@xj/shared/tech/display';
import { useEffect, useMemo, useState } from 'react';
import type { StructureListView } from '@xj/shared/structure/types';
import type { PlanetTerritoryInfo } from '@xj/shared/territory/types';
import type { LocationRef } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { IndustryListView, JobView } from '@xj/shared/econ/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import { conn } from '../../game/actions';
import { openWindowIntent, useUi } from '../../state/store';
import { implantEffects, implantTotal } from '@xj/shared/formulas/implants';
import { useContainer } from '../inventory/ItemActions';
import { ItemIcon } from '../inventory/widgets';
import { showSources } from '../acquisition/state';
import { blueprintKeyOf } from '@xj/shared/formulas/science';
import {
  blueprintOptions,
  clampRuns,
  fmtDuration,
  industryErrorText,
  isPlayerStationId,
  jobPreview,
  observeServerTime,
  playerStationIndustry,
  stockOf,
  type PlayerStationIndustry,
} from './industryState';

const pack = loadConfigPack();
const map = loadStarMap();

/**
 * 玩家空间站的工业口径（M5 任务 16）：只在停靠玩家空间站或有蓝图放在玩家空间站时查询。
 * 本军团的建筑从 StructureQuery 490 取（尺寸、工程中心、船坞、业主费、所在星球）；所选蓝图所在站的星球产业等级从 PlanetInfoQuery 471 取。
 * 正停靠的别的军团的空间站查不到，按中型工程中心、业主费 0 估算。
 */
export function usePlayerStations(needed: boolean, dockedStationId: number | null, systemId: number | null, focusStationId: number | null): PlayerStationIndustry[] {
  const ver = useUi((s) => s.dataVersion.structure);
  const [svs, setSvs] = useState<StructureListView['structures'] | null>(null);
  const [indLevels, setIndLevels] = useState<Record<number, number>>({});
  useEffect(() => {
    if (!needed) return;
    let live = true;
    void conn.request(MsgType.StructureQuery, {}).then((r) => {
      if (live) setSvs(r.ok ? (r.payload as StructureListView).structures.filter((x) => x.stationId != null) : []);
    });
    return () => {
      live = false;
    };
  }, [needed, ver]);
  const focusPlanet = svs?.find((x) => x.stationId === focusStationId)?.planetId ?? null;
  useEffect(() => {
    if (focusPlanet == null || indLevels[focusPlanet] != null) return;
    let live = true;
    void conn.request(MsgType.PlanetInfoQuery, { planetId: focusPlanet }).then((r) => {
      if (live && r.ok) setIndLevels((m) => ({ ...m, [focusPlanet]: (r.payload as PlanetTerritoryInfo).levels?.ind ?? 0 }));
    });
    return () => {
      live = false;
    };
  }, [focusPlanet]);
  return useMemo(() => {
    if (!needed) return [];
    const list = (svs ?? []).map((sv) => playerStationIndustry(pack, sv.stationId!, sv, null, indLevels[sv.planetId] ?? 0));
    if (dockedStationId != null && isPlayerStationId(dockedStationId) && !list.some((x) => x.stationId === dockedStationId)) {
      list.push(playerStationIndustry(pack, dockedStationId, null, systemId));
    }
    return list;
  }, [needed, svs, indLevels, dockedStationId, systemId]);
}

/**
 * 新建任务面板（生产页右侧）：选蓝图（本站和 10 跳内可用的蓝图原件；不可用的灰色写明原因）→ 选批数 →
 * 材料表（需要 / 本站拥有，缺的标红）、耗时、设施费（共享公式）→ 开工。缺料时开工按钮灰色并显示缺的种类数。
 * 蓝图不在当前停靠的空间站时读不到那里的机库，“本站拥有”显示“—”，由服务器开工时核对。
 */
export function NewJobPanel(props: { data: IndustryListView | null; onStarted: () => void; product?: string }) {
  const loc = useUi((s) => s.location);
  const wallet = useUi((s) => s.wallet);
  const implants = useUi((s) => s.implantKeys);
  // 已读取的技能表只存已掌握的等级。未学制造学时用 0 级，尚未读取时保留占位。
  const manufacturing = useUi((s) => s.skillLevels.manufacturing ?? (Object.keys(s.skillLevels).length ? 0 : null));
  const systemId = loc?.systemId ?? null;
  const dockedStationId = loc?.stationId ?? null;
  const [selectedQuality,setQuality]=useState<Quality>(pack.items[props.product??'']?.tech?.quality??0);
  const [pickedId, setPickedId] = useState<number | null>(null);
  const needPs = (dockedStationId != null && isPlayerStationId(dockedStationId)) || !!props.data?.blueprints.some((b) => isPlayerStationId(b.stationId));
  const pickedStation = props.data?.blueprints.find((b) => b.itemId === pickedId)?.stationId ?? dockedStationId;
  const playerStations = usePlayerStations(needPs, dockedStationId, systemId, pickedStation);
  const options = useMemo(
    () => blueprintOptions(pack, map, props.data?.blueprints ?? [], { systemId, dockedStationId }, playerStations),
    [props.data, systemId, dockedStationId, playerStations],
  );
  const [runsText, setRunsText] = useState('1');
  const [blueprintSearch, setBlueprintSearch] = useState('');
  useEffect(() => {
    setQuality(pack.items[props.product??'']?.tech?.quality??0);
    setBlueprintSearch(props.product ? pack.names[designOf(props.product)] ?? props.product : '');
    setPickedId(null);
    setRunsText('1');
  }, [props.product]);
  const requested = props.product && blueprintSearch === (pack.names[designOf(props.product)] ?? props.product) ? designOf(props.product) : null;
  const blueprint = requested && blueprintKeyOf(pack,requested);
  const filtered = options.filter(o=>o.productName.toLowerCase().includes(blueprintSearch.trim().toLowerCase()));
  const [busy, setBusy] = useState(false);
  const opt = filtered.find((o) => o.bp.itemId === pickedId) ?? filtered.find((o) => !o.disabled && (!requested || o.bp.product === requested)) ?? null;

  // 蓝图所在空间站正是当前停靠站时，读本站机库作为“本站拥有”
  const hangarLoc = useMemo<LocationRef | null>(
    () => (opt && dockedStationId != null && opt.bp.stationId === dockedStationId ? { kind: 'hangar', stationId: dockedStationId } : null),
    [opt?.bp.stationId, dockedStationId],
  );
  const hangar = useContainer(hangarLoc);
  const stock = opt?.bp.corporate?.stock ?? (hangarLoc && hangar?.view ? stockOf(hangar.view.items.filter(it=>!it.bound||!pack.items[it.typeKey]?.tech||it.typeKey.startsWith('replica_')||it.typeKey.startsWith('fusion_'))) : null);

  const ps = opt ? (playerStations.find((x) => x.stationId === opt.bp.stationId) ?? null) : null;
  const timeFactor = 1 + implantTotal(implantEffects(pack.items,implants),'industry.time') / 100;
  const tech=opt&&pack.items[opt.bp.product]?.tech;
  const quality=tech?selectedQuality:0;
  const preview = opt ? jobPreview(pack, opt, Number(runsText || '1'), stock, wallet, manufacturing, ps, timeFactor,quality) : null;
  const max = preview?.maxRuns ?? 0;

  // 换了蓝图、批数上限变小时把批数收回上限内
  useEffect(() => {
    if (max > 0 && Number(runsText) > max) setRunsText(String(max));
  }, [max]);

  // 只接受正整数；超过上限自动改为上限并提示（M2 全局约束）
  const onRuns = (text: string) => {
    const t = text.trim();
    if (t === '') return setRunsText('');
    if (!/^\d+$/.test(t)) return;
    const c = clampRuns(t, max);
    if (Number(t) > max && c.hint) useUi.getState().toast(c.hint, 'info');
    setRunsText(String(c.runs));
  };

  const start = async () => {
    if (!opt || !preview || preview.blocked || busy) return;
    setBusy(true);
    const r = await conn.request(MsgType.IndustryStart, { blueprintItemId: opt.bp.itemId, runs: preview.runs, quality });
    setBusy(false);
    if (r.ok) {
      const job = r.payload as JobView;
      observeServerTime(job.startedAt);
      useUi.getState().toast(`已开工：${opt.productName} × ${job.runs} 批，耗时 ${fmtDuration((job.endsAt - job.startedAt) / 1000)}`, 'info');
      setRunsText('1');
      props.onStarted();
    } else useUi.getState().toast(industryErrorText(pack, r.code, r.params));
  };

  if (!props.data) {
    return (
      <div className="ind-col">
        <div className="ind-head">新建任务</div>
        <div className="ind-msg">读取中…</div>
      </div>
    );
  }

  return (
    <div className="ind-col">
      <div className="ind-head">
        <span>制造蓝图 · {options.length}</span>
        <span className="sub">可选 {options.filter(o=>!o.disabled).length} · 远程开工 10 跳内</span>
      </div>
      {options.length>0 && <input className="bp-search" type="search" placeholder="按产品名查找蓝图" aria-label="查找制造蓝图" value={blueprintSearch} onChange={e=>setBlueprintSearch(e.target.value)}/>}
      <div className={'ind-bplist'+(!options.length?' empty':'')}>
        {requested && !filtered.some(o=>o.bp.product===requested) ? (
          <div className="ind-msg bp-empty">
            <ItemIcon typeKey={requested} size={48} />
            <b>未找到「{pack.names[requested]}」的制造蓝图</b>
            {blueprint && <button onClick={()=>showSources(blueprint)}>获取「{pack.names[blueprint]}」</button>}
            <button onClick={()=>setBlueprintSearch('')}>查看全部蓝图</button>
          </div>
        ) : !options.length ? (
          <div className="ind-msg bp-empty">
            <div><ItemIcon typeKey="shuttle_spear" size={68}/>
              <div><small>制造示例</small><strong>梭镖 · 护卫舰</strong><span>需要梭镖蓝图</span></div>
            </div>
            <b>还没有制造蓝图</b>
            <p>在市场购入蓝图原件，把蓝图和材料放到同一座提供工业服务的空间站。</p>
            <button onClick={()=>openWindowIntent('market',{typeKey:'shuttle_spear_bpo'})}>在市场查看梭镖蓝图</button>
          </div>
        ) : (
          !filtered.length ? <div className="ind-msg">没有符合条件的蓝图</div> : filtered.map((o) => (
            <div
              key={o.bp.itemId}
              data-acquire={o.bp.product}
              className={`ind-bp${opt?.bp.itemId === o.bp.itemId ? ' sel' : ''}${o.disabled ? ' off' : ''}`}
              title={o.disabled ?? ''}
              onClick={() => !o.disabled && setPickedId(o.bp.itemId)}
            >
              <ItemIcon typeKey={`${o.bp.product}_bpo`} size={30} />
              <span className="nm">{o.productName}</span>
              <span className="sub">{o.bp.isOriginal ? '原件' : '拷贝'} ME {o.bp.me} TE {o.bp.te}</span>
              <span className="loc">{o.here ? '本站' : `${o.stationName} · ${o.jumps == null ? '?' : o.jumps} 跳`}</span>
              {o.bp.corporate && <span className="sub">{o.bp.corporate.name} · 分区 {o.bp.corporate.division}</span>}
              {o.disabled && <span className="why">{o.disabled}</span>}
            </div>
          ))
        )}
      </div>
      {opt && preview && !opt.disabled && (
        <div className="ind-form">
          {tech&&<div className="tech-source"><b>T{tech.tier} · {QUALITY_NAMES[quality]}工艺</b>
           <GradeControls hideTier tier={tech.tier} quality={quality} onChange={(_,q)=>setQuality(q)}/>
           <div className="tech-readout">{statLine(pack,specimen(tech.design,quality,5000)).replace(/ \S+\s*区间/,'区间')} · 每件独立抽取</div></div>}
          <div className="ind-row" data-acquire={opt.bp.product}>
            <ItemIcon typeKey={tech?specimen(tech.design,quality,0):opt.bp.product} size={44} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div>{opt.productName}</div>
              <div className="sub">
                {opt.here ? '在本站开工' : `远程开工：${opt.stationName}（${opt.jumps ?? '?'} 跳）`} · 产出 {preview.outputQty.toLocaleString()} 件
              </div>
            </div>
            <label className="ind-runs">
              批数
              <input value={max > 0 ? runsText : ''} disabled={max === 0} inputMode="numeric"
                onChange={(e) => onRuns(e.target.value)} onBlur={() => runsText === '' && setRunsText('1')} />
              <span className="sub">/ {preview.maxRuns}</span>
            </label>
          </div>
          {stock!=null && <div className="bp-readiness">
            <span>材料齐备</span><span className="meter"><i style={{width:(100*preview.rows.filter(m=>!m.missing).length/Math.max(1,preview.rows.length))+'%'}}/></span>
            <span className="mono">{preview.rows.filter(m=>!m.missing).length} / {preview.rows.length}</span>
          </div>}
          <div className="bp-stock-list">
          <table className="grid ind-mats">
            <thead>
              <tr>
                <th style={{ width: '50%' }}>材料</th>
                <th className="num">需要</th>
                <th className="num">本站拥有</th>
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((m) => (
                <tr key={m.key} data-acquire={m.key} className={m.missing > 0 ? 'miss' : ''}>
                  <td>
                    <span className="mat">
                      <ItemIcon typeKey={m.key} size={18} />
                      {m.name}
                    </span>
                  </td>
                  <td className="num mono">{m.need.toLocaleString()}</td>
                  <td className="num mono" title={m.missing > 0 ? `缺 ${m.missing.toLocaleString()}` : ''}>
                    {m.have == null ? '—' : m.have.toLocaleString()}
                    {m.missing > 0 && <button className="acq-shortcut" onClick={()=>showSources(m.key)}>获取</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          {stock == null && <div className="ind-note">{hangarLoc ? '读取本站机库中…' : '蓝图不在当前停靠的空间站，看不到那里的库存；开工时由服务器核对材料。'}</div>}
          {preview.stationNote && <div className="ind-note">{preview.stationNote}</div>}
          <div className="ind-sum">
            <span>耗时</span>
            <span className="mono">{preview.timeS == null ? '—' : fmtDuration(preview.timeS)}</span>
            <span>设施费</span>
            <span className={`mono${preview.fee > wallet ? ' bad' : ''}`}>{preview.fee.toLocaleString()} 币</span>
          </div>
          <button className="active ind-go" disabled={!!preview.blocked || busy} title={preview.blocked ?? ''} onClick={() => void start()}>
            {preview.blocked ? `开工（${preview.blocked}）` : busy ? '开工中…' : '开工'}
          </button>
        </div>
      )}
    </div>
  );
}
