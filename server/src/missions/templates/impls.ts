import { SIGNAL_BANDS } from '@xj/shared/exploration/types';
import { dist, len, type Vec3 } from '@xj/shared/math/vec3';
import type { MissionStepView, MissionTier } from '@xj/shared/missions/types';
import type { StarMap } from '@xj/shared/world/starMap';
import { whereIs } from '../../asset/assetService';
import type { Queryable } from '../../db/db';
import { createItem } from '../../db/repos/itemRepo';
import type { ItemRow, ShipRow } from '../../db/rows';
import { pickExplorationSite } from '../../exploration/nativeThreats';
import type { GameServer } from '../../game';
import { SiteManager } from '../../space/site';
import type { StarSystem } from '../../space/starSystem';
import type { TaskRow } from '../repo';
import { DEFAULT_TEMPLATE, TEMPLATE_IMPLS, type TemplateCreateCtx, type TemplateImpl, type TemplateOutcome } from './index';
import { chooseMissionEnemies, missionEnemyName, missionEnemyWaves, type CombatMissionTemplate } from './nativeEncounter';

const pick = <T>(list: readonly T[], rng: () => number): T => list[Math.floor(rng() * list.length)];

/** 从某星系出发 max 跳内的星系（不进万象；first = 第一次做：只在本星系或 1 跳内、不经过低安） */
export function nearbySystems(map: StarMap, from: number, max: number, highOnly: boolean): { id: number; hops: number }[] {
  const out: { id: number; hops: number }[] = [{ id: from, hops: 0 }];
  const seen = new Set([from]);
  let frontier = [from];
  for (let h = 1; h <= max; h++) {
    const next: number[] = [];
    for (const s of frontier) {
      for (const g of map.systems[s].gateIds) {
        const d = map.gates[g].destSystemId;
        if (seen.has(d)) continue;
        seen.add(d);
        const sys = map.systems[d];
        if (map.regions[sys.regionId]?.zone === 'wanxiang') continue;
        if (highOnly && sys.band !== 'high') continue;
        next.push(d);
        out.push({ id: d, hops: h });
      }
    }
    frontier = next;
  }
  return out;
}

function targetSystem(ctx: TemplateCreateCtx, minHops = 0): { id: number; hops: number } {
  const k = ctx.game.pack.missionConstants;
  const first = !ctx.storyParams && ctx.tier === 1;
  const max = ctx.tier <= 2 ? (first ? 1 : k.lowTierJumps) : k.highTierJumps;
  const list = nearbySystems(ctx.game.map, ctx.systemId, max, ctx.tier <= 2).filter((s) => s.hops >= minHops);
  return list.length ? pick(list, ctx.rng) : { id: ctx.systemId, hops: 0 };
}

/** 目的地空间站：target 星系里的一座空间站（没有就退回出发站） */
function stationIn(map: StarMap, systemId: number, rng: () => number, fallback: number): number {
  const list = Object.values(map.stations).filter((s) => s.systemId === systemId && s.id !== fallback);
  return list.length ? pick(list, rng).id : fallback;
}

const stepsByProgress = (t: TaskRow, texts: string[]): MissionStepView[] => {
  const waves = t.params.waves as number | undefined;
  return texts.map((text, i) => ({
    text,
    done: i < t.step,
    ...(i === texts.length - 1 && waves ? { progress: { cur: Number(t.progress.wave ?? 0), max: waves } } : {}),
  }));
};

const randInt = (min: number, max: number, rng: () => number) => min + Math.floor(rng() * (max - min + 1));

// —— 战斗类：清剿、歼灭、守点、追缉（任务地点 = 只对接任务的人可见的信号点） ——

