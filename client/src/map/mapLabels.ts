import { useUi } from '../state/store';
import { useDesktop } from '../state/desktop';
import { markerT, RELATION_COLOR, useStrategic } from './strategicState';
import { securityText } from '../ui/shellLogic';
import type { MapLevel } from './levels';
import { BAND_COLORS, bandOf, destinationSystem, OWNER_COLORS, OWNER_LABEL, ownerOf, type MapViewMode } from './mapLogic';
import { useMapUi } from './mapState';
import { usePlayerGroup } from '../state/playerGroup';
import { clipOutsideCircle, interiorDisc } from './mapGeom';
import { isValueLayer, valueLayerText } from './dataLayers';
import type { InteriorObj, MapScene } from './mapScene';
import { holderText, HOLDER_COLORS, lordLine, lordTagText, planetCountsText, planetTag, systemLord, territoryFactionOf, type SystemLord } from './territoryMap';
import { FACTION_NAMES, RANK_NAMES, useTerritoryMap } from './territoryState';
import { useJumpMap } from './capital/state';
import { SUPPLY_COVER_COLORS, useSupplyCoverage } from './supplyCoverage';
import { isSystemExplored, useExplorationFog } from './explorationFog';

export type MapHover = { kind: 'system'; id: number } | { kind: 'interior'; obj: InteriorObj } | null;

/** 每个层级画哪些文字（6.2：宇宙层星域名；星域层星系名；星系内部层天体名 + 周围星系名）。 */
export function labelKinds(level: MapLevel, mode: MapViewMode): { regions: boolean; systems: boolean; interior: boolean; capitals: boolean } {
  return {
    regions: level !== 'system',
    systems: level !== 'universe',
    interior: level === 'system',
    capitals: mode === 'strategic' && level !== 'system',
  };
}

const FONT = '"Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif';

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * 地图文字和标记叠加层：一张 2D 画布，按层级只画需要的标签，简单避让重叠。
 * 路线（每跳按安全区着色）、航点序号、避开标记、当前位置、选中框、悬停提示也画在这里。
 */
export class MapLabels {
  private readonly flares = new Map<string, HTMLCanvasElement>();
  private motionFilter: MediaQueryList | null = null;
  private flare(color:string) {
    const cached = this.flares.get(color);
    if (cached) return cached;
    const el=document.createElement('canvas');
    el.width=el.height=72;
    const ctx=el.getContext('2d')!;
    const gradient=ctx.createRadialGradient(36,36,0,36,36,36);
    gradient.addColorStop(0,'#f0fcff');
    gradient.addColorStop(.12,color);
    gradient.addColorStop(1,'transparent');
    ctx.fillStyle=gradient;
    ctx.fillRect(0,0,72,72);
    ctx.globalCompositeOperation='destination-in';
    const falloff=ctx.createRadialGradient(36,36,0,36,36,36);
    falloff.addColorStop(0,'#fff');
    falloff.addColorStop(.25,'#ffffff77');
    falloff.addColorStop(1,'transparent');
    ctx.fillStyle=falloff;
    ctx.fillRect(0,0,72,72);
    if(this.flares.size>384)this.flares.clear();
    this.flares.set(color,el);
    return el;
  }
  hover: MapHover = null;
  mouse = { x: 0, y: 0 };
  private placed: Box[] = [];
  /** 各星系的封地领主（按领土数据版本缓存，M5 任务 18） */
  private lords = new Map<number, SystemLord>();
  private lordsVersion = -1;

  private lordOf(s: MapScene, id: number): SystemLord | null {
    const t = useTerritoryMap.getState();
    if (t.version !== this.lordsVersion) {
      this.lords.clear();
      this.lordsVersion = t.version;
    }
    let l = this.lords.get(id);
    if (!l) {
      const sys = s.map.systems[id];
      if (!sys) return null;
      l = systemLord(t.lookup, s.map, sys);
      this.lords.set(id, l);
    }
    return l;
  }

