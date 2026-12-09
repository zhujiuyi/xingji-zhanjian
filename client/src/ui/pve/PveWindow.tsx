import { useEffect, useState } from 'react';
import { conn } from '../../game/actions';
import { toggleWindowKey, useUi } from '../../state/store';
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
        <tr>{columns.map((column) => <th key={column} scope="col">{column}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.key}>
            {row.cells.map((cell, index) => <td key={columns[index]}>{cell}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function PvePanel({ tab }: { tab: PveTab }) {
  const [rows, setRows] = useState<PveRow[] | null>();
  const [requestId, setRequestId] = useState(0);
  useEffect(() => {
    let active = true;
    void loadPveRows(tab, (message) => conn.request(message)).then(
      (result) => { if (active) setRows(result); },
      () => { if (active) setRows(null); },
    );
    return () => { active = false; };
  }, [tab, requestId]);

  if (rows === undefined) return <div className="pve-status" role="status">读取中…</div>;
  if (rows === null) {
    return (
      <div className="pve-status" role="status">
        读取失败。
        <button type="button" onClick={() => { setRows(undefined); setRequestId((id) => id + 1); }}>重试</button>
      </div>
    );
  }
  return <PveRows tab={tab} rows={rows} />;
}

export function PveWindow() {
  const [tab, setTab] = useState<PveTab>('threat');
  const systemId = useUi((s) => s.location?.systemId ?? null);
  const panelKey = tab === 'anomaly' ? `anomaly:${systemId}` : tab;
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
