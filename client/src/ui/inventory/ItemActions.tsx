import { useEffect, useState, type ReactNode } from 'react';
import type { ItemView, LocationRef, ShipView } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { FittedSlots } from '@xj/shared/formulas/fitting';
import { getEntry } from '../acquisition/state';
import { MsgType } from '@xj/shared/protocol/messages';
import * as act from '../../game/actions';
import { ensureContainer, locKey, useInventory, type ContainerEntry, type Send } from '../../state/inventory';
import { itemWindowActions, runItemWindowAction, useUi } from '../../state/store';
import { fitToFirstSlot, normalizeSlots } from '../fitting/fittingLogic';
import { canStack, planDrop, runDrop, useDrag, type DropTarget } from './dragDrop';
import { QuantityDialog } from './QuantityDialog';
import { ConfirmDialog, InfoDialog, PopupMenu, factionName, type MenuEntry, type MenuState } from './widgets';
import { HOLD_LABELS } from './holdLabels';
import { repairOutcomeText, runRepair } from '../wallet/stationServices';
import { itemRepairTarget } from './itemRepair';
import { DeployDialog } from '../structure/DeployDialog';
import { kitDeployDisabled, kitTypeOf } from '../structure/structureLogic';
import { implantInstallDisabled, implantSpecOf, installImplant, NEURAL_SKILL, slotName } from '../skills/implantState';

const pack = loadConfigPack();

/** 查询：失败不弹提示（窗口里自己显示原因）。 */
export const query: Send = (t, p) => act.conn.request(t, p);
/** 操作：失败时 act.req 已在屏幕上方提示中文原因。 */
export const send: Send = (t, p) => act.req(t, p);

export const nameOf = (typeKey: string): string => pack.names[typeKey] ?? typeKey;
export const shipLabel = (s: ShipView): string => s.name || nameOf(s.typeKey);

const toast = (text: string, kind: 'error' | 'info' = 'info') => useUi.getState().toast(text, kind);

export function openWindow(k: 'inventory' | 'assets' | 'fitting'): void {
  const w = useUi.getState().windows;
  if (!w[k]) useUi.getState().set({ windows: { ...w, [k]: true } });
}

/** 数据版本：物品或舰船变化都要重新拉取容器。 */
export const useInvVersion = (): number => useUi((s) => s.dataVersion.inventory + s.dataVersion.ships);

/** 读取一个容器（按容器缓存，收到 DataChanged 或换了停靠站时重新拉取）。 */
export function useContainer(loc: LocationRef | null): ContainerEntry | null {
  const ver = useInvVersion();
  const station = useUi((s) => s.location?.stationId ?? null);
  const key = loc ? locKey(loc) : '';
  const entry = useInventory((s) => (key ? s.containers[key] : undefined));
  useEffect(() => {
    if (loc) ensureContainer(loc, ver, query, String(station));
  }, [key, ver, station]);
  return entry ?? null;
}

/** 当前停靠站里自己的当前座舰（从机库数据里找）。 */
export function activeShipHere(): ShipView | null {
  const st = useUi.getState().location?.stationId;
  if (st == null) return null;
  return useInventory.getState().containers[locKey({ kind: 'hangar', stationId: st })]?.view?.ships.find((s) => s.active) ?? null;
}

/** 换船（BoardShip）：成功后把界面状态的当前舰船改过来。 */
export async function boardShip(ship: ShipView): Promise<void> {
  const r = await act.boardShip(ship.id);
  if (r.ok) {
    useUi.getState().set({ shipId: ship.id });
    toast(`已换乘 ${shipLabel(ship)}`);
  }
}

/** 装配到当前舰船：打开装配窗口，并装到第一个可用槽位（规则与双击浏览器相同）。 */
export async function fitToCurrentShip(item: ItemView): Promise<void> {
  openWindow('fitting');
  const ship = activeShipHere();
  if (!ship) return toast('当前舰船不在这个空间站', 'error');
  const type = pack.ships[ship.typeKey];
  const r = await query(MsgType.FittingsQuery);
  if (!r.ok) return toast('读取装配失败', 'error');
  const slots = normalizeSlots(type, (r.payload as { slots: FittedSlots | null }).slots);
  const out = await fitToFirstSlot({ mode: 'real', ship: type, slots, shipId: ship.id, readOnly: null }, item.typeKey, item.id, pack, send);
  if (out.ok) toast(`已装上 ${nameOf(item.typeKey)}`);
  else if (out.reason) toast(out.reason, 'error');
}

