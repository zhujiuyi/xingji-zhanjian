import { WARP_MIN_DISTANCE } from '@xj/shared/formulas/motion';
import { dist } from '@xj/shared/math/vec3';
import { loadStarMap } from '@xj/shared/world/starMap';
import * as act from './actions';
import { defaultFlightAction } from './flightDisplay';
import { setDestination } from '../map/routeActions';
import { renderPos } from '../net/prediction';
import { openWindowIntent, useUi } from '../state/store';
import { world, type WorldEntity } from '../state/world';

const map = loadStarMap();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 若当前停靠在空间站，先一键离站并等待进入太空（最多等 3.5 秒），实现单次点击即启航。 */
export async function ensureInSpace(): Promise<boolean> {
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
export async function autoRouteAndFly(destId: number, label: string): Promise<void> {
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
export function findNearestEntity(pred: (e: WorldEntity) => boolean, minDist = 0): WorldEntity | null {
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

/** 飞向当前星系内指定实体：按距离自动选择跃迁或接近/环绕/停靠，并同步选中目标方便观察。 */
export async function flyToEntity(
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
      useUi.getState().toast(`正在跃迁至「${e.snap.name}」，落地后再点停靠即可进站`, 'info');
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
  if (defaultFlightAction(targetId) === 'warp' || d >= WARP_MIN_DISTANCE) {
    await act.warpTo(targetId, 0);
    useUi.getState().toast(`正在跃迁至「${e.snap.name}」`, 'info');
  } else {
    await act.approach(targetId);
    useUi.getState().toast(`正在接近「${e.snap.name}」`, 'info');
  }
}

/**
 * 一键前往指定空间站（用于购买商品、提取远方库存等）：
 * - 已在该站：直接提示；
 * - 同星系：自动离站并直接跃迁/停靠目标空间站；
 * - 跨星系：自动设好航线、离站并开启自动驾驶沿途跳门。
 */
export async function autoNavigateToStation(stationId: number, stationName?: string): Promise<void> {
  const loc = useUi.getState().location;
  const st = map.stations[stationId];
  const label = stationName ?? st?.name ?? `空间站 ${stationId}`;
  if (loc?.stationId === stationId) {
    useUi.getState().toast(`你已停靠在「${label}」`, 'info');
    return;
  }
  if (st && loc?.systemId === st.systemId) {
    if (!(await ensureInSpace())) return;
    const ent = [...world.entities.values()].find(
      (e) => e.snap.celestial === 'station' && e.snap.staticId === stationId,
    );
    if (ent) {
      await flyToEntity(ent.snap.id, 'dock');
      return;
    }
  }
  await autoRouteAndFly(stationId, label);
}

/**
 * 一键前往采集目标（小行星带采矿、富矿带、冰带、气云或行星殖民地）：
 * - 跨星系：自动规划航线、离站并开启自动驾驶飞往目标星系；
 * - 同星系：自动离站并直接跃迁至最近小行星带/对应行星，或打开探索扫描提示扫描冰带/气云。
 */
export async function autoNavigateToGather(opts: {
  systemId: number;
  systemName: string;
  kind: 'ore' | 'richOre' | 'ice' | 'gas' | 'planet';
  planetId?: number;
  planetName?: string;
}): Promise<void> {
  const loc = useUi.getState().location;
  if (loc?.systemId !== opts.systemId) {
    await autoRouteAndFly(opts.systemId, `${opts.systemName}（采集星系）`);
    return;
  }
  if (opts.kind === 'planet') {
    if (opts.planetId != null && (await ensureInSpace())) {
      const planetEnt = [...world.entities.values()].find(
        (e) => e.snap.celestial === 'planet' && e.snap.staticId === opts.planetId,
      );
      if (planetEnt) {
        await flyToEntity(planetEnt.snap.id, 'auto');
      }
    }
    openWindowIntent('industry', { tab: 'colony' });
    useUi.getState().toast(`已抵达 ${opts.planetName ?? opts.systemName}，可在工业·殖民地页签建立开采设施`, 'info');
    return;
  }
  if (!(await ensureInSpace())) return;
  if (opts.kind === 'ore' || opts.kind === 'richOre') {
    const belt = findNearestEntity((e) => e.snap.celestial === 'asteroidBelt');
    if (belt) {
      await flyToEntity(belt.snap.id, 'auto');
      return;
    }
    useUi.getState().toast('本星系未发现小行星带，请查看探索或前往邻近采矿星系', 'info');
    return;
  }
  // 冰带与气云常以信号或太空点出现：若总览中可见直接跃迁，否则打开探索窗口扫描定位
  const site = findNearestEntity(
    (e) =>
      (e.snap.celestial === 'asteroidBelt' && opts.kind === 'ice') ||
      (e.snap.kind === 'beacon' && (e.snap.name.includes('冰') || e.snap.name.includes('气'))),
  );
  if (site) {
    await flyToEntity(site.snap.id, 'auto');
    return;
  }
  openWindowIntent('exploration');
  useUi.getState().toast(
    opts.kind === 'ice'
      ? `已在 ${opts.systemName} 太空就位，请扫描或选择本星系冰带前往采集`
      : `已在 ${opts.systemName} 太空就位，请用探针扫描定位气云后跃迁采集`,
    'info',
  );
}
