import { useEffect, useMemo, useRef, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { purchaseCost } from '@xj/shared/formulas/skills';
import { MsgType } from '@xj/shared/protocol/messages';
import { SKILL_CATEGORIES, SKILL_CATEGORY_NAME, type SkillQueueEntry, type SkillsView } from '@xj/shared/skills/types';
import * as act from '../../game/actions';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { ClonePanel } from '../station/CloneWindow';
import { ProfilePanel } from '../profile/ProfilePanel';
import { ImplantPanel, LedgerPanel } from './SkillsExtra';
import { hydrateImplants } from './implantState';
import './skills.css';

const pack = loadConfigPack();
const fmt = (n: number) => Math.round(n).toLocaleString('zh-CN');
const RESEARCH_EFFECT_NAME: Record<string, string> = {
  'research.lines': '同时科研线',
  'research.time': '蓝图研究时间',
  'research.meSpeed': '材料效率研究速度',
  'research.copyTime': '蓝图复制时间',
};
const fmtEta = (t: number | null, now: number) => {
  if (t == null) return '—';
  const s = Math.max(0, Math.ceil((t - now) / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d} 天 ${h} 小时` : h ? `${h} 小时 ${m} 分` : `${m} 分 ${s % 60} 秒`;
};
const etaDate = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
function Level({ level, target }: { level: number; target: number }) {
  return (
    <span className="sk-level" title={level + ' 级' + (target > level ? ' · 已排到 ' + target + ' 级' : '')}>
      {Array.from({ length: 5 }, (_, i) => (
        <i key={i} className={i < level ? 'trained' : i < target ? 'queued' : ''} />
      ))}{' '}
      <b>{level}</b>
    </span>
  );
}

/** 下一级要排进队列的目标：已在队列里的最高目标 + 1，否则当前等级 + 1 */
export function nextTarget(level: number, queue: SkillQueueEntry[], key: string): number | null {
  const queued = Math.max(level, ...queue.filter((q) => q.skillKey === key).map((q) => q.targetLevel));
  return queued >= 5 ? null : queued + 1;
}

/**
 * 技能窗口（左技能目录 / 右训练队列和训练点）。
 * 技能按分类列出等级和难度；未学的技能先买技能书注入；排队（同一技能可以连排多级）、上移下移、删除、暂停；
 * 储备池和起步池手动注入队首；游戏币速训（阶梯价，每周上限）。
 */
export function SkillsWindow() {
  const ver = useUi((s) => s.dataVersion.skills);
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const [v, setV] = useState<SkillsView | null>(null);
  const [cat, setCat] = useState<(typeof SKILL_CATEGORIES)[number]>('combat');
  const [buy, setBuy] = useState(10_000);
  const [page, setPage] = useState<'skills' | 'implants' | 'clones' | 'ledger' | 'profile'>('skills');
  const intent=useUi(s=>s.windowIntent.skills);
  const [target,setTarget]=useState<string>();
  useEffect(()=>{
    if(!intent)return;
    const skill=takeWindowIntent('skills')?.skill;
    if(!skill||!pack.skills[skill])return;
    setPage('skills');
    setCat(pack.skills[skill].category);
    setTarget(skill);
  },[intent]);
  useEffect(()=>{
    if(target && v) document.querySelector('[data-xj-window="skills-m4"] .acq-target')?.scrollIntoView({block:'nearest'});
  },[target,v,cat]);
  const seq = useRef(0);
  const [now, setNow] = useState(Date.now);
  const [received, setReceived] = useState(Date.now);
  useEffect(() => {
    if (page !== 'skills' || !v?.queue.length || v.paused) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [page, v?.paused, v?.queue.length]);
  const load = () => {
    const my = ++seq.current;
    void act.conn.request(MsgType.SkillsQuery).then((r) => {
      if (my !== seq.current || !r.ok) return;
      const next = r.payload as SkillsView;
      setNow(Date.now());
      setReceived(Date.now());
      setV(next);
      hydrateImplants(next.implants);
    });
  };
  useEffect(load, [ver]);
  const levels = useMemo(() => Object.fromEntries((v?.skills ?? []).map((s) => [s.key, s])), [v]);
  const list = useMemo(() => Object.values(pack.skills).filter((d) => d.category === cat), [cat]);
  const queue: SkillQueueEntry[] = (v?.queue ?? []).map((q) => ({ skillKey: q.skillKey, targetLevel: q.targetLevel }));
  const edit = async (entries: SkillQueueEntry[]) => {
    if ((await act.req(MsgType.SkillQueueEdit, { entries })).ok) load();
  };
  const book = (key: string) => Object.values(pack.skillBooks).find((b) => b.skill === key);
  const pool = v?.pool;
  const finish = v?.queue.at(-1)?.finishAt;
  const learned = list.filter((d) => levels[d.key] != null).length;
  const buyLeft = pool ? pool.weekPurchaseCap - pool.weekPurchased : 0;
  const buyCost = pool ? purchaseCost(pack.training, pool.weekPurchased, Math.min(buy, buyLeft), pool.catchup) : 0;
  return (
    <Window
      id="skills-m4"
      title="技能"
      def={{ x: 124, y: 52, w: 1100, h: 692 }}
      extra={<button onClick={() => toggleWindowKey('skills')}>×</button>}
    >
      <div className="sk-root">
        <div className="tabs sk-pages">
          {(
            [
              ['skills', '技能与训练'],
              ['implants', '植入体'],
              ['clones', '克隆'],
              ['ledger', '训练点流水'],
              ['profile', '个人档案'],
            ] as const
          ).map(([k, l]) => (
            <button key={k} className={page === k ? 'active' : ''} onClick={() => setPage(k)}>
              {l}
            </button>
          ))}
        </div>
        {page === 'implants' && <ImplantPanel v={v} />}
        {page === 'clones' && <ClonePanel stationId={stationId} />}
        {page === 'ledger' && <LedgerPanel />}
        {page === 'profile' && <ProfilePanel />}
        <div className="sk" style={page === 'skills' ? undefined : { display: 'none' }}>
          <div className="sk-left">
            <div className="tabs sk-cats">
              {SKILL_CATEGORIES.map((c) => (
                <button key={c} className={cat === c ? 'active' : ''} onClick={() => setCat(c)}>
                  {SKILL_CATEGORY_NAME[c]}
                </button>
              ))}
            </div>
            <div className="sk-catalog-line">
              <strong>{SKILL_CATEGORY_NAME[cat]}</strong>
              <span>
                已学 {learned} / {list.length}
              </span>
              <span className="sk-key">已掌握</span>
              <span className="sk-key queue">已排队</span>
            </div>
            <table className="grid">
              <thead>
                <tr>
                  <th>技能</th>
                  <th>等级</th>
                  <th>难度</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.map((d) => {
                  const s = levels[d.key];
                  const nt = s ? nextTarget(s.level, queue, d.key) : null;
                  const b = book(d.key);
                  return (
                    <tr
                      key={d.key}
                      data-acquire={b?.key}
                      className={d.key===target?'acq-target':''}
                      title={d.effects
                        .map(
                          (e) =>
                            `${RESEARCH_EFFECT_NAME[e.stat] ?? e.stat}${e.when ? `（${e.when}）` : ''} 每级 ${e.value > 0 ? '+' : ''}${e.value}${e.op === 'pct' ? '%' : ''}`,
                        )
                        .join('\n')}
                    >
                      <td>
                        {d.name}
                        {d.prerequisites.length > 0 && (
                          <div className="dim">
                            前置：
                            {d.prerequisites.map((p) => `${pack.skills[p.skill]?.name ?? p.skill} ${p.level}`).join('、')}
                          </div>
                        )}
                      </td>
                      <td className="mono">
                        {s ? (
                          <Level
                            level={s.level}
                            target={Math.max(
                              s.level,
                              ...queue.filter((q) => q.skillKey === d.key).map((q) => q.targetLevel),
                            )}
                          />
                        ) : (
                          <span className="dim">未学</span>
                        )}
                      </td>
                      <td className="mono">D{d.difficulty}</td>
                      <td>
                        {s ? (
                          nt != null && (
                            <button
                              disabled={queue.length >= 50}
                              onClick={() => void edit([...queue, { skillKey: d.key, targetLevel: nt }])}
                            >
                              排队到 {nt} 级
                            </button>
                          )
                        ) : b ? (
                          <button
                            onClick={async () => {
                              // 买书放进机库，再注入（学会、等级 0）
                              const r = await act.req(MsgType.SkillBookBuy, { skillKey: d.key });
                              if (!r.ok) return;
                              if (
                                (await act.req(MsgType.SkillInject, { itemId: (r.payload as { itemId: number }).itemId })).ok
                              ) {
                                useUi.getState().toast(`已学会 ${d.name}`, 'info');
                                load();
                              }
                            }}
                          >
                            买技能书（{fmt(pack.items[b.key]?.basePrice ?? 0)} 币）
                          </button>
                        ) : (
                          <span className="dim">没有技能书</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="sk-right">
            <div className="row sk-queue-head">
              <h4>训练队列（{queue.length} / 50）</h4>
              <span className="dim">
                速度 {fmt(v?.speedPerHour ?? 0)} 点/小时
                {v?.newbieBoostUntil && v.newbieBoostUntil > Date.now() ? '（新手加速中）' : ''}
              </span>
              <span style={{ flex: 1 }} />
              <button
                disabled={!v}
                onClick={async () => (await act.req(MsgType.SkillQueuePause, { paused: !v?.paused })).ok && load()}
              >
                {v?.paused ? '继续训练' : '暂停'}
              </button>
            </div>
            {v && (
              <div className="sk-overview">
                <div>
                  <small>队列状态</small>
                  <b>{v.paused ? '已暂停' : queue.length ? '训练中' : '空闲'}</b>
                </div>
                <div>
                  <small>全部完成还需</small>
                  <b>{finish ? fmtEta(finish, now) : '—'}</b>
                </div>
                <div>
                  <small>预计完成</small>
                  <b>{finish ? etaDate.format(finish) : '—'}</b>
                </div>
              </div>
            )}
            <ol className="sk-timeline">
              {v?.queue.map((q, i) => {
                const name = pack.skills[q.skillKey]?.name ?? q.skillKey;
                const live = !i && !v.paused && q.finishAt != null;
                const elapsed = live ? Math.max(0, Math.min(1, (now - received) / Math.max(1, q.finishAt! - received))) : 0;
                const done = q.done + (q.needed - q.done) * elapsed;
                const pct = Math.min(100, (100 * done) / Math.max(1, q.needed));
                return (
                  <li key={q.skillKey + '-' + q.targetLevel} className={live ? 'live' : ''}>
                    <span className="sk-index">{String(i + 1).padStart(2, '0')}</span>
                    <div className="sk-training">
                      <div>
                        <strong>
                          {name} · {q.targetLevel} 级
                        </strong>
                        <time title={q.finishAt ? etaDate.format(q.finishAt) : undefined}>
                          {v.paused ? '暂停' : q.finishAt && q.finishAt <= now ? '等待结算' : fmtEta(q.finishAt, now)}
                        </time>
                      </div>
                      <div className="sk-bar" role="progressbar" aria-label={name} aria-valuenow={Math.floor(pct)}>
                        <div style={{ width: pct + '%' }} />
                      </div>
                      <div className="sk-points">
                        <span>
                          {fmt(Math.floor(done))} / {fmt(q.needed)} 点
                        </span>
                        <span>{Math.floor(pct)}%</span>
                      </div>
                    </div>
                    <div className="sk-order">
                      <button
                        title="上移"
                        disabled={!i}
                        onClick={() => void edit(queue.map((x, k) => (k === i - 1 ? queue[i] : k === i ? queue[i - 1] : x)))}
                      >
                        ↑
                      </button>
                      <button
                        title="下移"
                        disabled={i === queue.length - 1}
                        onClick={() => void edit(queue.map((x, k) => (k === i + 1 ? queue[i] : k === i ? queue[i + 1] : x)))}
                      >
                        ↓
                      </button>
                      <button title="移出队列" className="danger" onClick={() => void edit(queue.filter((_, k) => k !== i))}>
                        ×
                      </button>
                    </div>
                  </li>
                );
              })}
            </ol>
            {v && !v.queue.length && (
              <div className="dim sk-idle">从技能目录加入训练。队列空闲时，训练点可积攒 24 小时。</div>
            )}
            {pool && (
              <>
                <h4>训练点</h4>
                <div className="sk-bar sk-pool">
                  <div style={{ width: Math.min(100, (100 * pool.reserve) / Math.max(1, pool.reserveCap)) + '%' }} />
                </div>
                <div className="row">
                  储备池 <b className="mono">{fmt(pool.reserve)}</b> / {fmt(pool.reserveCap)}
                  <button
                    disabled={!pool.reserve || !queue.length}
                    onClick={async () =>
                      (await act.req(MsgType.TrainingPointsApply, { from: 'reserve', amount: pool.reserve })).ok && load()
                    }
                  >
                    注入队首
                  </button>
                </div>
                {pool.starter > 0 && (
                  <div className="row">
                    起步池 <b className="mono">{fmt(pool.starter)}</b>
                    <button
                      disabled={!queue.length}
                      onClick={async () =>
                        (await act.req(MsgType.TrainingPointsApply, { from: 'starter', amount: pool.starter })).ok && load()
                      }
                    >
                      注入队首
                    </button>
                  </div>
                )}
                <div className="row dim">
                  闲置时间点 {fmt(pool.idle)} / {fmt(pool.idleCap)} · 本周游玩获得 {fmt(pool.weekEarned)} /{' '}
                  {fmt(pool.weekEarnedCap)}
                </div>
                <h4>游戏币速训（本周还能买 {fmt(buyLeft)} 点）</h4>
                <div className="row">
                  <input
                    type="number"
                    min={1}
                    max={buyLeft}
                    step={1000}
                    value={buy}
                    onChange={(e) => setBuy(Math.max(1, Math.floor(Number(e.target.value) || 1)))}
                    style={{ width: 90 }}
                  />
                  点，花费 <b className="mono">{fmt(buyCost)}</b> 币
                  <button
                    disabled={!queue.length || buyLeft <= 0}
                    onClick={async () => {
                      if ((await act.req(MsgType.TrainingPurchase, { points: Math.min(buy, buyLeft) })).ok) {
                        useUi.getState().toast('已速训并注入队首', 'info');
                        load();
                      }
                    }}
                  >
                    购买
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </Window>
  );
}
