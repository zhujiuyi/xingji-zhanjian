import { useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { Attitude, SquadronInfo, TacticSkillState } from '@xj/shared/protocol/messages';
import * as act from '../game/actions';
import { findNearestEntity } from '../game/autoNav';
import { clearWaypointQueue } from '../command/waypoints';
import { pushCommandPing, squadRoleMeta, useCmdMode } from '../command/feedback';
import { renderPos } from '../net/prediction';
import { iconUrl } from '../scene/assets';
import { useUi } from '../state/store';
import { world } from '../state/world';
import { view } from '../scene/GameView';

const pack = loadConfigPack();
const ORDER: Record<string, { label: string; icon: string; cls: string }> = {
  idle: { label: '待命', icon: '●', cls: 'st-idle' },
  follow: { label: '跟随', icon: '⇢', cls: 'st-follow' },
  attack: { label: '交战', icon: '⚔', cls: 'st-attack' },
  moveTo: { label: '行军', icon: '➔', cls: 'st-move' },
  retreat: { label: '撤退', icon: '↩', cls: 'st-retreat' },
};
const ATT: Record<Attitude, { label: string; tip: string }> = {
  aggressive: { label: '激进', tip: '主动追击视野内敌人，适合主力突击' },
  balanced: { label: '均衡', tip: '在射程内交战并保持阵型，通用推荐' },
  cautious: { label: '保守', tip: '不主动追击，优先保持安全距离与防线' },
};
const FORMATION: Record<NonNullable<SquadronInfo['formation']>, { label: string; icon: string; tip: string }> = {
  line: { label: '线列', icon: '═══', tip: '横向展开，适合全队火力齐射' },
  wedge: { label: '楔形', icon: '▲', tip: '锋矢突击，适合穿透敌方前排' },
  sphere: { label: '球防', icon: '◉', tip: '360° 抱团防空，保护后勤与旗舰' },
  spread: { label: '散开', icon: '⁘', tip: '拉开间距，减少范围爆炸与集火伤害' },
};
const SKILL: Record<TacticSkillState['skill'], { name: string; icon: string; desc: string }> = {
  volley: { name: '齐射', icon: '⚡', desc: '10 秒内武器超载，伤害 +15%，不产生热量' },
  shieldPool: { name: '护盾聚合', icon: '🛡', desc: '15 秒内中队成员的护盾平均分摊' },
  ewSuppress: { name: '电子战压制', icon: '◎', desc: '20 秒内电子战强度和射程 +40%（舰队里有电子战舰时生效）' },
  emergencyWarp: { name: '紧急撤离', icon: '↩', desc: '20 秒内对准时间 −50%，并让选中中队立即撤退' },
};

/** 技能按钮上的状态文字：未解锁 / 生效中 N 秒 / 冷却 N 秒 / 可用（纯函数，测试用） */
export function skillLabel(s: TacticSkillState, now: number): { text: string; usable: boolean } {
  if (!s.available) return { text: '未解锁', usable: false };
  if (s.activeUntil != null && s.activeUntil > now) return { text: `生效 ${Math.ceil(s.activeUntil - now)} 秒`, usable: false };
  if (s.readyAt > now) return { text: `冷却 ${Math.ceil(s.readyAt - now)} 秒`, usable: false };
  return { text: '可用', usable: true };
}

interface SideStats {
  hp: number;
  max: number;
  shield: number;
  shieldMax: number;
  armor: number;
  armorMax: number;
  structure: number;
  structureMax: number;
  ships: number;
  known: boolean;
}

/** 汇总一组舰船的三层血量与数量。 */
function sideStats(ids: Iterable<number>): SideStats {
  const r: SideStats = { hp: 0, max: 0, shield: 0, shieldMax: 0, armor: 0, armorMax: 0, structure: 0, structureMax: 0, ships: 0, known: false };
  for (const id of ids) {
    r.ships++;
    const e = world.entities.get(id);
    if (!e?.hp || !e.hpMax) continue;
    r.known = true;
    r.shield += e.hp.shield;
    r.shieldMax += e.hpMax.shield;
    r.armor += e.hp.armor;
    r.armorMax += e.hpMax.armor;
    r.structure += e.hp.structure;
    r.structureMax += e.hpMax.structure;
    r.hp += e.hp.shield + e.hp.armor + e.hp.structure;
    r.max += e.hpMax.shield + e.hpMax.armor + e.hpMax.structure;
  }
  return r;
}

function isOwnSquad(q: SquadronInfo): boolean {
  return q.canCommand || (q.owner != null && q.owner === world.myCharId);
}

/** 顶部战场态势总览条：双方兵力与三层状态、快捷全选/待命/居中与战略切换。 */
export function BattleBar({ onFocus }: { onFocus?: (ids: number[]) => void }) {
  useUi((s) => s.tick);
  const docked = useUi((s) => s.location?.stationId != null);
  const squads = useUi((s) => s.squadrons);
  const my = useUi.getState();
  const mySide = squads.find((s) => s.owner === my.characterId || s.canCommand)?.side ?? 'player';
  const ownSquads = squads.filter(isOwnSquad);
  const fightingCount = ownSquads.filter((s) => s.order.kind === 'attack').length;
  const idleCount = ownSquads.filter((s) => s.order.kind === 'idle').length;

  const mine = sideStats(squads.filter((s) => (docked ? s.canCommand : s.side === mySide)).flatMap((s) => s.shipIds));
  const foeIds = docked
    ? [...world.entities.values()].filter((e) => e.snap.kind === 'ship' && e.snap.standing === 'hostile').map((e) => e.snap.id)
    : squads.filter((s) => s.side !== mySide).flatMap((s) => s.shipIds);
  const foe = sideStats(foeIds);
  const total = Math.max(1, mine.hp + foe.hp);
  const mineShare = mine.known && foe.known ? (100 * mine.hp) / total : (100 * mine.ships) / Math.max(1, mine.ships + foe.ships);
  const myPct = Math.round(mineShare);
  const foePct = Math.max(0, 100 - myPct);

  const selectAllOwn = () => {
    const ids = ownSquads.map((s) => s.id);
    if (!ids.length) return;
    useUi.getState().set({ cmdSelection: ids });
    onFocus?.(ids);
  };
  const selectIdleOwn = () => {
    const ids = ownSquads.filter((s) => s.order.kind === 'idle').map((s) => s.id);
    if (!ids.length) return useUi.getState().toast('当前没有待命中队', 'info');
    useUi.getState().set({ cmdSelection: ids });
    onFocus?.(ids);
  };
  const recenter = () => {
    view.camera.cmdPan = { x: 0, y: 0, z: 0 };
  };
  const returnToStrategy = async () => {
    if (docked) {
      if (!(await act.setStationCommand(false)).ok) return;
    }
    const ui = useUi.getState();
    ui.set({ windows: { ...ui.windows, map: 'strategic' } });
  };
  const exitCommand = () => {
    if (docked) void act.setStationCommand(false);
    else {
      view.camera.targetBlend = 0;
      useCmdMode.getState().setMode(null);
      useUi.getState().set({ view: 'captain', tactical: false, cmdSelection: [] });
    }
  };

  return (
    <div className="battlebar rts-battlebar">
      <div className="rts-bb-top">
        <div className="rts-bb-side mine">
          <div className="rts-bb-head">
            <span className="rts-bb-title">我方战力</span>
            <b className="mono">{mine.ships} 艘</b>
            {mine.known && foe.known && <span className="rts-bb-pct mono">{myPct}%</span>}
          </div>
          <div className="rts-bb-sub">
            <span>{ownSquads.length} 队</span>
            {fightingCount > 0 && <span className="rts-tag-fight">交战 {fightingCount}</span>}
            {idleCount > 0 && <span className="rts-tag-idle">待命 {idleCount}</span>}
          </div>
        </div>

        <div className="rts-bb-center">
          <div className="rts-bb-actions">
            <button type="button" onClick={selectAllOwn} disabled={!ownSquads.length} title="全选我方全部中队（快捷键 F2）">
              全选(F2)
            </button>
            <button type="button" onClick={selectIdleOwn} disabled={!idleCount} title="选中未分配任务的待命中队（快捷键 F3）">
              待命(F3)
            </button>
            <button type="button" onClick={recenter} title="将战术镜头拉回战区中心（快捷键 Space）">
              居中
            </button>
            <button type="button" onClick={() => void returnToStrategy()} title="打开战略星图调度全局舰队">
              战略图
            </button>
            <button type="button" className="rts-bb-exit" onClick={exitCommand} title={docked ? '返回空间站机库' : '切回舰长第一视角（Tab）'}>
              {docked ? '回机库' : '退出(Tab)'}
            </button>
          </div>
        </div>

        <div className="rts-bb-side foe">
          <div className="rts-bb-head">
            {mine.known && foe.known && <span className="rts-bb-pct mono">{foePct}%</span>}
            <b className="mono">{foe.ships} 艘</b>
            <span className="rts-bb-title">敌方战力</span>
          </div>
          <div className="rts-bb-sub">
            <span>{foe.ships > 0 ? '敌军接战区' : '空域清净'}</span>
          </div>
        </div>
      </div>

      <div className="bar rts-bb-meter">
        <div className="rts-bb-fill-mine" style={{ width: `${mineShare}%` }} />
        <div className="rts-bb-fill-foe" style={{ flex: 1 }} />
      </div>
    </div>
  );
}

/** 左侧双栏可视化编队面板：支持「我方编队 / 敌方态势」切换、分层血条、舰船图标、一键全选与对敌一键集火。 */
export function SquadList({ onFocus }: { onFocus: (ids: number[]) => void }) {
  useUi((s) => s.tick);
  const allSquads = useUi((s) => s.squadrons);
  const sel = useUi((s) => s.cmdSelection);
  const groups = useUi((s) => s.groups);
  const [sideTab, setSideTab] = useState<'own' | 'foe'>('own');
  const [tierFilter, setTierFilter] = useState<'all' | 'light' | 'medium' | 'heavy'>('all');
  const [collapsed, setCollapsed] = useState(false);

  const mySide = allSquads.find(isOwnSquad)?.side ?? 'player';
  const ownSquads = allSquads.filter(isOwnSquad);
  const foeSquads = allSquads.filter((q) => !isOwnSquad(q) && q.side !== mySide);

  const list = (sideTab === 'own' ? ownSquads : foeSquads).filter((q) =>
    tierFilter === 'all' ? true : squadRoleMeta(q.shipType).tier === tierFilter,
  );

  const groupOf = (id: number) =>
    Object.entries(groups)
      .filter(([, ids]) => ids.includes(id))
      .map(([g]) => g);

  const focusFireSquad = (enemy: SquadronInfo) => {
    const ui = useUi.getState();
    let attackers = ui.cmdSelection;
    if (!attackers.length) {
      attackers = ownSquads.map((s) => s.id);
      if (!attackers.length) return ui.toast('当前没有可指挥的我方中队', 'info');
      ui.set({ cmdSelection: attackers });
    }
    const targetId = enemy.shipIds.find((id) => world.entities.has(id)) ?? enemy.shipIds[0];
    if (targetId == null) return;
    const ent = world.entities.get(targetId);
    if (ent) pushCommandPing('attack', renderPos(ent.pred), `集火 ${enemy.name}`);
    clearWaypointQueue(attackers);
    useCmdMode.getState().setMode(null);
    void act.commandOrder(attackers, { kind: 'attack', targetId });
    ui.toast(`已命令 ${attackers.length} 个中队集火「${enemy.name}」`, 'info');
  };

  if (collapsed) {
    return (
      <div className="squadlist rts-squadlist collapsed">
        <button type="button" className="rts-sq-expand" onClick={() => setCollapsed(false)}>
          ▶ 展开编队面板（我 {ownSquads.length} · 敌 {foeSquads.length}）
        </button>
      </div>
    );
  }

  return (
    <div className="squadlist rts-squadlist">
      <div className="rts-sq-head">
        <div className="rts-sq-tabs">
          <button type="button" className={sideTab === 'own' ? 'active' : ''} onClick={() => setSideTab('own')}>
            我方编队 ({ownSquads.length})
          </button>
          <button type="button" className={sideTab === 'foe' ? 'active foe' : 'foe'} onClick={() => setSideTab('foe')}>
            敌方态势 ({foeSquads.length})
          </button>
        </div>
        <button type="button" className="rts-sq-min" title="收起编队面板以获得更大战场视野" onClick={() => setCollapsed(true)}>
          ◀
        </button>
      </div>

      <div className="rts-sq-tools">
        {(['all', 'light', 'medium', 'heavy'] as const).map((tier) => (
          <button key={tier} type="button" className={tierFilter === tier ? 'active' : ''} onClick={() => setTierFilter(tier)}>
            {tier === 'all' ? '全部' : tier === 'light' ? '轻型' : tier === 'medium' ? '中型' : '主力'}
          </button>
        ))}
        {sideTab === 'own' && (
          <button
            type="button"
            style={{ marginLeft: 'auto' }}
            onClick={() => {
              const ids = list.map((q) => q.id);
              useUi.getState().set({ cmdSelection: ids });
            }}
          >
            全选
          </button>
        )}
      </div>

      <div className="rts-sq-cards">
        {!list.length && (
          <div className="rts-sq-empty">
            {sideTab === 'own' ? '当前空域暂无可指挥的我方中队。' : '当前探测范围内无敌方编队。'}
          </div>
        )}
        {list.map((q) => {
          const st = sideStats(q.shipIds);
          const role = squadRoleMeta(q.shipType);
          const ord = ORDER[q.order.kind] ?? ORDER.idle;
          const isSel = sideTab === 'own' && sel.includes(q.id);
          const shipIcon = iconUrl(pack.ships[q.shipType]?.model ?? q.shipType);
          const grps = sideTab === 'own' ? groupOf(q.id) : [];
          const hpPct = st.max > 0 ? Math.round((100 * st.hp) / st.max) : null;
          return (
            <div
              key={q.id}
              className={`rts-sq-card ${sideTab} ${isSel ? 'sel' : ''}`}
              onClick={(e) => {
                if (sideTab === 'own') {
                  const ui = useUi.getState();
                  ui.set({ cmdSelection: e.shiftKey || e.ctrlKey ? (sel.includes(q.id) ? sel.filter((x) => x !== q.id) : [...sel, q.id]) : [q.id] });
                } else {
                  onFocus([q.id]);
                }
              }}
              onDoubleClick={() => {
                if (sideTab === 'own') useUi.getState().set({ cmdSelection: [q.id] });
                onFocus([q.id]);
              }}
              onContextMenu={(e) => {
                if (sideTab === 'foe') {
                  e.preventDefault();
                  focusFireSquad(q);
                }
              }}
            >
              <div className="rts-sq-icon">
                {shipIcon ? <img src={shipIcon} alt="" width={28} height={28} /> : <span style={{ color: role.color }}>{role.glyph}</span>}
                <span className="rts-sq-role" style={{ color: role.color }}>{role.label}</span>
              </div>
              <div className="rts-sq-info">
                <div className="rts-sq-row1">
                  <span className="rts-sq-name" title={q.name}>{q.name}</span>
                  {grps.map((g) => (
                    <span key={g} className="rts-sq-grp mono">#{g}</span>
                  ))}
                  <span className={`rts-sq-ord ${ord.cls}`}>{ord.icon} {ord.label}</span>
                </div>
                <div className="rts-sq-row2">
                  <span className="rts-sq-hull" data-acquire={q.shipType}>
                    {pack.names[q.shipType] ?? q.shipType} × {q.shipIds.length}
                  </span>
                  <span className="mono rts-sq-pct">{hpPct != null ? `${hpPct}%` : '遥测外'}</span>
                </div>
                <div className="rts-sq-bars" title={hpPct != null ? `护盾 ${Math.round((100 * st.shield) / Math.max(1, st.shieldMax))}% · 装甲 ${Math.round((100 * st.armor) / Math.max(1, st.armorMax))}% · 结构 ${Math.round((100 * st.structure) / Math.max(1, st.structureMax))}%` : '超出同步范围'}>
                  <div className="rts-bar-track"><div className="rts-bar-s" style={{ width: `${st.shieldMax ? (100 * st.shield) / st.shieldMax : 0}%` }} /></div>
                  <div className="rts-bar-track"><div className="rts-bar-a" style={{ width: `${st.armorMax ? (100 * st.armor) / st.armorMax : 0}%` }} /></div>
                  <div className="rts-bar-track"><div className="rts-bar-h" style={{ width: `${st.structureMax ? (100 * st.structure) / st.structureMax : 0}%` }} /></div>
                </div>
              </div>
              {sideTab === 'foe' && (
                <button
                  type="button"
                  className="rts-sq-fire"
                  title="立即命令当前选中中队（未选时自动全选我军）集火该敌方编队"
                  onClick={(e) => {
                    e.stopPropagation();
                    focusFireSquad(q);
                  }}
                >
                  ⚔ 集火
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="rts-sq-foot">
        左键/拖框选队 · 右键下令 · 按住右键拖镜 · 方向键移镜 · 滚轮缩放
      </div>
    </div>
  );
}

/** 底部 4 分区星战 RTS 指挥台：编组区 / 核心指令区 / 姿态与阵型区 / 指挥官战术技能区。 */
export function CommandPanel({ onFocus }: { onFocus?: (ids: number[]) => void }) {
  const docked = useUi((s) => s.location?.stationId != null);
  const sel = useUi((s) => s.cmdSelection);
  const squads = useUi((s) => s.squadrons);
  const groups = useUi((s) => s.groups);
  const cmdMode = useCmdMode((s) => s.mode);
  const setCmdMode = useCmdMode((s) => s.setMode);
  const current = squads.find((s) => s.id === sel[0])?.attitude;
  const formation = squads.find((s) => s.id === sel[0])?.formation ?? 'line';
  const skills = useUi((s) => s.tacticSkills);
  const now = useUi((s) => s.skillTime);
  const aliveSet = new Set(squads.map((s) => s.id));
  const ownIds = squads.filter(isOwnSquad).map((s) => s.id);

  /** 若未选中任何我方中队，贴心自动选中全部我方中队，降低上手门槛。 */
  const ensureSel = (): number[] => {
    if (sel.length) return sel;
    if (ownIds.length) {
      useUi.getState().set({ cmdSelection: ownIds });
      return ownIds;
    }
    return [];
  };

  const attackNearest = () => {
    const targets = ensureSel();
    if (!targets.length) return useUi.getState().toast('当前没有可指挥的中队', 'info');
    if (cmdMode === 'attack') {
      setCmdMode(null);
      return;
    }
    const foe = findNearestEntity((ent) => ent.snap.standing === 'hostile' && (ent.snap.kind === 'ship' || ent.snap.kind === 'structure'));
    if (foe) {
      clearWaypointQueue(targets);
      pushCommandPing('attack', foe.snap.kind === 'ship' ? renderPos(foe.pred) : foe.snap.motion.pos, '集火最近敌军');
      void act.commandOrder(targets, { kind: 'attack', targetId: foe.snap.id });
    } else {
      setCmdMode('attack');
      useUi.getState().toast('集火模式：左键点击敌军目标下令（右键/Esc 取消）', 'info');
    }
  };

  const toggleMoveMode = () => {
    const targets = ensureSel();
    if (!targets.length) return useUi.getState().toast('当前没有可指挥的中队', 'info');
    setCmdMode(cmdMode === 'move' ? null : 'move');
  };

  return (
    <div className="cmdpanel rts-cmddeck">
      {cmdMode && (
        <div className={`rts-mode-banner ${cmdMode}`}>
          <span>
            {cmdMode === 'attack'
              ? '⚔ 集火点选模式：左键点击任意敌军编队或建筑立即集火（Shift 排队 · 右键或 Esc 取消）'
              : '➔ 行军点选模式：左键点击太空任意位置命令舰队前往（Shift 追加路径点 · 右键或 Esc 取消）'}
          </span>
          <button type="button" onClick={() => setCmdMode(null)}>取消</button>
        </div>
      )}

      <div className="rts-deck-sections">
        {/* 分区 1：编组 */}
        <div className="rts-deck-sec">
          <div className="rts-deck-lbl">
            <span>编组</span>
            <b className="mono">{sel.length}/{ownIds.length} 队</b>
          </div>
          <div className="rts-deck-row">
            {[1, 2, 3, 4, 5, 6].map((num) => {
              const ids = (groups[num] ?? []).filter((id) => aliveSet.has(id));
              return (
                <button
                  key={num}
                  type="button"
                  className={`rts-grp-btn ${ids.length && ids.every((id) => sel.includes(id)) ? 'active' : ''}`}
                  title="左键选组 · 双击聚焦 · 右键将当前选中存为该编组"
                  onClick={() => ids.length && useUi.getState().set({ cmdSelection: ids })}
                  onDoubleClick={() => {
                    if (ids.length) {
                      useUi.getState().set({ cmdSelection: ids });
                      onFocus?.(ids);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    if (!sel.length) return useUi.getState().toast('先选中中队再右键存组', 'info');
                    useUi.getState().set({ groups: { ...groups, [num]: [...sel] } });
                    useUi.getState().toast(`已将 ${sel.length} 个中队编入 ${num} 号组`, 'info');
                  }}
                >
                  {num}
                  {ids.length > 0 && <sub>{ids.length}</sub>}
                </button>
              );
            })}
          </div>
        </div>

        {/* 分区 2：核心指令 */}
        <div className="rts-deck-sec">
          <div className="rts-deck-lbl"><span>核心指令</span></div>
          <div className="rts-deck-row">
            <button type="button" className={`rts-act-btn danger ${cmdMode === 'attack' ? 'active' : ''}`} disabled={!ownIds.length} title="立即集火最近敌军，或进入点选集火模式（A）" onClick={attackNearest}>
              ⚔ 集火<em>A</em>
            </button>
            <button type="button" className={`rts-act-btn info ${cmdMode === 'move' ? 'active' : ''}`} disabled={!ownIds.length} title="左键点击太空指定行军位置（也可直接右键空地）" onClick={toggleMoveMode}>
              ➔ 移动
            </button>
            <button
              type="button"
              className="rts-act-btn"
              disabled={!sel.length}
              title="立即停船待命并清空航点队列（S）"
              onClick={() => {
                clearWaypointQueue(sel);
                setCmdMode(null);
                void act.commandOrder(sel, { kind: 'idle' });
              }}
            >
              ⏹ 停船<em>S</em>
            </button>
            <button
              type="button"
              className="rts-act-btn warn"
              disabled={!sel.length}
              title="切为保守姿态并原地坚守阵地（H）"
              onClick={() => {
                clearWaypointQueue(sel);
                setCmdMode(null);
                void act.setStance(sel, 'cautious');
                void act.commandOrder(sel, { kind: 'idle' });
              }}
            >
              🛡 坚守<em>H</em>
            </button>
            <button
              type="button"
              className="rts-act-btn"
              disabled={!sel.length}
              title="命令所选中队脱离接触并撤退（R）"
              onClick={() => {
                clearWaypointQueue(sel);
                setCmdMode(null);
                void act.commandOrder(sel, { kind: 'retreat' });
              }}
            >
              ↩ 撤退<em>R</em>
            </button>
            {!docked && (
              <button
                type="button"
                className="rts-act-btn"
                disabled={!sel.length || world.myShipId == null}
                title="命令所选中队跟随你的座舰护航"
                onClick={() => world.myShipId != null && void act.commandOrder(sel, { kind: 'follow', shipId: world.myShipId })}
              >
                ✈ 护航
              </button>
            )}
          </div>
        </div>

        {/* 分区 3：姿态与阵型 */}
        <div className="rts-deck-sec">
          <div className="rts-deck-lbl"><span>姿态与阵型</span></div>
          <div className="rts-deck-row">
            <div className="rts-seg">
              {(Object.keys(ATT) as Attitude[]).map((a) => (
                <button key={a} type="button" className={current === a ? 'active' : ''} disabled={!sel.length} title={ATT[a].tip} onClick={() => void act.setStance(sel, a)}>
                  {ATT[a].label}
                </button>
              ))}
            </div>
            <div className="rts-seg">
              {(Object.keys(FORMATION) as NonNullable<SquadronInfo['formation']>[]).map((f) => (
                <button key={f} type="button" className={formation === f ? 'active' : ''} disabled={!sel.length} title={`${FORMATION[f].label}：${FORMATION[f].tip}`} onClick={() => void act.setFormation(sel, f)}>
                  {FORMATION[f].icon} {FORMATION[f].label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* 分区 4：指挥官战术技能 */}
        {skills.length > 0 && (
          <div className="rts-deck-sec">
            <div className="rts-deck-lbl"><span>战术技能</span></div>
            <div className="rts-deck-row">
              {skills.map((sk) => {
                const l = skillLabel(sk, now);
                const activeNow = sk.activeUntil != null && sk.activeUntil > now;
                return (
                  <button
                    key={sk.skill}
                    type="button"
                    className={`rts-skill-btn ${l.usable ? 'ready' : ''} ${activeNow ? 'live' : ''}`}
                    disabled={!sel.length || !l.usable}
                    title={SKILL[sk.skill].desc}
                    onClick={() => void act.useTacticSkill(sel, sk.skill)}
                  >
                    <span>{SKILL[sk.skill].icon} {SKILL[sk.skill].name}</span>
                    <small className="mono">{l.text}</small>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