  /** 领主标识：持有方颜色的小圆点 + 文字（文字用正文色，颜色只给圆点） */
  private tag(ctx: CanvasRenderingContext2D, s: string, x: number, y: number, color: string, size: number, force = false): void {
    ctx.font = `${size}px ${FONT}`;
    const w = ctx.measureText(s).width + 10;
    const b = { x0: x - w / 2 - 2, y0: y - size, x1: x + w / 2 + 2, y1: y + 3 };
    if (!force && !this.fits(b)) return;
    if (force) this.placed.push(b);
    const x0 = x - w / 2;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x0 + 3.5, y - size * 0.35, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(5,7,11,0.85)';
    ctx.strokeText(s, x0 + 10, y);
    ctx.fillStyle = '#C9D1DB';
    ctx.fillText(s, x0 + 10, y);
  }

  private fits(b: Box): boolean {
    for (const p of this.placed) if (b.x0 < p.x1 && b.x1 > p.x0 && b.y0 < p.y1 && b.y1 > p.y0) return false;
    this.placed.push(b);
    return true;
  }

  private text(ctx: CanvasRenderingContext2D, s: string, x: number, y: number, color: string, size: number, force = false): void {
    ctx.font = `${size}px ${FONT}`;
    const w = ctx.measureText(s).width;
    const b = { x0: x - w / 2 - 2, y0: y - size, x1: x + w / 2 + 2, y1: y + 3 };
    if (!force && !this.fits(b)) return;
    if (force) this.placed.push(b);
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(5,7,11,0.85)';
    ctx.strokeText(s, x - w / 2, y);
    ctx.fillStyle = color;
    ctx.fillText(s, x - w / 2, y);
  }