function combatTemplate(key: CombatMissionTemplate, o: { wavesOf: (ctx: TemplateCreateCtx) => number; withTarget?: boolean; holdRadius?: number }): TemplateImpl {
  return {
    create(ctx) {
      const location = ctx.storyLocation ?? { systemId: targetSystem(ctx).id };
      const plan = chooseMissionEnemies(ctx.game, location.systemId, ctx.tier, key, ctx.storyParams ?? {}, ctx.rng);
      const defenseSites = ctx.game.pack.missionTemplates.defend.targets ?? [];
      const target = typeof ctx.storyParams?.targetName === 'string'
        ? ctx.storyParams.targetName
        : key === 'defend' ? pick(defenseSites, ctx.rng) ?? '任务信标' : missionEnemyName(ctx.game, plan);
      return { params: { ...plan, waves: o.wavesOf(ctx), withTarget: !!o.withTarget, holdRadius: o.holdRadius ?? null }, location, target };
    },
    steps: stepsByProgress,
  };
}

TEMPLATE_IMPLS.clear = combatTemplate('clear', { wavesOf: (c) => randInt(c.game.pack.missionTemplates.clear.waves?.min ?? 2, c.game.pack.missionTemplates.clear.waves?.max ?? 4, c.rng) });
TEMPLATE_IMPLS.eliminate = combatTemplate('eliminate', { wavesOf: () => 1, withTarget: true });
TEMPLATE_IMPLS.pursue = combatTemplate('pursue', { wavesOf: () => 1, withTarget: true });
TEMPLATE_IMPLS.defend = combatTemplate('defend', {
  wavesOf: (c) => randInt(c.game.pack.missionTemplates.defend.waves?.min ?? 3, c.game.pack.missionTemplates.defend.waves?.max ?? 5, c.rng),
  holdRadius: 20_000,
});

// —— 护送（M4a 简化：船队不做实体，带它到目的地空间站停靠即完成，工程决定 9） ——

TEMPLATE_IMPLS.escort = {
  create(ctx) {
    const base = DEFAULT_TEMPLATE.create(ctx) as { target: string };
    const sys = targetSystem(ctx, 1);
    return { params: {}, location: { systemId: sys.id, stationId: stationIn(ctx.game.map, sys.id, ctx.rng, ctx.stationId) }, target: base.target };
  },
  steps: (t, texts) => texts.map((text, i) => ({ text, done: i < t.step })),
};

// —— 运输：补给运送、急件（势力货物放进出发站机库，送到目的站机库后点“交付”） ——

function transportTemplate(cargo: string, quantity: (tier: MissionTier) => number): TemplateImpl {
  return {
    create(ctx) {
      const base = DEFAULT_TEMPLATE.create(ctx) as { target: string };
      const sys = targetSystem(ctx, 1);
      const dest = stationIn(ctx.game.map, sys.id, ctx.rng, ctx.stationId);
      const qty = quantity(ctx.tier);
      const def = ctx.game.pack.missionTemplates[ctx.template];
      const perTier = def.deposit?.perTier?.[ctx.tier - 1];
      const deposit = perTier ?? Math.round((ctx.game.pack.items[cargo]?.basePrice ?? 0) * qty * (def.deposit?.cargoValueRate ?? 0));
      return { params: { cargo, quantity: qty, origin: ctx.stationId }, location: { systemId: sys.id, stationId: dest }, target: base.target, deposit };
    },
    steps: (t, texts) => texts.map((text, i) => ({ text, done: i < t.step })),
    async onAccept(game, q, t) {
      const now = game.now();
      await createItem(q, { typeKey: t.params.cargo as string, quantity: t.params.quantity as number, ownerId: t.character_id, locationType: 'hangar', locationId: t.params.origin as number, bound: true }, 'MISSION_CARGO', now);
      game.push(t.character_id, ['inventory']);
    },
    async onDeliver(game, q, t) {
      return consumeAt(game, q, t, t.params.cargo as string, t.params.quantity as number);
    },
  };
}
TEMPLATE_IMPLS.supply = transportTemplate('mission_supply_crate', (tier) => tier * 2);
TEMPLATE_IMPLS.express = transportTemplate('mission_express_parcel', () => 1);

