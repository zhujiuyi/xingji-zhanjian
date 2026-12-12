import { loadConfigPack } from '@xj/shared/config/pack';
import { TUTORIAL_EXERCISES, TUTORIAL_SERVER_KEYS, type LearningExercise } from '@xj/shared/missions/learning';
import type { MissionView, TutorialView } from '@xj/shared/missions/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { dist } from '@xj/shared/math/vec3';
import { WARP_MIN_DISTANCE } from '@xj/shared/formulas/motion';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from '../../game/actions';
import { defaultFlightAction } from '../../game/flightDisplay';
import { setDestination } from '../../map/routeActions';
import { renderPos } from '../../net/prediction';
import { openWindowIntent, useUi, type WindowKey } from '../../state/store';
import { world, type WorldEntity } from '../../state/world';
import { refreshMissions } from './missionsState';

const pack = loadConfigPack();
const map = loadStarMap();
const DELIVER_TEMPLATES = new Set(['supply', 'express', 'harvest', 'deliverGoods']);
const openWindow = (key: WindowKey) => {
  const ui = useUi.getState();
  ui.set({ windows: { ...ui.windows, [key]: true } });
};

export interface SmartTaskAction {
  /** 主操作按钮文字（如“自动前往 砺锋”“一键 5km 环绕”“打开市场购买”） */
  label: string;
  /** 清晰的大白话当前步骤指引 */
  hint: string;
  /** 按钮视觉强调级别 */
  tone?: 'gold' | 'primary' | 'default';
  /** 执行主操作 */
  run: () => Promise<void> | void;
  /** 可选次要快捷入口（例如采集/制造类任务同时提供“去市场购买”） */
  secondary?: { label: string; run: () => Promise<void> | void };
}

const sysName = (id?: number | null) => (id != null ? (map.systems[id]?.name ?? `星系 ${id}`) : '');
const stName = (id?: number | null) => (id != null ? (map.stations[id]?.name ?? `空间站 ${id}`) : '');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 若当前停靠在空间站，先一键离站并等待进入太空（最多等 3.5 秒），实现真正的单次点击启航。 */
async function ensureInSpace(): Promise<boolean> {
  if (useUi.getState().location?.stationId == null && world.me()) return true;
  useUi.getState().toast('正在离站进入太空…', 'info');
  const r = await act.undock();
  if (!r.ok) return false;
  for (let i = 0; i < 30; i++) {
    await sleep(120);
    if (useUi.getState().location?.stationId == null && world.me()) {
      await sleep(150);
      return true;
    }
  }
  return useUi.getState().location?.stationId == null;
}

/** 设定跨星系/空间站目的地，如在站内则自动离站，并立即开启自动驾驶沿途跳门前往。 */
async function autoRouteAndFly(destId: number, label: string): Promise<void> {
  const ok = await setDestination(destId);
  if (!ok) return;
  const inSpace = await ensureInSpace();
  if (!inSpace) {
    useUi.getState().toast(`已设好前往「${label}」的航线，请离站后开启自动驾驶`, 'info');
    return;
  }
  const enabled = await act.toggleAutopilot(true);
  if (enabled.ok) useUi.getState().toast(`已开启自动驾驶，正在前往「${label}」`, 'info');
}

/** 在当前星系找离自己最近的满足条件的太空实体。 */
function findNearest(pred: (e: WorldEntity) => boolean, minDist = 0): WorldEntity | null {
  const me = world.me();
  const myPos = me ? renderPos(me.pred) : null;
  let best: WorldEntity | null = null;
  let bestD = Infinity;
  for (const e of world.entities.values()) {
    if (e.snap.id === world.myShipId || !pred(e)) continue;
    const ep = e.snap.kind === 'ship' || e.snap.kind === 'wreck' ? renderPos(e.pred) : e.snap.motion.pos;
    const d = myPos ? Math.max(0, dist(myPos, ep) - e.snap.radius) : 0;
    if (d < minDist) continue;
    if (d < bestD) {
      bestD = d;
      best = e;
    }
  }
  return best;
}