  draw(canvas: HTMLCanvasElement, s: MapScene, w: number, h: number): void {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.round(w * dpr);
    const ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    this.placed = [];
    const map = s.map;
    const ms = useMapUi.getState();
    const ui = useUi.getState();
    const mode: MapViewMode = ui.windows.map === 'strategic' ? 'strategic' : 'nav';
    const kinds = labelKinds(ms.level, mode);
    const idx = (id: number) => s.sysIndex.get(id) ?? -1;
    const on = (i: number) => i >= 0 && s.sv[i] === 1 && s.sx[i] > -40 && s.sx[i] < w + 40 && s.sy[i] > -40 && s.sy[i] < h + 40;
    const now = performance.now();
    const reduced = useDesktop.getState().prefs.reducedMotion || (this.motionFilter ??= matchMedia('(prefers-reduced-motion: reduce)')).matches;
    ctx.save();
    ctx.globalCompositeOperation='lighter';
    for (let i=0;i<s.systems.length;i++) {
      if (!on(i) || s.systems[i].id === ms.interiorId) continue;
      const target = s.systems[i].id===ms.selected || s.systems[i].id===ui.location?.systemId;
      const r=Math.min(33,Math.max(8,s.nodePx*4.1))*(target?1.6:1);
      ctx.globalAlpha=target ? .8 : .32;
      ctx.drawImage(this.flare(s.tints[i]??'#68cffe'),s.sx[i]-r,s.sy[i]-r,2*r,2*r);
    }
    ctx.restore();

    // —— M9b-1：战火前线脉冲红环 + 外圈探索迷雾 ——
    if (ms.level !== 'system') {
      const fogVisited = useExplorationFog.getState().visited;
      const pulse = reduced ? 0.55 : (now % 1800) / 1800;
      const warActive = ms.layer === 'war' || mode === 'strategic';
      const strategic = useStrategic.getState();
      const hotBattleSystems = new Set<number>();
      if (warActive) {
        for (const [sid, val] of ms.layerValues) if (ms.layer === 'war' && val > 0) hotBattleSystems.add(sid);
        for (const b of strategic.battles) hotBattleSystems.add(b.systemId);
      }
      if (hotBattleSystems.size > 0) {
        ctx.save();
        for (const sid of hotBattleSystems) {
          const i = idx(sid);
          if (sid === ms.interiorId || !on(i)) continue;
          const r = Math.max(8, s.nodePx * 2.4) + pulse * 14;
          ctx.strokeStyle = `rgba(255, 77, 90, ${(1 - pulse) * 0.82})`;
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.arc(s.sx[i], s.sy[i], r, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }
      if (ms.showFog) {
        ctx.save();
        for (let i = 0; i < s.systems.length; i++) {
          const sys = s.systems[i];
          if (!on(i) || sys.id === ms.interiorId) continue;
          if (isSystemExplored(map, sys.id, fogVisited, ms.assets, ui.location?.systemId)) continue;
          const r = Math.max(7, s.nodePx * 2.1);
          ctx.fillStyle = 'rgba(4, 8, 14, 0.82)';
          ctx.strokeStyle = 'rgba(84, 110, 138, 0.42)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(s.sx[i], s.sy[i], r, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    const supply = useSupplyCoverage.getState();
    if (mode === 'strategic' && supply.show && supply.viewer === ui.characterId && supply.status === 'ready') {
      ctx.save();
      ctx.lineWidth = 1.6;
      for (const [id, coverage] of supply.systems) {
        const i = idx(id);
        if (id === ms.interiorId || !on(i)) continue;
        const x = s.sx[i];
        const y = s.sy[i];
        const base = Math.max(7, s.nodePx * 2.2);
        const local = coverage.sources.some((source) => source.kind !== 'supplyFleet');
        const fleet = coverage.sources.some((source) => source.kind === 'supplyFleet');
        const ring = (radius: number, color: string, dash: number[]) => {
          ctx.strokeStyle = color;
          ctx.setLineDash(dash);
          ctx.beginPath();
          ctx.arc(x, y, radius, 0, Math.PI * 2);
          ctx.stroke();
        };
        if (coverage.territory) ring(base, SUPPLY_COVER_COLORS.territory, []);
        if (local) ring(base + 3, SUPPLY_COVER_COLORS.local, [3, 2]);
        if (fleet) ring(base + 6, SUPPLY_COVER_COLORS.fleet, [1, 2]);
      }
      ctx.restore();
    }

    const jumps = useJumpMap.getState();
    if (ms.level !== 'system') {
      const drawLink = (from: number, to: number, style: string, line: number[]) => {
        const a = idx(from);
        const b = idx(to);
        if (a < 0 || b < 0 || !s.sv[a] || !s.sv[b]) return;
        ctx.strokeStyle = style;
        ctx.lineWidth = 2;
        ctx.setLineDash(line);
        ctx.beginPath();
        ctx.moveTo(s.sx[a], s.sy[a]);
        ctx.lineTo(s.sx[b], s.sy[b]);
        ctx.stroke();
      };
      if (jumps.showLinks && jumps.viewer === ui.characterId) {
        for (const link of jumps.result?.links ?? []) {
          if (link.from.id > link.to.id) continue;
          const online = link.from.online && link.to.online;
          drawLink(link.from.systemId, link.to.systemId, online ? '#A979F2' : '#6C6576', [7, 5]);
        }
      }
      const preview = mode === 'strategic' && ms.ctx ? useStrategic.getState().preview?.result?.march : null;
      for (const leg of preview?.gates ?? []) drawLink(leg.from, leg.to, '#69C9E8', []);
      for (const leg of preview?.capitals ?? []) drawLink(leg.from, leg.to, '#E0AF75', [4, 3]);
      ctx.setLineDash([]);
    }

    // —— 路线：每跳按跳入星系的安全区着色 ——
    const route = ui.route.systems;
    if (route.length > 1) {
      ctx.save();
      ctx.lineCap = 'round';
      // 星系内部视图：路线不穿过内部图面（裁掉落在内部天体范围内的部分）
      const hi = ms.interiorId != null ? idx(ms.interiorId) : -1;
      const disc = hi >= 0 && s.sv[hi] ? { x: s.sx[hi], y: s.sy[hi], r: interiorDisc(s.sx[hi], s.sy[hi], s.interiorObjs) } : null;
      for (let k = 1; k < route.length; k++) {
        const a = idx(route[k - 1]);
        const b = idx(route[k]);
        if (a < 0 || b < 0 || !s.sv[a] || !s.sv[b]) continue;
        const sys = map.systems[route[k]];
        const seg = { ax: s.sx[a], ay: s.sy[a], bx: s.sx[b], by: s.sy[b] };
        const parts = disc ? clipOutsideCircle(seg, disc.x, disc.y, disc.r) : [seg];
        const bandColor = BAND_COLORS[bandOf(map, sys)];
        ctx.shadowColor=bandColor;
        ctx.shadowBlur=7;
        for (const [style, width] of [
          ['rgba(5,7,11,0.7)', 6],
          [BAND_COLORS[bandOf(map, sys)], 3],
        ] as const) {
          ctx.strokeStyle = style;
          ctx.lineWidth = width;
          ctx.beginPath();
          for (const p of parts) {
            ctx.moveTo(p.ax, p.ay);
            ctx.lineTo(p.bx, p.by);
          }
          ctx.stroke();
        }
        ctx.shadowBlur=0;
        ctx.fillStyle='#f2fdff';
        for (const p of parts) {
          const dx=p.bx-p.ax, dy=p.by-p.ay, len=Math.hypot(dx,dy);
          if(len<12)continue;
          const u=dx/len,v=dy/len;
          const drift=reduced ? .5 : (now/1550)%1;
          const at=5+drift*(len-10);
          const x=p.ax+u*at,y=p.ay+v*at;
          ctx.beginPath();
          ctx.moveTo(x+4*u,y+4*v);
          ctx.lineTo(x-3*u-3*v,y-3*v+3*u);
          ctx.lineTo(x-3*u+3*v,y-3*v-3*u);
          ctx.closePath();ctx.fill();
        }
      }
      ctx.restore();
    }

    // —— 避开的星系：红叉 ——
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#E5484D';
    for (const id of ms.draft.avoid) {
      const i = idx(id);
      if (!on(i)) continue;
      const r = Math.max(6, s.nodePx * 2.4);
      ctx.beginPath();
      ctx.moveTo(s.sx[i] - r, s.sy[i] - r);
      ctx.lineTo(s.sx[i] + r, s.sy[i] + r);
      ctx.moveTo(s.sx[i] + r, s.sy[i] - r);
      ctx.lineTo(s.sx[i] - r, s.sy[i] + r);
      ctx.stroke();
    }

    // —— 当前位置：脉动圆环 ——
    const here = ui.location?.systemId ?? null;
    if (here != null) {
      const i = idx(here);
      if (on(i) && i !== idxOrNeg(s, ms.interiorId)) {
        const t = reduced ? .3 : (now % 1600) / 1600;
        ctx.strokeStyle = `rgba(230,234,240,${0.9 - t * 0.7})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(s.sx[i], s.sy[i], Math.max(8, s.nodePx * 2.4) + t * 10, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // —— 选中框 ——
    if (ms.selected != null) {
      const i = idx(ms.selected);
      if (on(i) && i !== idxOrNeg(s, ms.interiorId)) {
        const r = Math.max(9, s.nodePx * 2.8);
        const x = s.sx[i];
        const y = s.sy[i];
        const k = r * 0.45;
        ctx.strokeStyle = '#E6EAF0';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        for (const [dx, dy] of [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ]) {
          ctx.moveTo(x + dx * r, y + dy * (r - k));
          ctx.lineTo(x + dx * r, y + dy * r);
          ctx.lineTo(x + dx * (r - k), y + dy * r);
        }
        ctx.stroke();
      }
    }

    // —— 终点旗标和航点序号 ——
    const destSys = destinationSystem(map, ui.route.destination);
    if (destSys != null) {
      const i = idx(destSys);
      if (on(i)) this.badge(ctx, s.sx[i], s.sy[i] - Math.max(10, s.nodePx * 2.6) - 8, '终', '#E6EAF0', '#0E1116');
    }
    ms.draft.waypoints.forEach((id, n) => {
      const i = idx(id);
      if (on(i)) this.badge(ctx, s.sx[i], s.sy[i] - Math.max(10, s.nodePx * 2.6) - 8, String(n + 1), '#3E8ED0', '#E6EAF0');
    });

    if (mode === 'nav' && ms.showBookmarks) {
      const systems = new Set(ui.bookmarks.map((bookmark) => bookmark.systemId));
      for (const id of systems) {
        const i = idx(id);
        if (on(i)) this.badge(ctx, s.sx[i] + Math.max(10, s.nodePx * 2.6) + 8, s.sy[i], '签', '#D4A64A', '#0E1116');
      }
    }

    if (ms.showGroup) {
      const members = usePlayerGroup.getState().group?.members ?? [];
      const positions = new Set(members.flatMap((m) => m.online && m.charId !== ui.characterId && m.systemId != null ? [m.systemId] : []));
      for (const id of positions) {
        const i = idx(id);
        if (on(i)) this.badge(ctx, s.sx[i], s.sy[i] - Math.max(12,s.nodePx * 2), '队', '#B591FF', '#0E1116');
      }
    }

    // —— 战略模式：舰队标记（行军中画在两星系之间）和交战标记（M3） ——
    if (mode === 'strategic') this.drawFleets(ctx, s, idx, on);
    // 导航模式勾选“我方 NPC 舰队位置”时只画自己的舰队
    else if (ms.showOwnFleets) this.drawFleets(ctx, s, idx, on, true);

    // —— 星系内部：天体名 ——
    if (kinds.interior) {
      for (const o of s.interiorObjs) {
        if (!o.visible) continue;
        const color = o.kind === 'star' ? '#FFE2A0' : o.kind === 'gate' ? '#6FB7FF' : o.kind === 'station' ? '#E6EAF0' : '#9AA4B2';
        const size = o.kind === 'star' ? 14 : 12;
        this.text(ctx, o.name, o.sx, o.sy + (o.kind === 'star' ? -16 : 16), color, size, o.kind === 'star');
      }
      // 星球开发度（四方向等级）和直接持有者（M5 任务 18）
      const terr = useTerritoryMap.getState();
      const isys = ms.interiorId != null ? map.systems[ms.interiorId] : undefined;
      const faction = isys ? territoryFactionOf(map, isys) : null;
      for (const o of s.interiorObjs) {
        if (!o.visible || o.kind !== 'planet') continue;
        const t = planetTag(terr.planets.get(o.id)?.info, terr.lookup.planets.get(o.id), faction, RANK_NAMES, FACTION_NAMES);
        let y = o.sy + 30;
        if (t.dev) {
          this.text(ctx, t.dev, o.sx, y, '#9AA4B2', 11, true);
          y += 13;
        }
        if (t.building) {
          this.text(ctx, t.building, o.sx, y, '#F5A524', 11);
          y += 13;
        }
        if (t.lord) this.tag(ctx, t.lord, o.sx, y, t.color, 11);
      }
    }

    // —— 首府标记（战略模式；宇宙层只标首都） ——
    if (kinds.capitals) {
      for (let i = 0; i < s.systems.length; i++) {
        const sys = s.systems[i];
        if (!sys.isCapital && !(ms.level === 'region' && sys.isRegionCapital)) continue;
        if (!on(i)) continue;
        const color = OWNER_COLORS[ownerOf(map, sys)];
        ctx.font = `${sys.isCapital ? 16 : 12}px ${FONT}`;
        ctx.fillStyle = color;
        ctx.strokeStyle = 'rgba(5,7,11,0.85)';
        ctx.lineWidth = 3;
        const mark = sys.isCapital ? '★' : '◆';
        const mw = ctx.measureText(mark).width;
        const y = s.sy[i] + Math.max(8, s.nodePx * 2.4) + (sys.isCapital ? 14 : 11);
        ctx.strokeText(mark, s.sx[i] - mw / 2, y);
        ctx.fillText(mark, s.sx[i] - mw / 2, y);
        if (ms.level === 'universe') this.text(ctx, sys.name, s.sx[i], y + 14, color, 12, true);
      }
    }

    // —— 星系名 ——
    if (kinds.systems && ms.showNames) {
      // 当前星域的星系先放，周围星域的后放（让位）
      const order: number[] = [];
      const rest: number[] = [];
      for (let i = 0; i < s.systems.length; i++) {
        if (!on(i) || i === idxOrNeg(s, ms.interiorId)) continue;
        (s.systems[i].regionId === ms.regionId ? order : rest).push(i);
      }
      for (const i of [...order, ...rest]) {
        const sys = s.systems[i];
        const strong = sys.regionId === ms.regionId || ms.level === 'system';
        this.text(ctx, sys.name, s.sx[i], s.sy[i] - Math.max(7, s.nodePx * 2.3) - 3, strong ? '#C9D1DB' : '#7D8796', strong ? 12 : 11);
      }
    }

    // —— 领主标识（战略地图、封地领主数据层；M5 任务 18）：星系封地 / 多数星球的领主标在星系下方 ——
    const byHolder = mode === 'strategic' || ms.layer === 'territory';
    if (byHolder && ms.showNames && ms.level !== 'universe') {
      const myCorp = useTerritoryMap.getState().myCorpId;
      for (let i = 0; i < s.systems.length; i++) {
        const sys = s.systems[i];
        if (!on(i) || i === idxOrNeg(s, ms.interiorId)) continue;
        if (sys.regionId !== ms.regionId && ms.level !== 'system') continue;
        const lord = this.lordOf(s, sys.id);
        if (!lord || (lord.source !== 'system' && lord.source !== 'planets')) continue;
        const text = lordTagText(lord, RANK_NAMES, myCorp);
        if (text) this.tag(ctx, text, s.sx[i], s.sy[i] + Math.max(8, s.nodePx * 2.4) + 13, HOLDER_COLORS[lord.cat], 11);
      }
    }

    // —— 星域名 ——
    if (kinds.regions) {
      s.regions.forEach((r, i) => {
        if (!s.rv[i]) return;
        const x = s.rx[i];
        const y = s.ry[i];
        if (x < -60 || x > w + 60 || y < -20 || y > h + 20) return;
        const name = map.regions[r.id].name;
        if (ms.level === 'universe') {
          const color = mode === 'strategic' ? OWNER_COLORS[r.owner] : '#E6EAF0';
          this.text(ctx, name, x, y, color, 14);
        } else if (r.id === ms.regionId) this.text(ctx, name, x, y + 24, 'rgba(230,234,240,0.35)', 20, true);
        // 星域封地的领主标在星域名下方（M5 任务 18）
        if (byHolder && (ms.level === 'universe' || r.id === ms.regionId)) {
          const lord = this.lordOf(s, map.regions[r.id].capitalSystemId);
          const holder = useTerritoryMap.getState().lookup.regions.get(r.id);
          if (lord && holder && holder.type !== 'faction') {
            const text = lordTagText({ ...lord, holder, cat: holder.type, source: 'region' }, RANK_NAMES, useTerritoryMap.getState().myCorpId);
            if (text) this.tag(ctx, `星域领主 ${text}`, x, ms.level === 'universe' ? y + 16 : y + 42, HOLDER_COLORS[holder.type], 12, ms.level !== 'universe');
          }
        }
      });
    }

    // —— 悬停提示 ——
    const hv = this.hover;
    if (hv) {
      const lines: { t: string; c: string }[] = [];
      if (hv.kind === 'system') {
        const sys = map.systems[hv.id];
        if (sys) {
          const band = bandOf(map, sys);
          lines.push({ t: sys.name, c: '#E6EAF0' });
          lines.push({ t: `${securityText(sys.security)} ${band === 'neutralPort' ? '中立港' : { high: '高安', low: '低安', null: '无安' }[sys.band]} · ${map.regions[sys.regionId]?.name ?? ''}`, c: BAND_COLORS[band] });
          if (mode === 'strategic' || ms.layer === 'sovereignty') lines.push({ t: `势力：${OWNER_LABEL[ownerOf(map, sys)]}`, c: OWNER_COLORS[ownerOf(map, sys)] });
          if (mode === 'nav' && isValueLayer(ms.layer)) lines.push({ t: valueLayerText(ms.layer, ms.layerValues.get(sys.id)), c: '#9AA4B2' });
          if (mode === 'nav' && ms.layer === 'assets') lines.push({ t: `我的资产：${(ms.assets.get(sys.id) ?? 0).toLocaleString()} 件`, c: '#9AA4B2' });
          // 封地领主（M5 任务 18）：领土数据到了就显示
          const terr = useTerritoryMap.getState();
          const lord = terr.loaded ? this.lordOf(s, sys.id) : null;
          if (lord && (lord.holder || lord.faction)) {
            lines.push({ t: lordLine(lord, RANK_NAMES, FACTION_NAMES, terr.myCorpId), c: HOLDER_COLORS[lord.cat] });
            const rh = terr.lookup.regions.get(sys.regionId);
            if (lord.source !== 'region' && rh && rh.type !== 'faction') lines.push({ t: `星域领主：${holderText(rh, RANK_NAMES, terr.myCorpId)}`, c: HOLDER_COLORS[rh.type] });
            const counts = planetCountsText(lord.planets);
            if (counts) lines.push({ t: counts, c: '#9AA4B2' });
          }
        }
      } else {
        lines.push({ t: hv.obj.name, c: '#E6EAF0' });
        // 星球：直接持有者、四方向开发度、右键提示（M5 任务 18）
        if (hv.obj.kind === 'planet') {
          const terr = useTerritoryMap.getState();
          const isys = ms.interiorId != null ? map.systems[ms.interiorId] : undefined;
          const info = terr.planets.get(hv.obj.id)?.info;
          const entry = terr.lookup.planets.get(hv.obj.id);
          const t = planetTag(info, entry, isys ? territoryFactionOf(map, isys) : null, RANK_NAMES, FACTION_NAMES);
          const holder = info ? info.holder : (entry?.holder ?? null);
          if (holder) lines.push({ t: `领主：${holderText(holder, RANK_NAMES, terr.myCorpId)}`, c: t.color });
          else if (t.lord) lines.push({ t: t.lord, c: t.color });
          if (t.dev) lines.push({ t: info ? `开发度：${t.dev}` : t.dev, c: '#9AA4B2' });
          if (t.building) lines.push({ t: t.building, c: '#F5A524' });
          lines.push({ t: '右键：查看领地', c: '#7D8796' });
        }
      }
      if (lines.length) this.tooltip(ctx, this.mouse.x + 14, this.mouse.y + 14, lines, w, h);
    }
  }

  private drawFleets(ctx: CanvasRenderingContext2D, s: MapScene, idx: (id: number) => number, on: (i: number) => boolean, ownOnly = false): void {
    const st = useStrategic.getState();
    const now = Date.now();
    const stack = new Map<string, number>();
    for (const f of st.fleets) {
      if (ownOnly && f.relation !== 'own') continue;
      const i = idx(f.systemId);
      if (i < 0 || !s.sv[i]) continue;
      let x = s.sx[i];
      let y = s.sy[i];
      if (f.nextSystemId != null) {
        const j = idx(f.nextSystemId);
        if (j >= 0 && s.sv[j]) {
          const t = markerT(f, now);
          x += (s.sx[j] - x) * t;
          y += (s.sy[j] - y) * t;
        }
      } else if (!on(i)) continue;
      // 同一位置的多支舰队往右上错开
      const key = `${Math.round(x)}:${Math.round(y)}`;
      const n = stack.get(key) ?? 0;
      stack.set(key, n + 1);
      x += 9 + n * 9;
      y -= 9 + n * 4;
      const color = RELATION_COLOR[f.relation];
      const r = 5;
      ctx.beginPath();
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r, y);
      ctx.lineTo(x, y + r);
      ctx.lineTo(x - r, y);
      ctx.closePath();
      if (f.lastSeenAt != null) {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([2, 2]);
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        ctx.fillStyle = color;
        ctx.fill();
      }
      if (st.selected.includes(f.fleetId)) {
        ctx.strokeStyle = '#E6EAF0';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(x, y, r + 3, 0, Math.PI * 2);
        ctx.stroke();
      }
      this.text(ctx, f.lastSeenAt != null ? `${f.ships}?` : String(f.ships), x + 12, y + 4, color, 11, true);
    }
    for (const b of ownOnly ? [] : st.battles) {
      const i = idx(b.systemId);
      if (on(i)) this.text(ctx, '⚔', s.sx[i] - 12, s.sy[i] - 10, '#E5484D', 14, true);
    }
  }

  private badge(ctx: CanvasRenderingContext2D, x: number, y: number, t: string, bg: string, fg: string): void {
    ctx.font = `bold 11px ${FONT}`;
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.arc(x, y, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = fg;
    const tw = ctx.measureText(t).width;
    ctx.fillText(t, x - tw / 2, y + 4);
  }

  private tooltip(ctx: CanvasRenderingContext2D, x: number, y: number, lines: { t: string; c: string }[], w: number, h: number): void {
    ctx.font = `12px ${FONT}`;
    const tw = Math.max(...lines.map((l) => ctx.measureText(l.t).width)) + 16;
    const th = lines.length * 18 + 8;
    const bx = Math.min(x, w - tw - 4);
    const by = Math.min(y, h - th - 4);
    ctx.fillStyle = 'rgba(14,17,22,0.92)';
    ctx.strokeStyle = '#2A313B';
    ctx.lineWidth = 1;
    ctx.fillRect(bx, by, tw, th);
    ctx.strokeRect(bx + 0.5, by + 0.5, tw - 1, th - 1);
    lines.forEach((l, i) => {
      ctx.fillStyle = l.c;
      ctx.fillText(l.t, bx + 8, by + 18 + i * 18);
    });
  }
}

function idxOrNeg(s: MapScene, id: number | null): number {
  return id == null ? -2 : (s.sysIndex.get(id) ?? -2);
}
