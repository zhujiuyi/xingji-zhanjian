import { add, len, scale, sub, type Vec3 } from '@xj/shared/math/vec3';
import type { SquadronInfo, Standing } from '@xj/shared/protocol/messages';
import { renderPos } from '../net/prediction';
import type { SquadMarker } from '../command/selection';
import { getWaypointQueue } from '../command/waypoints';
import { drawCommandPings, squadRoleMeta } from '../command/feedback';
import type { World } from '../state/world';
import type { SpaceScene } from './spaceScene';
import { warpDestination } from '../game/flightDisplay';
import { useOverviewDetails } from '../game/overviewDetails';
import { useDesktop } from '../state/desktop';
import { useUi } from '../state/store';
import { RELATION_COLORS } from '@xj/shared/settings/interface';
import { loadConfigPack } from '@xj/shared/config/pack';
import { formatDistance } from '../ui/overviewRows';
import { drawCombatFloaters } from './combatFloaters';

const labels=loadConfigPack().names;

/** 关系颜色（《系统流程补遗》4.2）。 */
export const STANDING_COLOR: Record<Standing, string> = {
  self: '#30A46C',
  own: '#30A46C',
  hostile: '#E5484D',
  neutral: '#8B8D98',
  player: '#70B8FF',
};

/** 小行星标记颜色（岩石褐）。 */
const ASTEROID_COLOR = '#B8A58A';

export interface Hit {
  id: number;
  x: number;
  y: number;
}

export interface OverlayInput {
  selectedId: number | null;
  locks: { targetId: number; progress: number }[];
  activeTarget: number | null;
  command: boolean;
  tactical: boolean;
  squadrons: SquadronInfo[];
  cmdSelection: number[];
  box: { x0: number; y0: number; x1: number; y1: number } | null;
  myCharId: number | null;
}

/**
 * 画面上的 2D 标记层：舰船和天体的标记、选中框、锁定框；指挥视角的中队标记、指令线、拖框。
 * 同时记录每个标记的屏幕位置，供点击拾取。
 */
const OVERLAY_FONT = '12px "Noto Sans SC", "Microsoft YaHei", sans-serif';

export class Overlay {
  hits: Hit[] = [];
  pointer:{x:number;y:number}|null=null;
  private hoverId:number|null=null;
  private hoverSince=0;
  squadMarkers: SquadMarker[] = [];
  private ctx: CanvasRenderingContext2D | null = null;
  private readonly textWidths = new Map<string, number>();
  private readonly lockMap = new Map<number, number>();
  private readonly squadOf = new Map<number, SquadronInfo>();
  private readonly pTmp = { x: 0, y: 0, depth: 0 };
  private readonly pTmp2 = { x: 0, y: 0, depth: 0 };
  private readonly vTmp: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly vTmp2: Vec3 = { x: 0, y: 0, z: 0 };

  constructor(private readonly canvas: HTMLCanvasElement) {}

  private getCtx(): CanvasRenderingContext2D {
    return (this.ctx ??= this.canvas.getContext('2d')!);
  }

  private measure(ctx: CanvasRenderingContext2D, text: string): number {
    let w = this.textWidths.get(text);
    if (w == null) {
      w = ctx.measureText(text).width;
      if (this.textWidths.size > 1024) this.textWidths.clear();
      this.textWidths.set(text, w);
    }
    return w;
  }