/** 飞向当前星系内指定实体：按距离自动选择跃迁或接近/环绕/停靠，并同步选中目标方便玩家观察。 */
async function flyToEntity(
  targetId: number,
  mode: 'auto' | 'orbit' | 'dock' | 'warp10k' = 'auto',
  orbitM = 5000,
): Promise<void> {
  if (!(await ensureInSpace())) return;
  const e = world.entities.get(targetId);
  if (!e) {
    useUi.getState().toast('当前星系暂未加载该目标，请稍后再试', 'info');
    return;
  }
  useUi.getState().set({ selectedId: targetId, selectedBookmarkId: null });
  const me = world.me();
  const ep = e.snap.kind === 'ship' || e.snap.kind === 'wreck' ? renderPos(e.pred) : e.snap.motion.pos;
  const d = me ? Math.max(0, dist(renderPos(me.pred), ep) - e.snap.radius) : Infinity;

  if (mode === 'dock') {
    if (d >= WARP_MIN_DISTANCE) {
      await act.warpTo(targetId, 0);
      useUi.getState().toast(`正在跃迁至「${e.snap.name}」，落地后再点一次即可停靠`, 'info');
    } else {
      await act.dock(targetId);
      useUi.getState().toast(`正在自动停靠「${e.snap.name}」`, 'info');
    }
    return;
  }
  if (mode === 'warp10k') {
    await act.warpTo(targetId, 10_000);
    useUi.getState().toast(`正在跃迁至「${e.snap.name}」10 公里处`, 'info');
    return;
  }
  if (mode === 'orbit') {
    useUi.getState().set({ orbitRange: orbitM });
    if (d >= WARP_MIN_DISTANCE) {
      await act.warpTo(targetId, orbitM);
      useUi.getState().toast(`目标较远，先跃迁至「${e.snap.name}」附近`, 'info');
    } else {
      await act.orbit(targetId, orbitM);
      useUi.getState().toast(`已开始以 ${(orbitM / 1000).toFixed(0)} km 环绕「${e.snap.name}」`, 'info');
    }
    return;
  }
  // auto：远则跃迁，近则接近
  if (defaultFlightAction(targetId) === 'warp' || d >= WARP_MIN_DISTANCE) {
    await act.warpTo(targetId, 0);
    useUi.getState().toast(`正在跃迁至「${e.snap.name}」`, 'info');
  } else {
    await act.approach(targetId);
    useUi.getState().toast(`正在接近「${e.snap.name}」`, 'info');
  }
}

/** 自动返回当前星系最近空间站（在站内则直接提示已在站内）。 */
async function dockNearestStation(): Promise<void> {
  if (useUi.getState().location?.stationId != null) {
    useUi.getState().toast('你已经停靠在空间站内了', 'info');
    return;
  }
  const st = findNearest((e) => e.snap.celestial === 'station');
  if (!st) {
    useUi.getState().toast('本星系没有可停靠的 NPC 空间站，请打开星图前往邻近星系', 'info');
    return;
  }
  await flyToEntity(st.snap.id, 'dock');
}

/**
 * 为任意进行中的任务生成一键行动按钮与清晰指引。
 */
