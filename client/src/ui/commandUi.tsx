import { loadConfigPack } from '@xj/shared/config/pack';
import type { Attitude, SquadronInfo, TacticSkillState } from '@xj/shared/protocol/messages';
import * as act from '../game/actions';
import { findNearestEntity } from '../game/autoNav';
import { clearWaypointQueue } from '../command/waypoints';
import { useUi } from '../state/store';
import { world } from '../state/world';

const pack = loadConfigPack();
const ORDER: Record<string, string> = { idle: '待命', follow: '跟随', attack: '攻击', moveTo: '移动', retreat: '撤退' };
const ATT: Record<Attitude, string> = { aggressive: '激进', balanced: '均衡', cautious: '保守' };
const FORMATION: Record<NonNullable<SquadronInfo['formation']>, string> = { line: '线列', wedge: '楔形', sphere: '球形防御', spread: '散开' };
const SKILL: Record<TacticSkillState['skill'], { name: string; desc: string }> = {
  volley: { name: '齐射', desc: '10 秒内武器超载，伤害 +15%，不产生热量' },
  shieldPool: { name: '护盾聚合', desc: '15 秒内中队成员的护盾平均分摊' },
  ewSuppress: { name: '电子战压制', desc: '20 秒内电子战强度和射程 +40%（舰队里有电子战舰时才有用）' },
  emergencyWarp: { name: '紧急跃迁撤离', desc: '20 秒内对准时间 −50%，并让选中中队撤退' },
};

/** 技能按钮上的状态文字：未解锁 / 生效中 N 秒 / 冷却 N 秒 / 可用（纯函数，测试用） */
export function skillLabel(s: TacticSkillState, now: number): { text: string; usable: boolean } {
  if (!s.available) return { text: '未解锁', usable: false };
  if (s.activeUntil != null && s.activeUntil > now) return { text: `生效 ${Math.ceil(s.activeUntil - now)} 秒`, usable: false };
  if (s.readyAt > now) return { text: `冷却 ${Math.ceil(s.readyAt - now)} 秒`, usable: false };
  return { text: '可用', usable: true };
}

/** 兵力包含可用的舰数及已同步的血量。 */
function sideHp(ids: Iterable<number>) {
  let hp = 0;
  let ships = 0;
  let known = false;
  for (const id of ids) {
    ships++;
    const e = world.entities.get(id);
    if (!e?.hp) continue;
    known = true;
    hp += e.hp.shield + e.hp.armor + e.hp.structure;
  }
  return { hp, ships, known };
}

/** 顶部战况条：双方兵力对比（按总血量）、舰数。 */
export function BattleBar() {
  useUi((s) => s.tick);
  const docked = useUi((s) => s.location?.stationId != null);
  const squads = useUi((s) => s.squadrons);
  // 我方 = 自己中队所在的阵营（舰队战里防守方是 rival），默认 player
  const my = useUi.getState();
  const mySide = squads.find((s) => s.owner === my.characterId || s.canCommand)?.side ?? 'player';
  const mine = sideHp(squads.filter((s) => docked ? s.canCommand : s.side === mySide).flatMap((s) => s.shipIds));
  const foes = docked
    ? [...world.entities.values()].filter((e) => e.snap.kind === 'ship' && e.snap.standing === 'hostile').map((e) => e.snap.id)
    : squads.filter((s) => s.side !== mySide).flatMap((s) => s.shipIds);
  const foe = sideHp(foes);
  const total = Math.max(1, mine.hp + foe.hp);
  const returnToStrategy = async () => {
    if (!(await act.setStationCommand(false)).ok) return;
    const ui = useUi.getState();
    ui.set({ windows: { ...ui.windows, map: 'strategic' } });
  };
  return (
    <div className="battlebar">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ color: 'var(--ok)' }}>
          我方 {mine.ships} 艘{mine.known && foe.known ? ` · ${Math.round((100 * mine.hp) / total)}%` : ''}
        </span>
        {docked ? (
          <span>
            <span style={{ color: 'var(--text2)', marginRight: 8 }}>{squads.length ? '驻站指挥' : '正在接入战场'}</span>
            <button onClick={() => void act.setStationCommand(false)}>返回机库</button>
            <button onClick={() => void returnToStrategy()}>返回战略地图</button>
          </span>
        ) : <span style={{ color: 'var(--text2)' }}>指挥视角 · Tab 返回</span>}
        <span style={{ color: 'var(--danger)' }}>
          敌方 {foe.ships} 艘{mine.known && foe.known ? ` · ${Math.round((100 * foe.hp) / total)}%` : ''}
        </span>
      </div>
      <div className="bar">
        <div style={{ width: `${mine.known && foe.known ? (100 * mine.hp) / total : (100 * mine.ships) / Math.max(1, mine.ships + foe.ships)}%`, background: 'var(--ok)' }} />
        <div style={{ flex: 1, background: 'var(--danger)' }} />
      </div>
    </div>
  );
}

