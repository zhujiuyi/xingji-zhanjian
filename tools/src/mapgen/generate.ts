import { createHash } from 'node:crypto';
import { FACTIONS, type FactionKey } from '@xj/shared/config/types';
import { AU } from '@xj/shared/formulas/motion';
import { dist, norm, sub, type Vec3 } from '@xj/shared/math/vec3';
// 只引类型：starMap.ts 会静态引入 shared/generated/starMap.json，而它正是由本工具链生成的
import type {
  BeltDef,
  ChokeKind,
  GateDef,
  PlanetDef,
  RegionDef,
  StarMap,
  StationDef,
  SystemDef,
  ZoneKind,
} from '@xj/shared/world/starMap';
import { connectTemplate, TopologyError, type Topology } from './connect';
import { generateContent, type SystemContent } from './content';
import { rotateQ } from './geom';
import { Namer, pinyinInitials, type QuadrantNames, type SystemNaming } from './naming';
import { TEMPLATE_ROLES, type ContentKind, type MapGenParams, type TemplateRole } from './params';
import { makePlacer, sampleTemplate } from './place';
import { pick, subRng, uniform } from './rng';
import { validateStarMap } from './validate';

export const ID_BASE = {
  region: 10_000_000,
  system: 30_000_000,
  planet: 40_000_000,
  gate: 50_000_000,
  station: 60_000_000,
  belt: 70_000_000,
} as const;

export class MapGenError extends Error {}

/** 星图方向 → 星系内方向。必须与 shared/src/world/starMap.ts 的 mapDirToLocal 一致（测试里核对）。 */
export const toLocalDir = (d: Vec3): Vec3 => ({ x: d.x, y: d.z, z: -d.y });

const WILD_ROLES: TemplateRole[] = ['nearA', 'nearB', 'deepA', 'deepB'];
const FIEF_ROLES: TemplateRole[] = ['heartland', 'cwBorder', 'ccwBorder', 'frontier'];

function zoneOf(role: TemplateRole): ZoneKind {
  if (role === 'core') return 'core';
  if (role === 'nearA' || role === 'nearB') return 'nearWild';
  if (role === 'deepA' || role === 'deepB') return 'deepWild';
  return 'fief';
}

/** 星图版本 = 内容哈希（不含 version 字段本身），8 位十六进制。 */
export function computeMapVersion(map: StarMap): string {
  return createHash('sha256')
    .update(JSON.stringify({ ...map, version: '' }))
    .digest('hex')
    .slice(0, 8);
}

/** 拓扑（撒点 + 连门），同一种子内最多重试 20 次（随机数流是确定的）。 */
function buildTopology(params: MapGenParams, seed: number): Topology {
  const rng = subRng(seed, 1);
  let last = '';
  for (let t = 0; t < 20; t++) {
    const placer = makePlacer(params, rng);
    const nodes = sampleTemplate(params, placer);
    if (!nodes) {
      last = '撒点失败';
      continue;
    }
    try {
      return connectTemplate(params, nodes, rng);
    } catch (e) {
      if (!(e instanceof TopologyError)) throw e;
      last = e.message;
    }
  }
  throw new MapGenError(`种子 ${seed} 拓扑生成失败：${last}`);
}

interface SysSlot {
  id: number;
  q: number;
  /** 模板序号；万象港 = −1 */
  idx: number;
  role: TemplateRole | 'outpost' | 'hub';
  pos: Vec3;
  regionId: number;
}

