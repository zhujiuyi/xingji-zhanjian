import { useEffect, useMemo, useRef, useState } from 'react';
import type { GmMapEdit, GmMapExport, GmMapView } from '@xj/shared/admin/types';
import { FACTION_NAME } from '@xj/shared/config/types';
import type { StarMap, SystemDef } from '@xj/shared/world/starMap';
import { request } from './api';
import type { Mutate } from './main';

const COLORS: Record<string, string> = { xuanqiong: '#e27575', yaoguang: '#75bfff', oseria: '#ac8aff', nomos: '#d4e0f0', neutral: '#778692' };

export function MapPanel({ editable, pending, mutate, reportError }: { editable: boolean; pending: boolean; mutate: Mutate; reportError: (e: unknown) => void }) {
  const [view, setView] = useState<GmMapView | null>(null);
  const [selection, setSelection] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [object, setObject] = useState('system');
  const [refresh, setRefresh] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [exportPath, setExportPath] = useState('');
  const requery = () => setRefresh((n) => n + 1);
  useEffect(() => {
    let current = true;
    void request<GmMapView>('map').then((value) => { if (current) setView(value); }).catch((e) => { if (current) reportError(e); });
    return () => { current = false; };
  }, [refresh]);

  const systems = useMemo(() => Object.values(view?.map.systems ?? {}), [view]);
  if (!view) return <p className="gm-muted">正在读取星图…</p>;
  const system = view.map.systems[selection ?? 0] ?? systems[0];
  if (!system) return <p className="gm-muted">星图没有星系</p>;
  const matches = systems.filter((s) => s.id === system.id || `${s.name} ${s.py} ${s.id} ${view.map.regions[s.regionId]?.name}`.toLowerCase().includes(query.trim().toLowerCase()));
  const focus = (id: number) => { setSelection(id); setObject('system'); };
  const [kind, id] = object.split(':');
  const planet = kind === 'planet' ? view.map.planets[Number(id)] : undefined;
  const station = kind === 'station' ? view.map.stations[Number(id)] : undefined;
  const edit: GmMapEdit = planet ? { kind: 'planet', id: planet.id, name: planet.name, visual: planet.visual }
    : station ? { kind: 'station', id: station.id, name: station.name }
      : { kind: 'system', id: system.id, name: system.name, py: system.py, skybox: system.skybox };
  const exportMap = async () => {
    setExporting(true);
    try {
      const result = await request<GmMapExport>(`map/export?base=${view.baseVersion}&rev=${view.revision}`);
      const url = URL.createObjectURL(new Blob([JSON.stringify(result.map, null, 1), '\n'], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = result.path.split('/').at(-1)!;
      document.body.append(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportPath(result.path);
    } catch (error) { reportError(error); }
    finally { setExporting(false); }
  };

  return <div className="gm-stack">
    <div className="gm-card gm-toolbar">
      <input aria-label="星系或星域" placeholder="按名称、缩写或编号搜索" value={query} onChange={(e) => setQuery(e.target.value)} />
      <select aria-label="选择星系" value={system.id} onChange={(e) => focus(Number(e.target.value))}>
        {matches.map((s) => <option key={s.id} value={s.id}>{s.name} · {view.map.regions[s.regionId]?.name}</option>)}
      </select>
      <span className="gm-muted mono">{view.baseVersion} · 草稿 {view.revision}</span>
      <button onClick={requery}>重新读取</button>
      {editable && <button disabled={exporting || pending} onClick={() => void exportMap()}>导出 universe.json</button>}
      {exportPath && <span role="status" className="gm-success">配置路径 {exportPath}</span>}
    </div>
    <div className="gm-map-layout">
      <section className="gm-card gm-map-area" aria-label="星图浏览"><MapPlot map={view.map} selected={system} onSelect={focus} /></section>
      <section className="gm-card gm-map-details" aria-label="星系详情">
        <h3>{system.name}</h3>
        <dl className="gm-facts"><div><dt>星域</dt><dd>{view.map.regions[system.regionId]?.name}</dd></div>
          <div><dt>势力</dt><dd>{system.faction ? FACTION_NAME[system.faction] : '无主'}</dd></div>
          <div><dt>安全值</dt><dd>{system.security.toFixed(2)}</dd></div><div><dt>坐标（ly）</dt><dd className="mono">{[system.pos.x, system.pos.y, system.pos.z].map((n) => n.toFixed(1)).join(' / ')}</dd></div></dl>
        <h4>连接的星系</h4>
        <div className="gm-toolbar">{system.gateIds.map((gid) => view.map.gates[gid]).filter((g) => g != null).map((g) => (
          <button key={g.id} onClick={() => focus(g.destSystemId)}>{view.map.systems[g.destSystemId]?.name ?? `#${g.destSystemId}`}</button>
        ))}</div>
        <label className="gm-map-object">查看对象<select value={object} onChange={(e) => setObject(e.target.value)}>
          <option value="system">星系 · {system.name}</option>
          {system.planetIds.map((p) => <option key={p} value={`planet:${p}`}>行星 · {view.map.planets[p]?.name}</option>)}
          {system.stationIds.map((s) => <option key={s} value={`station:${s}`}>空间站 · {view.map.stations[s]?.name}</option>)}
        </select></label>
        {editable ? <EditForm key={`${edit.kind}:${edit.id}:${view.revision}`} {...{ edit, view, pending }} onSave={async (patch) => {
          if (await mutate({ kind: 'mapEdit', baseVersion: view.baseVersion, revision: view.revision, edit: patch })) { setExportPath(''); requery(); }
        }} /> : <p className="gm-muted">{edit.name}{edit.kind === 'planet' ? ` · ${edit.visual}` : edit.kind === 'system' ? ` · ${edit.skybox}` : ''}</p>}
      </section>
    </div>
  </div>;
}

function EditForm({ edit, view, pending, onSave }: { edit: GmMapEdit; view: GmMapView; pending: boolean; onSave: (e: GmMapEdit) => Promise<void> }) {
  const [draft, setDraft] = useState(edit);
  return <form className="gm-form" onSubmit={(e) => { e.preventDefault(); void onSave(draft); }}>
    <label>名称<input value={draft.name} maxLength={40} required onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
    {draft.kind === 'system' && <>
      <label>搜索缩写<input value={draft.py} maxLength={48} pattern="[A-Za-z0-9]*" placeholder="留空自动生成" onChange={(e) => setDraft({ ...draft, py: e.target.value })} /></label>
      <label>天空盒<select value={draft.skybox} onChange={(e) => setDraft({ ...draft, skybox: e.target.value })}>{view.skyboxes.map((p) => <option key={p}>{p}</option>)}</select></label>
    </>}
    {draft.kind === 'planet' && <label>行星贴图<select value={draft.visual} onChange={(e) => setDraft({ ...draft, visual: e.target.value })}>{view.planetVisuals.map((p) => <option key={p}>{p}</option>)}</select></label>}
    <div><button disabled={pending || JSON.stringify(draft) === JSON.stringify(edit)}>保存草稿</button></div>
  </form>;
}

function MapPlot({ map, selected, onSelect }: { map: StarMap; selected: SystemDef; onSelect: (id: number) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const screen = useRef(new Map<number, [number, number]>());
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const ctx = el.getContext('2d');
    if (!ctx) return;
    const systems = Object.values(map.systems);
    const xMin = Math.min(...systems.map((s) => s.pos.x));
    const xMax = Math.max(...systems.map((s) => s.pos.x));
    const yMin = Math.min(...systems.map((s) => s.pos.y));
    const yMax = Math.max(...systems.map((s) => s.pos.y));
    const draw = () => {
      const { width, height } = el.getBoundingClientRect();
      const ratio = Math.min(devicePixelRatio, 2);
      el.width = width * ratio;
      el.height = height * ratio;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.fillStyle = '#0a1018';
      ctx.fillRect(0, 0, width, height);
      const scale = Math.max(0, Math.min((width - 48) / Math.max(1, xMax - xMin), (height - 48) / Math.max(1, yMax - yMin)));
      screen.current = new Map(systems.map((s) => [s.id, [width / 2 + scale * (s.pos.x - (xMin + xMax) / 2), height / 2 - scale * (s.pos.y - (yMin + yMax) / 2)]]));
      ctx.strokeStyle = '#293948';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (const gate of Object.values(map.gates)) {
        if (gate.id >= gate.destGateId) continue;
        const from = screen.current.get(gate.systemId);
        const to = screen.current.get(gate.destSystemId);
        if (from && to) { ctx.moveTo(...from); ctx.lineTo(...to); }
      }
      ctx.stroke();
      for (const s of systems) {
        const p = screen.current.get(s.id)!;
        ctx.fillStyle = COLORS[s.faction ?? 'neutral'];
        ctx.beginPath();
        ctx.arc(...p, s.isCapital ? 3 : 2, 0, Math.PI * 2);
        ctx.fill();
      }
      const focus = screen.current.get(selected.id)!;
      ctx.strokeStyle = '#f4c483';
      ctx.beginPath();
      ctx.arc(...focus, 7, 0, Math.PI * 2);
      ctx.stroke();
      ctx.font = '13px sans-serif';
      ctx.fillStyle = '#f4c483';
      ctx.fillText(selected.name, Math.min(focus[0] + 10, width - ctx.measureText(selected.name).width - 8), Math.max(16, focus[1] - 8));
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(el);
    return () => observer.disconnect();
  }, [map, selected]);

  return <canvas ref={canvas} aria-label="宇宙星图。也可以使用星系选择框导航。" onClick={(e) => {
    const { left, top } = e.currentTarget.getBoundingClientRect();
    let closest = 13;
    let target = 0;
    for (const [id, [x, y]] of screen.current) {
      const distance = Math.hypot(e.clientX - left - x, e.clientY - top - y);
      if (distance < closest) { closest = distance; target = id; }
    }
    if (target) onSelect(target);
  }} />;
}
