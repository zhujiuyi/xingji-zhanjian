import { useEffect, useMemo, useState } from 'react';
import type { InventoryView } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { SiegeQueryResult, SiegePlanetView } from '@xj/shared/siege/types';
import type { DiplomacyQueryResult } from '@xj/shared/war/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { putMessageReference } from '@xj/shared/social/references';
import * as act from '../game/actions';
import { controllerStyle, useTerritoryMap } from './territoryState';
import { loadStarMap, STAR_KIND_NAME } from '@xj/shared/world/starMap';
import { jumps } from '@xj/shared/world/route';
import { useUi } from '../state/store';
import { securityText } from '../ui/shellLogic';
import { BAND_COLORS, BAND_LABEL, bandOf, OWNER_COLORS, OWNER_LABEL, ownerOf, STAR_COLORS } from './mapLogic';
import { useMapUi } from './mapState';
import { addWaypoint, setDestination, toggleAvoid } from './routeActions';
import { enterSystem } from './mapNav';
import { GatePassagePanel } from './GatePassagePanel';
import { worldEventName, formatPveTime } from '../ui/pve/pveState';

const map = loadStarMap();
const pack = loadConfigPack();

/** 星系信息面板（M1 计划任务 15）：名称、星域、安全、主权、恒星、天体数量、离当前位置跳数和三个路线按钮。 */
export function SystemInfoPanel() {
  const id = useMapUi((s) => s.selected);
  const showBookmarks = useMapUi((s) => s.showBookmarks);
  const avoid = useMapUi((s) => s.draft.avoid);
  const assets = useMapUi((s) => s.assets);
  const here = useUi((s) => s.location?.systemId ?? null);
  const inSpace = useUi((s) => s.location?.stationId === null);
  const bookmarks = useUi((s) => s.bookmarks);
  const navMode = useUi((s) => s.windows.map === 'nav');
  const ctl = useTerritoryMap((s) => (id != null ? s.control.get(id) : undefined));
  const sys = id != null ? map.systems[id] : undefined;
  const dist = useMemo(() => (sys && here != null ? jumps(map, here, sys.id) : null), [sys, here]);
  if (!sys) {
    return (
      <section className="map-sec">
        <h3>星系信息</h3>
        <div className="map-dim">单击星系查看信息</div>
      </section>
    );
  }
  const band = bandOf(map, sys);
  const owner = ownerOf(map, sys);
  const avoided = avoid.includes(sys.id);
  const count = assets.get(sys.id) ?? 0;
  const localBookmarks = showBookmarks && navMode ? bookmarks.filter((b) => b.systemId === sys.id) : [];
  return (
    <section className="map-sec">
      <h3>
        <span draggable onDragStart={(e) => putMessageReference(e.dataTransfer, { kind: 'system', id: String(sys.id) })}
          style={{ color: BAND_COLORS[band] }}>{sys.name}</span>
        {sys.isCapital && <span className="map-tag">首都</span>}
        {!sys.isCapital && sys.isRegionCapital && <span className="map-tag">星域首府</span>}
      </h3>
      <table className="map-kv">
        <tbody>
          <tr>
            <td>星域</td>
            <td>{map.regions[sys.regionId]?.name}</td>
          </tr>
          <tr>
            <td>安全</td>
            <td>
              <span className="mono">{securityText(sys.security)}</span> <span style={{ color: BAND_COLORS[band] }}>{BAND_LABEL[band]}</span>
            </td>
          </tr>
          <tr>
            <td>主权</td>
            <td style={{ color: OWNER_COLORS[owner] }}>{OWNER_LABEL[owner]}</td>
          </tr>
          {ctl && (
            <tr>
              <td>控制者</td>
              <td style={{ color: controllerStyle(ctl.controller).color }}>
                {controllerStyle(ctl.controller).name}
                {Math.abs(ctl.security - sys.security) > 0.001 && <span className="mono">（安全 {securityText(ctl.security)}）</span>}
              </td>
            </tr>
          )}
          <tr>
            <td>恒星</td>
            <td>
              <span className="map-dot" style={{ background: STAR_COLORS[sys.star] }} />
              {STAR_KIND_NAME[sys.star]}
            </td>
          </tr>
          <tr>
            <td>星球 / 空间站 / 星门</td>
            <td className="mono">
              {sys.planetIds.length} / {sys.stationIds.length} / {sys.gateIds.length}
            </td>
          </tr>
          <tr>
            <td>离当前位置</td>
            <td className="mono">{dist == null ? '—' : dist === 0 ? '当前所在' : Number.isFinite(dist) ? `${dist} 跳` : '不可达'}</td>
          </tr>
          {count > 0 && (
            <tr>
              <td>我的资产</td>
              <td className="mono">{count.toLocaleString()} 件</td>
            </tr>
          )}
        </tbody>
      </table>
      <SiegeInfo systemId={sys.id} />
      <GatePassagePanel key={sys.id} systemId={sys.id} />
      <DiscoveryInfo systemId={sys.id} />
      <div className="map-btns">
        <button onClick={() => void setDestination(sys.id)}>设为目的地</button>
        <button onClick={() => void addWaypoint(sys.id)}>添加航点</button>
        <button className={avoided ? 'active' : ''} onClick={() => void toggleAvoid(sys.id)}>
          {avoided ? '取消避开' : '避开此星系'}
        </button>
      </div>
      {sys.stationIds.length > 0 && (
        <div className="map-list">
          {sys.stationIds.map((sid) => (
            <div key={sid} className="map-row">
              <span className="map-grow">{map.stations[sid]?.name}</span>
              <button className="map-small" onClick={() => void setDestination(sid)} title="把这座空间站设为目的地，到达后自动停靠">
                设为目的地
              </button>
            </div>
          ))}
        </div>
      )}
      {localBookmarks.length > 0 && (
        <div className="map-list">
          {localBookmarks.map((b) => (
            <div key={b.id} className="map-row">
              <span className="map-grow">书签 · {b.name}</span>
              {here === sys.id && inSpace && !b.systemOnly && <button className="map-small" onClick={() => void act.warpBookmark(b.id)}>跃迁</button>}
            </div>
          ))}
        </div>
      )}
      <div className="map-btns">
        <button className="map-small" onClick={() => enterSystem(sys.id)}>
          查看星系内部
        </button>
      </div>
    </section>
  );
}

