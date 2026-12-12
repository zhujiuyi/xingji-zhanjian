import { useEffect, useState } from 'react';
import type { CraftCommand, CraftMode, CraftStatus, IntrusionEffect, RouteAbility } from '@xj/shared/combatSystems/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import { len, sub } from '@xj/shared/math/vec3';
import { MsgType, type ShipStatePayload } from '@xj/shared/protocol/messages';
import { create } from 'zustand';
import { conn, req } from '../game/actions';
import { renderPos } from '../net/prediction';
import { useUi } from '../state/store';
import { world } from '../state/world';
import { Window } from './Window';

const pack = loadConfigPack();
const useTacticalPanel = create<{ open: boolean }>(() => ({ open: false }));
const STATUS: Record<CraftMode, string> = {
  following: '跟随', attacking: '攻击', returning: '回收中', orbiting: '环绕', unlinked: '链路中断', berserk: '狂暴', deployed: '已投放',
};
const INTRUSION: Record<IntrusionEffect, string> = { disableModules: '瘫痪模块', breakLink: '切断链路', blockEnergy: '锁定能量' };

export const openTacticalSystems = (): void => useTacticalPanel.setState({ open: true });

export function hasTacticalSystems(st: ShipStatePayload): boolean {
  const root = world.me();
  const hull = root && pack.ships[root.snap.typeKey];
  const a = hull?.attributes;
  return !!(a?.droneBay || a?.hangarSlots || a?.deployBay || a?.hatchBay || a?.uavBay || hull?.class === 'dreadnought' || hull?.params?.innatePhaseEvadeCooldownS
    || st.modules.some((slot) => ['phaseBlink', 'trackingDisruptor', 'intrusionLink'].includes(pack.modules[slot.key]?.family)));
}

export async function craftShortcut(kind: 'launch' | 'attack' | 'follow' | 'recall'): Promise<void> {
  const st = useUi.getState().shipState;
  if (!st || !hasTacticalSystems(st)) return;
  if (kind === 'attack') {
    if (st.activeTarget != null) await req(MsgType.CraftOrder, { kind, targetId: st.activeTarget } satisfies CraftCommand);
  } else if (kind !== 'launch') await req(MsgType.CraftOrder, { kind } satisfies CraftCommand);
  else {
    const reply = await conn.request(MsgType.CraftQuery);
    if (!reply.ok) return;
    const status = reply.payload as CraftStatus;
    for (const stock of status.bay) {
      const type = pack.modules[stock.typeKey];
      const step = stock.kind === 'fighter' ? Math.min(stock.quantity, type?.params?.squadronMax ?? 6) : 1;
      const cap = stock.kind === 'fighter' ? status.fighterSquadrons : stock.kind === 'drone' ? status.droneLimit : stock.kind === 'uav' ? status.uavLimit : 1;
      for (let launched = 0; launched < cap && (launched + 1) * step <= stock.quantity; launched++) {
        if (!(await req(MsgType.CraftOrder, { kind, typeKey: stock.typeKey, quantity: step } satisfies CraftCommand)).ok) break;
      }
    }
  }
}

