import { useEffect, useRef, useState } from 'react';
import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { rankNameOf } from '@xj/shared/formulas/faction';
import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import { exploredProgress, useExplorationFog } from '../../map/explorationFog';
import { useUi } from '../../state/store';
import {
  LEADERBOARD_METRICS, LEADERBOARD_PERIODS, PROFILE_ACCESS, PROFILE_SECTIONS,
  type LeaderboardEntry, type LeaderboardMetric, type LeaderboardPeriod, type ProfilePrivacy, type ProfileView,
} from '@xj/shared/profile/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { conn } from '../../game/actions';
import type { Reply } from '../../net/connection';
import { portraitUrl } from '../appearance/PortraitPicker';
import './profile.css';

const pack = loadConfigPack();
const map = loadStarMap();
const n = (value: number) => value.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
const date = (at: number | null) => at == null ? '—' : new Date(at).toLocaleDateString('zh-CN');
const METRIC: Record<LeaderboardMetric, string> = {
  killValue: '击毁价值', killLossRatio: '击毁价值 / 损失价值', signals: '定位信号数', discoveries: '首个发现者次数',
  industry: '工业产值', contribution: '累计贡献', wealth: '财富',
};
const PERIOD: Record<LeaderboardPeriod, string> = { week: '本周', month: '本月', all: '总榜' };
const SECTION: Record<keyof ProfilePrivacy, string> = {
  combat: '战绩', fiefs: '封地', exploration: '探索', industry: '产业排行', contribution: '贡献排行', wealth: '财富排行', history: '爵位史', achievements: '成就',
};
const ACCESS = { self: '仅自己', corp: '同军团', public: '所有人' };

function message(reply: Reply): string {
  if (reply.params?.reason === 'profileMissing') return '找不到该舰长的个人档案';
  if (reply.params?.field === 'title') return '这个称号尚未解锁';
  return '档案请求失败';
}

function Leaderboards() {
  const [metric, setMetric] = useState<LeaderboardMetric>('killValue');
  const [period, setPeriod] = useState<LeaderboardPeriod>('week');
  const [result, setResult] = useState<{ rows: LeaderboardEntry[]; key: string }>();
  const [error, setError] = useState('');
  const key = `${metric}:${period}`;
  useEffect(() => {
    let active = true;
    setError('');
    void conn.request(MsgType.LeaderboardQuery, { metric, period }).then((reply) => {
      if (!active) return;
      if (reply.ok) setResult({ rows: reply.payload as LeaderboardEntry[], key });
      else setError(message(reply));
    });
    return () => { active = false; };
  }, [metric, period, key]);
  const rows = result?.key === key ? result.rows : null;
  return <section className="profile-section">
    <div className="profile-toolbar">
      <label>排行项目 <select value={metric} onChange={(event) => setMetric(event.target.value as LeaderboardMetric)}>
        {LEADERBOARD_METRICS.map((entry) => <option key={entry} value={entry}>{METRIC[entry]}</option>)}
      </select></label>
      <label>周期 <select value={period} onChange={(event) => setPeriod(event.target.value as LeaderboardPeriod)}>
        {LEADERBOARD_PERIODS.map((entry) => <option key={entry} value={entry}>{PERIOD[entry]}</option>)}
      </select></label>
    </div>
    {error && <p className="profile-error" role="alert">{error}</p>}
    {!rows && !error && <p role="status">读取中…</p>}
    {rows?.length === 0 && <p>本期暂无公开记录。</p>}
    {!!rows?.length && <table className="grid"><thead><tr><th>名次</th><th>舰长</th><th>{METRIC[metric]}</th></tr></thead>
      <tbody>{rows.map((row, index) => <tr key={row.id}><td>{index + 1}</td><td>{row.name}</td>
        <td>{row.value == null ? '无损失' : n(row.value)}</td></tr>)}</tbody></table>}
  </section>;
}

function Identity({ data }: { data: ProfileView }) {
  const rank = data.rankName ?? rankNameOf(pack.faction, data.loyalty, data.rank);
  return <div className="profile-identity">
    <img src={portraitUrl(data.faction, data.portrait)} alt={`${data.name}的头像`} />
    <div>
      <h2>{data.name}{data.title && <small>{data.title}</small>}</h2>
      <p>{FACTION_NAME[data.faction]} · {data.background}</p>
      <p>效忠 {data.loyaltyName ?? (data.loyalty && data.loyalty in FACTION_NAME ? FACTION_NAME[data.loyalty as FactionKey] : (data.loyalty ?? '无'))} · {rank}{data.corp ? ` · ${data.corp}` : ''}</p>
      {!!data.bounty && <p>悬赏合计 {n(data.bounty)} 币</p>}
    </div>
  </div>;
}