/** 在目的站（或任务指定站）机库里扣掉指定物品并判定完成 */
async function consumeAt(game: GameServer, q: Queryable, t: TaskRow, typeKey: string, quantity: number): Promise<TemplateOutcome> {
  const station = (t.location?.stationId as number) ?? null;
  const pos = await whereIs(q, t.character_id);
  if (station == null || pos.docked !== station) return { result: 'none', code: 'NOT_DOCKED' };
  const rows = await q.query<ItemRow>(
    `select * from item where owner_id = $1 and location_type = 'hangar' and location_id = $2 and type_key = $3 order by id for update`,
    [t.character_id, station, typeKey],
  );
  const have = rows.reduce((s, r) => s + r.quantity, 0);
  if (have < quantity) return { result: 'none', code: 'INVALID_INPUT' };
  let left = quantity;
  for (const r of rows) {
    if (left <= 0) break;
    const n = Math.min(left, r.quantity);
    await game.assets.takeFrom(q, r, n, 'MISSION_CARGO', null, { type: 'mission', id: t.id });
    left -= n;
  }
  game.push(t.character_id, ['inventory']);
  return { result: 'complete' };
}

// —— 采集交付、交付制造品（在指定空间站点“交付”） ——

TEMPLATE_IMPLS.harvest = {
  create(ctx) {
    // 故事线指定了物品和方量（params.typeKey、quantityM3）时照用，否则按阶随机一种矿石
    const sp = ctx.storyParams;
    const fixed = typeof sp?.typeKey === 'string' && ctx.game.pack.items[sp.typeKey] ? sp.typeKey : null;
    const ores = Object.values(ctx.game.pack.items).filter((i) => i.category === 'ore' && i.basePrice <= 60 * ctx.tier);
    const ore = fixed ?? (ores.length ? pick(ores, ctx.rng) : Object.values(ctx.game.pack.items).find((i) => i.category === 'ore')!).key;
    const m3 = fixed && typeof sp?.quantityM3 === 'number' ? sp.quantityM3 : 2_000 * ctx.tier;
    const quantity = Math.round(m3 / Math.max(0.1, ctx.game.pack.items[ore].volume));
    return { params: { item: ore, quantity, m3 }, location: { systemId: ctx.systemId, stationId: ctx.stationId }, target: ctx.game.pack.names[ore] ?? ore };
  },
  steps: (t, texts) => texts.map((text, i) => ({ text, done: i < t.step })),
  onDeliver: (game, q, t) => consumeAt(game, q, t, t.params.item as string, t.params.quantity as number),
};

TEMPLATE_IMPLS.deliverGoods = {
  create(ctx) {
    const mods = Object.values(ctx.game.pack.modules).filter((m) => (m.grade ?? 'standard') === 'standard' && !m.faction && ctx.game.pack.recipes[m.key] && (ctx.game.pack.items[m.key]?.basePrice ?? 0) <= 20_000 * ctx.tier);
    const m = mods.length ? pick(mods, ctx.rng).key : Object.keys(ctx.game.pack.modules)[0];
    const quantity = ctx.tier;
    return { params: { item: m, quantity }, location: { systemId: ctx.systemId, stationId: ctx.stationId }, target: ctx.game.pack.names[m] ?? m };
  },
  steps: (t, texts) => texts.map((text, i) => ({ text, done: i < t.step })),
  onDeliver: (game, q, t) => consumeAt(game, q, t, t.params.item as string, t.params.quantity as number),
};

// —— 部署：把套件运到目标星系，在太空里静止读条后部署（M4 工程决定 9 立即完成；M5 工程决定 14 改为读条 60 秒，暂定） ——

