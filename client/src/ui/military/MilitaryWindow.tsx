import { useEffect, useRef, useState } from 'react';
import type { HireOffer, MilitaryOverview } from '@xj/shared/military/types';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { DelegationTab, PlansTab } from './delegationTabs';
import { CommandersTab, FleetsTab, HireTab, TemplatesTab } from './militaryTabs';
import { fmtCoins } from './militaryLogic';
import { FleetGroupsTab } from './FleetGroupsTab';
import './military.css';

export type MilitaryTab = 'fleets' | 'hire' | 'commanders' | 'templates' | 'plans' | 'delegation' | 'groups';
const TABS: { key: MilitaryTab; label: string }[] = [
  { key: 'fleets', label: '舰队' },
  { key: 'groups', label: '舰队群' },
  { key: 'hire', label: '船坞雇佣' },
  { key: 'commanders', label: '指挥官' },
  { key: 'templates', label: '编制模板' },
  { key: 'plans', label: '防御预案' },
  { key: 'delegation', label: '托管授权' },
];

/** 全窗口共用的数据和刷新函数（各页签直接用）。 */
export interface MilitaryCtx {
  data: MilitaryOverview;
  offers: HireOffer[];
  stationId: number | null;
  reload: () => void;
  selectFleet: (id: number | null) => void;
  selectedFleet: number | null;
  goTab: (t: MilitaryTab) => void;
}

/**
 * NPC 军队窗口（M3 任务 10，《操作与界面设计》3.8：Alt + U；《系统流程补遗》4.4：960×640）：
 * 舰队编制、船坞雇佣、指挥官、编制模板、防御预案、托管授权。顶部是规模（舰船数 / 兵力点，对上限）和每日开销。
 * 收到 DataChanged 的 military 时刷新。
 */
export function MilitaryWindow() {
  const ver = useUi((s) => s.dataVersion.military);
  const factionVersion = useUi((s) => s.dataVersion.faction);
  const stationId = useUi((s) => s.location?.stationId ?? null);
  const [tab, setTab] = useState<MilitaryTab>('fleets');
  const [data, setData] = useState<MilitaryOverview | null>(null);
  const [offers, setOffers] = useState<HireOffer[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const intent = useUi((s) => s.windowIntent.military);
  const seq = useRef(0);

  const reload = () => {
    const my = ++seq.current;
    void act.conn.request(MsgType.MilitaryQuery).then((r) => {
      if (my === seq.current && r.ok) setData(r.payload as MilitaryOverview);
    });
  };
  useEffect(reload, [ver, factionVersion, stationId]);
  useEffect(() => {
    if (intent) setTab(takeWindowIntent('military')?.tab ?? 'fleets');
  }, [intent]);
  useEffect(() => {
    void act.conn.request(MsgType.HireOffersQuery).then((r) => r.ok && setOffers((r.payload as { offers: HireOffer[] }).offers));
  }, []);

  const ctx: MilitaryCtx | null = data
    ? { data, offers, stationId, reload, selectFleet: setSelected, selectedFleet: selected, goTab: setTab }
    : null;

  const openStrategicMap = () => {
    const ui = useUi.getState();
    ui.set({ windows: { ...ui.windows, military: false, map: 'strategic' } });
  };

  return (
    <Window id="military-m3" title="NPC 军队与军团部署中心" def={{ x: 160, y: 72, w: 980, h: 650 }} extra={<button onClick={() => toggleWindowKey('military')}>×</button>}>
      <div className="mil">
        <div className="mil-top">
          <div className="tabs">
            {TABS.map((t) => {
              const badge =
                t.key === 'fleets' && data ? data.fleets.length
                  : t.key === 'commanders' && data ? data.commanders.length
                    : null;
              return (
                <button key={t.key} className={tab === t.key ? 'active' : ''} onClick={() => setTab(t.key)}>
                  {t.label}
                  {badge != null && badge > 0 && <span className="mil-tab-badge mono">{badge}</span>}
                </button>
              );
            })}
          </div>
          {data && (
            <div className="mil-sum mono">
              <div className="mil-gauge" title="已雇佣舰船数 / 上限">
                <span>舰船 {data.used.ships}/{data.limits.ships}</span>
                <div className="mil-gauge-track"><div style={{ width: `${Math.min(100, (100 * data.used.ships) / Math.max(1, data.limits.ships))}%` }} /></div>
              </div>
              <div className="mil-gauge" title="总兵力点 / 上限">
                <span>兵力 {data.used.strength}/{data.limits.strength}</span>
                <div className="mil-gauge-track"><div style={{ width: `${Math.min(100, (100 * data.used.strength) / Math.max(1, data.limits.strength))}%` }} /></div>
              </div>
              <span title="舰船日租和指挥官日薪">
                日费 <b>{fmtCoins(data.dailyCost)}</b> 币
                {data.dailyContribution > 0 && ` + ${data.dailyContribution.toLocaleString()} 贡献`}
              </span>
              <button type="button" className="primary mil-strat-btn" onClick={openStrategicMap} title="打开战略星图，选择舰队右键下达行军、进攻或驻守指令">
                🗺 战略调度
              </button>
            </div>
          )}
        </div>
        <div className="mil-body">
          {!ctx && <div className="mil-msg">读取中…</div>}
          {ctx && tab === 'fleets' && <FleetsTab ctx={ctx} />}
          {ctx && tab === 'hire' && <HireTab ctx={ctx} />}
          {ctx && tab === 'commanders' && <CommandersTab ctx={ctx} />}
          {ctx && tab === 'templates' && <TemplatesTab ctx={ctx} />}
          {ctx && tab === 'groups' && <FleetGroupsTab ctx={ctx} />}
          {ctx && tab === 'plans' && <PlansTab ctx={ctx} />}
          {ctx && tab === 'delegation' && <DelegationTab ctx={ctx} />}
        </div>
      </div>
    </Window>
  );
}
