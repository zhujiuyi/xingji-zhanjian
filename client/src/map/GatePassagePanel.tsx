import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GatePassagesView } from '@xj/shared/world/gatePassage';
import { loadStarMap } from '@xj/shared/world/starMap';
import { conn } from '../game/actions';

const map = loadStarMap();
const pack = loadConfigPack();

export function GatePassagePanel({ systemId }: { systemId: number }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={(e) => setOpen(e.currentTarget.open)}>
    <summary>星门通行记录</summary>
    {open && <PassageList key={systemId} systemId={systemId} />}
  </details>;
}

function PassageList({ systemId }: { systemId: number }) {
  const [view, setView] = useState<GatePassagesView | null>(null);
  const [busy, setBusy] = useState(false);
  const [denied, setDenied] = useState(false);
  const load = async (beforeId?: number) => {
    setBusy(true);
    const res = await conn.request(MsgType.GatePassagesQuery, { systemId, beforeId });
    setBusy(false);
    setDenied(!res.ok);
    if (!res.ok) { setView(null); return; }
    const next = res.payload as GatePassagesView;
    setView((prev) => ({ ...next, passages: beforeId != null && prev ? [...prev.passages, ...next.passages] : next.passages }));
  };
  useEffect(() => { void load(); }, [systemId]);
  if (denied) return <div className="map-dim">仅本星系控制者可查询</div>;
  if (!view) return <div className="map-dim">读取通行记录…</div>;
  return <div className="map-list">
    <button type="button" disabled={busy} onClick={() => void load()}>刷新记录</button>
    {view.passages.length === 0 && <div className="map-dim">暂无通行记录</div>}
    {view.passages.map((p) => <div key={p.id} className="map-row">
      <div className="map-grow">
        <div>{p.pilotName} · {pack.names[p.shipType] ?? p.shipType}</div>
        <div className="map-dim">{p.direction === 'in' ? '来自' : '前往'} {map.systems[p.otherSystemId]?.name ?? p.otherSystemId} · {new Date(p.at).toLocaleString('zh-CN')}</div>
      </div>
    </div>)}
    {view.hasMore && <button type="button" disabled={busy} onClick={() => void load(view.passages.at(-1)?.id)}>较早记录</button>}
  </div>;
}
