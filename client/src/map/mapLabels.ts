import { useUi } from '../state/store';
import { markerT, RELATION_COLOR, useStrategic } from './strategicState';
import { securityText } from '../ui/shellLogic';
import type { MapLevel } from './levels';
import { BAND_COLORS, bandOf, destinationSystem, OWNER_COLORS, OWNER_LABEL, ownerOf, type MapViewMode } from './mapLogic';
import { useMapUi } from './mapState';
import type { InteriorObj, MapScene } from './mapScene';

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
  hover: MapHover = null;
  mouse = { x: 0, y: 0 };
  private placed: Box[] = [];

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
    const mode: MapViewMode = ui.windows.map ?? 'nav';
    const kinds = labelKinds(ms.level, mode);
    const idx = (id: number) => s.sysIndex.get(id) ?? -1;
    const on = (i: number) => i >= 0 && s.sv[i] === 1 && s.sx[i] > -40 && s.sx[i] < w + 40 && s.sy[i] > -40 && s.sy[i] < h + 40;
    const now = performance.now();

    // —— 路线：每跳按跳入星系的安全区着色 ——
    const route = ui.route.systems;
    if (route.length > 1) {
      ctx.lineCap = 'round';
      for (let k = 1; k < route.length; k++) {
        const a = idx(route[k - 1]);
        const b = idx(route[k]);
        if (a < 0 || b < 0 || !s.sv[a] || !s.sv[b]) continue;
        const sys = map.systems[route[k]];
        ctx.strokeStyle = 'rgba(5,7,11,0.7)';
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.moveTo(s.sx[a], s.sy[a]);
        ctx.lineTo(s.sx[b], s.sy[b]);
        ctx.stroke();
        ctx.strokeStyle = BAND_COLORS[bandOf(map, sys)];
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(s.sx[a], s.sy[a]);
        ctx.lineTo(s.sx[b], s.sy[b]);
        ctx.stroke();
      }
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
        const t = (now % 1600) / 1600;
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

    // —— 战略模式：舰队标记（行军中画在两星系之间）和交战标记（M3） ——
    if (mode === 'strategic') this.drawFleets(ctx, s, idx, on);

    // —— 星系内部：天体名 ——
    if (kinds.interior) {
      for (const o of s.interiorObjs) {
        if (!o.visible) continue;
        const color = o.kind === 'star' ? '#FFE2A0' : o.kind === 'gate' ? '#6FB7FF' : o.kind === 'station' ? '#E6EAF0' : '#9AA4B2';
        const size = o.kind === 'star' ? 14 : 12;
        this.text(ctx, o.name, o.sx, o.sy + (o.kind === 'star' ? -16 : 16), color, size, o.kind === 'star');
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
          if (mode === 'strategic' || ms.layer === 'sovereignty') lines.push({ t: `领主：${OWNER_LABEL[ownerOf(map, sys)]}`, c: OWNER_COLORS[ownerOf(map, sys)] });
          if (mode === 'nav' && ms.layer === 'assets') lines.push({ t: `我的资产：${(ms.assets.get(sys.id) ?? 0).toLocaleString()} 件`, c: '#9AA4B2' });
        }
      } else lines.push({ t: hv.obj.name, c: '#E6EAF0' });
      if (lines.length) this.tooltip(ctx, this.mouse.x + 14, this.mouse.y + 14, lines, w, h);
    }
  }

  private drawFleets(ctx: CanvasRenderingContext2D, s: MapScene, idx: (id: number) => number, on: (i: number) => boolean): void {
    const st = useStrategic.getState();
    const now = Date.now();
    const stack = new Map<string, number>();
    for (const f of st.fleets) {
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
    for (const b of st.battles) {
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
