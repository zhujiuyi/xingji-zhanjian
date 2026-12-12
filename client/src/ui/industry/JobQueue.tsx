import {specimen,QUALITY_NAMES} from '@xj/shared/tech/spec';
import { useEffect, useMemo, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { IndustryListView, JobView } from '@xj/shared/econ/types';
import { isRelicActivity } from '@xj/shared/formulas/relic';
import { researchLines } from '@xj/shared/formulas/science';
import { MsgType } from '@xj/shared/protocol/messages';
import { loadStarMap } from '@xj/shared/world/starMap';
import { conn } from '../../game/actions';
import { useUi } from '../../state/store';
import { ConfirmDialog, ItemIcon } from '../inventory/widgets';
import { industryErrorText, isScienceJob, jobRow, linesUsed, serverNowMs, sortJobs } from './industryState';
import { SCIENCE_NAME } from './scienceState';
import { UiIcon } from '../icons';

const pack = loadConfigPack();
const map = loadStarMap();
const dateLabel = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const jobInputs = (job: JobView) => (isRelicActivity(job.activity) ? '遗物和材料' : '材料和蓝图');

/** 每秒刷新一次（剩余时间、进度条）。 */
function useNow(): number {
  const [now, setNow] = useState(serverNowMs);
  useEffect(() => {
    const t = window.setInterval(() => setNow(serverNowMs()), 1000);
    return () => window.clearInterval(t);
  }, []);
  return now;
}

/**
 * 任务队列：显示产能与最近交付，每行有产品、批数、地点、开工与预计交付时间、进度和取消按钮。
 * 进行中的在前；7 天内结束的作业灰色列在后面。到期后最多 10 秒由服务器交付，期间显示“交付中”。
 */
export function JobQueue({
  data,
  error,
  science = false,
}: {
  data: IndustryListView | null;
  error: string | null;
  science?: boolean;
}) {
  const now = useNow();
  const levels = useUi((s) => s.skillLevels);
  const [cancel, setCancel] = useState<JobView | null>(null);
  const jobs = useMemo(() => sortJobs((data?.jobs ?? []).filter((job) => isScienceJob(job) === science)), [data, science]);
  const used = linesUsed(jobs);
  const max = science ? (data?.researchLines ?? researchLines(pack, levels)) : (data?.lines ?? 0);
  const active = jobs.filter((j) => j.status === 'active');
  const first = active.reduce((t, j) => Math.min(t, j.endsAt), Infinity);
  const busy = max > 0 ? Math.min(100, (used / max) * 100) : 0;

  const doCancel = async (job: JobView) => {
    const r = await conn.request(MsgType.IndustryCancel, { jobId: job.id });
    if (r.ok)
      useUi
        .getState()
        .toast(`已取消：${pack.names[job.product] ?? job.product} × ${job.runs} 批，${jobInputs(job)}已退回`, 'info');
    else useUi.getState().toast(industryErrorText(pack, r.code, r.params));
  };

  return (
    <div className="ind-col">
      <div className="ind-head">
        <span>任务队列</span>
        <span className={`ind-lines${data && used >= max ? ' full' : ''}`}>
          {science ? '科研线' : '制造线'} {data ? `${used} / ${max}` : '—'}
        </span>
      </div>
      {data && !error && (
        <div className="line-capacity">
          <div
            className="line-gauge"
            style={{
              background:
                'conic-gradient(' + (used >= max && max > 0 ? 'var(--gold)' : 'var(--accent)') + ' ' + busy + '%,#23374a 0)',
            }}
          >
            <span>
              {Math.round(busy)}
              <small>%</small>
            </span>
          </div>
          <div>
            <small>空闲{science ? '科研' : '制造'}线</small>
            <b>
              {Math.max(0, max - used)} <em>/ {max}</em>
            </b>
          </div>
          <div>
            <small>最近交付</small>
            <b>{isFinite(first) ? (first <= now ? '交付中' : dateLabel.format(first)) : '暂无排期'}</b>
          </div>
        </div>
      )}
      <div className="ind-scroll">
        {error ? (
          <div className="ind-msg">{error}</div>
        ) : !data ? (
          <div className="ind-msg">读取中…</div>
        ) : !jobs.length ? (
          <div className="ind-msg queue-idle">
            <UiIcon name="industry" size={32} />
            <b>{science ? '没有科研任务' : '没有生产任务'}</b>
            <span>{science ? '选择右侧项目查看开工条件' : '选择蓝图并确认材料与批数，开工后在这里跟踪交付。'}</span>
          </div>
        ) : (
          jobs.map((j) => {
            const row = jobRow(pack, map, j, now);
            return (
              <div key={j.id} data-acquire={j.product} className={`ind-job ${j.status}`}>
                <ItemIcon typeKey={j.quality?specimen(j.product,j.quality,0):j.product} size={40} />
                {!!j.quality&&<small>{QUALITY_NAMES[j.quality]}</small>}
                <div className="info">
                  <div className="line1">
                    <span className="nm">{row.productName}</span>
                    <span className="sub">
                      {j.activity && j.activity !== 'manufacture' ? SCIENCE_NAME[j.activity] : `× ${j.runs} 批`}
                    </span>
                    <span className="loc" title={row.stationName}>
                      {row.stationName}
                    </span>
                  </div>
                  <div className="line2">
                    <div
                      className="bar"
                      role="progressbar"
                      aria-label={row.productName}
                      aria-valuenow={Math.floor(row.progress * 100)}
                    >
                      <div className="fill" style={{ width: `${row.progress * 100}%` }} />
                    </div>
                    <span className="mono">{Math.floor(row.progress * 100)}%</span>
                    <span className="eta mono">{row.statusText}</span>
                  </div>
                  <div className="job-times">
                    <span>{dateLabel.format(j.startedAt)} 开工</span>
                    {j.status !== 'cancelled' && (
                      <span>
                        {dateLabel.format(j.endsAt)} {j.status === 'active' ? '预计交付' : '到期'}
                      </span>
                    )}
                  </div>
                </div>
                {j.status === 'active' && (
                  <button
                    disabled={!row.canCancel}
                    title={row.canCancel ? `${jobInputs(j)}退回，设施费不退` : '已到期，等待交付'}
                    onClick={() => setCancel(j)}
                  >
                    取消
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
      {cancel && (
        <ConfirmDialog
          title={science ? '取消科研任务' : '取消生产任务'}
          text={
            <>
              取消 {pack.names[cancel.product] ?? cancel.product} × {cancel.runs} 批？{jobInputs(cancel)}
              退回开工空间站机库，设施费 {cancel.fee.toLocaleString()} 币不退。
            </>
          }
          okText="取消任务"
          danger
          onOk={() => void doCancel(cancel)}
          onCancel={() => setCancel(null)}
        />
      )}
    </div>
  );
}