type Dialog =
  | { kind: 'qty'; title: string; max: number; initial?: number; okText: string; onOk: (n: number) => void }
  | { kind: 'confirm'; title: string; text: ReactNode; okText: string; onOk: () => void; onCancel?: () => void }
  | ({ kind: 'info' } & Omit<React.ComponentProps<typeof InfoDialog>, 'onClose'>)
  /** M5：建筑套件部署（选星球、设施位、读条） */
  | { kind: 'deploy'; item: ItemView };

/**
 * 物品操作（仓库窗口、资产窗口共用）：右键菜单、数量框、销毁确认、查看信息、拖放。
 * 返回的 elements 要渲染在窗口里。
 */
export function useItemActions() {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);

  /** 维修确认框。ConfirmDialog 点“确认”时先调 onCancel 再调 onOk，所以取消的结果推迟到微任务，确认先落定。 */
  const confirmRepair = (text: string): Promise<boolean> =>
    new Promise((resolve) =>
      setDialog({
        kind: 'confirm',
        title: '维修舰船',
        text: `${text}，确认维修？`,
        okText: '维修',
        onOk: () => resolve(true),
        onCancel: () => queueMicrotask(() => resolve(false)),
      }),
    );

  /** 放下：按 planDrop 的结果发请求；Shift 拖动先弹数量框。 */
  const drop = async (target: DropTarget, shift: boolean): Promise<void> => {
    const d = useDrag.getState().drag;
    useDrag.getState().set(null);
    if (!d) return;
    const actions = planDrop(d, target, shift);
    for (const a of actions) if (a.kind === 'none' && a.reason) toast(a.reason, 'error');
    await runDrop(actions, send, (a) =>
      setDialog({
        kind: 'qty',
        title: `移动数量（${nameOf(d.kind === 'items' ? (d.items.find((i) => i.id === a.itemId)?.typeKey ?? '') : '')}）`,
        max: a.max,
        okText: '移动',
        onOk: (n) => void runDrop([{ kind: 'move', itemId: a.itemId, quantity: n >= a.max ? null : n, to: a.to }], send),
      }),
    );
  };

  const trash = (items: ItemView[]) => {
    if (!items.length) return;
    const text =
      items.length === 1 ? (
        <>
          确定销毁 <b>{nameOf(items[0].typeKey)}</b> × {items[0].quantity.toLocaleString()}？
        </>
      ) : (
        <>确定销毁选中的 {items.length} 堆物品？</>
      );
    setDialog({
      kind: 'confirm',
      title: '销毁物品',
      text: (
        <>
          {text}
          <div style={{ color: 'var(--danger)', marginTop: 6 }}>销毁后无法找回。</div>
        </>
      ),
      okText: '销毁',
      onOk: async () => {
        for (const it of items) if (!(await send(MsgType.ItemTrash, { itemId: it.id })).ok) break;
      },
    });
  };

  /** 物品右键菜单（3.7 物品行）。selected：当前多选（含被点的这堆时才算多选）。 */
  const itemMenu = (e: React.MouseEvent, item: ItemView, o: { siblings: ItemView[]; selected: ItemView[]; readOnly?: string | null }) => {
    e.preventDefault();
    e.stopPropagation();
    const ro = o.readOnly ?? null;
    const isShip = pack.items[item.typeKey]?.category === 'ship' || !!pack.ships[item.typeKey];
    const isModule = !!pack.modules[item.typeKey];
    const same = o.siblings.filter((s) => s.id !== item.id && canStack(s, item));
    const multi = o.selected.length > 1 && o.selected.some((s) => s.id === item.id);
    const entries: MenuEntry[] = [];
    if (multi) {
      const stackable = o.selected.filter((s) => s.id !== item.id && canStack(s, item));
      entries.push({
        group: 2,
        label: `合并选中的同类（${stackable.length + 1} 堆）`,
        disabled: ro ?? (stackable.length ? null : '选中的物品里没有可以和它合并的'),
        run: () => void send(MsgType.ItemStack, { targetId: item.id, sourceIds: stackable.map((s) => s.id) }),
      });
    }
    entries.push(
      {
        group: 2,
        label: '拆分…',
        disabled: ro ?? (item.quantity < 2 ? '数量只有 1，不能拆分' : null),
        run: () =>
          setDialog({
            kind: 'qty',
            title: `拆分 ${nameOf(item.typeKey)}（共 ${item.quantity.toLocaleString()}）`,
            max: item.quantity - 1,
            initial: Math.floor(item.quantity / 2),
            okText: '拆分',
            onOk: (n) => void send(MsgType.ItemSplit, { itemId: item.id, quantity: n }),
          }),
      },
      {
        group: 2,
        label: '合并全部同类',
        disabled: ro ?? (same.length ? null : '这个容器里没有其他同类堆叠'),
        run: () => void send(MsgType.ItemStack, { targetId: item.id, sourceIds: same.map((s) => s.id) }),
      },
    );
    if (isModule)
      entries.push({
        group: 2,
        label: '装配到当前舰船',
        disabled: ro ?? (activeShipHere() ? null : '当前舰船不在这个空间站'),
        run: () => void fitToCurrentShip(item),
      });
    if (kitTypeOf(item.typeKey, pack)) {
      const ui = useUi.getState();
      entries.push({
        group: 2,
        label: '部署…',
        disabled: ro ?? kitDeployDisabled(item, pack, { docked: ui.location?.stationId != null, shipId: ui.shipId }),
        run: () => setDialog({ kind: 'deploy', item }),
      });
    }
    if (item.typeKey === 'attribute_booster') {
      for (const [kind,type] of Object.entries(pack.boosters.types)) entries.push({
        group:2, label:`使用强化剂 · ${type.name} +${type.percent}%`, disabled:ro,
        run:async () => {
          const result = await act.req(MsgType.BoosterUse,{itemId:item.id,kind});
          if (result.ok) useUi.getState().toast(`${type.name}强化已生效`, 'info');
        },
      });
    }
    // 植入体（M4）：停靠时安装，装上拆不下，同槽位旧植入体销毁
    if (implantSpecOf(pack, item.typeKey)) {
      const ui = useUi.getState();
      entries.push({
        group: 2,
        label: '安装植入体',
        disabled: ro ?? implantInstallDisabled(pack, item, { dockedStationId: ui.location?.stationId ?? null, neuralLevel: ui.skillLevels[NEURAL_SKILL] ?? 0 }),
        run: () =>
          setDialog({
            kind: 'confirm',
            title: '安装植入体',
            text: (
              <>
                安装 <b>{nameOf(item.typeKey)}</b> 到{slotName(implantSpecOf(pack, item.typeKey)!.slot)}槽？
                <div style={{ color: 'var(--warn)', marginTop: 6 }}>装上后拆不下，该槽位原有的植入体会被销毁。</div>
              </>
            ),
            okText: '安装',
            onOk: async () => {
              await installImplant(pack, item);
            },
          }),
      });
    }
    if (isShip && item.packaged)
      entries.push({
        group: 2,
        label: '组装',
        disabled: ro ?? (item.location.kind === 'hangar' ? null : '先把打包的舰船移到机库'),
        run: () =>
          void send(MsgType.ShipAssemble, { itemId: item.id }).then((r) => r.ok && toast(`已组装 ${nameOf(item.typeKey)}，在机库舰船栏里`)),
      });
    entries.push(
      {
        group: 3,
        label: '查看信息',
        run: () =>
          setDialog({
            kind: 'info',
            typeKey: item.typeKey,
            instance: { ownerName: useUi.getState().characterName, createdAt: item.createdAt, bound: item.bound },
            extra: [
              ['数量', item.quantity.toLocaleString()],
              ['总体积', `${(item.quantity * item.unitVolume).toLocaleString()} m³`],
              ['位置', item.location.kind === 'hangar' ? '个人机库' : HOLD_LABELS[item.location.kind]],
              ['状态', [item.packaged ? '打包' : '', item.bound ? '绑定（不能交易）' : ''].filter(Boolean).join('、') || '—'],
            ],
          }),
      },
      // M2：只写窗口意图并打开窗口，具体操作在市场、合同、工业窗口里完成
      ...itemWindowActions(item, pack, multi ? o.selected.map((s) => s.id) : [item.id]).map(
        (a): MenuEntry => ({ group: 3, label: a.label, disabled: a.label === '查看市场详情' ? null : (ro ?? a.disabled), run: () => runItemWindowAction(a) }),
      ),
      ((): MenuEntry => {
        // 物品本身没有耐久：修理物品所在的舰船或本站的当前舰船，走停靠服务的收费维修流程
        const t = itemRepairTarget(item.location, useUi.getState().location?.stationId != null, activeShipHere()?.id ?? null);
        if ('disabled' in t) return { group: 3, label: '修理', disabled: t.disabled };
        return {
          group: 3,
          label: t.label,
          run: () =>
            void runRepair(act.conn.request.bind(act.conn), t.shipId, confirmRepair).then((r) => {
              const text = repairOutcomeText(r);
              if (text) toast(text, r.kind === 'error' ? 'error' : 'info');
            }),
        };
      })(),
      {
        group: 4,
        label: multi ? `销毁选中的 ${o.selected.length} 堆…` : '销毁…',
        disabled: ro,
        run: () => trash(multi ? o.selected : [item]),
        hint: 'Delete',
      },
    );
    entries.push(getEntry(item.typeKey));
    setMenu({ x: e.clientX, y: e.clientY, title: `${nameOf(item.typeKey)} × ${item.quantity.toLocaleString()}`, entries });
  };

  /** 机库里已组装舰船的右键菜单。 */
  const shipMenu = (e: React.MouseEvent, ship: ShipView, o: { openCargo?: (shipId: number) => void; readOnly?: string | null }) => {
    e.preventDefault();
    e.stopPropagation();
    const ro = o.readOnly ?? null;
    const damaged = ship.hp.shield < ship.hpMax.shield - 0.5 || ship.hp.armor < ship.hpMax.armor - 0.5 || ship.hp.structure < ship.hpMax.structure - 0.5;
    const entries: MenuEntry[] = [
      { group: 2, label: '设为当前舰船', disabled: ro ?? (ship.active ? '已经是当前舰船' : null), run: () => void boardShip(ship) },
      ...(o.openCargo ? [{ group: 2 as const, label: '打开货舱', run: () => o.openCargo!(ship.id) }] : []),
      {
        group: 2,
        label: '装配',
        disabled: ship.active ? null : '先设为当前舰船',
        run: () => openWindow('fitting'),
      },
      {
        group: 2,
        label: '修理',
        disabled: ro ?? (damaged ? null : '舰船没有受损'),
        // M2 收费维修：先报价，费用 > 0 时确认后扣费（与停靠服务“维修”同一流程）
        run: () =>
          void runRepair(act.conn.request.bind(act.conn), ship.id, confirmRepair).then((o) => {
            const text = repairOutcomeText(o);
            if (text) toast(text, o.kind === 'error' ? 'error' : 'info');
          }),
      },
      {
        group: 2,
        label: '打包',
        disabled: ro ?? (ship.active ? '当前驾驶的舰船不能打包，先换乘别的舰船' : damaged ? '舰船受损，先修理' : null),
        run: () => void send(MsgType.ItemRepackage, { shipId: ship.id }).then((r) => r.ok && toast(`${shipLabel(ship)} 已打包`)),
      },
      {
        group: 3,
        label: '查看信息',
        run: () =>
          setDialog({
            kind: 'info',
            typeKey: ship.typeKey,
            skin: ship.skin,
            title: ship.name ?? undefined,
            instance: { ownerName: useUi.getState().characterName, createdAt: ship.createdAt, mounted: ship.mounted ?? [] },
            extra: [
              ['外观', factionName(ship.skin)],
              ['当前血量', `${Math.round(ship.hp.shield)} / ${Math.round(ship.hp.armor)} / ${Math.round(ship.hp.structure)}`],
              ['状态', ship.active ? '当前舰船' : '停放'],
            ],
          }),
      },
    ];
    entries.push(getEntry(ship.typeKey));
    setMenu({ x: e.clientX, y: e.clientY, title: shipLabel(ship), entries });
  };

  const elements = (
    <>
      {menu && <PopupMenu menu={menu} onClose={() => setMenu(null)} />}
      {dialog?.kind === 'qty' && (
        <QuantityDialog title={dialog.title} max={dialog.max} initial={dialog.initial} okText={dialog.okText} onOk={dialog.onOk} onCancel={() => setDialog(null)} />
      )}
      {dialog?.kind === 'confirm' && (
        <ConfirmDialog
          title={dialog.title}
          text={dialog.text}
          okText={dialog.okText}
          danger
          onOk={dialog.onOk}
          onCancel={() => {
            dialog.onCancel?.();
            setDialog(null);
          }}
        />
      )}
      {dialog?.kind === 'deploy' && <DeployDialog item={dialog.item} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'info' && <InfoDialog {...dialog} onClose={() => setDialog(null)} />}
    </>
  );

  return { drop, trash, itemMenu, shipMenu, elements, busy: !!dialog };
}