/** 部署读条时长（s，暂定 60；可用 missionTemplates.deploy.params.deployReadS 覆盖） */
export const DEPLOY_READ_S = 60;
/** 读条期间离开起点超过这么远（m）或速度超过这么快（m/s）算移动，读条中断 */
const DEPLOY_DRIFT_M = 500;
const DEPLOY_MAX_SPEED = 5;

/** 读条中的部署（task.progress.deploying） */
interface Deploying {
  startedAt: number;
  itemId: number;
  pos: Vec3;
}

export function deployReadS(game: GameServer): number {
  const v = Number(game.pack.missionTemplates.deploy?.params?.deployReadS);
  return Number.isFinite(v) && v > 0 ? v : DEPLOY_READ_S;
}

TEMPLATE_IMPLS.deploy = {
  create(ctx) {
    const base = DEFAULT_TEMPLATE.create(ctx) as { target: string };
    const sys = targetSystem(ctx, 1);
    const kit = ctx.rng() < 0.5 ? 'mission_listening_kit' : 'mission_beacon_kit';
    return { params: { kit, origin: ctx.stationId }, location: { systemId: sys.id }, target: ctx.game.pack.names[kit] ?? base.target };
  },
  steps: (t, texts) => texts.map((text, i) => ({ text, done: i < t.step })),
  async onAccept(game, q, t) {
    await createItem(q, { typeKey: t.params.kit as string, quantity: 1, ownerId: t.character_id, locationType: 'hangar', locationId: t.params.origin as number, bound: true }, 'MISSION_CARGO', game.now());
    game.push(t.character_id, ['inventory']);
  },
};

/** 座舰当前位置和速度：在实时模拟里取实体，否则取库里的位置（速度按 0） */
function shipMotion(game: GameServer, ship: ShipRow): { pos: Vec3; speed: number } {
  const live = game.universe.locate(ship.id);
  if (live) return { pos: { ...live.ship.pos }, speed: len(live.ship.vel) };
  return { pos: { x: Number(ship.pos_x ?? 0), y: Number(ship.pos_y ?? 0), z: Number(ship.pos_z ?? 0) }, speed: 0 };
}

/** 角色在目标星系的太空里、套件在当前舰船货舱（itemId 不传：用货舱里的任务套件）；不满足返回错误码 */
async function deployCheck(q: Queryable, t: TaskRow, itemId: number): Promise<{ ship: ShipRow; kit: ItemRow } | { code: string }> {
  const pos = await whereIs(q, t.character_id);
  if (pos.docked != null || !pos.ship) return { code: 'MUST_BE_IN_SPACE' };
  if (pos.ship.system_id !== (t.location?.systemId as number)) return { code: 'INVALID_INPUT' };
  const [it] = itemId
    ? await q.query<ItemRow>(`select * from item where id = $1 and owner_id = $2 and location_type = 'cargo' and location_id = $3 for update`, [itemId, t.character_id, pos.ship.id])
    : await q.query<ItemRow>(`select * from item where type_key = $1 and owner_id = $2 and location_type = 'cargo' and location_id = $3 order by id limit 1 for update`, [
        t.params.kit,
        t.character_id,
        pos.ship.id,
      ]);
  if (!it || it.type_key !== t.params.kit) return { code: 'INVALID_INPUT' };
  return { ship: pos.ship, kit: it };
}

/**
 * 部署（MissionDeploy）：开始读条。角色在目标星系的太空里、套件在当前舰船货舱、舰船静止；
 * 记下起点和开始时刻，读条满 deployReadS 秒且一直静止时由任务巡视完成（finishDeploy 扣套件）。再次部署重新读条。
 */
export async function deployKit(game: GameServer, q: Queryable, t: TaskRow, itemId: number): Promise<TemplateOutcome> {
  const c = await deployCheck(q, t, itemId);
  if ('code' in c) return { result: 'none', code: c.code };
  const m = shipMotion(game, c.ship);
  if (m.speed > DEPLOY_MAX_SPEED) return { result: 'none', code: 'INVALID_INPUT' };
  const deploying: Deploying = { startedAt: game.now(), itemId: Number(c.kit.id), pos: m.pos };
  return { result: 'progress', progress: { deploying }, step: 1 };
}

