import { useEffect, useState } from 'react';
import type { InventoryView } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { FACTION_NAME, FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { AGENT_DEPT_NAME, AGENT_DEPTS, type ContributionLedgerPage, type FactionDonateResult, type FactionShopView, type FactionView } from '@xj/shared/faction/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { takeWindowIntent, toggleWindowKey, useUi, type FactionTab } from '../../state/store';
import { Window } from '../Window';
import { DiplomacyTab } from './DiplomacyTab';
import { GovernanceTabs } from './GovernanceTabs';
import { NationTab } from './NationTab';
import { ProcureTab } from './ProcureTab';
import { WarTab } from './WarTab';
import './faction.css';

const pack = loadConfigPack();
const fmt = (n: number) => Math.round(n).toLocaleString('zh-CN');
const STANDING_NAME: Record<string, string> = { ...FACTION_NAME, wanxiang: '万象商会' };
/** 商店不能兑换的原因（服务器给的代码） */
export const BLOCK_TEXT: Record<string, string> = { rank: '爵位不够', deptStanding: '部门声望不够', notAtFactionStation: '要在本势力空间站兑换' };

/** 晋升进度（0～1）：从当前爵位门槛到下一级门槛 */
export function rankProgress(cumulative: number, thresholds: number[], rank: number): number {
  const from = thresholds[rank] ?? 0;
  const to = thresholds[rank + 1];
  if (to == null) return 1;
  return Math.max(0, Math.min(1, (cumulative - from) / Math.max(1, to - from)));
}

/** 本窗口的页签：FactionTab（窗口意图可指定）+ 采购与交付（2026-12-09 补） */
type Tab = FactionTab | 'procure' | 'council';

const CONTRIB_SOURCE_NAME: Record<string, string> = {
  tutorial: '新手航程',
  learning: '入门路线',
  mission: '代理人任务',
  storyline: '势力故事线',
  board: '势力任务板',
  shop: '势力商店兑换',
  politics: '派系商店兑换',
  raid: '团队副本',
  worldEvent: '世界事件',
  pve: '异常清剿',
  rank: '爵位晋升',
  war: '势力战争',
  tribute: '领地贡赋',
  donate: '贡献捐赠',
  decay: '活跃度衰减',
};
const contribSourceLabel = (src: string) => CONTRIB_SOURCE_NAME[src] ?? src;

/**
 * 势力窗口（M4 任务 17；Alt + L，960×640）：爵位与贡献（两个账户、晋升进度、解锁、贡献流水）、势力商店、
 * 物资捐献（本站机库物品，周上限）、部门与势力声望、转投 / 退籍。收到 DataChanged faction 时刷新。
 * M6 加页签：玩家势力（NationTab，任务 13）、外交（DiplomacyTab，任务 13）、势力战争（WarTab，任务 22）；窗口意图 faction { tab }。
 */
export function FactionWindow() {
  const ver = useUi((s) => s.dataVersion.faction);
  const [tab, setTab] = useState<Tab>('rank');
  const [shopKey, setShopKey] = useState<string>();
  const intent = useUi((s) => s.windowIntent.faction);
  useEffect(() => {
    if (!intent) return;
    const it = takeWindowIntent('faction');
    if (it?.tab) setTab(it.tab);
    setShopKey(it?.typeKey);
  }, [intent]);
  const [v, setV] = useState<FactionView | null>(null);
  const load = () => void act.conn.request(MsgType.FactionQuery).then((r) => r.ok && setV(r.payload as FactionView));
  useEffect(load, [ver]);
  const tabs: [Tab, string][] = [
    ['rank', '爵位与贡献'],
    ['shop', '势力商店'],
    ['donate', '物资捐献'],
    ['standing', '声望'],
    ['loyalty', '转投 / 退籍'],
    ['nation', '玩家势力'],
    ['diplomacy', '外交'],
    ['war', '势力战争'],
    ['council', '议会'],
    ['politics', '派系'],
    ['procure', '采购与交付'],
  ];
  return (
    <Window id="faction-m4" title="势力" def={{ x: 180, y: 80, w: 960, h: 640 }} extra={<button onClick={() => toggleWindowKey('faction')}>×</button>}>
      <div className="fc faction-window">
        <div className="tabs">
          {tabs.map(([k, l]) => (
            <button key={k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
              {l}
            </button>
          ))}
          {v && (
            <span className="fc-sum mono">
              {v.loyalty ? FACTION_NAME[v.loyalty] : '自由人'} · {v.rankName} · 可用贡献 {fmt(v.contribution.available)}
            </span>
          )}
        </div>
        <div className="fc-body">
          {!v && <div className="fc-msg">读取中…</div>}
          {v && tab === 'rank' && <RankTab v={v} />}
          {v && tab === 'shop' && <ShopTab v={v} item={shopKey} />}
          {v && tab === 'donate' && <DonateTab v={v} />}
          {v && tab === 'standing' && <StandingTab v={v} />}
          {v && tab === 'loyalty' && <LoyaltyTab v={v} reload={load} />}
          {tab === 'nation' && <NationTab />}
          {tab === 'procure' && <ProcureTab />}
          {tab === 'diplomacy' && <DiplomacyTab />}
          {tab === 'war' && <WarTab />}
          {(tab === 'council' || tab === 'politics') && <GovernanceTabs tab={tab} />}
        </div>
      </div>
    </Window>
  );
}

function RankTab({ v }: { v: FactionView }) {
  const [ledger, setLedger] = useState<ContributionLedgerPage | null>(null);
  useEffect(() => void act.conn.request(MsgType.ContributionLedgerQuery, {}).then((r) => r.ok && setLedger(r.payload as ContributionLedgerPage)), [v]);
  const p = rankProgress(v.contribution.cumulative, pack.faction.rankThresholds, v.rank);
  return (
    <div className="fc-pad">
      <h4>爵位</h4>
      <div className="row">
        <b>{v.rankName}</b>
        {v.next ? (
          <span className="dim">
            下一级「{v.next.name}」需要累计贡献 {fmt(v.next.threshold)}
          </span>
        ) : (
          <span className="dim">已是最高爵位</span>
        )}
      </div>
      <div className="fc-bar">
        <div style={{ width: `${p * 100}%` }} />
      </div>
      <h4>贡献</h4>
      <div className="row">
        累计贡献 <b className="mono">{fmt(v.contribution.cumulative)}</b>（决定爵位，只增不减）· 可用贡献 <b className="mono">{fmt(v.contribution.available)}</b>（商店、雇佣、竞拍、贡赋）
      </div>
      <h4>已解锁</h4>
      <ul>
        {v.unlocks.map((u, i) => (
          <li key={i} className={u.later ? 'dim' : ''}>
            {u.text}
            {u.later && '（后续版本）'}
          </li>
        ))}
      </ul>
      {v.frozen.length > 0 && (
        <>
          <h4>冻结的爵位</h4>
          {v.frozen.map((f) => (
            <div key={f.faction} className="dim">
              {FACTION_NAME[f.faction]}：爵位 {f.rank}，累计贡献 {fmt(f.cumulative)}
            </div>
          ))}
        </>
      )}
      <h4>贡献流水</h4>
      <table className="grid">
        <tbody>
          {(ledger?.entries ?? []).map((e) => (
            <tr key={e.id}>
              <td className="mono dim">{new Date(e.at).toLocaleString('zh-CN')}</td>
              <td>{contribSourceLabel(e.source)}</td>
              <td className="mono">{e.deltaCumulative ? `累计 ${e.deltaCumulative > 0 ? '+' : ''}${fmt(e.deltaCumulative)}` : ''}</td>
              <td className="mono">{`可用 ${e.deltaAvailable > 0 ? '+' : ''}${fmt(e.deltaAvailable)}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ShopTab({ v, item }: { v: FactionView; item?: string }) {
  const [shop, setShop] = useState<FactionShopView | null>(null);
  const load = () => void act.conn.request(MsgType.FactionShopQuery).then((r) => r.ok && setShop(r.payload as FactionShopView));
  useEffect(load, [v]);
  useEffect(() => {
    if (item && shop) document.querySelector('[data-xj-window="faction-m4"] .acq-target')?.scrollIntoView({block:'nearest'});
  }, [item,shop]);
  if (!v.loyalty) return <div className="fc-msg">自由人不能使用势力商店。</div>;
  return (
    <div className="fc-pad">
      <div className="dim">兑换扣可用贡献（部分物品另收游戏币），物品放进当前空间站机库（不在空间站时放克隆空间站）。</div>
      <table className="grid">
        <thead>
          <tr>
            <th>物品</th>
            <th>贡献</th>
            <th>游戏币</th>
            <th>要求</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {(shop?.items ?? []).map((it) => (
            <tr key={it.key} data-acquire={it.typeKey} className={it.typeKey===item?'acq-target':''}>
              <td>
                {pack.names[it.typeKey] ?? it.typeKey}
                {it.quantity > 1 && ` × ${it.quantity}`}
              </td>
              <td className="mono">{fmt(it.contribution)}</td>
              <td className="mono">{it.coins ? fmt(it.coins) : '—'}</td>
              <td className="dim">
                爵位 {it.minRank}
                {it.deptStanding && ` · ${AGENT_DEPT_NAME[it.deptStanding.dept]}声望 ${it.deptStanding.level}`}
              </td>
              <td>
                <button
                  disabled={!!it.blocked}
                  title={it.blocked ? (BLOCK_TEXT[it.blocked] ?? it.blocked) : ''}
                  onClick={async () => {
                    if ((await act.req(MsgType.FactionShopBuy, { key: it.key, count: 1 })).ok) {
                      useUi.getState().toast(`已兑换 ${pack.names[it.typeKey] ?? it.typeKey}`, 'info');
                      load();
                    }
                  }}
                >
                  兑换
                </button>
                {it.blocked && <span className="dim"> {BLOCK_TEXT[it.blocked] ?? it.blocked}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DonateTab({ v }: { v: FactionView }) {
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const inv = useUi((s) => s.dataVersion.inventory);
  const [items, setItems] = useState<InventoryView['items']>([]);
  const [pick, setPick] = useState<Record<number, number>>({});
  const [quote, setQuote] = useState<FactionDonateResult | null>(null);
  useEffect(() => {
    if (stationId == null) return;
    void act.conn.request(MsgType.InventoryQuery, { location: { kind: 'hangar', stationId } }).then((r) => r.ok && setItems((r.payload as InventoryView).items.filter((i) => !i.bound)));
  }, [stationId, inv]);
  const payload = { items: Object.entries(pick).filter(([, n]) => n > 0).map(([id, n]) => ({ itemId: Number(id), quantity: n })) };
  useEffect(() => {
    if (!payload.items.length) return setQuote(null);
    void act.conn.request(MsgType.FactionDonateQuote, payload).then((r) => setQuote(r.ok ? (r.payload as FactionDonateResult) : null));
  }, [JSON.stringify(pick)]);
  if (!v.loyalty) return <div className="fc-msg">自由人不能捐献。</div>;
  if (stationId == null) return <div className="fc-msg">停靠在空间站才能捐献机库里的物资。</div>;
  return (
    <div className="fc-pad">
      <div className="dim">
        每 7,000 币估价折 1 点贡献（估价取参考价与基准价中较低者）；本周已用 {fmt(v.donation.weekUsed)} / {fmt(v.donation.weekCap)}。
      </div>
      <table className="grid">
        <tbody>
          {items.map((it) => (
            <tr key={it.id}>
              <td data-acquire={it.typeKey}>{pack.names[it.typeKey] ?? it.typeKey}</td>
              <td className="mono">{fmt(it.quantity)}</td>
              <td>
                <input type="number" min={0} max={it.quantity} value={pick[it.id] ?? 0} onChange={(e) => setPick({ ...pick, [it.id]: Math.max(0, Math.min(it.quantity, Math.floor(Number(e.target.value) || 0))) })} style={{ width: 80 }} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row">
        {quote ? `估价 ${fmt(quote.valuation)} 币，可得贡献 ${fmt(quote.points)}` : '选择要捐的物品和数量'}
        <button
          className="primary"
          disabled={!quote || quote.points <= 0}
          onClick={async () => {
            if ((await act.req(MsgType.FactionDonate, payload)).ok) {
              useUi.getState().toast('捐献完成', 'info');
              setPick({});
            }
          }}
        >
          捐献
        </button>
      </div>
    </div>
  );
}

function StandingTab({ v }: { v: FactionView }) {
  return (
    <div className="fc-pad">
      <h4>部门声望（本势力，0～10；每级让该部门任务游戏币奖励 +2%）</h4>
      <table className="grid">
        <tbody>
          {AGENT_DEPTS.map((d) => (
            <tr key={d}>
              <td>{AGENT_DEPT_NAME[d]}</td>
              <td className="mono">{(v.deptStandings[d] ?? 0).toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h4>势力声望</h4>
      <table className="grid">
        <tbody>
          {Object.entries(v.standings).map(([k, n]) => (
            <tr key={k}>
              <td>{STANDING_NAME[k] ?? k}</td>
              <td className="mono">{n.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LoyaltyTab({ v, reload }: { v: FactionView; reload: () => void }) {
  const cooling = v.rejoinCooldownUntil != null && v.rejoinCooldownUntil > Date.now();
  return (
    <div className="fc-pad">
      <div className="row">当前：{v.loyalty ? `效忠 ${FACTION_NAME[v.loyalty]}` : '自由人'}（出身 {FACTION_NAME[v.origin]}）</div>
      <div className="dim">转投：原势力爵位冻结，新势力从头开始，30 天冷却；原势力的专属舰船收回、专属蓝图作废。退籍成为自由人：没有爵位、不能接势力任务。回到原势力时冻结的累计贡献恢复。</div>
      {cooling && <div className="warn">冷却到 {new Date(v.rejoinCooldownUntil!).toLocaleString('zh-CN')}</div>}
      <div className="row">
        {FACTIONS.filter((f) => f !== v.loyalty).map((f: FactionKey) => (
          <button
            key={f}
            disabled={cooling}
            onClick={async () => {
              if (!confirm(`转投 ${FACTION_NAME[f]}？当前爵位会冻结。`)) return;
              if ((await act.req(MsgType.FactionJoin, { faction: f })).ok) reload();
            }}
          >
            转投 {FACTION_NAME[f]}
          </button>
        ))}
        {v.loyalty && (
          <button
            className="danger"
            disabled={cooling}
            onClick={async () => {
              if (!confirm('退籍成为自由人？')) return;
              if ((await act.req(MsgType.FactionLeave, {})).ok) reload();
            }}
          >
            退籍
          </button>
        )}
      </div>
    </div>
  );
}
