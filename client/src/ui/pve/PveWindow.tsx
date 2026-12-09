import { useEffect, useState } from 'react';
import { approach, conn, req, warpTo } from '../../game/actions';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import { THREAT_LOOT_RANGE_M, type ThreatDropView, type ThreatQueryResult } from '@xj/shared/pve/types';
import { takeWindowIntent, toggleWindowKey, useUi } from '../../state/store';
import { Window } from '../Window';
import { loadPveRows, PVE_TABS, type PveRow, type PveTab } from './pveState';
import './pve.css';

const tabs = Object.keys(PVE_TABS) as PveTab[];

export function PveRows({ tab, rows }: { tab: PveTab; rows: PveRow[] }) {
  const { columns, empty } = PVE_TABS[tab];
  if (!rows.length) return <div className="pve-status" role="status">{empty}</div>;
  return (
    <table className="grid pve-table">
      <thead>
        <tr>{columns.map((column) => <th key={column} scope="col">{column}</th>)}{tab === 'anomaly' && <th scope="col">导航</th>}</tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key}>
            {row.cells.map((cell, index) => <td key={columns[index]}>{cell}</td>)}
            {tab === 'anomaly' && <td>{row.beaconId == null ? '离站后可跃迁' : <button onClick={() => void warpTo(row.beaconId!, 0)}>跃迁至信标</button>}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function PvePanel({ tab }: { tab: PveTab }) {
  const [rows, setRows] = useState<PveRow[] | null>();
  const [spoils, setSpoils] = useState<ThreatDropView[]>([]);
  const [requestId, setRequestId] = useState(0);
  const version = useUi((s) => s.dataVersion.pve);
  useEffect(() => {
    let active = true;
    void loadPveRows(tab, async (message) => {
      const r = await conn.request(message);
      if (active && message === MsgType.ThreatQuery && r.ok) setSpoils((r.payload as ThreatQueryResult).spoils ?? []);
      return r;
    }).then(
      (result) => { if (active) setRows(result); },
      () => { if (active) setRows(null); },
    );
    return () => { active = false; };
  }, [tab, requestId, version]);

  if (rows === undefined) return <div className="pve-status" role="status">读取中…</div>;
  if (rows === null) {
    return (
      <div className="pve-status" role="status">
        读取失败。
        <button type="button" onClick={() => { setRows(undefined); setRequestId((id) => id + 1); }}>重试</button>
      </div>
    );
  }
  return <>
    {tab === 'threat' && <div className="pve-loot">
      <button type="button" onClick={() => setRequestId((i) => i + 1)}>刷新附近战利品</button>
      {spoils.map((drop) => <div key={drop.id} className="row">
        <span>{loadConfigPack().names[drop.typeKey] ?? drop.typeKey} × {drop.quantity}{drop.runs != null && `（拷贝 ${drop.runs} 次）`}</span>
        {drop.distanceM != null && <span>{(drop.distanceM / 1000).toFixed(1)} km</span>}
        {drop.entityId != null && <button type="button" onClick={() => void (drop.distanceM! > 150000 ? warpTo(drop.entityId!, 0) : approach(drop.entityId!))}>
          {drop.distanceM! > 150000 ? '跃迁' : '接近'}
        </button>}
        <button type="button" disabled={drop.distanceM == null} title={`进入 ${THREAT_LOOT_RANGE_M / 1000} km 内收取`}
          onClick={async () => { await req(MsgType.ThreatLootClaim, { id: drop.id }); setRequestId((i) => i + 1); }}>收取</button>
      </div>)}
    </div>}
    <PveRows tab={tab} rows={rows} />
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
  const panelKey = tab === 'anomaly' || tab === 'threat' ? `${tab}:${systemId}:${stationId}` : tab;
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
        <PvePanel key={panelKey} tab={tab} />
      </div>
    </Window>
  );
}