/** 读条满：复核位置和套件，扣掉套件，任务完成 */
export async function finishDeploy(game: GameServer, q: Queryable, t: TaskRow): Promise<TemplateOutcome> {
  const d = t.progress.deploying as Deploying | null | undefined;
  if (!d) return { result: 'none' };
  const c = await deployCheck(q, t, d.itemId);
  if ('code' in c) return { result: 'progress', progress: { deploying: null }, step: 0 };
  await game.assets.takeFrom(q, c.kit, 1, 'MISSION_CARGO', null, { type: 'mission', id: t.id });
  game.push(t.character_id, ['inventory']);
  return { result: 'complete' };
}

// —— 巡视：每 5 秒检查进行中的任务（刷任务地点、守点范围、护送到站） ——

interface LiveSite {
  missionId: number;
  charId: number;
  systemId: number;
  siteId: number;
  beaconId: number;
  targetEntityId: number | null;
  withTarget: boolean;
}

export class MissionWatch {
  /** 星系里刷出的任务地点（不存库；星系卸载或重启后按 progress.wave 重刷） */
  private readonly live = new Map<number, LiveSite>();
  private readonly outsideSince = new Map<number, number>();

  constructor(
    private readonly game: GameServer,
    private readonly hooks: {
      outcome: (charId: number, missionId: number, o: TemplateOutcome) => Promise<unknown>;
      active: () => Promise<TaskRow[]>;
      /** 在任务事务里推进（部署读条满时扣套件；M5 任务 13） */
      run?: (charId: number, missionId: number, fn: (q: Queryable, t: TaskRow) => Promise<TemplateOutcome>) => Promise<unknown>;
    },
  ) {
    SiteManager.missionHook = (sys, siteId, kind, wave) => {
      const l = [...this.live.values()].find((x) => x.siteId === siteId && x.systemId === sys.layout.systemId);
      if (!l) return;
      if (kind === 'wave' && !l.withTarget) void this.game.track(this.hooks.outcome(l.charId, l.missionId, { result: 'progress', progress: { wave }, step: 1 }));
      if (kind === 'cleared') {
        this.live.delete(l.missionId);
        if (!l.withTarget) void this.game.track(this.hooks.outcome(l.charId, l.missionId, { result: 'complete' }));
      }
      if (kind === 'targetDown' && l.withTarget) void this.game.track(this.hooks.outcome(l.charId, l.missionId, { result: 'complete' }));
      if (kind === 'targetEscaped' && l.withTarget) void this.game.track(this.hooks.outcome(l.charId, l.missionId, { result: 'fail', reason: 'targetEscaped' }));
    };
  }

  /** 任务结束：移除任务信标和剩余敌人。 */
  end(missionId: number): void {
    const l = this.live.get(missionId);
    if (!l) return;
    this.live.delete(missionId);
    const sys = this.game.universe.systems.get(l.systemId);
    if (sys) sys.sites.removeMissionSite(sys, l.siteId);
  }

