import type { LayerHp } from '@xj/shared/formulas/combat';
import type { Vec3 } from '@xj/shared/math/vec3';
import type {
  CombatEvent,
  EntityMotion,
  EntitySnapshot,
  MotionUpdatePayload,
  SystemEnterPayload,
} from '@xj/shared/protocol/messages';
import {
  advance,
  applyServerMotion,
  createPredicted,
  decayOffset,
  renderPos,
  ServerClock,
  type Predicted,
} from '../net/prediction';

/** 客户端看到的一个实体：服务器快照 + 推算状态。 */
export interface WorldEntity {
  snap: EntitySnapshot;
  pred: Predicted;
  hp?: LayerHp;
  hpMax?: LayerHp;
}

type CombatListener = (events: CombatEvent[], serverTime: number) => void;
type EntityListener = (kind: 'spawn' | 'despawn', e: WorldEntity) => void;

/**
 * 每帧都要读写的世界状态（不走 React，避免每帧重渲染界面）。
 * 界面通过 store 里的 tick 计数按 4 Hz 刷新。
 */
export class World {
  readonly entities = new Map<number, WorldEntity>();
  readonly clock = new ServerClock();
  /** 本星系的战斗降速系数（模拟时间流速，1 = 正常；《技术方案》3.5） */
  dilation = 1;
  myShipId: number | null = null;
  hoveredModuleSlot:number|null=null;
  structureVersion=0;
  systemName = '';
  skybox = '';
  playerName = '';
  /** 自己的角色编号（舰船和中队的 owner） */
  myCharId: number | null = null;
  private readonly combatListeners: CombatListener[] = [];
  private readonly entityListeners: EntityListener[] = [];

  readonly lookup = (id: number): Predicted | undefined => this.entities.get(id)?.pred;

  onCombat(l: CombatListener): () => void {
    this.combatListeners.push(l);
    return ()=>{const i=this.combatListeners.indexOf(l);if(i>=0)this.combatListeners.splice(i,1);};
  }
  onEntity(l: EntityListener): () => void {
    this.entityListeners.push(l);
    return () => {
      const i = this.entityListeners.indexOf(l);
      if (i >= 0) this.entityListeners.splice(i, 1);
    };
  }

  localSec(): number {
    return performance.now() / 1000;
  }
  serverNow(): number {
    return this.clock.now(this.localSec());
  }

  /** 停靠点和驻站战术镜头原点。 */
  dockedStationId: number | null = null;
  stationCommandAnchor: Vec3 | null = null;

  enterSystem(p: SystemEnterPayload): void {
    this.clearEntities();
    this.systemName = p.systemName;
    this.skybox = p.skybox;
    this.dockedStationId = p.dockedStationId;
    this.stationCommandAnchor = null;
    this.myShipId = p.shipId;
    this.hoveredModuleSlot=null;
    this.setDilation(p.dilation);
    this.clock.observe(p.time, this.localSec());
    for (const s of p.entities) this.spawn(s);
  }

  clearEntities(): void {
    for (const id of this.entities.keys()) this.remove(id);
  }

  commandCenter(): Vec3 | null {
    const me = this.me();
    return me ? renderPos(me.pred) : this.stationCommandAnchor;
  }

  spawn(s: EntitySnapshot): void {
    if(s.kind==='structure')this.structureVersion++;
    if (s.standing === 'self' && s.owner != null) this.myCharId = s.owner;
    const existing = this.entities.get(s.id);
    if (existing) {
      existing.snap = s;
      return;
    }
    const e: WorldEntity = {
      snap: s,
      pred: createPredicted(s.motion, s.radius, this.serverNow()),
      hp: s.hp,
      hpMax: s.hpMax,
    };
    this.entities.set(s.id, e);
    for (const l of this.entityListeners) l('spawn', e);
  }

  remove(id: number): void {
    const e = this.entities.get(id);
    if (!e) return;
    this.entities.delete(id);
    if(e.snap.kind==='structure')this.structureVersion++;
    for (const l of this.entityListeners) l('despawn', e);
  }

  /** 服务器下发的降速系数（缺省 = 1）：本地时钟按同样的流速推进。 */
  setDilation(d: number | undefined): void {
    this.dilation = d ?? 1;
    this.clock.setRate(this.dilation, this.localSec());
  }

  applyMotions(p: MotionUpdatePayload): void {
    this.setDilation(p.dilation);
    this.clock.observe(p.time, this.localSec());
    const now = this.serverNow();
    for (const m of p.motions) this.applyMotion(m, p.time, now);
  }

  private applyMotion(m: EntityMotion, t: number, now: number): void {
    const e = this.entities.get(m.id);
    if (!e) return;
    e.snap.motion = m;
    applyServerMotion(e.pred, m, t, now, this.lookup);
  }

  applyCombat(events: CombatEvent[], time: number): void {
    for (const ev of events) {
      if (ev.kind === 'hp') {
        const e = this.entities.get(ev.id);
        if (e) e.hp = ev.hp;
      }
    }
    for (const l of this.combatListeners) l(events, time);
  }

  /** 每帧：推进所有推算，衰减误差。 */
  frame(frameDt: number): void {
    const now = this.serverNow();
    for (const e of this.entities.values()) {
      if (e.snap.kind !== 'ship' && e.snap.kind !== 'wreck') continue;
      advance(e.pred, now, this.lookup);
      decayOffset(e.pred, frameDt);
    }
  }

  me(): WorldEntity | undefined {
    return this.myShipId == null ? undefined : this.entities.get(this.myShipId);
  }
}

export const world = new World();