/** 按种子生成整张星图（6.1）。拓扑失败抛 MapGenError；是否通过 6.3 由 validateStarMap 判断。 */
export function generateStarMap(params: MapGenParams, seed: number): StarMap {
  const topo = buildTopology(params, seed);
  const { nodes, edges, capital, newbie, regionCapital } = topo;
  const misc = subRng(seed, 2);
  const coreOthers = nodes.filter((n) => n.role === 'core' && n.idx !== capital && n.idx !== newbie).map((n) => n.idx);
  const relicIdx = pick(misc, coreOthers);

  // ---------- 编号 ----------
  const regions: Record<number, RegionDef> = {};
  const systems: Record<number, SystemDef> = {};
  const planets: Record<number, PlanetDef> = {};
  const gates: Record<number, GateDef> = {};
  const stations: Record<number, StationDef> = {};
  const belts: Record<number, BeltDef> = {};

  const wxRegionId = ID_BASE.region + 1;
  const regionIdOf = (q: number, role: TemplateRole): number => ID_BASE.region + 2 + q * TEMPLATE_ROLES.length + TEMPLATE_ROLES.indexOf(role);
  const slots: SysSlot[] = [];
  let nextSys = ID_BASE.system + 1;
  slots.push({ id: nextSys++, q: 0, idx: -1, role: 'hub', pos: { x: 0, y: 0, z: 0 }, regionId: wxRegionId });
  for (let q = 0; q < 4; q++) slots.push({ id: nextSys++, q, idx: 0, role: 'outpost', pos: rotateQ(nodes[0].pos, q), regionId: wxRegionId });
  for (let q = 0; q < 4; q++) {
    for (const role of TEMPLATE_ROLES) {
      const members = nodes.filter((n) => n.role === role).sort((a, b) => Number(!!a.newbie) - Number(!!b.newbie) || a.idx - b.idx);
      for (const n of members) slots.push({ id: nextSys++, q, idx: n.idx, role, pos: rotateQ(n.pos, q), regionId: regionIdOf(q, role) });
    }
  }
  const sysId = new Map<string, number>();
  for (const s of slots) sysId.set(`${s.q}:${s.idx}`, s.id);
  const idOf = (q: number, idx: number): number => (idx < 0 ? ID_BASE.system + 1 : sysId.get(`${((q % 4) + 4) % 4}:${idx}`)!);
  const slotOf = new Map(slots.map((s) => [s.id, s]));

  // ---------- 星门连线（全图） ----------
  interface GLink {
    a: number;
    b: number;
    choke: ChokeKind;
    order: number;
  }
  const links: GLink[] = [];
  for (let q = 0; q < 4; q++) links.push({ a: idOf(0, -1), b: idOf(q, 0), choke: 'none', order: q });
  edges.forEach((e, i) => {
    for (let q = 0; q < 4; q++) {
      links.push({ a: idOf(q, e.a), b: idOf(q + (e.next ? 1 : 0), e.b), choke: e.choke, order: 4 + i });
    }
  });
  const linksOf = new Map<number, { dest: number; choke: ChokeKind; order: number }[]>();
  for (const s of slots) linksOf.set(s.id, []);
  for (const l of links) {
    linksOf.get(l.a)!.push({ dest: l.b, choke: l.choke, order: l.order });
    linksOf.get(l.b)!.push({ dest: l.a, choke: l.choke, order: l.order });
  }
  for (const list of linksOf.values()) list.sort((x, y) => x.order - y.order || x.dest - y.dest);

  // ---------- 内容 ----------
  const kindOf = (s: SysSlot): ContentKind => {
    if (s.role === 'hub') return 'hub';
    if (s.role === 'outpost') return 'outpost';
    if (s.idx === capital) return 'capital';
    if (s.idx === newbie) return 'newbie';
    if (s.role === 'core') return 'core';
    if (FIEF_ROLES.includes(s.role)) return 'fief';
    return 'wild';
  };
  const contentSeed = (s: SysSlot): number => {
    if (s.role === 'hub') return seed * 100003 + 999;
    if (WILD_ROLES.includes(s.role as TemplateRole)) return seed * 100003 + 1000 * (s.q + 1) + s.idx;
    return seed * 100003 + s.idx;
  };
  const contents = new Map<number, SystemContent>();
  for (const s of slots) {
    const zone: ZoneKind = s.role === 'hub' || s.role === 'outpost' ? 'wanxiang' : zoneOf(s.role);
    const isRegionCapital =
      s.role === 'hub' || (s.role !== 'outpost' && regionCapital[s.role as TemplateRole] === s.idx);
    contents.set(
      s.id,
      generateContent(params, { kind: kindOf(s), zone, isRegionCapital, hasRelic: s.role === 'core' && s.idx === relicIdx }, subRng(contentSeed(s))),
    );
  }

  // ---------- 命名 ----------
  const namer = new Namer(params, topo, subRng(seed, 3));
  const quadNames: QuadrantNames[] = [];
  for (let q = 0; q < 4; q++) {
    const f = namer.faction(FACTIONS[q], subRng(seed, 4, q), relicIdx);
    const w = namer.wild(q);
    quadNames.push({ regions: { ...f.regions, ...w.regions }, systems: new Map([...f.systems, ...w.systems]) });
  }
  const wx = params.overrides.wanxiang;
  const P = params.names;
  const namingOf = (s: SysSlot): SystemNaming => {
    if (s.role === 'hub') return { name: wx.hub, code: wx.hub, style: 'hanzi' };
    if (s.role === 'outpost') return { name: wx.outposts[s.q], code: wx.outposts[s.q], style: 'hanzi' };
    return quadNames[s.q].systems.get(s.idx)!;
  };

  // ---------- 星域 ----------
  regions[wxRegionId] = {
    id: wxRegionId,
    name: wx.region,
    quadrant: null,
    zone: 'wanxiang',
    role: 'hub',
    capitalSystemId: idOf(0, -1),
    systemIds: slots.filter((s) => s.regionId === wxRegionId).map((s) => s.id),
  };
  for (let q = 0; q < 4; q++) {
    for (const role of TEMPLATE_ROLES) {
      const id = regionIdOf(q, role);
      regions[id] = {
        id,
        name: quadNames[q].regions[role]!,
        quadrant: FACTIONS[q],
        zone: zoneOf(role),
        role,
        capitalSystemId: idOf(q, regionCapital[role]),
        systemIds: slots.filter((s) => s.regionId === id).map((s) => s.id),
      };
    }
  }

  // ---------- 星系、星球、小行星带、空间站、星门 ----------
  let nextPlanet = ID_BASE.planet + 1;
  let nextGate = ID_BASE.gate + 1;
  let nextStation = ID_BASE.station + 1;
  let nextBelt = ID_BASE.belt + 1;
  const gateIdOf = new Map<string, number>();
  for (const s of slots) {
    const c = contents.get(s.id)!;
    const naming = namingOf(s);
    const faction: FactionKey | null =
      s.role === 'hub' || s.role === 'outpost' || WILD_ROLES.includes(s.role as TemplateRole) ? null : FACTIONS[s.q];
    const zone: ZoneKind = s.role === 'hub' || s.role === 'outpost' ? 'wanxiang' : zoneOf(s.role);
    const planetIds: number[] = [];
    let capitalPlanetId = 0;
    let bestScore = -Infinity;
    c.planets.forEach((p, k) => {
      const id = nextPlanet++;
      const def = params.planetTypes[p.type];
      const name = namer.register(namer.planetName(naming, k));
      const oseriaVariant = faction === 'oseria' && (p.type === 'terran' || p.type === 'ocean');
      // 势力象限内容相同，贴图变体按象限错开
      const variant = faction ? ((p.variant - 1 + s.q) % 3) + 1 : p.variant;
      planets[id] = {
        id,
        name,
        systemId: s.id,
        type: p.type,
        orbit: k + 1,
        pos: p.pos,
        radius: p.radius,
        potentials: { pop: def.potentials[0], ind: def.potentials[1], res: def.potentials[2], def: def.potentials[3] },
        defenseBase: def.defenseBase,
        moons: p.moons.map((m, j) => ({ name: namer.register(namer.moonName(naming.style, name, j)), pos: m.pos, radius: m.radius })),
        visual: oseriaVariant ? `${def.visual}_奥瑟里亚` : `${def.visual}_${variant}`,
      };
      planetIds.push(id);
      // 首府星球（2.3）：潜力星级之和 + 防御基础值 ÷ 20 最高；相同取离恒星近的（先出现的）
      const score = def.potentials.reduce((a, b) => a + b, 0) + def.defenseBase / 20;
      if (score > bestScore) {
        bestScore = score;
        capitalPlanetId = id;
      }
    });
    const beltIds = c.belts.map((pos, k) => {
      const id = nextBelt++;
      belts[id] = { id, systemId: s.id, name: namer.register(`${naming.name} 小行星带 ${k + 1}`), pos };
      return id;
    });
    const stationIds = c.stations.map((st, k) => {
      const id = nextStation++;
      let stationType: string;
      let short: string;
      if (s.role === 'hub') {
        stationType = k === 0 ? 'station_wanxiang_hub' : 'station_wanxiang_gate';
        short = P.stationOwnerShort.wanxiang;
      } else if (s.role === 'outpost') {
        stationType = 'station_wanxiang_gate';
        short = P.stationOwnerShort.wanxiang;
      } else if (faction) {
        stationType = `station_${faction}`;
        short = P.stationOwnerShort[faction];
      } else {
        stationType = 'station_independent';
        short = P.stationOwnerShort.independent;
      }
      const planetName = planets[planetIds[st.planet]].name;
      const name = s.role === 'hub' && k === 0 ? wx.hubStation : `${planetName} ${short}空间站`;
      stations[id] = { id, systemId: s.id, name: namer.register(name), stationType, ownerFaction: faction, pos: st.pos, exitDir: st.exitDir };
      return id;
    });
    // 星门：离恒星 15～50 AU，方向指向目标星系；与其他星门 ≥ 3 AU、与行星 ≥ 1 AU
    const grng = subRng(contentSeed(s), 77);
    const placed: Vec3[] = [];
    const gateIds = linksOf.get(s.id)!.map((l) => {
      const id = nextGate++;
      gateIdOf.set(`${s.id}:${l.dest}`, id);
      const dir = toLocalDir(norm(sub(slotOf.get(l.dest)!.pos, s.pos)));
      let pos: Vec3 = { x: 0, y: 0, z: 0 };
      for (let t = 0; t < 30; t++) {
        const d = uniform(grng, params.layout.gateDistanceAU[0], params.layout.gateDistanceAU[1]) * AU;
        pos = { x: Math.round(dir.x * d), y: Math.round(dir.y * d), z: Math.round(dir.z * d) };
        const clear =
          placed.every((g) => dist(g, pos) >= 3 * AU) && c.planets.every((p) => dist(p.pos, pos) >= 1 * AU);
        if (clear) break;
      }
      placed.push(pos);
      gates[id] = { id, systemId: s.id, destSystemId: l.dest, destGateId: 0, pos, choke: l.choke };
      return id;
    });
    const isCapital = s.role !== 'hub' && s.role !== 'outpost' && s.idx === capital;
    const isNewbie = s.role === 'core' && s.idx === newbie;
    const skybox =
      zone === 'wanxiang'
        ? '天空盒_万象星域'
        : zone === 'nearWild'
          ? '天空盒_无主区近荒'
          : zone === 'deepWild'
            ? '天空盒_无主区深荒'
            : `天空盒_${({ xuanqiong: '玄穹', yaoguang: '曜光', nomos: '诺摩斯', oseria: '奥瑟里亚' } as const)[faction!]}象限`;
    systems[s.id] = {
      id: s.id,
      name: naming.name,
      py: pinyinInitials(naming.name),
      regionId: s.regionId,
      pos: { x: +s.pos.x.toFixed(3), y: +s.pos.y.toFixed(3), z: +s.pos.z.toFixed(3) },
      star: c.star,
      security: 0,
      band: 'null',
      faction,
      permanentDirect: isNewbie,
      isCapital,
      isNewbie,
      isRegionCapital: regions[s.regionId].capitalSystemId === s.id,
      capitalPlanetId,
      planetIds,
      gateIds,
      stationIds,
      beltIds,
      skybox,
    };
  }
  for (const g of Object.values(gates)) g.destGateId = gateIdOf.get(`${g.destSystemId}:${g.systemId}`)!;

  // ---------- 安全值（5.1；工程决定 23：同时满足多条取最低） ----------
  assignSecurity(params, regions, systems, gates);

  const map: StarMap = { version: '', seed, regions, systems, planets, gates, stations, belts };
  map.version = computeMapVersion(map);
  return map;
}