  draw(scene: SpaceScene, world: World, o: OverlayInput): void {
    const dpr = Math.min(2, window.devicePixelRatio);
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (this.canvas.width !== pw || this.canvas.height !== ph) {
      this.canvas.width = pw;
      this.canvas.height = ph;
    }
    const ctx = this.getCtx();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = OVERLAY_FONT;
    this.hits.length = 0;
    this.squadMarkers.length = 0;

    const me = world.me();
    const myPos = world.commandCenter();
    if ((o.tactical||o.command) && myPos) this.drawTactical(ctx, scene, myPos, w, h,world,o);

    const lockMap = this.lockMap;
    lockMap.clear();
    for (const l of o.locks) lockMap.set(l.targetId, l.progress);
    const prefs=useDesktop.getState().prefs;
    const details=useOverviewDetails.getState().rows;
    const flight = !o.command && me?.pred.motion.state === 'warping';
    const warpCmd = me?.pred.motion.cmd;
    const destinationId = warpCmd?.kind === 'warp' && 'target' in warpCmd ? warpCmd.target : null;
    if (!o.command && (flight || me?.pred.motion.state === 'warpPrep')) {
      const destination = warpDestination();
      if (destination && scene.projectInto(destination, w, h, this.pTmp)) {
        // 航点只画外圈，准星中间留给舰船和目标标记。
        ctx.save();
        ctx.strokeStyle = flight ? '#80e7ff' : '#ffc877';
        ctx.lineWidth = 1.5;
        for (let i = 0; i < 4; i++) {
          const angle = i * Math.PI / 2;
          ctx.beginPath();
          ctx.arc(this.pTmp.x, this.pTmp.y, 15, angle - .39, angle + .39);
          ctx.stroke();
        }
        ctx.restore();
      }
    }
    const squadOf = this.squadOf;
    squadOf.clear();
    if (o.command) {
      for (const sq of o.squadrons) for (const id of sq.shipIds) squadOf.set(id, sq);
    }

    const names: {x:number;y:number;name:string;color:string;priority:boolean}[]=[];
    const p = this.pTmp;
    for (const e of world.entities.values()) {
      const s = e.snap;
      if (flight && !o.tactical && s.id !== world.myShipId && s.id !== destinationId && s.id !== o.selectedId && !lockMap.has(s.id)) continue;
      const wp = s.kind === 'ship' || s.kind === 'wreck' ? renderPos(e.pred) : s.motion.pos;
      if (!scene.projectInto(wp, w, h, p)) continue;
      if (s.kind === 'ship' && o.command && squadOf.has(s.id)) continue; // 指挥视角下按中队画
      if (s.id === world.myShipId && !o.command) {
        this.hits.push({ id: s.id, x: p.x, y: p.y });
        continue;
      }
      const relation=details.get(s.id)?.relation??s.standing;
      const color = s.kind === 'ship' ? prefs.colors?.[relation]??(relation==='hostile'&&!s.piloted?STANDING_COLOR.hostile:RELATION_COLORS[relation])??STANDING_COLOR[s.standing] : s.kind === 'asteroid' ? ASTEROID_COLOR : '#9AA4B2';
      this.drawMarker(ctx, s.kind, s.celestial, p.x, p.y, color);
      if(prefs.shapes && s.kind==='ship'){
        ctx.fillStyle=color;
        ctx.fillText(['attacking','illegal','war','hostile'].includes(relation)?'▲':relation==='group'?'◆':'●',p.x-18,p.y+4);
      }
      this.hits.push({ id: s.id, x: p.x, y: p.y });
      const isSel = s.id === o.selectedId;
      const lockP = lockMap.get(s.id);
      if (isSel) this.corners(ctx, p.x, p.y, 12, '#E6EAF0');
      if (lockP != null) {
        const done = lockP >= 1;
        ctx.setLineDash(done ? [] : [3, 3]);
        this.corners(ctx, p.x, p.y, done ? 16 : 16 + (1 - lockP) * 20, s.id === o.activeTarget ? '#F5A524' : '#E5484D');
        ctx.setLineDash([]);
      }
      // 名字：天体、选中、锁定、近处舰船；小行星一条带几十颗，只在选中或锁定时写名字
      const dx = myPos ? wp.x - myPos.x : 0;
      const dy = myPos ? wp.y - myPos.y : 0;
      const dz = myPos ? wp.z - myPos.z : 0;
      const near = myPos ? dx * dx + dy * dy + dz * dz < 900_000_000 : false;
      const named = s.kind === 'asteroid' ? isSel || lockP != null : s.kind !== 'ship' || isSel || lockP != null || near;
      if (named && !(flight && s.id === destinationId)) names.push({x:p.x+10,y:p.y-8,name:s.name,color:s.kind==='ship'?color:'#b9ccda',priority:isSel||lockP!=null});
    }

    // Deconflict only the labels. Markers and hit targets stay at the projected positions.
    const occupied:{x:number;y:number;end:number}[]=[];
    ctx.save();
    ctx.strokeStyle='rgba(2,7,13,.9)';ctx.lineWidth=3;ctx.lineJoin='round';
    names.sort((a,b)=>Number(b.priority)-Number(a.priority));
    for(const label of names){
      if(label.x>w || label.y>h+25 || label.y<0)continue;
      const width=this.measure(ctx,label.name);
      const x=Math.max(2,Math.min(label.x,w-width-4));
      let baseline: number | null = null;
      const rows3 = [label.y, label.y + 19, label.y - 18];
      for (let ri = 0; ri < 3; ri++) {
        const row = rows3[ri];
        if (row <= 12 || row >= h - 2) continue;
        let clash = false;
        for (let oi = 0; oi < occupied.length; oi++) {
          const b = occupied[oi];
          if (Math.abs(b.y - row) < 16 && b.end > x && b.x < x + width + 4) {
            clash = true;
            break;
          }
        }
        if (!clash) {
          baseline = row;
          break;
        }
      }
      if(baseline==null&&!label.priority)continue;
      const yFinal=baseline??label.y;
      occupied.push({x,y:yFinal,end:x+width+4});
      ctx.fillStyle=label.color;ctx.strokeText(label.name,x,yFinal);ctx.fillText(label.name,x,yFinal);
    }
    ctx.restore();
    if (o.command) this.drawSquadrons(ctx, scene, world, o, w, h);
    const hit=this.pointer?this.pick(this.pointer.x,this.pointer.y):null;
    if(hit!==this.hoverId){this.hoverId=hit;this.hoverSince=performance.now();}
    const hovered=hit!=null?world.entities.get(hit):null;
    if(hovered&&this.pointer&&myPos&&performance.now()-this.hoverSince>=300){
      const s=hovered.snap,range=Math.max(0,len(sub(hovered.pred.pos,myPos))-s.radius);
      const line=[s.name,labels[s.typeKey]??s.typeKey,formatDistance(range)].join(' · ');
      const width=this.measure(ctx,line)+16,x=Math.max(0,Math.min(this.pointer.x+14,w-width)),y=Math.max(0,Math.min(this.pointer.y+12,h-25));
      ctx.fillStyle='rgba(15,20,27,0.95)';ctx.fillRect(x,y,width,24);
      ctx.fillStyle='#e6eaf0';ctx.fillText(line,x+8,y+17);
    }
    if (o.box) {
      ctx.strokeStyle = '#30A46C';
      ctx.fillStyle = 'rgba(48,164,108,0.12)';
      const { x0, y0, x1, y1 } = o.box;
      ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    }
    drawCombatFloaters(ctx, scene, world, w, h);
    if (o.command) drawCommandPings(ctx, scene, w, h);
  }

