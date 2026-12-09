import { useEffect, useState } from 'react';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { EntitySnapshot } from '@xj/shared/protocol/messages';
import { STRUCTURE_STATE_NAME } from '@xj/shared/structure/types';
import * as act from '../../game/actions';
import { useUi } from '../../state/store';
import { world } from '../../state/world';
import { dockDisabled, fmtDuration, structureMenu, structureTypeName, type StructureMenuEntry } from './structureLogic';
import { dockAtStructure, loadMyStructures, openStructureWindow, useStructures } from './structureState';

const pack = loadConfigPack();
const km = (m: number) => (m >= 1000 ? `${m / 1000} km` : `${m} m`);

/** 是不是本军团的建筑（按本军团建筑列表） */
export function useIsMine(snap: Pick<EntitySnapshot, 'structure'> | undefined): boolean {
  const id = snap?.structure?.structureId;
  return useStructures((s) => (id != null ? !!s.views[id] : false));
}

/** 执行建筑菜单项 */
export function runStructureAction(id: number, a: StructureMenuEntry['action'], dist?: number): void {
  const e = world.entities.get(id);
  switch (a) {
    case 'approach':
      void act.approach(id);
      break;
    case 'orbit':
      void act.orbit(id, dist);
      break;
    case 'align':
      void act.align(id);
      break;
    case 'warp':
      void act.warpTo(id, dist);
      break;
    case 'dock':
      void dockAtStructure(id);
      break;
    case 'lock':
      void act.lock(id);
      break;
    case 'unlock':
      void act.unlock(id);
      break;
    case 'manage':
      if (e?.snap.structure) openStructureWindow(e.snap.structure.structureId);
      break;
    case 'info':
      useUi.getState().set({ selectedId: id });
      break;
  }
}

/** 建筑的右键菜单（3.7 玩家建筑行）：接近、环绕 ▸、对准、跃迁至 ▸；停靠；锁定 / 解锁；管理；查看信息。 */
export function StructureMenu({ id, close }: { id: number; close: () => void }) {
  useUi((s) => s.tick);
  const st = useUi((s) => s.shipState);
  const [open, setOpen] = useState<string | null>(null);
  const e = world.entities.get(id);
  const mine = useIsMine(e?.snap);
  useEffect(() => {
    void loadMyStructures();
  }, []);
  if (!e) return null;
  const entries = structureMenu(e.snap, { mine, locked: !!st?.locks.some((l) => l.targetId === id), inSpace: !!st }, pack);
  const run = (x: StructureMenuEntry, d?: number) => {
    runStructureAction(id, x.action, d);
    close();
  };
  let lastGroup = entries[0]?.group;
  return (
    <>
      <div className="title">{e.snap.name}</div>
      {entries.map((x) => {
        const sep = x.group !== lastGroup;
        lastGroup = x.group;
        return (
          <div key={x.label}>
            {sep && <div style={{ borderTop: '1px solid var(--border)', margin: '2px 0' }} />}
            <div
              className="item"
              title={x.disabled ?? undefined}
              style={x.disabled ? { color: 'var(--text3)', cursor: 'default' } : undefined}
              onClick={() => {
                if (x.disabled) return;
                if (x.sub) setOpen(open === x.label ? null : x.label);
                else run(x);
              }}
            >
              <span>{x.label}</span>
              <span className="sub">{x.disabled ?? x.hint ?? ''}</span>
            </div>
            {open === x.label &&
              x.sub?.map((r) => (
                <div key={r} className="item" style={{ paddingLeft: 22 }} onClick={() => run(x, r)}>
                  <span>
                    {x.action === 'orbit' ? '环绕' : '跃迁至'} {r === 0 ? '0 m' : km(r)}
                  </span>
                </div>
              ))}
          </div>
        );
      })}
    </>
  );
}

/** 选中项面板里建筑的状态行和按钮（3.3 空间站 / 可停靠建筑：停靠；本军团的：管理） */
export function StructureSelectedInfo({ id }: { id: number }) {
  const e = world.entities.get(id);
  const mine = useIsMine(e?.snap);
  useEffect(() => {
    void loadMyStructures();
  }, []);
  const info = e?.snap.structure;
  if (!e || !info) return null;
  const t = pack.structureTypes[info.typeKey];
  const dockOff = dockDisabled(info, pack);
  const left = info.timerEndsAt != null ? (info.timerEndsAt - Date.now()) / 1000 : null;
  return (
    <div style={{ color: 'var(--text2)' }}>
      [{info.ownerTicker}] {structureTypeName(pack, info.typeKey)} ·{' '}
      <span style={{ color: info.state === 'online' ? 'var(--ok)' : info.state === 'lowPower' ? 'var(--danger)' : 'var(--warn)' }}>{STRUCTURE_STATE_NAME[info.state]}</span>
      {left != null && left > 0 && <span className="mono"> · 剩余 {fmtDuration(left)}</span>}
      {mine && <span style={{ color: 'var(--ok)' }}> · 本军团</span>}
      <span style={{ float: 'right', display: 'inline-flex', gap: 4 }}>
        {t?.functions.includes('dock') && (
          <button style={{ height: 22 }} disabled={!!dockOff} title={dockOff ?? ''} onClick={() => void dockAtStructure(id)}>
            停靠 D
          </button>
        )}
        {mine && (
          <button style={{ height: 22 }} onClick={() => openStructureWindow(info.structureId)}>
            管理
          </button>
        )}
      </span>
    </div>
  );
}