export function describeMissionAction(m: MissionView): SmartTaskAction {
  const base = m.baseTemplate ?? m.template;
  const loc = useUi.getState().location;
  const mLoc = m.location;
  const docked = loc?.stationId != null;

  // 1. 已达成交付条件
  if (m.canDeliver) {
    return {
      label: '一键交付领奖',
      hint: '任务条件已达成，点击立即交付并领取奖励。',
      tone: 'gold',
      run: async () => {
        if ((await act.req(MsgType.MissionDeliver, { missionId: m.id })).ok) {
          useUi.getState().toast('任务已交付！', 'info');
          void refreshMissions();
        }
      },
    };
  }

  // 2. 运输/急件第 1 步需要先去取货站装货
  if ((base === 'supply' || base === 'express') && mLoc?.originStationId != null && m.step === 0) {
    const originSt = map.stations[mLoc.originStationId];
    const originSysId = mLoc.originSystemId ?? originSt?.systemId;
    if (loc?.stationId === mLoc.originStationId) {
      return {
        label: '打开仓库装货',
        hint: '请打开仓库，把站内机库中的任务货箱拖入当前座舰货舱，再启航运往终点。',
        tone: 'primary',
        run: () => openWindow('inventory'),
      };
    }
    if (originSysId != null && loc?.systemId !== originSysId) {
      return {
        label: `自动前往取货星系 ${sysName(originSysId)}`,
        hint: `取货站「${stName(mLoc.originStationId)}」位于 ${sysName(originSysId)}，点击自动规划航线并自动驾驶前往。`,
        tone: 'gold',
        run: () => autoRouteAndFly(mLoc.originStationId!, stName(mLoc.originStationId)),
      };
    }
    const stEnt = [...world.entities.values()].find((e) => e.snap.celestial === 'station' && e.snap.staticId === mLoc.originStationId);
    return {
      label: '前往取货空间站',
      hint: `请停靠「${stName(mLoc.originStationId)}」并把机库里的任务货箱装上船。`,
      tone: 'gold',
      run: async () => {
        if (stEnt) await flyToEntity(stEnt.snap.id, 'dock');
        else await autoRouteAndFly(mLoc.originStationId!, stName(mLoc.originStationId));
      },
    };
  }

  // 3. 确定目标星系（勘测任务可能有多个星系）
  const targetSystemId =
    base === 'survey' && mLoc?.systemIds?.length
      ? (mLoc.systemIds.find((id) => id !== loc?.systemId) ?? mLoc.systemIds[0])
      : mLoc?.systemId;
  const targetStationId = mLoc?.stationId;

  // 4. 目标在其他星系 → 一键跨星系自动寻路
  if (targetSystemId != null && loc?.systemId !== targetSystemId) {
    const destId = targetStationId ?? targetSystemId;
    const destLabel = targetStationId != null ? `${sysName(targetSystemId)} · ${stName(targetStationId)}` : sysName(targetSystemId);
    return {
      label: docked ? `离站并自动前往 ${sysName(targetSystemId)}` : `自动前往 ${sysName(targetSystemId)}`,
      hint: `目标位于「${destLabel}」，点击一键规划航线并开启自动驾驶沿途跳门前往。`,
      tone: 'gold',
      run: () => autoRouteAndFly(destId, destLabel),
    };
  }

  // 5. 同星系：有明确太空信标/目标实体（清剿、歼灭、守点、追缉、护送、部署等）
  const waypointId = mLoc?.entityId ?? mLoc?.targetEntityId;
  if (waypointId != null && (base !== 'deploy' || m.step === 0)) {
    return {
      label: docked ? '离站并跃迁任务点' : '一键前往任务点',
      hint: docked ? '当前在空间站内，点击将自动离站并直接跃迁前往任务信号点。' : '点击自动选中任务地点并跃迁/接近现场。',
      tone: 'gold',
      run: () => flyToEntity(waypointId, 'auto'),
    };
  }

  // 6. 部署任务（在太空点击部署套件）
  if (base === 'deploy') {
    if (waypointId != null && loc?.stationId == null) {
      const e = world.entities.get(waypointId);
      const me = world.me();
      const d = e && me ? dist(renderPos(me.pred), e.snap.motion.pos) : Infinity;
      if (d > 25_000) {
        return {
          label: '跃迁至部署点',
          hint: '先跃迁到任务信标附近，到达后再点击部署套件。',
          tone: 'gold',
          run: () => flyToEntity(waypointId, 'auto'),
        };
      }
    }
    return {
      label: '一键部署套件',
      hint: '到达任务地点后，点击直接从货舱部署任务套件。',
      tone: 'gold',
      run: async () => {
        if ((await act.req(MsgType.MissionDeploy, { missionId: m.id, itemId: 0 })).ok) {
          useUi.getState().toast('任务套件已部署', 'info');
          void refreshMissions();
        }
      },
    };
  }

  // 7. 采集交付任务
  if (base === 'harvest') {
    const atDeliveryStation = targetStationId != null && loc?.stationId === targetStationId;
    if (atDeliveryStation) {
      return {
        label: '尝试交付任务',
        hint: '若所需矿石已在站内机库，点击即可交付；如矿石不足，可直接去市场购买或离站前往小行星带开采。',
        tone: 'gold',
        run: async () => {
          if ((await act.req(MsgType.MissionDeliver, { missionId: m.id })).ok) {
            useUi.getState().toast('任务已交付！', 'info');
            void refreshMissions();
          }
        },
        secondary: {
          label: '去市场买矿',
          run: () => openWindowIntent('market', { regionId: null }),
        },
      };
    }
    return {
      label: docked ? '离站前往小行星带开采' : '跃迁至最近小行星带',
      hint: '需要采集任务指定矿石（也可以直接去市场购买同种矿石运回目标站交付）。',
      tone: 'primary',
      run: async () => {
        if (!(await ensureInSpace())) return;
        const belt = findNearest((e) => e.snap.celestial === 'asteroidBelt');
        if (belt) await flyToEntity(belt.snap.id, 'auto');
        else useUi.getState().toast('本星系未找到小行星带，请查看星图前往邻近星系采矿或去市场购买', 'info');
      },
      secondary: {
        label: '打开市场',
        run: () => openWindowIntent('market', { regionId: null }),
      },
    };
  }

  // 8. 交付制造品任务
  if (base === 'deliverGoods') {
    if (targetStationId != null && loc?.stationId === targetStationId) {
      return {
        label: '打开市场购买成品',
        hint: '可直接在本站市场购买任务所需制造品放入机库，或在工业窗口自己生产；备齐后点「交付」即可。',
        tone: 'primary',
        run: () => openWindowIntent('market', { regionId: null }),
        secondary: {
          label: '打开工业制造',
          run: () => openWindowIntent('industry', { tab: 'manufacture' }),
        },
      };
    }
    if (targetStationId != null) {
      const stEnt = [...world.entities.values()].find((e) => e.snap.celestial === 'station' && e.snap.staticId === targetStationId);
      return {
        label: `前往交付站 ${stName(targetStationId)}`,
        hint: `需准备任务指定制造品并运至「${stName(targetStationId)}」机库交付（可直接去市场购买）。`,
        tone: 'gold',
        run: async () => {
          if (stEnt) await flyToEntity(stEnt.snap.id, 'dock');
          else await autoRouteAndFly(targetStationId, stName(targetStationId));
        },
        secondary: {
          label: '打开市场',
          run: () => openWindowIntent('market', { regionId: null }),
        },
      };
    }
  }

  // 9. 探索侦测 / 取回 / 勘测
  if (base === 'detect' || base === 'retrieve' || base === 'survey') {
    return {
      label: docked ? '离站并打开探索扫描' : '打开探索扫描器',
      hint: '在目标星系太空中使用探索窗口的全向扫描或发射探针定位信号点。',
      tone: 'primary',
      run: async () => {
        if (docked) await ensureInSpace();
        openWindowIntent('exploration');
      },
    };
  }

  // 10. 同星系需要停靠目标空间站交付（运输/急件/通用交付）
  if (targetStationId != null) {
    if (loc?.stationId === targetStationId) {
      return {
        label: DELIVER_TEMPLATES.has(base) ? '立即交付任务' : '查看任务详情',
        hint: '你已停靠在目标空间站，确认货箱在机库后点击交付即可完成任务。',
        tone: 'gold',
        run: async () => {
          if (DELIVER_TEMPLATES.has(base)) {
            if ((await act.req(MsgType.MissionDeliver, { missionId: m.id })).ok) {
              useUi.getState().toast('任务已交付！', 'info');
              void refreshMissions();
            }
          } else {
            openWindowIntent('missions', { tab: 'active', missionId: m.id });
          }
        },
      };
    }
    const stEnt = [...world.entities.values()].find((e) => e.snap.celestial === 'station' && e.snap.staticId === targetStationId);
    return {
      label: docked ? `离站前往 ${stName(targetStationId)}` : `停靠 ${stName(targetStationId)}`,
      hint: `点击自动跃迁并停靠本星系目标空间站「${stName(targetStationId)}」。`,
      tone: 'gold',
      run: async () => {
        if (stEnt) await flyToEntity(stEnt.snap.id, 'dock');
        else await autoRouteAndFly(targetStationId, stName(targetStationId));
      },
    };
  }

  // 兜底：打开任务详情
  return {
    label: '查看任务详情',
    hint: m.steps[m.step]?.text ?? '按任务步骤推进即可完成。',
    tone: 'default',
    run: () => openWindowIntent('missions', { tab: 'active', missionId: m.id }),
  };
}