/** 左侧中队列表：单击选中，双击选中并把镜头移过去。 */
export function SquadList({ onFocus }: { onFocus: (ids: number[]) => void }) {
  useUi((s) => s.tick);
  const squads = useUi((s) => s.squadrons).filter((q) => q.canCommand || (q.owner != null && q.owner === world.myCharId));
  const sel = useUi((s) => s.cmdSelection);
  const groups = useUi((s) => s.groups);
  const groupOf = (id: number) =>
    Object.entries(groups)
      .filter(([, ids]) => ids.includes(id))
      .map(([g]) => g)
      .join(',');
  return (
    <div className="squadlist">
      <table className="grid">
        <thead>
          <tr>
            <th>中队</th>
            <th>舰型 × 数量</th>
            <th>血量</th>
            <th>指令</th>
            <th>组</th>
          </tr>
        </thead>
        <tbody>
          {squads.map((q) => {
            let hp = 0;
            let max = 0;
            for (const id of q.shipIds) {
              const e = world.entities.get(id);
              if (e?.hp && e.hpMax) {
                hp += e.hp.shield + e.hp.armor + e.hp.structure;
                max += e.hpMax.shield + e.hpMax.armor + e.hpMax.structure;
              }
            }
            return (
              <tr
                key={q.id}
                className={sel.includes(q.id) ? 'sel' : ''}
                onClick={(e) => {
                  const ui = useUi.getState();
                  ui.set({ cmdSelection: e.shiftKey ? [...new Set([...ui.cmdSelection, q.id])] : [q.id] });
                }}
                onDoubleClick={() => {
                  useUi.getState().set({ cmdSelection: [q.id] });
                  onFocus([q.id]);
                }}
              >
                <td>{q.name}</td>
                <td>
                  <span data-acquire={q.shipType}>{pack.names[q.shipType] ?? q.shipType} × {q.shipIds.length}</span>
                </td>
                <td className="mono" title={max ? '' : '舰船在同步范围外，跃迁过去才能看到血量'}>
                  {max ? `${Math.round((100 * hp) / max)}%` : '—'}
                </td>
                <td>
                  {ORDER[q.order.kind]} · {ATT[q.attitude]}
                </td>
                <td className="mono">{groupOf(q.id)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div style={{ padding: 6, color: 'var(--text3)', fontSize: 12 }}>
        左键/拖框选队 · 右键下令 · Shift+右键 路径队列 · Ctrl/Alt+数字 编组 · A 集火 · S 停船 · H 坚守
      </div>
    </div>
  );
}

/** 底部指挥面板：编队快捷组、RTS 指令（集火/停船/坚守/撤退）、交战态度、阵型与战术技能。 */
export function CommandPanel({ onFocus }: { onFocus?: (ids: number[]) => void }) {
  const docked = useUi((s) => s.location?.stationId != null);
  const sel = useUi((s) => s.cmdSelection);
  const squads = useUi((s) => s.squadrons);
  const groups = useUi((s) => s.groups);
  const current = squads.find((s) => s.id === sel[0])?.attitude;
  const formation = squads.find((s) => s.id === sel[0])?.formation ?? 'line';
  const skills = useUi((s) => s.tacticSkills);
  const now = useUi((s) => s.skillTime);
  const aliveSet = new Set(squads.map((s) => s.id));

  const attackNearest = () => {
    const foe = findNearestEntity((ent) => ent.snap.standing === 'hostile' && (ent.snap.kind === 'ship' || ent.snap.kind === 'structure'));
    if (!foe) return useUi.getState().toast('附近未发现敌对目标', 'info');
    clearWaypointQueue(sel);
    void act.commandOrder(sel, { kind: 'attack', targetId: foe.snap.id });
  };

  return (
    <div className="cmdpanel">
      <div className="cmd-groups" title="左键选中编队（双击聚焦），右键将当前所选中队保存为该编队">
        {[1, 2, 3, 4, 5].map((num) => {
          const ids = (groups[num] ?? []).filter((id) => aliveSet.has(id));
          return (
            <button
              key={num}
              type="button"
              className={ids.length && ids.every((id) => sel.includes(id)) ? 'active' : ''}
              onClick={() => ids.length && useUi.getState().set({ cmdSelection: ids })}
              onDoubleClick={() => {
                if (ids.length) {
                  useUi.getState().set({ cmdSelection: ids });
                  onFocus?.(ids);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                if (!sel.length) return;
                useUi.getState().set({ groups: { ...groups, [num]: [...sel] } });
                useUi.getState().toast(`已将 ${sel.length} 个中队编入 ${num} 号组`, 'info');
              }}
            >
              {num}组{ids.length ? `(${ids.length})` : ''}
            </button>
          );
        })}
      </div>
      <span style={{ color: 'var(--text2)' }}>已选 {sel.length} 队</span>
      <button disabled={!sel.length} title="攻击最近敌对目标（快捷键 A）" onClick={attackNearest}>
        集火(A)
      </button>
      <button
        disabled={!sel.length}
        title="立即停船并清空航点队列（快捷键 S）"
        onClick={() => {
          clearWaypointQueue(sel);
          void act.commandOrder(sel, { kind: 'idle' });
        }}
      >
        停船(S)
      </button>
      <button
        disabled={!sel.length}
        title="切为保守姿态并原地坚守（快捷键 H）"
        onClick={() => {
          clearWaypointQueue(sel);
          void act.setStance(sel, 'cautious');
          void act.commandOrder(sel, { kind: 'idle' });
        }}
      >
        坚守(H)
      </button>
      {(Object.keys(ATT) as Attitude[]).map((a) => (
        <button key={a} className={current === a ? 'active' : ''} disabled={!sel.length} onClick={() => void act.setStance(sel, a)}>
          {ATT[a]}
        </button>
      ))}
      <button
        disabled={!sel.length}
        onClick={() => {
          clearWaypointQueue(sel);
          void act.commandOrder(sel, { kind: 'retreat' });
        }}
      >
        撤退
      </button>
      {!docked && <button
        disabled={!sel.length || world.myShipId == null}
        onClick={() => world.myShipId != null && void act.commandOrder(sel, { kind: 'follow', shipId: world.myShipId })}
      >
        跟随我
      </button>}
      <span style={{ color: 'var(--text3)' }}>阵型</span>
      {(Object.keys(FORMATION) as NonNullable<SquadronInfo['formation']>[]).map((f) => (
        <button key={f} className={formation === f ? 'active' : ''} disabled={!sel.length} onClick={() => void act.setFormation(sel, f)}>
          {FORMATION[f]}
        </button>
      ))}
      <span style={{ color: 'var(--text3)' }}>战术技能</span>
      {skills.map((sk) => {
        const l = skillLabel(sk, now);
        return (
          <button key={sk.skill} disabled={!sel.length || !l.usable} title={SKILL[sk.skill].desc} onClick={() => void act.useTacticSkill(sel, sk.skill)}>
            {SKILL[sk.skill].name}
            <span style={{ color: 'var(--text3)', marginLeft: 4, fontSize: 11 }}>{l.text}</span>
          </button>
        );
      })}
    </div>
  );
}