function DiscoveryInfo({ systemId }: { systemId: number }) {
  const version = useUi((s) => s.dataVersion.pve);
  const [view, setView] = useState<{ discoveries: { label: string; characterName: string; at: number }[];
    events: { id: number; kind: string; stage: string; at: number }[] } | null>(null);
  useEffect(() => {
    let open = true;
    setView(null);
    void act.conn.request(MsgType.SystemDiscoveriesQuery, { systemId }).then((result) => {
      if (open && result.ok) setView(result.payload as typeof view);
    });
    return () => { open = false; };
  }, [systemId, version]);
  if (!view?.discoveries.length && !view?.events.length) return null;
  return <div className="map-list">
    {view.events.map((event) => <div key={event.id} className="map-row">{worldEventName(event.kind)} · {event.stage === 'omen' ? '预计开始' : '当前阶段截止'} {formatPveTime(event.at)}</div>)}
    {view.discoveries.map((entry) => <div key={`${entry.label}:${entry.at}`} className="map-row">{entry.label} · 首个发现者 {entry.characterName}</div>)}
  </div>;
}

const CAPTURE_STATE = { advancing: '推进中', paused: '暂停', decaying: '衰减中', completed: '已完成' } as const;

/** 一颗星球的防御与攻占摘要（护盾、发生器、占领进度） */
export function siegeLine(p: SiegePlanetView, systemController?: string | null): string | null {
  const parts: string[] = [];
  // 星球的控制者和星系（首府星球）的不同：标出来
  if (systemController !== undefined && p.control.controller !== systemController) parts.push(`归${controllerStyle(p.control.controller).name}`);
  const d = p.defense;
  if (d && d.shield.max > 0) parts.push(`护盾 ${Math.round((d.shield.hp / d.shield.max) * 100)}%`);
  if (d && !d.generator) parts.push('发生器被毁');
  if (p.capture) parts.push(`占领 ${Math.round(p.capture.progress * 100)}%（${CAPTURE_STATE[p.capture.state]}${p.capture.deviceEntityId == null ? '，装置不在' : ''}）`);
  if (p.guard && 'present' in p.guard && (p.guard as { present?: boolean }).present) parts.push('原住守卫在');
  return parts.length ? parts.join(' · ') : null;
}