  async tick(): Promise<void> {
    const active = await this.hooks.active();
    const now = this.game.now();
    for (const t of active) {
      const base = (t.params.baseTemplate as string) ?? t.template;
      const s = this.game.sessions.get(t.character_id);
      const here = s?.shipId != null ? this.game.universe.locate(s.shipId) : null;
      const target = t.location?.systemId as number | undefined;
      // 故事线的简化目标：在目标星系停留 stayS 秒（M4a）
      if (t.params.stayS != null) {
        const inTarget = !!here && here.sys.layout.systemId === target;
        if (!inTarget) this.outsideSince.delete(t.id);
        else if (!this.outsideSince.has(t.id)) {
          this.outsideSince.set(t.id, now);
          await this.hooks.outcome(t.character_id, t.id, { result: 'progress', progress: {}, step: 1 });
        } else if (now - this.outsideSince.get(t.id)! >= Number(t.params.stayS) * 1000) {
          this.outsideSince.delete(t.id);
          await this.hooks.outcome(t.character_id, t.id, { result: 'complete' });
        }
        continue;
      }
      // 部署读条（M5）：一直在目标星系太空里静止，满时长完成；移动、停靠、离开星系中断
      if (base === 'deploy') {
        const d = t.progress.deploying as Deploying | null | undefined;
        if (d) await this.deployTick(t, d, now);
        continue;
      }
      // 护送：到目的站停靠即完成
      if (base === 'escort') {
        if (s?.dockedStationId != null && s.dockedStationId === (t.location?.stationId as number)) await this.hooks.outcome(t.character_id, t.id, { result: 'complete' });
        else if (here && here.sys.layout.systemId !== target && t.step < 1) await this.hooks.outcome(t.character_id, t.id, { result: 'progress', progress: {}, step: 1 });
        continue;
      }
      if (!t.params.waves || target == null) continue;
      // 战斗类：本人在目标星系里时刷任务地点
      const l = this.live.get(t.id);
      if (l && !this.game.universe.systems.get(l.systemId)?.sites.has(l.siteId)) this.live.delete(t.id);
      if (!this.live.has(t.id) && here && here.sys.layout.systemId === target) this.spawn(t, here.sys);
      // 守点：离开信标 20 km 超过 60 秒失败
      const site = this.live.get(t.id);
      if (site && here && here.sys.layout.systemId === target) {
        const targetEntityId = here.sys.sites.targetEntityIds(site.siteId)[0];
        if (targetEntityId != null && targetEntityId !== site.targetEntityId) {
          site.targetEntityId = targetEntityId;
          await this.hooks.outcome(t.character_id, t.id, { result: 'progress', progress: { targetEntityId }, step: Math.max(t.step, 1) });
        }
      }
      const radius = t.params.holdRadius as number | null;
      if (site && radius && here && here.sys.layout.systemId === target) {
        const b = here.sys.entities.get(site.beaconId);
        const out = b ? dist(b.pos, here.ship.pos) > radius : false;
        if (!out) this.outsideSince.delete(t.id);
        else if (!this.outsideSince.has(t.id)) this.outsideSince.set(t.id, now);
        else if (now - this.outsideSince.get(t.id)! > 60_000 && Number(t.progress.wave ?? 0) > 0) {
          this.outsideSince.delete(t.id);
          await this.hooks.outcome(t.character_id, t.id, { result: 'fail', reason: 'leftArea' });
        }
      }
    }
  }

  private async deployTick(t: TaskRow, d: Deploying, now: number): Promise<void> {
    const pos = await whereIs(this.game.db, t.character_id);
    const m = pos.ship && pos.docked == null ? shipMotion(this.game, pos.ship) : null;
    const still = !!m && pos.ship!.system_id === (t.location?.systemId as number) && dist(m.pos, d.pos) <= DEPLOY_DRIFT_M && m.speed <= DEPLOY_MAX_SPEED;
    if (!still) {
      await this.hooks.outcome(t.character_id, t.id, { result: 'progress', progress: { deploying: null }, step: 0 });
      this.game.notify(t.character_id, 'normal', '部署中断：读条期间要在目标星系的太空里保持静止');
      return;
    }
    if (now - d.startedAt < deployReadS(this.game) * 1000) return;
    if (this.hooks.run) await this.hooks.run(t.character_id, t.id, (q, tt) => finishDeploy(this.game, q, tt));
  }

