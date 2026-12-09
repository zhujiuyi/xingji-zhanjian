import { useEffect, useRef, useState } from 'react';
import { FACTION_NAME } from '@xj/shared/config/types';
import { MsgType } from '@xj/shared/protocol/messages';
import type { TerritoryView } from '@xj/shared/territory/types';
import * as act from '../../game/actions';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { AuctionTab } from './AuctionTab';
import { ConscriptionTab } from './ConscriptionTab';
import { FiefsTab } from './FiefsTab';
import { PlanetDevTab } from './PlanetDevTab';
import { rankName } from './territoryCommon';
import { fmtInt, holdingSummary, TERRITORY_TABS, type TerritoryTab } from './territoryLogic';
import { useTerritoryVersion } from './territoryState';
import { TributeTab } from './TributeTab';
import './territory.css';

/**
 * 领地窗口（M5 任务 15；Alt + T，960×640）：顶部页签 我的封地、星球开发、拍卖大厅、贡赋账单、征召令（M6 开放，ConscriptionTab 由 M6 任务 22 实现），
 * 每页表格加右侧详情 320 px（《系统流程补遗》4.4，《操作与界面设计》3.11）。
 * 窗口意图 territory { tab?, planetId?, lotId? }；收到 TerritoryUpdate（240）和 DataChanged territory 时刷新。
 */
export function TerritoryWindow() {
  const [tab, setTab] = useState<TerritoryTab>('fiefs');
  const [focusPlanet, setFocusPlanet] = useState<number | null>(null);
  const [focusLot, setFocusLot] = useState<number | null>(null);
  const intent = useUi((s) => s.windowIntent.territory);
  useEffect(() => {
    if (!intent) return;
    const it = takeWindowIntent('territory');
    if (!it) return;
    if (it.planetId != null) setFocusPlanet(it.planetId);
    if (it.lotId != null) setFocusLot(it.lotId);
    setTab(it.tab ?? (it.lotId != null ? 'auction' : it.planetId != null ? 'planetDev' : 'fiefs'));
  }, [intent]);

  const ver = useTerritoryVersion('fiefs', 'settings', 'auction', 'tribute', 'planetDev');
  const corpVer = useUi((s) => s.dataVersion.corp);
  const [tv, setTv] = useState<TerritoryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const load = () => {
    const my = ++seq.current;
    void act.conn.request(MsgType.TerritoryQuery, {}).then((r) => {
      if (my !== seq.current) return;
      if (r.ok) {
        setTv(r.payload as TerritoryView);
        setError(null);
      } else setError('领地信息读取失败');
    });
  };
  useEffect(load, [ver, corpVer]);

  const openPlanet = (planetId: number) => {
    setFocusPlanet(planetId);
    setTab('planetDev');
  };

  return (
    <Window id="territory-m5" title="领地" def={{ x: 200, y: 90, w: 960, h: 640 }} extra={<button onClick={() => toggleWindowKey('territory')}>×</button>}>
      <div className="tr">
        <div className="tabs">
          {TERRITORY_TABS.map((t) => (
            <button key={t.key} className={tab === t.key ? 'active' : ''} disabled={t.later} title={t.later ? '后续版本' : ''} onClick={() => setTab(t.key)}>
              {t.label}
              {t.later && '（后续版本）'}
            </button>
          ))}
          {tv?.corp && (
            <span className="tr-sum mono">
              [{tv.corp.ticker}] {tv.corp.name} · {FACTION_NAME[tv.corp.faction]} · 军团长 {rankName(tv.corp.faction, tv.corp.leaderRank)}
              {tv.holding && ` · 当量 ${holdingSummary(tv.holding).used}/${tv.holding.cap}`}
              {tv.poolAvailable != null && ` · 贡献池 ${fmtInt(tv.poolAvailable)}`}
            </span>
          )}
        </div>
        <div className="tr-body">
          {!tv && <div className="tr-msg">{error ?? '读取中…'}</div>}
          {tv && !tv.corp && tab !== 'conscription' && tab !== 'auction' && <div className="tr-msg">封地只属于军团。加入或创建军团后，军团长到男爵即可在拍卖大厅竞拍封地。</div>}
          {tv?.corp && tab === 'fiefs' && <FiefsTab tv={tv} reload={load} openPlanet={openPlanet} />}
          {tv?.corp && tab === 'planetDev' && <PlanetDevTab tv={tv} focusPlanet={focusPlanet} />}
          {tv && tab === 'auction' && <AuctionTab tv={tv} focusLot={focusLot} />}
          {tv?.corp && tab === 'tribute' && <TributeTab tv={tv} />}
          {tab === 'conscription' && <ConscriptionTab />}
        </div>
      </div>
    </Window>
  );
}
