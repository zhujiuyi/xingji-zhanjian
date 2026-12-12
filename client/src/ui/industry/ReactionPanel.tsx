import { useEffect, useRef, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { Fail } from '@xj/shared/protocol/errors';
import {
  REACTION_TIERS, reactionBatch, type ReactionConfig, type ReactionJobView,
  type ReactionListView, type ReactionQuoteView, type ReactionStartRequest, type ReactionTier,
} from '@xj/shared/resource/reactions';
import { loadStarMap } from '@xj/shared/world/starMap';
import { useUi } from '../../state/store';
import { ConfirmDialog, ItemIcon } from '../inventory/widgets';
import { showSources } from '../acquisition/state';
import { BAND_NAME } from '../shellLogic';
import { fmtDuration, industryErrorText, jobRow, observeServerTime, serverNowMs, sortJobs } from './industryState';
import './reaction.css';

const pack = loadConfigPack();
const map = loadStarMap();
const nameOf = (key: string) => pack.names[key] ?? key;
const count = (units: number) => units.toLocaleString('zh-CN');
const REACTION_NAME: Record<ReactionTier, string> = { simple: '简单反应', complex: '复合反应' };

export interface ReactionPanelProps {
  initialProduct?: string;
  config: ReactionConfig;
  data: ReactionListView | null;
  error?: string | null;
  quote: (request: ReactionStartRequest) => Promise<ReactionQuoteView | Fail>;
  start: (request: ReactionStartRequest) => Promise<ReactionJobView | Fail>;
  cancel?: (jobId: number) => Promise<void | Fail>;
  onChanged: () => void;
}

const COMPLEX_LOCATION = '复合反应需要在低安或无安开工';

function reactionError(failure: Fail): string {
  const { code, params } = failure;
  if (params?.reason === 'reactionSecurity') return COMPLEX_LOCATION;
  if (params?.reason === 'noReactor') return '此处没有运行中的反应炉';
  if (params?.reason === 'lines') return '反应线已满';
  return industryErrorText(pack, code, params);
}

function ReactionQueue({ data, error, onCancel, onRetry, busy }: Pick<ReactionPanelProps, 'data' | 'error'> & {
  onCancel?: (job: ReactionJobView) => void;
  onRetry: () => void;
  busy: boolean;
}) {
  const [now, setNow] = useState(serverNowMs);
  const jobs = sortJobs(data?.jobs ?? []);
  const active = jobs.filter((job) => job.status === 'active').length;
  useEffect(() => {
    if (!active) return;
    setNow(serverNowMs());
    const timer = setInterval(() => setNow(serverNowMs()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  return <div className="ind-col">
    <div className="ind-head">
      <span>反应作业</span>
      {data && <span className={`ind-lines${active >= data.lines ? ' full' : ''}`}>反应线 {active} / {data.lines}</span>}
    </div>
    <div className="ind-scroll">
      {error && <div className="ind-msg ind-row" role="status">{error}<button type="button" onClick={onRetry}>重试</button></div>}
      {!error && !data && <div className="ind-msg" role="status">读取中…</div>}
      {data && !jobs.length && <div className="ind-msg" role="status">暂无反应作业。</div>}
      {jobs.map((job) => {
        const row = jobRow(pack, map, job, now);
        const station = data?.stations.find((entry) => entry.stationId === job.stationId)?.name ?? row.stationName;
        return <div data-acquire={job.product} className={`ind-job ${job.status}`} key={job.id}>
          <ItemIcon typeKey={job.product} size={32} />
          <div className="info">
            <div className="line1">
              <span className="nm">{row.productName}</span>
              <span className="sub">× {job.runs} 批</span>
              <span className="loc" title={station}>{station}</span>
            </div>
            <div className="line2">
              <div className="bar" role="progressbar" aria-label={row.productName} aria-valuenow={Math.round(row.progress * 100)}>
                <div className="fill" style={{ width: `${row.progress * 100}%` }} />
              </div>
              <span className="eta mono">{row.statusText}</span>
            </div>
          </div>
          {onCancel && row.canCancel && <button type="button" disabled={busy} onClick={() => onCancel(job)}>取消</button>}
        </div>;
      })}
    </div>
  </div>;
}

/** 复用工业窗口和材料表样式，读取服务端报价后才能开工。 */
export function ReactionPanel({ config, data, error, quote, start, cancel, onChanged, initialProduct }: ReactionPanelProps) {
  const docked = useUi((s) => s.location?.stationId);
  const version = useUi((s) => s.dataVersion.industry + s.dataVersion.inventory + s.dataVersion.wallet + s.dataVersion.skills);
  const [selectedStation, setSelectedStation] = useState<number>();
  const [selectedProduct, setSelectedProduct] = useState(initialProduct);
  const [runsText, setRunsText] = useState('1');
  const [requestId, setRequestId] = useState(0);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [confirmation, setConfirmation] = useState<ReactionJobView | null>(null);
  const [received, setReceived] = useState<{ key: string; result: ReactionQuoteView | Fail }>();
  const recipes = Object.values(config.recipes);
  const recipe = config.recipes[selectedProduct ?? ''] ?? recipes[0];
  const stations = data?.stations ?? [];
  const station = stations.find((entry) => entry.stationId === (selectedStation ?? docked)) ?? stations[0];
  const runs = /^\d+$/.test(runsText.trim()) ? Number(runsText) : 0;
  const batch = station && recipe ? reactionBatch(config, recipe, runs, station) : null;
  const restricted = station?.band === 'high' && recipe?.tier === 'complex';
  const stationId = batch ? station.stationId : undefined;
  const product = recipe?.product;
  const key = `${stationId}:${product}:${runs}:${version}:${requestId}`;

  useEffect(() => {
    if (stationId == null || product == null) return;
    let active = true;
    void quote({ product, stationId, runs }).then(
      (result) => { if (active) setReceived({ key, result }); },
      () => { if (active) setReceived({ key, result: { code: 'INTERNAL' } }); },
    );
    return () => { active = false; };
  }, [quote, key, product, runs, stationId]);

  const latest = received?.key === key ? received.result : undefined;
  const authoritative = latest && 'fee' in latest ? latest : undefined;
  const preview = authoritative ?? batch;
  const failure = latest && 'code' in latest ? latest : authoritative?.blocker;
  const refreshQuote = () => setRequestId((id) => id + 1);

  const mutate = async (operation: () => Promise<ReactionJobView | Fail | void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const result = await operation();
      if (result && 'code' in result) useUi.getState().toast(reactionError(result));
      else {
        if (result) observeServerTime(result.startedAt);
        onChanged();
      }
    } catch {
      useUi.getState().toast('操作失败，请刷新后重试');
    } finally {
      refreshQuote();
      inFlight.current = false;
      setBusy(false);
    }
  };

  const canStart = authoritative != null && !failure && !busy && !error;
  return <div className="ind-main">
    <div className="ind-left">
      <ReactionQueue data={data} error={error} busy={busy} onCancel={cancel ? setConfirmation : undefined} onRetry={onChanged} />
    </div>
    <div className="ind-right">
      <div className="ind-col">
        <div className="ind-head">新建反应</div>
        {recipe && <div className="ind-form">
          <label className="ind-row reaction-field" data-acquire={recipe.product}>
            产物
            <select value={recipe.product} onChange={(e) => setSelectedProduct(e.target.value)} disabled={busy}>
              {REACTION_TIERS.map((tier) => <optgroup key={tier} label={REACTION_NAME[tier]}>
                {recipes.filter((entry) => entry.tier === tier).map((entry) => <option key={entry.product} value={entry.product}>{nameOf(entry.product)}</option>)}
              </optgroup>)}
            </select>
          </label>
          <label className="ind-row reaction-field">
            反应炉
            <select value={station?.stationId ?? ''} onChange={(e) => setSelectedStation(Number(e.target.value))} disabled={busy || !stations.length}>
              {!stations.length && <option value="">无可用反应炉</option>}
              {stations.map((entry) => <option key={entry.stationId} value={entry.stationId}>{entry.name} · {BAND_NAME[entry.band]}</option>)}
            </select>
          </label>
          <div className="ind-row reaction-field">
            <label className="ind-runs">批数 <input inputMode="numeric" value={runsText} disabled={busy} onChange={(e) => setRunsText(e.target.value)} /></label>
            <span className="ind-note">{pack.skills[recipe.requiredSkill.skill]?.name ?? recipe.requiredSkill.skill} {recipe.requiredSkill.level} 级</span>
          </div>
          <table className="grid ind-mats">
            <thead><tr><th scope="col">材料</th><th scope="col" className="num">{preview ? '需要' : '每批需要'}</th><th scope="col" className="num">站内库存</th></tr></thead>
            <tbody>{Object.entries(preview?.materials ?? recipe.inputs).map(([typeKey, need]) => {
              const have = authoritative ? authoritative.available[typeKey] ?? 0 : null;
              return <tr key={typeKey} data-acquire={typeKey} className={have != null && have < need ? 'miss' : ''}>
                <td><span className="mat"><ItemIcon typeKey={typeKey} size={18} />{nameOf(typeKey)}</span></td>
                <td className="num mono">{count(need)}</td>
                <td className="num mono">{have == null ? '—' : count(have)}
                  {have != null && have < need && <button className="acq-shortcut" onClick={()=>showSources(typeKey)}>获取</button>}
                </td>
              </tr>;
            })}</tbody>
          </table>
          <div className="ind-row reaction-field">
            <span>{preview ? '产出' : '每批产出'} {count(preview?.outputQuantity ?? recipe.outputQuantity)}</span>
            <span>{preview ? '耗时' : '标准批时'} {fmtDuration(preview?.timeS ?? recipe.timeS)}</span>
            {authoritative && <span>设施费 {count(authoritative.fee)} 币</span>}
          </div>
          {failure && <div className="ind-note bad" role="status">{reactionError(failure)}</div>}
          {restricted && <div className="ind-note bad" role="status">{COMPLEX_LOCATION}</div>}
          {runs < 1 && <div className="ind-note bad" role="status">批数须为正整数</div>}
          {runs >= 1 && station && !restricted && !batch && <div className="ind-note bad" role="status">批量超出可开工范围</div>}
          {batch && !latest && <div className="ind-note" role="status">正在获取报价…</div>}
          {latest && 'code' in latest && <button type="button" disabled={busy} onClick={refreshQuote}>重新报价</button>}
          <button type="button" className="ind-go" disabled={!canStart} onClick={() => {
            if (canStart && stationId != null && product != null) void mutate(() => start({ stationId, product, runs }));
          }}>开始反应</button>
        </div>}
      </div>
    </div>
    {cancel && confirmation && <ConfirmDialog title="取消反应作业"
      text={<>取消 {nameOf(confirmation.product)} × {confirmation.runs} 批？材料将退回开工空间站，已支付的设施费将保留。</>}
      okText="取消作业" danger onCancel={() => setConfirmation(null)} onOk={() => {
        void mutate(() => cancel(confirmation.id));
        setConfirmation(null);
      }} />}
  </div>;
}