  private spawn(t: TaskRow, sys: StarSystem): void {
    const planets = sys.layout.celestials.filter((c) => c.celestial === 'planet');
    const anchor = planets.length ? planets[t.id % planets.length].pos : sys.layout.spawn;
    const a = (t.id * 2.399) % (Math.PI * 2);
    const pos = (t.location?.pos as Vec3 | undefined) ?? { x: anchor.x + Math.cos(a) * 300_000, y: anchor.y, z: anchor.z + Math.sin(a) * 300_000 };
    // 已接下的旧剧情任务未存放敌人参数，从原章节补回再生成。
    const story = t.story_key && t.story_index != null ? this.game.pack.storylines[t.story_key]?.tasks[t.story_index] : undefined;
    const params = { ...story?.params, ...t.params };
    const base = (params.baseTemplate ?? t.template) as CombatMissionTemplate;
    const tier = t.tier as MissionTier;
    const plan = chooseMissionEnemies(this.game, sys.layout.systemId, tier, base, params, () => (t.id % 97) / 97);
    const waves = missionEnemyWaves(this.game, tier, Number(params.waves), plan);
    const withTarget = !!t.params.withTarget;
    const r = sys.sites.spawnMissionSite(sys, pos, {
      name: `任务地点：${(t.params.target as string) ?? ''}`,
      waves,
      tier,
      privateTo: t.character_id,
      startWave: Math.min(Number(t.progress.wave ?? 0), waves.length - 1),
      withTarget,
      targetName: typeof t.params.target === 'string' ? t.params.target : undefined,
    });
    this.live.set(t.id, { missionId: t.id, charId: t.character_id, systemId: sys.layout.systemId, ...r, targetEntityId: null, withTarget });
    void this.hooks.outcome(t.character_id, t.id, { result: 'progress', progress: { entityId: r.beaconId, targetEntityId: null }, step: Math.max(1, t.step) });
  }
}

// —— 探索类：侦测、取回、勘测（M4b，任务 12 下）——

/** 侦测：在目标星系放一个只对本人可见的信号，定位到 100% 即完成 */
TEMPLATE_IMPLS.detect = {
  create(ctx) {
    const location = ctx.storyLocation ?? { systemId: targetSystem(ctx).id };
    const story = ctx.storyParams;
    const tiers = (ctx.game.pack.missionTemplates.detect.params?.signalTierByMissionTier as number[] | undefined) ?? [1, 1, 2, 3, 4];
    const tier = typeof story?.signalTier === 'number' ? story.signalTier : (tiers[ctx.tier - 1] ?? 1);
    const band = SIGNAL_BANDS.find((b) => b === story?.band);
    const fixed = typeof story?.siteKey === 'string' ? ctx.game.pack.explorationSites[story.siteKey] : undefined;
    const tpl = fixed ?? pickExplorationSite(ctx.game, location.systemId, tier, ctx.rng, band) ?? Object.values(ctx.game.pack.explorationSites)[0];
    return { params: { siteKey: tpl.key, revealOnly: story?.revealOnly === true }, location, target: `${tpl.names?.[0] ?? '未知'}信号` };
  },
  steps: (t, texts) => texts.map((text, i) => ({ text, done: i < t.step })),
  async onAccept(game, q, t) {
    const { explorationOf } = await import('../../exploration/index');
    const id = await explorationOf(game).plantSignal(q, t.location!.systemId as number, t.params.siteKey as string, t.character_id, game.now(), game.now() + 7 * 86_400_000, t.params.revealOnly === true);
    return { params: { ...t.params, signalId: id } };
  },
};

