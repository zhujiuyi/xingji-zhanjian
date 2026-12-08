import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { FACTIONS } from '@xj/shared/config/types';
import { norm, sub } from '@xj/shared/math/vec3';
import { mapDirToLocal, systemGraph, type StarMap, type SystemDef } from '@xj/shared/world/starMap';
import { generateStarMap } from './generate';
import { rotateQ, segmentsCross } from './geom';
import { loadMapGenParams, type MapGenParams } from './params';
import { gateEdges, hopsFrom, validateStarMap } from './validate';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../config/starMap');

let params: MapGenParams;
let map: StarMap;
const systemsOf = (m: StarMap): SystemDef[] => Object.values(m.systems);
const region = (s: SystemDef) => map.regions[s.regionId];
const hubId = (m: StarMap): number => Object.values(m.regions).find((r) => r.zone === 'wanxiang')!.capitalSystemId;

beforeAll(() => {
  params = loadMapGenParams(dir);
  map = generateStarMap(params, params.seed);
}, 60_000);

describe('星图生成', () => {
  it('same seed yields identical map', () => {
    expect(generateStarMap(params, params.seed)).toEqual(map);
  }, 60_000);

  it('generated map passes 6.3 checklist', () => {
    expect(validateStarMap(map, params)).toEqual([]);
    // 提交的 universe.json 同样通过
    const committed = JSON.parse(readFileSync(join(dir, 'universe.json'), 'utf8')) as StarMap;
    expect(validateStarMap(committed, params)).toEqual([]);
  });

  it('region and system counts match 1.2', () => {
    expect(Object.keys(map.regions)).toHaveLength(37);
    expect(Object.keys(map.systems)).toHaveLength(277);
    const zoneCount: Record<string, number> = {};
    for (const s of systemsOf(map)) zoneCount[region(s).zone] = (zoneCount[region(s).zone] ?? 0) + 1;
    expect(zoneCount).toEqual({ core: 32, fief: 96, wanxiang: 5, nearWild: 72, deepWild: 72 });
    for (const f of FACTIONS) {
      const rs = Object.values(map.regions).filter((r) => r.quadrant === f);
      expect(rs.filter((r) => r.zone === 'core').map((r) => r.systemIds.length)).toEqual([8]);
      expect(rs.filter((r) => r.zone === 'fief').map((r) => r.systemIds.length)).toEqual([6, 6, 6, 6]);
      expect(rs.filter((r) => r.zone === 'nearWild').map((r) => r.systemIds.length)).toEqual([9, 9]);
      expect(rs.filter((r) => r.zone === 'deepWild').map((r) => r.systemIds.length)).toEqual([9, 9]);
      expect(systemsOf(map).filter((s) => s.faction === f)).toHaveLength(32);
    }
    expect(Object.values(map.regions).filter((r) => r.zone === 'wanxiang').map((r) => r.systemIds.length)).toEqual([5]);
  });

  it('newbie system is a dead end 2 jumps from capital and 4 from hub', () => {
    const g = systemGraph(map);
    const fromHub = hopsFrom(g, hubId(map));
    for (const f of FACTIONS) {
      const nb = systemsOf(map).find((s) => s.faction === f && s.isNewbie)!;
      const cap = systemsOf(map).find((s) => s.faction === f && s.isCapital)!;
      expect(nb.gateIds).toHaveLength(1);
      expect(nb.permanentDirect).toBe(true);
      expect(nb.security).toBe(1);
      expect(hopsFrom(g, nb.id).get(cap.id)).toBe(2);
      expect(fromHub.get(nb.id)).toBe(4);
      expect(map.gates[nb.gateIds[0]].choke).toBe('newbie');
      expect(region(nb).zone).toBe('core');
      expect(region(cap).capitalSystemId).toBe(cap.id);
    }
  });

  it('capital to nearest foreign system is 6-8 jumps', () => {
    // 4.4：首都 → 邻国（顺邻、逆邻）最近的边境星系 6～8 跳；边境星系 = 对方邻境封地里的星系
    const g = systemGraph(map);
    for (const f of FACTIONS) {
      const cap = systemsOf(map).find((s) => s.faction === f && s.isCapital)!;
      const d = hopsFrom(g, cap.id);
      const i = FACTIONS.indexOf(f);
      for (const nb of [FACTIONS[(i + 1) % 4], FACTIONS[(i + 3) % 4]]) {
        const near = Math.min(
          ...systemsOf(map)
            .filter((s) => s.faction === nb && ['cwBorder', 'ccwBorder'].includes(region(s).role))
            .map((s) => d.get(s.id)!),
        );
        expect(near, `${cap.name} → ${nb}`).toBeGreaterThanOrEqual(6);
        expect(near, `${cap.name} → ${nb}`).toBeLessThanOrEqual(8);
      }
      // 4.4：新手星系 → 本势力最近的无主区星系 8～10 跳
      const nb = systemsOf(map).find((s) => s.faction === f && s.isNewbie)!;
      const dn = hopsFrom(g, nb.id);
      const wild = Math.min(...systemsOf(map).filter((s) => region(s).zone.endsWith('Wild')).map((s) => dn.get(s.id)!));
      expect(wild).toBeGreaterThanOrEqual(8);
      expect(wild).toBeLessThanOrEqual(10);
    }
  });

  it('choke gate counts match 4.3', () => {
    const count: Record<string, number> = {};
    for (const g of gateEdges(map)) if (g.choke !== 'none') count[g.choke] = (count[g.choke] ?? 0) + 1;
    expect(count).toEqual({ trade: 4, border: 8, frontier: 16, wildRing: 8, newbie: 4 });
    // 通商门：首都 ↔ 万象外关
    for (const g of gateEdges(map).filter((x) => x.choke === 'trade')) {
      const ends = [map.systems[g.systemId], map.systems[g.destSystemId]];
      expect(ends.some((s) => s.isCapital)).toBe(true);
      expect(ends.some((s) => region(s).zone === 'wanxiang')).toBe(true);
    }
  });

  it('quadrants are rotation copies', () => {
    const key = (s: SystemDef) => `${s.pos.x.toFixed(2)},${s.pos.y.toFixed(2)},${s.pos.z.toFixed(2)}`;
    const byPos = new Map(systemsOf(map).map((s) => [key(s), s]));
    const planetTypes = (s: SystemDef) => s.planetIds.map((p) => map.planets[p].type);
    const template = systemsOf(map).filter((s) => region(s).quadrant === 'xuanqiong');
    expect(template).toHaveLength(68);
    for (let q = 1; q < 4; q++) {
      for (const s of template) {
        const p = rotateQ(s.pos, q);
        const t = byPos.get(key({ ...s, pos: p }))!;
        expect(t, `${s.name} 旋转 ${q * 90}° 后没有对应星系`).toBeDefined();
        expect(region(t).quadrant).toBe(FACTIONS[q]);
        expect(region(t).role).toBe(region(s).role);
        expect(t.gateIds.length).toBe(s.gateIds.length);
        expect(t.isRegionCapital).toBe(s.isRegionCapital);
        if (s.faction) {
          // 势力象限：内容完全相同
          expect(t.faction).toBe(FACTIONS[q]);
          expect(t.star).toBe(s.star);
          expect(planetTypes(t)).toEqual(planetTypes(s));
          expect(t.beltIds.length).toBe(s.beltIds.length);
          expect(t.stationIds.length).toBe(s.stationIds.length);
          expect(t.security).toBe(s.security);
        }
        // 星门对应：目标星系也是旋转对应点
        const dests = (x: SystemDef, rot: number) =>
          x.gateIds.map((gid) => key({ ...x, pos: rotateQ(map.systems[map.gates[gid].destSystemId].pos, rot) })).sort();
        expect(dests(s, q)).toEqual(dests(t, 0));
      }
    }
  });

  it('manual names applied', () => {
    const sys = (name: string) => systemsOf(map).find((s) => s.name === name)!;
    const reg = (name: string) => Object.values(map.regions).find((r) => r.name === name)!;
    const cases: [string, string, string, string][] = [
      ['xuanqiong', '玄京', '砺锋', '京畿疆'],
      ['yaoguang', '昭明', '初光', '昭明境'],
      ['oseria', '奥瑟里亚原巢', '苗圃', '原巢域'],
      ['nomos', 'Σ-0 主阵列', 'Δ-7 接入站', 'Σ区段'],
    ];
    for (const [f, capital, newbie, core] of cases) {
      expect(sys(capital)).toMatchObject({ faction: f, isCapital: true });
      expect(sys(newbie)).toMatchObject({ faction: f, isNewbie: true });
      expect(reg(core)).toMatchObject({ quadrant: f, zone: 'core' });
    }
    expect(sys('玄京').py).toBe('xj');
    for (const hive of ['瑟娜赫', '欧鲁', '卡莫斯']) {
      expect(sys(hive)).toMatchObject({ faction: 'oseria' });
      expect(region(sys(hive)).zone).toBe('core');
    }
    expect(sys('万象港')).toMatchObject({ pos: { x: 0, y: 0, z: 0 }, security: 1 });
    expect(reg('万象星域').capitalSystemId).toBe(sys('万象港').id);
    // 外关方位：乾门西北、艮门东北、巽门东南、坤门西南
    const dirs: [string, number, number][] = [
      ['乾门', -1, 1],
      ['艮门', 1, 1],
      ['巽门', 1, -1],
      ['坤门', -1, -1],
    ];
    for (const [name, sx, sy] of dirs) {
      const p = sys(name).pos;
      expect([Math.sign(p.x), Math.sign(p.y)]).toEqual([sx, sy]);
    }
    expect(Object.values(map.stations).some((s) => s.name === '万象港中枢站' && s.stationType === 'station_wanxiang_hub')).toBe(true);
    expect(sys('砺锋').planetIds.map((p) => map.planets[p].name)[1]).toBe('砺锋·二');
  });

  it('validate reports crossing gates', () => {
    const bad = structuredClone(map);
    const edges = gateEdges(bad);
    const pos = (id: number) => bad.systems[id].pos;
    // 找一对没有星门、连线与现有星门交叉的星系，人为加一条星门
    let added = false;
    const ids = Object.keys(bad.systems).map(Number);
    for (let i = 0; i < ids.length && !added; i++) {
      for (let j = i + 1; j < ids.length && !added; j++) {
        const a = ids[i];
        const b = ids[j];
        const dx = Math.hypot(pos(a).x - pos(b).x, pos(a).y - pos(b).y);
        if (dx > 9 || bad.systems[a].gateIds.some((g) => bad.gates[g].destSystemId === b)) continue;
        const crossing = edges.some(
          (e) =>
            ![e.systemId, e.destSystemId].includes(a) &&
            ![e.systemId, e.destSystemId].includes(b) &&
            segmentsCross(pos(a), pos(b), pos(e.systemId), pos(e.destSystemId)),
        );
        if (!crossing) continue;
        const ga = 59_000_001;
        const gb = 59_000_002;
        bad.gates[ga] = { id: ga, systemId: a, destSystemId: b, destGateId: gb, pos: { x: 0, y: 0, z: 0 }, choke: 'none' };
        bad.gates[gb] = { id: gb, systemId: b, destSystemId: a, destGateId: ga, pos: { x: 0, y: 0, z: 0 }, choke: 'none' };
        bad.systems[a].gateIds.push(ga);
        bad.systems[b].gateIds.push(gb);
        added = true;
      }
    }
    expect(added).toBe(true);
    expect(validateStarMap(bad, params).some((e) => e.startsWith('星门连线交叉'))).toBe(true);
  });

  it('gates point toward destination system (shared mapDirToLocal)', () => {
    for (const g of Object.values(map.gates).slice(0, 200)) {
      const want = norm(mapDirToLocal(sub(map.systems[g.destSystemId].pos, map.systems[g.systemId].pos)));
      const got = norm(g.pos);
      expect(got.x * want.x + got.y * want.y + got.z * want.z).toBeGreaterThan(0.9999);
    }
  });
});