  private drawMarker(ctx: CanvasRenderingContext2D, kind: string, celestial: string | undefined, x: number, y: number, color: string): void {
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    if (kind === 'ship') {
      // 舰船：三角形
      ctx.moveTo(x, y - 5);
      ctx.lineTo(x + 5, y + 4);
      ctx.lineTo(x - 5, y + 4);
      ctx.closePath();
      ctx.stroke();
    } else if (kind === 'beacon') {
      ctx.arc(x, y, 5, 0, Math.PI * 2);
      ctx.moveTo(x - 8, y);
      ctx.lineTo(x + 8, y);
      ctx.stroke();
    } else if (kind === 'asteroid') {
      // 小行星：小菱形
      ctx.moveTo(x, y - 4);
      ctx.lineTo(x + 4, y);
      ctx.lineTo(x, y + 4);
      ctx.lineTo(x - 4, y);
      ctx.closePath();
      ctx.stroke();
    } else if (kind === 'structure') {
      // 玩家建筑（M5）：六边形
      for (let i = 0; i <= 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        if (i === 0) ctx.moveTo(x + Math.cos(a) * 6, y + Math.sin(a) * 6);
        else ctx.lineTo(x + Math.cos(a) * 6, y + Math.sin(a) * 6);
      }
      ctx.stroke();
    } else if (celestial === 'stargate') {
      ctx.rect(x - 5, y - 5, 10, 10);
      ctx.stroke();
    } else {
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  private corners(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string): void {
    const k = r * 0.4;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (const [sx, sy] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      ctx.moveTo(x + sx * r, y + sy * (r - k));
      ctx.lineTo(x + sx * r, y + sy * r);
      ctx.lineTo(x + sx * (r - k), y + sy * r);
    }
    ctx.stroke();
  }

  /** 战术叠加层（5.2）：以自己舰船为中心的距离圈 10、20、50 km。 */
  private drawTactical(ctx: CanvasRenderingContext2D, scene: SpaceScene, c: Vec3, w: number, h: number,world:World,o:OverlayInput): void {
    ctx.lineWidth = 1;
    const p1 = this.pTmp;
    const p2 = this.pTmp2;
    const v1 = this.vTmp;
    const v2 = this.vTmp2;
    const line=(a:Vec3,b:Vec3,color:string)=>{
      if(!scene.projectInto(a,w,h,p1)||!scene.projectInto(b,w,h,p2))return;
      ctx.strokeStyle=color;ctx.beginPath();ctx.moveTo(p1.x,p1.y);ctx.lineTo(p2.x,p2.y);ctx.stroke();
    };
    const grid='rgba(154,164,178,0.13)';
    ctx.strokeStyle=grid;
    ctx.beginPath();
    for(let i=-10;i<=10;i++){
      const n=i*10000;
      v1.x=c.x+n;v1.y=c.y;v1.z=c.z-100000;
      v2.x=c.x+n;v2.y=c.y;v2.z=c.z+100000;
      if(scene.projectInto(v1,w,h,p1)&&scene.projectInto(v2,w,h,p2)){ctx.moveTo(p1.x,p1.y);ctx.lineTo(p2.x,p2.y);}
      v1.x=c.x-100000;v1.y=c.y;v1.z=c.z+n;
      v2.x=c.x+100000;v2.y=c.y;v2.z=c.z+n;
      if(scene.projectInto(v1,w,h,p1)&&scene.projectInto(v2,w,h,p2)){ctx.moveTo(p1.x,p1.y);ctx.lineTo(p2.x,p2.y);}
    }
    ctx.stroke();
    const targets=new Set(o.locks.map(l=>l.targetId));
    for(const e of world.entities.values()){
      const pos=renderPos(e.pred);
      const dx=pos.x-c.x,dy=pos.y-c.y,dz=pos.z-c.z;
      if(dx*dx+dy*dy+dz*dz>250_000_000_000)continue;
      if(e.snap.id===world.myShipId||targets.has(e.snap.id)){
        v2.x=pos.x+e.pred.vel.x*10;v2.y=pos.y+e.pred.vel.y*10;v2.z=pos.z+e.pred.vel.z*10;
        line(pos,v2,'#60b6c5');
      }
      if(Math.abs(dy)>50){v2.x=pos.x;v2.y=c.y;v2.z=pos.z;line(pos,v2,grid);}
    }
    const st=useUi.getState().shipState,range=st?.modules.find(m=>m.slot===world.hoveredModuleSlot)?.range;
    const rings=[10000,20000,50000,100000].map(r=>({r,color:'rgba(154,164,178,0.35)',label:formatDistance(r),dash:false}));
    if(st?.lockRange)rings.push({r:st.lockRange,color:'#608da4',label:'锁定 '+formatDistance(st.lockRange),dash:true});
    if(range){
      rings.push({r:range.maximum,color:'#b78f57',label:'有效 '+formatDistance(range.maximum),dash:false});
      if(range.optimal!==range.maximum)rings.push({r:range.optimal,color:'#9fb282',label:'最佳 '+formatDistance(range.optimal),dash:false});
    }
    for (const {r,color,label,dash} of rings) {
      ctx.strokeStyle = color;
      ctx.setLineDash(dash?[5,5]:[]);
      ctx.beginPath();
      let first = true;
      for (let i = 0; i <= 48; i++) {
        const a = (i / 48) * Math.PI * 2;
        v1.x = c.x + Math.cos(a) * r;
        v1.y = c.y;
        v1.z = c.z + Math.sin(a) * r;
        if (!scene.projectInto(v1, w, h, p1)) {
          first = true;
          continue;
        }
        if (first) ctx.moveTo(p1.x, p1.y);
        else ctx.lineTo(p1.x, p1.y);
        first = false;
      }
      ctx.stroke();
      v1.x = c.x + r;
      v1.y = c.y;
      v1.z = c.z;
      if (scene.projectInto(v1, w, h, p1)) {
        ctx.fillStyle = 'rgba(154,164,178,0.6)';
        ctx.fillText(label, p1.x + 4, p1.y);
      }
    }
    ctx.setLineDash([]);
  }

  /** 指挥视角：每个中队一个战术徽章（职能符号 + 舰数 + 分层血条 + 指令徽标）、敌我连线与 Shift 航路点。 */
  private drawSquadrons(ctx: CanvasRenderingContext2D, scene: SpaceScene, world: World, o: OverlayInput, w: number, h: number): void {
    const mySide = o.squadrons.find((x) => x.owner != null && x.owner === o.myCharId)?.side ?? 'player';
    const ORDER_ICON: Record<string, string> = { attack: '⚔', moveTo: '➔', follow: '⇢', retreat: '↩', idle: '' };
    const centers = new Map<number, { x: number; y: number; world: Vec3; own: boolean; sel: boolean }>();

    for (const sq of o.squadrons) {
      let cx = 0;
      let cy = 0;
      let cz = 0;
      let count = 0;
      let sHp = 0, sMax = 0;
      let aHp = 0, aMax = 0;
      let hHp = 0, hMax = 0;
      for (const id of sq.shipIds) {
        const e = world.entities.get(id);
        if (!e) continue;
        const rp = renderPos(e.pred);
        cx += rp.x;
        cy += rp.y;
        cz += rp.z;
        count++;
        if (e.hp && e.hpMax) {
          sHp += e.hp.shield; sMax += e.hpMax.shield;
          aHp += e.hp.armor; aMax += e.hpMax.armor;
          hHp += e.hp.structure; hMax += e.hpMax.structure;
        }
      }
      if (!count) continue;
      const c: Vec3 = { x: cx / count, y: cy / count, z: cz / count };
      const p = scene.project(c, w, h);
      if (!p) continue;
      const own = sq.canCommand || (sq.owner != null && sq.owner === o.myCharId);
      const hostile = !own && sq.side !== mySide;
      const sel = o.cmdSelection.includes(sq.id);
      centers.set(sq.id, { x: p.x, y: p.y, world: c, own, sel });
      this.squadMarkers.push({ id: sq.id, x: p.x, y: p.y, own, shipType: sq.shipType });

      // 绘制意图线：我方所有中队绘制淡色线条，选中中队绘制醒目高亮线，敌方攻击我方绘制红色预警虚线
      if (own || (hostile && sq.order.kind === 'attack')) {
        const queued = own && sel ? getWaypointQueue(sq.id) : [];
        if (queued.length > 0 && sq.order.kind === 'moveTo') {
          ctx.save();
          ctx.strokeStyle = '#4fd1ff';
          ctx.lineWidth = 1.8;
          ctx.setLineDash([6, 4]);
          let prevX = p.x;
          let prevY = p.y;
          queued.forEach((wp, idx) => {
            const tp = scene.project(wp, w, h);
            if (!tp) return;
            ctx.beginPath();
            ctx.moveTo(prevX, prevY);
            ctx.lineTo(tp.x, tp.y);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = '#4fd1ff';
            ctx.beginPath();
            ctx.arc(tp.x, tp.y, 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#e6f7ff';
            ctx.fillText(String(idx + 1), tp.x + 7, tp.y - 4);
            ctx.setLineDash([6, 4]);
            prevX = tp.x;
            prevY = tp.y;
          });
          ctx.restore();
        } else {
          let target: Vec3 | null = null;
          let lineColor = own ? '#30A46C' : 'rgba(229,72,77,0.45)';
          if (sq.order.kind === 'moveTo') { target = sq.order.pos; lineColor = sel ? '#4fd1ff' : 'rgba(79,209,255,0.28)'; }
          if (sq.order.kind === 'attack') {
            const t = world.entities.get(sq.order.targetId);
            if (t) target = renderPos(t.pred);
            lineColor = own ? (sel ? '#ff5c66' : 'rgba(255,92,102,0.32)') : 'rgba(255,77,90,0.38)';
          }
          if (sq.order.kind === 'follow') {
            const t = world.entities.get(sq.order.shipId);
            if (t) target = renderPos(t.pred);
            lineColor = sel ? '#5aa9ff' : 'rgba(90,169,255,0.26)';
          }
          const tp = target ? scene.project(target, w, h) : null;
          if (tp) {
            ctx.save();
            ctx.strokeStyle = lineColor;
            ctx.lineWidth = sel ? 2 : 1.1;
            if (!sel || hostile) ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.moveTo(p.x, p.y);
            ctx.lineTo(tp.x, tp.y);
            ctx.stroke();
            // 终点小圆点/箭头提示
            ctx.setLineDash([]);
            ctx.fillStyle = lineColor;
            ctx.beginPath();
            ctx.arc(tp.x, tp.y, sel ? 3.5 : 2.2, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      }

      const color = own ? STANDING_COLOR.own : hostile ? STANDING_COLOR.hostile : STANDING_COLOR.player;
      const role = squadRoleMeta(sq.shipType);
      const boxW = 46;
      const boxH = 24;
      const bx = p.x - boxW / 2;
      const by = p.y - boxH / 2;

      // 选中脉冲外框
      if (sel) {
        ctx.save();
        ctx.strokeStyle = '#6fe3ff';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.roundRect(bx - 4, by - 4, boxW + 8, boxH + 14, 5);
        ctx.stroke();
        ctx.restore();
      }

      // 主徽章底板
      ctx.fillStyle = sel ? 'rgba(18, 66, 94, 0.88)' : hostile ? 'rgba(38, 12, 16, 0.82)' : 'rgba(10, 18, 28, 0.82)';
      ctx.strokeStyle = sel ? '#4fd1ff' : color;
      ctx.lineWidth = sel ? 2 : 1.4;
      ctx.beginPath();
      ctx.roundRect(bx, by, boxW, boxH, 3);
      ctx.fill();
      ctx.stroke();

      // 职能图标 + 数量
      ctx.fillStyle = role.color;
      ctx.font = '11px "Noto Sans SC", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(role.glyph, bx + 5, p.y + 4);
      ctx.fillStyle = '#eef6ff';
      ctx.font = 'bold 12px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`${count}`, bx + boxW - 5, p.y + 4);
      ctx.textAlign = 'left';
      ctx.font = OVERLAY_FONT;

      // 三层微缩血条（护盾青 / 装甲金 / 结构红）
      const barY = by + boxH + 3;
      const drawTiny = (y: number, frac: number, fill: string) => {
        ctx.fillStyle = 'rgba(20,28,38,0.85)';
        ctx.fillRect(bx, y, boxW, 2);
        if (frac > 0) {
          ctx.fillStyle = fill;
          ctx.fillRect(bx, y, boxW * Math.min(1, frac), 2);
        }
      };
      if (sMax + aMax + hMax > 0) {
        drawTiny(barY, sMax ? sHp / sMax : 0, '#4fd1ff');
        drawTiny(barY + 2.5, aMax ? aHp / aMax : 0, '#f5a524');
        drawTiny(barY + 5, hMax ? hHp / hMax : 0, '#ff5c66');
      }

      // 名称 + 当前指令角标
      const oIcon = ORDER_ICON[sq.order.kind] ?? '';
      const tag = oIcon ? `${oIcon} ${sq.name}` : sq.name;
      ctx.save();
      ctx.strokeStyle = 'rgba(2,7,13,0.92)';
      ctx.lineWidth = 3;
      ctx.lineJoin = 'round';
      ctx.fillStyle = sel ? '#ffffff' : color;
      ctx.strokeText(tag, bx + boxW + 6, p.y + 3);
      ctx.fillText(tag, bx + boxW + 6, p.y + 3);
      ctx.restore();
    }
    void centers;
  }

  clear(): void {
    const ctx = this.getCtx();
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.hits.length = 0;
    this.squadMarkers.length = 0;
  }

  /** 点击拾取：返回 14 px 内最近的对象。 */
  pickAll(x:number,y:number,radius=14):number[]{
    return this.hits.map(hit=>({id:hit.id,d:(hit.x-x)**2+(hit.y-y)**2})).filter(v=>v.d<=radius**2).sort((a,b)=>a.d-b.d).map(v=>v.id);
  }
  pick(x: number, y: number, radius = 14): number | null {
    let best: number | null = null;
    let bestD = radius * radius;
    for (const hit of this.hits) {
      const d = (hit.x - x) ** 2 + (hit.y - y) ** 2;
      if (d <= bestD) {
        bestD = d;
        best = hit.id;
      }
    }
    return best;
  }
}