/**
 * 为 22 步新手教程的每一步生成明确大白话指引 + 一键行动按钮。
 */
export function describeTutorialAction(
  t: TutorialView,
  activeMissions: MissionView[],
): SmartTaskAction & { canManualConfirm: boolean; stepKey: string } {
  const stepDef = pack.tutorial?.[t.step - 1];
  const key = stepDef?.key ?? '';
  const loc = useUi.getState().location;
  const docked = loc?.stationId != null;
  const exercise = (Object.keys(TUTORIAL_EXERCISES) as LearningExercise[]).find((ex) => TUTORIAL_EXERCISES[ex] === key);
  const canManualConfirm = !exercise && !!key && !TUTORIAL_SERVER_KEYS.includes(key) && key !== 'insurance';

  const acceptOrRunExercise = (ex: LearningExercise, acceptLabel: string, acceptHint: string): SmartTaskAction => {
    const running = activeMissions.find((m) => m.learningExercise === ex);
    if (running) {
      const inner = describeMissionAction(running);
      return {
        ...inner,
        hint: `练习任务已领取：${inner.hint}`,
      };
    }
    return {
      label: acceptLabel,
      hint: acceptHint,
      tone: 'gold',
      run: async () => {
        if (ex === 'courierLesson' && !docked) {
          useUi.getState().toast('补给运输需在空间站内领取，正在为你返回最近空间站…', 'info');
          await dockNearestStation();
          return;
        }
        const res = await act.conn.request(MsgType.MissionAccept, { learningExercise: ex });
        if (!res.ok) {
          useUi.getState().toast('暂时无法领取练习，请确认处于高安星系或已停靠高安空间站', 'info');
          return;
        }
        await refreshMissions();
        useUi.getState().toast('练习任务已领取，点「一键前往」即可出发！', 'info');
      },
    };
  };

  let base: SmartTaskAction;

  switch (key) {
    case 'wake':
      base = {
        label: '打开技能窗口',
        hint: '打开技能窗口熟悉技能队列后，点击「完成」即可推进。',
        tone: 'primary',
        run: () => openWindow('skills'),
      };
      break;

    case 'undock':
      base = {
        label: '一键离站起航',
        hint: '点击直接离开当前空间站进入太空（离站后自动推进下一步）。',
        tone: 'gold',
        run: async () => {
          await ensureInSpace();
        },
      };
      break;

    case 'orbit':
      base = {
        label: docked ? '离站并 5km 环绕目标' : '一键 5km 环绕附近目标',
        hint: '点击自动选中附近空间站/信标并以 5 公里环绕；开始环绕后点击「完成」即可。',
        tone: 'gold',
        run: async () => {
          if (!(await ensureInSpace())) return;
          const target =
            findNearest((e) => e.snap.kind === 'beacon') ??
            findNearest((e) => e.snap.celestial === 'station') ??
            findNearest((e) => e.snap.celestial === 'stargate' || e.snap.celestial === 'asteroidBelt' || e.snap.celestial === 'planet');
          if (!target) {
            useUi.getState().toast('附近暂未发现可环绕目标，请打开总览任选一个目标按 W 环绕', 'info');
            return;
          }
          await flyToEntity(target.snap.id, 'orbit', 5000);
        },
      };
      break;

    case 'warp':
      base = {
        label: docked ? '离站并跃迁小行星带' : '一键跃迁小行星带',
        hint: '点击自动选中本星系小行星带并跃迁至 10 公里外（落地后服务器自动推进）。',
        tone: 'gold',
        run: async () => {
          if (!(await ensureInSpace())) return;
          const belt =
            findNearest((e) => e.snap.celestial === 'asteroidBelt', WARP_MIN_DISTANCE) ??
            findNearest((e) => e.snap.celestial === 'planet' || e.snap.celestial === 'stargate' || e.snap.celestial === 'station', WARP_MIN_DISTANCE);
          if (!belt) {
            useUi.getState().toast('距离所有天体都太近（小于 150 km），请先在总览挑一个远处目标跃迁', 'info');
            return;
          }
          await flyToEntity(belt.snap.id, 'warp10k');
        },
      };
      break;

    case 'gate':
      base = {
        label: '自动规划邻星航线并启航',
        hint: '点击自动设定到相邻高安星系的航线并开启自动驾驶跳门；抵达邻星后再点一次即可自动返航完成！',
        tone: 'gold',
        run: async () => {
          const curId = useUi.getState().location?.systemId;
          const curSys = curId != null ? map.systems[curId] : undefined;
          if (!curSys) return;
          const neighbors = curSys.gateIds
            .map((gid) => map.gates[gid]?.destSystemId)
            .filter((id): id is number => id != null && !!map.systems[id]);
          // 优先挑非新手星系的高安邻居出去，如果当前不在新手星系则优先回新手星系
          const nextId = !curSys.isNewbie
            ? (neighbors.find((id) => map.systems[id].isNewbie) ?? neighbors.find((id) => map.systems[id].band === 'high') ?? neighbors[0])
            : (neighbors.find((id) => map.systems[id].band === 'high') ?? neighbors[0]);
          if (nextId == null) {
            useUi.getState().toast('当前星系没有可用星门', 'info');
            return;
          }
          await autoRouteAndFly(nextId, sysName(nextId));
        },
      };
      break;

    case 'dock':
      base = docked
        ? {
            label: '打开资产窗口',
            hint: '你已停靠空间站，点此打开「资产」查看各站存放物品，然后点「完成」。',
            tone: 'primary',
            run: () => openWindow('assets'),
          }
        : {
            label: '自动返回最近空间站',
            hint: '点击自动跃迁并停靠本星系最近空间站，进站后查看资产窗口即可。',
            tone: 'gold',
            run: () => dockNearestStation(),
          };
      break;

    case 'fit':
      base = docked
        ? {
            label: '打开舰船装配',
            hint: '在空间站打开装配窗，将教程赠送的武器装进座舰高槽后点击「完成」。',
            tone: 'primary',
            run: () => openWindow('fitting'),
          }
        : {
            label: '返回空间站进行装配',
            hint: '装配武器需在空间站内操作，点击自动返回最近空间站。',
            tone: 'gold',
            run: () => dockNearestStation(),
          };
      break;

    case 'range':
      base = acceptOrRunExercise('rangeLesson', '一键领取靶场练习', '点击领取靶场练习，随后按任务指引跃迁到靶场击毁 3 个靶机即可自动完成。');
      break;

    case 'firstFight':
      base = acceptOrRunExercise('firstFight', '一键领取战斗练习', '点击领取战斗练习，随后跃迁至战场击毁 3 艘劫掠艇即可自动完成并获赠驱逐舰「斧钺」。');
      break;

    case 'insurance': {
      const target = t.insurance;
      if (target?.state === 'insured') {
        base = {
          label: '提交并领回保费',
          hint: '已查到投保记录。提交后返还实付保费，最高为「斧钺」同档保费。',
          tone: 'gold',
          run: async () => {
            await act.req(MsgType.TutorialEvent, { event: 'insurance' });
            await refreshMissions();
          },
        };
      } else if (!target || target.state === 'missing') {
        base = !docked && world.me()?.snap.typeKey === 'axe_halberd'
          ? { label: '停靠后投保', hint: '你正在驾驶「斧钺」，停靠有保险服务的空间站后即可投保。', tone: 'gold', run: dockNearestStation }
          : {
              label: '查看个人资产',
              hint: '机库中未找到可投保的「斧钺」。请检查个人资产，或在空间站给其他可投保舰船购买保单。',
              run: () => openWindow('assets'),
            };
      } else if (loc?.stationId !== target.stationId) {
        const name = stName(target.stationId);
        base = {
          label: `前往${name}`,
          hint: `「斧钺」在「${name}」机库。${docked ? '点击后自动离站，' : '点击后'}前往该站并停靠。`,
          tone: 'gold',
          run: () => autoRouteAndFly(target.stationId, name),
        };
      } else if (target.state === 'packaged') {
        base = {
          label: '组装「斧钺」',
          hint: '「斧钺」已在本站机库。点击组装后可直接投保，当前座舰不变。',
          tone: 'primary',
          run: async () => {
            const r = await act.req(MsgType.ShipAssemble, { itemId: target.itemId });
            if (r.ok) useUi.getState().toast('「斧钺」已组装，可打开保险服务。', 'info');
            await refreshMissions();
          },
        };
      } else {
        const premium = Math.ceil(pack.ships.axe_halberd.basePrice * pack.insurance.tiers.standard.premiumRate);
        base = {
          label: '为「斧钺」投保',
          hint: `已组装。标准保费 ${premium.toLocaleString('zh-CN')} 币，确认投保后再提交任务。`,
          tone: 'primary',
          run: () => useUi.getState().set({ insuranceRequest: { stationId: target.stationId, shipId: target.shipId } }),
        };
      }
      break;
    }

    case 'wingmen':
      base = docked
        ? {
            label: '打开船坞雇佣僚舰',
            hint: '在有工业服务的空间站雇佣 2 艘梭镖组建舰队，雇佣后即可点「完成」。',
            tone: 'primary',
            run: () => openWindowIntent('military', { tab: 'hire' }),
          }
        : {
            label: '返回空间站雇佣僚舰',
            hint: '需停靠有工业服务的空间站，点击自动返回最近空间站。',
            tone: 'gold',
            run: () => dockNearestStation(),
          };
      break;

    case 'mine':
      base = docked
        ? {
            label: '打开仓库组装「掘蚁」',
            hint: '在机库组装采矿舰「掘蚁」并去装配窗装上采矿器（缺技能可点技能窗用训练点秒学），然后离站去小行星带采 1,000 m³ 矿石。',
            tone: 'primary',
            run: () => openWindow('inventory'),
            secondary: { label: '打开技能队列', run: () => openWindow('skills') },
          }
        : {
            label: '跃迁至小行星带采矿',
            hint: '跃迁到小行星带后，选中矿石并开启底部采矿器，采满 1,000 m³ 矿石即可。',
            tone: 'gold',
            run: async () => {
              const belt = findNearest((e) => e.snap.celestial === 'asteroidBelt');
              if (belt) await flyToEntity(belt.snap.id, 'auto');
              else useUi.getState().toast('本星系未找到小行星带', 'info');
            },
          };
      break;

    case 'refine':
      base = docked
        ? {
            label: '打开工业精炼',
            hint: '先把采来的矿石从船舱拖到站内机库，再打开工业窗口「精炼」页精炼即可。',
            tone: 'primary',
            run: () => openWindowIntent('industry', { tab: 'refine' }),
            secondary: { label: '打开仓库', run: () => openWindow('inventory') },
          }
        : {
            label: '返回空间站精炼',
            hint: '精炼矿石需在空间站内进行，点击自动返回最近空间站。',
            tone: 'gold',
            run: () => dockNearestStation(),
          };
      break;

    case 'manufacture':
      base = docked
        ? {
            label: '打开工业制造',
            hint: '打开工业窗口「制造」页，选中教程发放的标准弹药箱蓝图拷贝，开工制造 1 批即可。',
            tone: 'primary',
            run: () => openWindowIntent('industry', { tab: 'manufacture' }),
          }
        : {
            label: '返回空间站制造',
            hint: '制造需在空间站内开工，点击自动返回最近空间站。',
            tone: 'gold',
            run: () => dockNearestStation(),
          };
      break;

    case 'sell':
      base = {
        label: '打开市场出售矿物',
        hint: '打开市场窗口或右键机库里的精炼矿物选「在市场出售」，卖掉任意多余矿物即可。',
        tone: 'primary',
        run: () => openWindowIntent('market', { regionId: null }),
        secondary: { label: '打开仓库', run: () => openWindow('inventory') },
      };
      break;

    case 'buyOrder':
      base = {
        label: '打开市场挂买单',
        hint: '在市场任选一件便宜物品点击「挂买单」（若本站没有卖单，将范围设为“全星域”即可下单）。',
        tone: 'primary',
        run: () => openWindowIntent('market', { regionId: null }),
      };
      break;

    case 'courier':
      base = acceptOrRunExercise('courierLesson', docked ? '领取补给运输练习' : '返回空间站领取运输', '在高安空间站领取补给运输，把训练货箱拖入座舰货舱后，再点任务「自动前往」送达交付。');
      break;

    case 'scan':
      base = {
        label: docked ? '离站并打开探索扫描' : '打开探索做全向扫描',
        hint: '在太空中打开「探索」窗口，点击一次「全向扫描」即可自动完成并获赠探索装备。',
        tone: 'gold',
        run: async () => {
          if (docked) await ensureInSpace();
          openWindowIntent('exploration');
        },
      };
      break;

    case 'probe':
      base = docked
        ? {
            label: '打开装配装探针发射器',
            hint: '先在装配窗给启程装上「探针发射器」，再离站打开探索窗口发射探针定位教程数据站点。',
            tone: 'primary',
            run: () => openWindow('fitting'),
          }
        : {
            label: '打开探索发射探针',
            hint: '在探索窗口发射探针并逐步缩小扫描半径，将教程数据站点信号定位到 100% 即可自动完成。',
            tone: 'gold',
            run: () => openWindowIntent('exploration'),
          };
      break;

    case 'decode':
      base = {
        label: '打开探索 / 技能窗口',
        hint: '先在技能窗学「数据破译 1 级」并装破译模块，再从探索窗口跃迁到数据站点，靠近容器 2.5 km 内完成解码。',
        tone: 'primary',
        run: () => openWindowIntent('exploration'),
        secondary: { label: '打开技能', run: () => openWindow('skills') },
      };
      break;

    case 'restore':
      base = {
        label: '打开探索 / 技能窗口',
        hint: '先学「遗迹复原 1 级」并换装遗迹勘测模块，再用探针定位遗迹站点并靠近容器完成复原。',
        tone: 'primary',
        run: () => openWindowIntent('exploration'),
        secondary: { label: '打开技能', run: () => openWindow('skills') },
      };
      break;

    case 'oath':
      base = docked
        ? {
            label: '打开代理人完成宣誓',
            hint: '回到克隆基地空间站后，在任务窗口「代理人」页完成宣誓效忠即可毕业领取巡洋舰和探索舰！',
            tone: 'gold',
            run: () => openWindowIntent('missions', { tab: 'agents' }),
          }
        : {
            label: '返回空间站完成宣誓',
            hint: '点击自动返回空间站，随后在任务窗口「代理人」页完成宣誓即可毕业！',
            tone: 'gold',
            run: () => dockNearestStation(),
          };
      break;

    default:
      base = {
        label: '打开任务详情',
        hint: t.text,
        tone: 'default',
        run: () => openWindowIntent('missions', { tab: 'tutorial' }),
      };
  }

  return { ...base, canManualConfirm, stepKey: key };
}