function assignSecurity(
  params: MapGenParams,
  regions: Record<number, RegionDef>,
  systems: Record<number, SystemDef>,
  gates: Record<number, GateDef>,
): void {
  const S = params.security;
  const zone = (s: SystemDef): ZoneKind => regions[s.regionId].zone;
  const adj = new Map<number, number[]>();
  for (const s of Object.values(systems)) adj.set(s.id, []);
  for (const g of Object.values(gates)) adj.get(g.systemId)!.push(g.destSystemId);
  // 各势力核心星域到每个星系的跳数（多源 BFS）
  const hopsFromCore = new Map<FactionKey, Map<number, number>>();
  for (const f of FACTIONS) {
    const d = new Map<number, number>();
    const queue = Object.values(systems)
      .filter((s) => s.faction === f && zone(s) === 'core')
      .map((s) => s.id);
    for (const c of queue) d.set(c, 0);
    for (let i = 0; i < queue.length; i++) {
      const u = queue[i];
      for (const w of adj.get(u)!) {
        if (!d.has(w)) {
          d.set(w, d.get(u)! + 1);
          queue.push(w);
        }
      }
    }
    hopsFromCore.set(f, d);
  }
  for (const s of Object.values(systems)) {
    const z = zone(s);
    let v: number;
    if (s.isNewbie) v = S.newbie;
    else if (z === 'wanxiang') v = S.wanxiang;
    else if (s.isCapital) v = S.capital;
    else if (z === 'core') v = S.core;
    else if (z === 'nearWild' || z === 'deepWild') v = S.wild;
    else {
      // 封地：与核心相邻 0.4、离核心 2 跳 0.3、≥3 跳或与他国、无主区相邻 0.2，同时满足取最低
      const d = hopsFromCore.get(s.faction!)!.get(s.id) ?? Infinity;
      v = d <= 1 ? S.fiefAdjacentCore : d === 2 ? S.fiefTwoJumps : S.fiefFar;
      if (adj.get(s.id)!.some((n) => systems[n].faction !== s.faction)) v = Math.min(v, S.fiefFar);
    }
    s.security = v;
    s.band = v >= 0.5 ? 'high' : v > 0 ? 'low' : 'null';
  }
}

export interface SeedSearchResult {
  seed: number;
  map: StarMap | null;
  tried: number;
  /** 没找到时：未通过项最少的种子 */
  closest: { seed: number; errors: string[] } | null;
}

/** 从 start 起逐个试种子，返回第一个通过 validateStarMap 的星图（6.1 第 12 步）。 */
export function searchSeed(
  params: MapGenParams,
  start: number,
  attempts = params.maxAttempts,
  onTry?: (seed: number, errors: string[]) => void,
): SeedSearchResult {
  let closest: SeedSearchResult['closest'] = null;
  for (let i = 0; i < attempts; i++) {
    const seed = start + i;
    let errors: string[];
    let map: StarMap | null = null;
    try {
      map = generateStarMap(params, seed);
      errors = validateStarMap(map, params);
    } catch (e) {
      if (!(e instanceof MapGenError)) throw e;
      errors = [e.message];
    }
    onTry?.(seed, errors);
    if (errors.length === 0) return { seed, map, tried: i + 1, closest: null };
    if (!closest || errors.length < closest.errors.length) closest = { seed, errors };
  }
  return { seed: -1, map: null, tried: attempts, closest };
}
