import {inventionTargets} from '@xj/shared/formulas/science';
import { useEffect, useMemo, useState } from 'react';
import type { LocationRef } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { IndustryListView, JobView } from '@xj/shared/econ/types';
import { blueprintKeyOf, researchLines, type ScienceActivity } from '@xj/shared/formulas/science';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import { conn } from '../../game/actions';
import { useUi } from '../../state/store';
import { useContainer } from '../inventory/ItemActions';
import { ItemIcon } from '../inventory/widgets';
import { showSources } from '../acquisition/state';
import { blueprintOptions, clampRuns, fmtDuration, isScienceJob, linesUsed, observeServerTime, stockOf } from './industryState';
import { decryptorsInStock, SCIENCE_NAME, scienceErrorText, scienceOptions, sciencePayload, sciencePreview } from './scienceState';

const pack = loadConfigPack();
const map = loadStarMap();
const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;

/**
 * 研究 / 发明页右侧的新建科研任务面板（M4 任务 11；《经济与产业设计》4.3、4.4）。
 * 研究页：研究材料效率、研究时间效率、复制（都用原件；复制出的拷贝次数不超过品类上限）。
 * 发明页：标准型 / 改进型拷贝 + 研究数据 + 精密仪器 + 可选推演芯片，显示成功率和成功产出。
 * 时间、材料、成功率按服务器同口径预览（技能按本人真实等级），开工以服务器为准。
 */