/** 星球详情里能做的操作（纯函数）：本势力控制且有护盾 → 开 / 关护盾（权限由服务器判定）；不归我方、在同星系太空中且货舱有占领装置 → 部署 */
export function planetActions(
  p: Pick<SiegePlanetView, 'control' | 'defense' | 'capture'>,
  self: string | null,
  ctx: { inSystemSpace: boolean; deviceItemId: number | null },
): { shield: 'turnOff' | 'turnOn' | null; deploy: number | null } {
  const own = self != null && p.control.controller === self;
  const shield = own && p.defense && p.defense.shield.max > 0 ? (p.defense.shieldOff ? 'turnOn' : 'turnOff') : null;
  const deploy = !own && ctx.inSystemSpace && ctx.deviceItemId != null && p.capture?.attacker !== self ? ctx.deviceItemId : null;
  return { shield, deploy };
}

/** 当前座舰货舱里的第一件占领装置（在太空中才查） */
function useCaptureDevice(): number | null {
  const shipId = useUi((s) => s.shipId);
  const docked = useUi((s) => s.location?.stationId != null);
  const ver = useUi((s) => s.dataVersion.inventory);
  const [id, setId] = useState<number | null>(null);
  useEffect(() => {
    if (shipId == null || docked) return setId(null);
    void act.conn.request(MsgType.InventoryQuery, { location: { kind: 'cargo', shipId } }).then((r) => {
      const it = r.ok ? (r.payload as InventoryView).items.find((i) => i.typeKey === pack.siege.device.item) : undefined;
      setId(it?.id ?? null);
    });
  }, [shipId, docked, ver]);
  return id;
}

/**
 * 星系里各星球的防御与攻占状态（M6 任务 14：SiegeQuery 520 按星系；收到 SiegeUpdate 252 时刷新）。
 * 2026-12-09 补：本势力控制的星球可开关行星护盾（PlanetShieldToggle 526）；在该星系太空中、货舱有占领装置时可对敌方 / 无主星球
 * 手动部署（CaptureDeviceDeploy 521，须在星球 30 km 内、护盾已消失，服务器校验）。
 */
function SiegeInfo({ systemId }: { systemId: number }) {
  const ver = useUi((s) => s.m6Version.siege);
  const [rows, setRows] = useState<SiegePlanetView[]>([]);
  const [self, setSelf] = useState<string | null>(null);
  const load = () => void act.conn.request(MsgType.SiegeQuery, { systemId }).then((r) => setRows(r.ok ? (r.payload as SiegeQueryResult).planets : []));
  useEffect(load, [systemId, ver]);
  useEffect(() => void act.conn.request(MsgType.DiplomacyQuery, {}).then((r) => r.ok && setSelf((r.payload as DiplomacyQueryResult).self)), []);
  const here = useUi((s) => (s.location?.stationId == null ? (s.location?.systemId ?? null) : null));
  const device = useCaptureDevice();
  const sysCtl = useTerritoryMap((s) => s.control.get(systemId)?.controller);
  const ctx = { inSystemSpace: here === systemId, deviceItemId: device };
  const lines = rows.map((p) => ({ p, text: siegeLine(p, sysCtl), acts: planetActions(p, self, ctx) })).filter((x) => x.text || x.acts.shield || x.acts.deploy != null);
  if (!lines.length) return null;
  const call = async (type: MsgType, payload: object, ok: string) => {
    if ((await act.req(type, payload)).ok) {
      useUi.getState().toast(ok, 'info');
      load();
    }
  };
  return (
    <div className="map-siege">
      {lines.map(({ p, text, acts }) => (
        <div key={p.planetId} className="map-dim">
          {map.planets[p.planetId]?.name ?? `星球 #${p.planetId}`}：{text ?? ''}
          {p.defense?.shieldOff && ' · 护盾已手动关闭'}
          {acts.shield && (
            <button
              className="map-small"
              onClick={() =>
                void call(MsgType.PlanetShieldToggle, { planetId: p.planetId, off: acts.shield === 'turnOff' }, acts.shield === 'turnOff' ? '已关闭行星护盾' : '已开启行星护盾')
              }
            >
              {acts.shield === 'turnOff' ? '关闭护盾' : '开启护盾'}
            </button>
          )}
          {acts.deploy != null && (
            <button
              className="map-small"
              title="须在星球 30 km 内、护盾已消失、与控制方交战；读条 120 秒"
              onClick={() => confirm('在这颗星球部署占领装置？') && void call(MsgType.CaptureDeviceDeploy, { planetId: p.planetId, itemId: acts.deploy }, '占领装置开始部署')}
            >
              部署占领装置
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