export function ProfilePanel() {
  const [page, setPage] = useState<'profile' | 'achievements' | 'rank'>('profile');
  const [target, setTarget] = useState('');
  const [data, setData] = useState<ProfileView | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);
  const viewed = useRef<string | undefined>(undefined);
  const load = async (character?: string) => {
    const token = ++seq.current;
    setError('');
    setLoading(true);
    const reply = await conn.request(MsgType.ProfileQuery, { character });
    if (token !== seq.current) return;
    setLoading(false);
    if (reply.ok) {
      viewed.current = character;
      setData(reply.payload as ProfileView);
    } else setError(message(reply));
  };
  useEffect(() => {
    void load();
    return () => { seq.current++; };
  }, []);

  const change = async (payload: { title?: string | null; privacy?: Partial<ProfilePrivacy> }) => {
    setSaving(true);
    setError('');
    try {
      const reply = await conn.request(MsgType.ProfileSettings, payload);
      if (reply.ok) await load(viewed.current);
      else setError(message(reply));
    } finally { setSaving(false); }
  };
  return <div className="profile-panel">
    <div className="tabs profile-toolbar">
      <button type="button" className={page === 'profile' ? 'active' : ''} onClick={() => setPage('profile')}>档案</button>
      <button type="button" className={page === 'achievements' ? 'active' : ''} onClick={() => setPage('achievements')}>成就</button>
      <button type="button" className={page === 'rank' ? 'active' : ''} onClick={() => setPage('rank')}>排行榜</button>
    </div>
    {page === 'rank' ? <Leaderboards /> : <>
      <form className="profile-toolbar" onSubmit={(event) => { event.preventDefault(); if (target.trim()) void load(target.trim()); }}>
        <input aria-label="舰长名称" placeholder="舰长名称" maxLength={12} value={target} onChange={(event) => setTarget(event.target.value)} />
        <button type="submit" disabled={target.trim().length < 2 || loading}>查档案</button>
        {!data?.own && <button type="button" disabled={loading} onClick={() => void load()}>我的档案</button>}
      </form>
      {error && <p className="profile-error" role="alert">{error}</p>}
      {loading && <p role="status">读取中…</p>}
      {data && <>
        <Identity data={data} />
        {page === 'achievements' ? <section className="profile-section">
          {data.achievements ? (() => {
            const total = data.achievements.items.length;
            const unlocked = data.achievements.items.filter((x) => x.earnedAt != null).length;
            const fog = exploredProgress(map, useExplorationFog.getState().visited, undefined, useUi.getState().location?.systemId);
            return (
              <>
                <div className="medal-summary">
                  <div>
                    <small>总成就点数</small>
                    <strong className="mono">{n(data.achievements.points)}</strong>
                  </div>
                  <div>
                    <small>已解锁勋章</small>
                    <strong className="mono">{unlocked} / {total}</strong>
                  </div>
                  <div>
                    <small>星海开拓进度</small>
                    <strong className="mono">{fog.explored} / {fog.total} 星系</strong>
                  </div>
                </div>
                <div className="medal-grid">
                  {data.achievements.items.map((item) => {
                    const done = item.earnedAt != null;
                    return (
                      <div key={item.key} className={`medal-card${done ? ' done' : ''}`}>
                        <div className="medal-top">
                          <span className="medal-cat">{item.category}</span>
                          <span className="medal-pts mono">+{item.points}</span>
                        </div>
                        <b>{item.name}</b>
                        <p>{item.goal ?? '隐藏里程碑成就'}</p>
                        <div className="medal-foot">{done ? `已达成 · ${date(item.earnedAt)}` : '待解锁'}</div>
                      </div>
                    );
                  })}
                </div>
              </>
            );
          })() : <p>成就仅向有查看权限的舰长显示。</p>}
        </section> : <>
          {data.combat && <section className="profile-section">
            <h3>战绩</h3><p>击毁 {n(data.combat.kills)} · 损失 {n(data.combat.losses)}</p>
            <p>击毁价值 {n(data.combat.killValue)} 币 · 损失价值 {n(data.combat.lossValue)} 币</p>
            {data.combat.lossValue > 0 && <p>价值比 {n(data.combat.killValue / data.combat.lossValue)}</p>}
            {data.combat.largestBattle && <p>最大战役 {n(data.combat.largestBattle.ships)} 艘 · {date(data.combat.largestBattle.at)}</p>}
          </section>}
          {data.exploration && <section className="profile-section">
            <h3>探索</h3><p>定位信号 {data.exploration.signals} · 裂隙 {data.exploration.rifts} · 首次发现 {data.exploration.firstDiscoveries} · 档案页 {data.exploration.archivePages}</p>
          </section>}
          {data.fiefs && <section className="profile-section">
            <h3>封地</h3>
            {!data.fiefs.length ? <p>暂无封地记录。</p> : data.fiefs.map((fief, i) => <p key={`${fief.name}:${i}`}>{fief.name} · {date(fief.heldSince)} 至 {fief.lostAt == null ? '现在' : date(fief.lostAt)}</p>)}
          </section>}
          {data.history && <section className="profile-section">
            <h3>爵位史与效忠</h3>
            {!data.history.length ? <p>暂无变动记录。</p> : data.history.map((event, i) => <p key={`${event.at}:${i}`}>{date(event.at)} · {event.value}</p>)}
          </section>}
          {data.own && data.privacy && <section className="profile-section">
            <h3>档案设置</h3>
            <label className="profile-setting">显示称号 <select value={data.title ?? ''} disabled={saving} onChange={(event) => void change({ title: event.target.value || null })}>
              <option value="">不显示</option>
              {data.titles?.map((title) => <option key={title} value={title}>{title}</option>)}
            </select></label>
            <div className="profile-privacy">{PROFILE_SECTIONS.map((key) => <label key={key} className="profile-setting">{SECTION[key]}
              <select value={data.privacy?.[key]} disabled={saving} onChange={(event) => void change({ privacy: { [key]: event.target.value } })}>
                {PROFILE_ACCESS.map((access) => <option key={access} value={access}>{ACCESS[access]}</option>)}
              </select>
            </label>)}</div>
          </section>}
        </>}
      </>}
    </>}
  </div>;
}