export function TacticalSystemsPanel({ ship }: { ship: ShipStatePayload }) {
  const open = useTacticalPanel((state) => state.open);
  const selected = useUi((state) => state.selectedId);
  const [status, setStatus] = useState<CraftStatus | null>(null);
  const [quantity, setQuantity] = useState(1);
  const [distance, setDistance] = useState(10);
  const [effect, setEffect] = useState<IntrusionEffect>('disableModules');
  useEffect(() => {
    if (!open) return;
    let mounted = true;
    const update = async () => {
      const reply = await conn.request(MsgType.CraftQuery);
      if (mounted && reply.ok) setStatus(reply.payload as CraftStatus);
    };
    void update();
    const id = window.setInterval(() => void update(), 2_000);
    return () => { mounted = false; window.clearInterval(id); };
  }, [open, ship.shipId]);
  if (!hasTacticalSystems(ship)) return null;

  const craft = async (command: CraftCommand) => {
    const result = await req(MsgType.CraftOrder, command);
    if (result.ok) setStatus(result.payload as CraftStatus);
  };
  const ability = (command: RouteAbility) => req(MsgType.RouteAbility, command);
  const targetId = ship.activeTarget;
  const blink = (slot: number, maxDistance: number) => {
    const root = world.me();
    if (!root) return;
    const target = selected == null ? null : world.entities.get(selected);
    const direction = target ? sub(renderPos(target.pred), renderPos(root.pred)) : root.pred.vel;
    if (!len(direction)) {
      useUi.getState().toast('选中一个目标或先让舰船移动');
      return;
    }
    void ability({ kind: 'blink', slot, direction, distanceM: Math.min(maxDistance, distance) * 1_000 });
  };
  const hull = pack.ships[world.me()?.snap.typeKey ?? ''];
  const siege = ship.tactical?.siegeStance;

  return <>
    <button type="button" className={open ? 'active' : ''} onClick={() => useTacticalPanel.setState({ open: !open })}>舰载战术</button>
    {open && <Window id="tactical-systems" title="舰载战术" def={{ x: -16, y: 310, w: 430, h: 335 }}
      extra={<button type="button" aria-label="关闭舰载战术" onPointerDown={(event) => event.stopPropagation()}
        onClick={() => useTacticalPanel.setState({ open: false })}>×</button>}>
      <div style={{ display: 'grid', gap: 8, padding: 10 }}>
        {status && <>
          <div className="row">
            <button type="button" disabled={targetId == null} onClick={() => targetId != null && void craft({ kind: 'attack', targetId })}>攻击目标 F</button>
            <button type="button" onClick={() => void craft({ kind: 'follow' })}>跟随 ⇧F</button>
            <button type="button" onClick={() => void craft({ kind: 'recall' })}>回收 ⇧R</button>
            <button type="button" className={status.aggression ? 'active' : ''} onClick={() => void craft({ kind: 'aggression', active: !status.aggression })}>
              {status.aggression ? '主动反击' : '被动'}
            </button>
          </div>
          {(status.bay.length > 0 || status.hatchLimit > 0) && <label>批量数量 <input type="number" min={1} max={150} value={quantity}
            onChange={(event) => setQuantity(Math.max(1, Math.min(150, Number(event.target.value) || 1)))} style={{ width: 58 }} /></label>}
          {status.bay.map((item) => {
            const type = pack.modules[item.typeKey];
            const required = item.kind === 'fighter' ? type?.params?.squadronMin ?? 3 : 1;
            const allowed = item.kind === 'fighter' ? type?.params?.squadronMax ?? 6 : item.kind === 'deployable' ? 1 : quantity;
            const count = Math.min(item.quantity, allowed, Math.max(required, quantity));
            return <div className="row" key={item.typeKey} draggable={count>=required} title="拖到太空放出，或使用放出按钮"
              onDragStart={e=>e.dataTransfer.setData('application/x-xj-craft',JSON.stringify({typeKey:item.typeKey,quantity:count}))}>
              <span data-acquire={item.typeKey}>{pack.names[item.typeKey] ?? item.typeKey} ×{item.quantity}</span>
              {!!type?.params?.regenPctPerMin && <span className="dim">每小时消耗一根燃料棒</span>}
              <button type="button" disabled={count < required} onClick={() => void craft({ kind: 'launch', typeKey: item.typeKey, quantity: count })}>
                {item.kind === 'deployable' ? '部署' : `放出 ${count}`}
              </button>
            </div>;
          })}
          {status.hatchLimit > 0 && <div className="row"><button type="button" disabled={status.biomass < (hull?.params?.subcraftBiomass ?? 20)}
            onClick={() => void craft({ kind: 'hatch', quantity: Math.min(quantity, status.hatchLimit) })}>孵化子舰</button><span>生物质 {status.biomass}</span></div>}
          {status.active.length > 0 && <table className="grid"><thead><tr><th>太空中</th><th>状态</th><th>血量</th><th /></tr></thead><tbody>
            {status.active.map((unit) => <tr key={unit.id}>
              <td data-acquire={unit.typeKey}>{pack.names[unit.typeKey] ?? (unit.kind === 'subcraft' ? '虫群子舰' : unit.typeKey)} ×{unit.count}</td>
              <td>{STATUS[unit.mode]}</td><td>{Math.round(unit.hp / Math.max(1, unit.maxHp) * 100)}%</td>
              <td><button type="button" onClick={() => void craft({ kind: 'recall', ids: [unit.id] })}>回收</button></td>
            </tr>)}
          </tbody></table>}
        </>}
        {hull?.params?.innatePhaseEvadeCooldownS && <button type="button" onClick={() => void ability({ kind: 'evade' })}>相位规避</button>}
        {hull?.class === 'dreadnought' && <button type="button" className={siege?.mode === 'deployed' ? 'active' : ''}
          disabled={siege?.mode === 'deploying' || siege?.mode === 'retracting'}
          onClick={() => void req(MsgType.SiegeStance, { enabled: !siege })}>
          {siege?.mode === 'deploying' || siege?.mode === 'retracting'
            ? `${siege.mode === 'deploying' ? '展开' : '收起'}中 · ${Math.max(0, Math.ceil(siege.readyAt - world.serverNow()))} 秒`
            : siege ? '收起炮击姿态' : '展开炮击姿态'}
        </button>}
        {ship.modules.map((slot) => {
          const type = pack.modules[slot.key];
          if (type?.family === 'phaseBlink') return <div className="row" key={slot.slot}>
            <label>瞬移距离（km） <input type="number" min={1} max={type.params?.rangeKm ?? 15} value={distance} style={{ width: 54 }}
              onChange={(event) => setDistance(Math.max(1, Number(event.target.value) || 1))} /></label>
            <button type="button" onClick={() => blink(slot.slot, type.params?.rangeKm ?? 15)}>相位瞬移</button>
          </div>;
          if (type?.family === 'trackingDisruptor') return <div className="row" key={slot.slot}>
            <span data-acquire={slot.key}>{pack.names[slot.key]}</span>
            <button type="button" onClick={() => void ability({ kind: 'fireControlMode', slot: slot.slot, mode: 'tracking' })}>干扰追踪</button>
            <button type="button" onClick={() => void ability({ kind: 'fireControlMode', slot: slot.slot, mode: 'range' })}>干扰射程</button>
          </div>;
          if (type?.family !== 'intrusionLink') return null;
          return <div className="row" key={slot.slot}>
            <select value={effect} onChange={(event) => setEffect(event.target.value as IntrusionEffect)}>
              {Object.entries(INTRUSION).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
            <button type="button" disabled={targetId == null} onClick={() => targetId != null && void ability({ kind: 'intrude', slot: slot.slot, targetId, effect })}>启动入侵</button>
          </div>;
        })}
      </div>
    </Window>}
  </>;
}
