import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { approach, conn, req, warpTo } from '../../game/actions';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import { THREAT_LOOT_RANGE_M, type AnomalyFleetRequest } from '@xj/shared/pve/types';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { RaidPanel } from './RaidPanel';
import { WorldEventDetails, WorldEventPrizes } from './WorldEventDetails';
import { loadPvePanel, PVE_TABS, type PvePanelData, type PveRow, type PveTab, type PveTableTab } from './pveState';
import './pve.css';

const tabs = Object.keys(PVE_TABS) as PveTab[];

export function PveRows({ tab, rows, anomalyAction }: { tab: PveTableTab; rows: PveRow[]; anomalyAction?: (row: PveRow) => ReactNode }) {
  const { columns, empty } = PVE_TABS[tab];
  if (!rows.length) return <div className="pve-status" role="status">{empty}</div>;
  return (
    <table className="grid pve-table">
      <thead>
        <tr>{columns.map((column) => <th key={column} scope="col">{column}</th>)}{tab === 'anomaly' && <th scope="col">导航</th>}</tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <Fragment key={row.key}>
            <tr>
              {row.cells.map((cell, index) => <td key={columns[index]}>{cell}</td>)}
              {tab === 'anomaly' && <td>{row.beaconId == null ? '离站后可跃迁' : <button onClick={() => void warpTo(row.beaconId!, 0)}>跃迁至信标</button>}{anomalyAction?.(row)}</td>}
            </tr>
            {row.event && <tr><td className="pve-event-cell" colSpan={columns.length}><WorldEventDetails event={row.event} /></td></tr>}
          </Fragment>
        ))}
      </tbody>
    </table>
  );
}

function PvePanel({ tab }: { tab: PveTableTab }) {
  const [data, setData] = useState<PvePanelData | null>();
  const [requestId, setRequestId] = useState(0);
  const [selectedFleet, setSelectedFleet] = useState<number>();
  const [fleetBusy, setFleetBusy] = useState(false);
  const version = useUi((s) => s.dataVersion.pve);
  useEffect(() => {
    let active = true;
    void loadPvePanel(tab, (message) => conn.request(message)).then(
      (result) => { if (active) setData(result); },
      () => { if (active) setData(null); },
    );
    return () => { active = false; };
  }, [tab, requestId, version]);

  if (data === undefined) return <div className="pve-status" role="status">读取中…</div>;
  if (data === null) {
    return (
      <div className="pve-status" role="status">
        读取失败。
        <button type="button" onClick={() => { setData(undefined); setRequestId((id) => id + 1); }}>重试</button>
      </div>
    );
  }
  const { rows, spoils = [], prizes = [], anomalyFleets } = data;
  const eligible = anomalyFleets?.eligible ?? [];
  const fleetId = eligible.find(({ id }) => id === selectedFleet)?.id ?? eligible[0]?.id;
  const fleetCommand = async (request: AnomalyFleetRequest) => {
    setFleetBusy(true);
    try {
      await req(MsgType.AnomalyFleet, request);
      setRequestId((id) => id + 1);
    } finally {
      setFleetBusy(false);
    }
  };
  return <>
    {tab === 'threat' && <div className="pve-loot">
      <button type="button" onClick={() => setRequestId((i) => i + 1)}>刷新附近战利品</button>
      {spoils.map((drop) => <div key={drop.id} className="row" data-acquire={drop.typeKey}>
        <span>{loadConfigPack().names[drop.typeKey] ?? drop.typeKey} × {drop.quantity}{drop.runs != null && `（拷贝 ${drop.runs} 次）`}</span>
        {drop.distanceM != null && <span>{(drop.distanceM / 1000).toFixed(1)} km</span>}
        {drop.entityId != null && <button type="button" onClick={() => void (drop.distanceM! > 150000 ? warpTo(drop.entityId!, 0) : approach(drop.entityId!))}>
          {drop.distanceM! > 150000 ? '跃迁' : '接近'}
        </button>}
        <button type="button" disabled={drop.distanceM == null} title={`进入 ${THREAT_LOOT_RANGE_M / 1000} km 内收取`}
          onClick={async () => { await req(MsgType.ThreatLootClaim, { id: drop.id }); setRequestId((i) => i + 1); }}>收取</button>
      </div>)}
    </div>}
    {tab === 'worldEvent' && <div className="pve-event-refresh">
      <button type="button" onClick={() => setRequestId((i) => i + 1)}>刷新世界事件</button>
    </div>}
    {tab === 'anomaly' && anomalyFleets && <div className="pve-loot">
      {eligible.length > 0 && <label className="row">助战舰队
        <select value={fleetId} onChange={(event) => setSelectedFleet(Number(event.target.value))} disabled={fleetBusy}>
          {eligible.map((fleet) => <option key={fleet.id} value={fleet.id}>{fleet.name} · {fleet.ships} 艘</option>)}
        </select>
      </label>}
      {anomalyFleets.deployed.map((fleet) => <div key={fleet.id} className="row">
        <span>{fleet.name}</span>
        <button type="button" disabled={fleetBusy || fleet.recalling}
          onClick={() => void fleetCommand({ kind: 'recall', fleetId: fleet.id })}>{fleet.recalling ? '撤离中' : '召回'}</button>
      </div>)}
    </div>}
    <PveRows tab={tab} rows={rows} anomalyAction={(row) => fleetId != null && row.beaconId != null && typeof row.key === 'number'
      ? <button type="button" disabled={fleetBusy} title="到达异常信标 100 km 内可派遣"
          onClick={() => void fleetCommand({ kind: 'deploy', fleetId, siteId: Number(row.key) })}>派遣助战</button> : null} />
    {tab === 'worldEvent' && <WorldEventPrizes prizes={prizes} />}
  </>;
}

export function PveWindow() {
  const [tab, setTab] = useState<PveTab>('threat');
  const intent = useUi((s) => s.windowIntent.pve);
  useEffect(() => {
    if (intent) { takeWindowIntent('pve'); setTab(intent.tab); }
  }, [intent]);
  const systemId = useUi((s) => s.location?.systemId ?? null);
  const stationId = useUi((s) => s.location?.stationId ?? null);
  return (
    <Window
      id="pve"
      title="PvE 活动"
      def={{ x: 220, y: 96, w: 720, h: 500 }}
      extra={<button type="button" aria-label="关闭 PvE 活动" onClick={() => toggleWindowKey('pve')}>×</button>}
    >
      <div className="pve-content">
        <div className="pve-tabs" role="group" aria-label="PvE 分类">
          {tabs.map((key) => (
            <button
              key={key}
              type="button"
              className={tab === key ? 'active' : ''}
              aria-pressed={tab === key}
              onClick={() => setTab(key)}
            >
              {PVE_TABS[key].label}
            </button>
          ))}
        </div>
        {tab === 'raid' ? <RaidPanel /> : <PvePanel key={`${tab}:${systemId}:${stationId}`} tab={tab} />}
      </div>
    </Window>
  );
}