export function SciencePanel(props: { mode: 'research' | 'invention'; data: IndustryListView | null; onStarted: () => void; product?:string }) {
  const loc = useUi((s) => s.location);
  const wallet = useUi((s) => s.wallet);
  const levels = useUi((s) => s.skillLevels);
  const systemId = loc?.systemId ?? null;
  const dockedStationId = loc?.stationId ?? null;
  const [activity, setActivity] = useState<ScienceActivity>(props.mode === 'invention' ? 'invention' : 'researchME');
  const act: ScienceActivity = props.mode === 'invention' ? 'invention' : activity === 'invention' ? 'researchME' : activity;
  const [pickedId, setPickedId] = useState<number | null>(null);
  const [runsText, setRunsText] = useState('1');
  const [choice,setChoice]=useState('');
  const [decryptor, setDecryptor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const options = useMemo(
    () => scienceOptions(pack, blueprintOptions(pack, map, props.data?.blueprints ?? [], { systemId, dockedStationId }, props.data?.scienceStations), act),
    [props.data, systemId, dockedStationId, act],
  );
  const prior = props.mode==='invention' ? props.product : undefined;
  const bp = prior ? blueprintKeyOf(pack,prior) : null;
  useEffect(()=>setPickedId(null),[prior]);
  const opt = options.find((o) => o.bp.itemId === pickedId) ?? options.find((o) => !o.disabled && (!prior||o.bp.product===prior)) ?? null;

  const hangarLoc = useMemo<LocationRef | null>(
    () => (opt && dockedStationId != null && opt.bp.stationId === dockedStationId ? { kind: 'hangar', stationId: dockedStationId } : null),
    [opt?.bp.stationId, dockedStationId],
  );
  const hangar = useContainer(hangarLoc);
  const stock = opt?.bp.corporate?.stock ?? (hangarLoc && hangar?.view ? stockOf(hangar.view.items) : null);
  const ps = opt ? (props.data?.scienceStations?.find((x) => x.stationId === opt.bp.stationId) ?? null) : null;
  const runs = Number(runsText) || 1;
  const targets=opt&&act==='invention'?inventionTargets(pack,opt.bp.product):[];
  const target=targets.includes(choice)?choice:targets[0];
  const preview = opt ? sciencePreview(pack, opt, act, runs, levels, stock, wallet, act === 'invention' ? decryptor : null, ps,target) : null;
  const capacity = props.data?.researchLines ?? researchLines(pack, levels);
  const full = linesUsed((props.data?.jobs ?? []).filter(isScienceJob)) >= capacity;
  const blocked = preview?.blocked ?? (full ? '科研线已满' : null);
  const mainSkill = act === 'invention' ? `发明学 ${levels.invention ?? 0} 级` : act === 'copy' ? `复制学 ${levels.copying ?? 0} 级` : `研究学 ${levels.research ?? 0} 级`;

  useEffect(() => {
    if (preview && act === 'copy' && Number(runsText) > preview.maxRuns) setRunsText(String(preview.maxRuns));
  }, [preview?.maxRuns, act]);

  const onRuns = (text: string) => {
    const t = text.trim();
    if (t === '') return setRunsText('');
    if (!/^\d+$/.test(t) || !preview) return;
    const c = clampRuns(t, preview.maxRuns);
    if (Number(t) > preview.maxRuns && c.hint) useUi.getState().toast(c.hint, 'info');
    setRunsText(String(c.runs));
  };

  const start = async () => {
    if (!opt || !preview || blocked || busy) return;
    setBusy(true);
    const r = await conn.request(MsgType.IndustryStart, {...sciencePayload(opt.bp.itemId, act, preview.runs, decryptor),inventionTarget:target});
    setBusy(false);
    if (r.ok) {
      const job = r.payload as JobView;
      observeServerTime(job.startedAt);
      useUi.getState().toast(`已开始${SCIENCE_NAME[act]}：${opt.productName}，耗时 ${fmtDuration((job.endsAt - job.startedAt) / 1000)}`, 'info');
      setRunsText('1');
      props.onStarted();
    } else useUi.getState().toast(scienceErrorText(pack, r.code, r.params));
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
        <span>新建任务 · {props.mode === 'invention' ? '发明' : '研究与复制'}</span>
        {props.mode === 'research' && (
          <span className="ind-acts">
            {(['researchME', 'researchTE', 'copy'] as const).map((a) => (
              <button key={a} className={act === a ? 'active' : ''} onClick={() => setActivity(a)}>
                {a === 'researchME' ? '材料效率' : a === 'researchTE' ? '时间效率' : '复制'}
              </button>
            ))}
          </span>
        )}
      </div>
      <div className="ind-bplist">
        {prior && bp && !options.some(o=>o.bp.product===prior && !o.disabled) && (
          <div className="ind-msg">需要「{pack.names[prior]}」的可用蓝图拷贝。
            <button onClick={()=>showSources(bp)}>获取蓝图</button>
          </div>
        )}
        {!options.length ? (
          <div className="ind-msg">
            {props.mode === 'invention' ? '没有蓝图拷贝。先在“研究”页用原件复制出拷贝，再拿标准型拷贝发明改进型。' : '没有蓝图原件。可以在市场向 NPC 购买蓝图原件。'}
          </div>
        ) : (
          options.map((o) => (
            <div
              key={o.bp.itemId}
              data-acquire={o.bp.product}
              className={`ind-bp${opt?.bp.itemId === o.bp.itemId ? ' sel' : ''}${o.disabled ? ' off' : ''}`}
              title={o.disabled ?? ''}
              onClick={() => !o.disabled && setPickedId(o.bp.itemId)}
            >
              <ItemIcon typeKey={`${o.bp.product}_bpo`} size={24} />
              <span className="nm">{o.productName}</span>
              <span className="sub">
                {o.bp.isOriginal ? '原件' : '拷贝'} ME {o.bp.me} TE {o.bp.te}
              </span>
              <span className="loc">{o.here ? '本站' : `${o.stationName} · ${o.jumps == null ? '?' : o.jumps} 跳`}</span>
              {o.bp.corporate && <span className="sub">{o.bp.corporate.name} · 分区 {o.bp.corporate.division}</span>}
              {o.disabled && <span className="why">{o.disabled}</span>}
            </div>
          ))
        )}
      </div>
      {opt && preview && !opt.disabled && (
        <div className="ind-form">
          <div className="ind-row">
            <ItemIcon typeKey={opt.bp.product} size={32} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div>
                {SCIENCE_NAME[act]}：{opt.productName}
              </div>
              <div className="sub">
                {opt.here ? '在本站开工' : `远程开工：${opt.stationName}（${opt.jumps ?? '?'} 跳）`}
                {preview.targetLevel != null && ` · ${act === 'researchME' ? '材料效率' : '时间效率'} ${preview.targetLevel - 1} → ${preview.targetLevel} 级`}
                {act === 'copy' && ` · 拷贝 ME ${opt.bp.me} TE ${opt.bp.te}`}
              </div>
            </div>
            {act === 'copy' && (
              <label className="ind-runs">
                拷贝次数
                <input value={runsText} inputMode="numeric" onChange={(e) => onRuns(e.target.value)} onBlur={() => runsText === '' && setRunsText('1')} />
                <span className="sub">/ {preview.maxRuns}</span>
              </label>
            )}
          </div>
          {act === 'invention' && preview.invention && (
            <>
              <div className="ind-row">
                {targets.length>1&&<label>研发目标 <select aria-label="研发目标" value={target} onChange={e=>setChoice(e.target.value)}>{targets.map(k=><option key={k} value={k}>{pack.names[k]}</option>)}</select></label>}
                推演芯片
                <select value={decryptor ?? ''} onChange={(e) => setDecryptor(e.target.value || null)}>
                  <option value="">不用</option>
                  {decryptorsInStock(stock).map((d) => (
                    <option key={d.key} value={d.key}>
                      {pack.names[d.key] ?? d.key}
                      {d.qty != null ? `（本站 ${d.qty}）` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div className="ind-note">
                目标：{preview.invention.targetName}；成功率 <b>{pct(preview.invention.chance)}</b>；成功产出拷贝 {preview.invention.output.runs} 次、ME {preview.invention.output.me}、TE {preview.invention.output.te}。失败时拷贝和材料全部消耗。
              </div>
            </>
          )}
          {preview.rows.length > 0 && (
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
                    <td className="num mono">{m.have == null ? '—' : m.have.toLocaleString()}
                      {m.missing>0 && <button className="acq-shortcut" onClick={()=>showSources(m.key)}>获取</button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {act === 'invention' && stock == null && <div className="ind-note">{hangarLoc ? '读取本站机库中…' : '拷贝不在当前停靠的空间站，看不到那里的库存；开工时由服务器核对材料。'}</div>}
          {ps && <div className="ind-note">工程中心耗时 −{pct(ps.timeReduction)}，星球科研耗时 −{pct(ps.researchTime)}{act === 'invention' && `，发明成功率 +${Math.round(ps.inventionChance * 1000) / 10} 个百分点`}。</div>}
          <div className="ind-note">{mainSkill}{act === 'researchME' && ` · 材料效率研究 ${levels.material_research ?? 0} 级`} · 作业期间蓝图锁定</div>
          <div className="ind-sum">
            <span>耗时</span>
            <span className="mono">{fmtDuration(preview.timeS)}</span>
            <span>设施费</span>
            <span className={`mono${preview.fee > wallet ? ' bad' : ''}`}>{preview.fee.toLocaleString()} 币</span>
          </div>
          <button className="active ind-go" disabled={!!blocked || busy} title={blocked ?? ''} onClick={() => void start()}>
            {blocked ? `开工（${blocked}）` : busy ? '开工中…' : '开工'}
          </button>
        </div>
      )}
    </div>
  );
}