/** 取回：放一个数据或遗迹站点信号，打开其中一个容器即完成 */
TEMPLATE_IMPLS.retrieve = {
  create(ctx) {
    const location = ctx.storyLocation ?? { systemId: targetSystem(ctx).id };
    const kinds = (ctx.game.pack.missionTemplates.retrieve.params?.siteKinds as string[] | undefined) ?? ['data', 'relic'];
    const wanted = ctx.storyParams?.siteKind;
    const kind = wanted === 'data' || wanted === 'relic' ? wanted : pick(kinds, ctx.rng);
    const tier = Math.max(1, Math.min(4, ctx.tier - (ctx.tier >= 3 ? 1 : 0)));
    const tpl = Object.values(ctx.game.pack.explorationSites).find((t) => t.kind === kind && t.tier === tier) ?? Object.values(ctx.game.pack.explorationSites).find((t) => t.kind === kind)!;
    const item = typeof ctx.storyParams?.itemName === 'string' ? ctx.storyParams.itemName : '任务物品';
    return { params: { siteKey: tpl.key, item }, location, target: tpl.names?.[0] ?? tpl.key };
  },
  steps: (t, texts) => texts.map((text, i) => ({ text, done: i < t.step })),
  async onAccept(game, q, t) {
    const { explorationOf } = await import('../../exploration/index');
    const id = await explorationOf(game).plantSignal(q, t.location!.systemId as number, t.params.siteKey as string, t.character_id, game.now(), game.now() + 7 * 86_400_000);
    return { params: { ...t.params, signalId: id } };
  },
};

/** 勘测：2～4 个无主区星系，各做一次全向扫描 */
TEMPLATE_IMPLS.survey = {
  create(ctx) {
    const cfg = (ctx.game.pack.missionTemplates.survey.params?.systems as { min: number; max: number } | undefined) ?? { min: 2, max: 4 };
    const n = randInt(cfg.min, cfg.max, ctx.rng);
    const far = nearbySystems(ctx.game.map, ctx.systemId, ctx.game.pack.missionConstants.highTierJumps + 3, false).filter((s) => ctx.game.map.systems[s.id].band === 'null');
    const pool = far.length >= n ? far : nearbySystems(ctx.game.map, ctx.systemId, 4, false).filter((s) => s.hops > 0);
    // 从随机起点顺序取 n 个（不依赖随机数能否取到不同的值）
    const start = Math.floor(ctx.rng() * pool.length);
    const ids = Array.from({ length: Math.min(n, pool.length) }, (_, i) => pool[(start + i) % pool.length].id);
    return { params: { systems: ids, quantity: ids.length }, location: { systemId: ids[0], systemIds: ids }, target: ctx.game.map.systems[ids[0]]?.name ?? '无主区' };
  },
  steps: (t, texts) => {
    const done = ((t.progress.scanned as number[]) ?? []).length;
    const max = ((t.params.systems as number[]) ?? []).length;
    return texts.map((text, i) => ({ text, done: i < t.step, ...(i === texts.length - 1 ? { progress: { cur: done, max } } : {}) }));
  },
};

/** 探索事件推进任务（missions/index 监听）：返回要推进的任务和结果 */
export function explorationOutcome(t: TaskRow, e: { kind: 'resolved'; signalId: number } | { kind: 'opened'; signalId: number } | { kind: 'scan'; systemId: number }): TemplateOutcome | null {
  const base = (t.params.baseTemplate as string) ?? t.template;
  if (base === 'detect' && e.kind === 'resolved' && Number(t.params.signalId) === e.signalId) return { result: 'complete' };
  if (base === 'retrieve' && e.kind === 'resolved' && Number(t.params.signalId) === e.signalId) return { result: 'progress', progress: {}, step: 1 };
  if (base === 'retrieve' && e.kind === 'opened' && Number(t.params.signalId) === e.signalId) return { result: 'complete' };
  if (base === 'survey' && e.kind === 'scan') {
    const want = (t.params.systems as number[]) ?? [];
    const got = new Set(((t.progress.scanned as number[]) ?? []).map(Number));
    if (!want.includes(e.systemId) || got.has(e.systemId)) return null;
    got.add(e.systemId);
    if (want.every((s) => got.has(s))) return { result: 'complete' };
    return { result: 'progress', progress: { scanned: [...got] }, step: 1 };
  }
  return null;
}
