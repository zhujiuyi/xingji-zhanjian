import { describe, expect, it } from 'vitest';
import type { ItemView } from '@xj/shared/asset/types';
import { loadConfigPack } from '@xj/shared/config/pack';
import type { BlueprintView, JobView } from '@xj/shared/econ/types';
import { M0_SKILL_LEVEL } from '@xj/shared/formulas/fitting';
import { facilityFee, jobMaterials, jobTimeS, refineFee, refineOutputs, refineYield } from '@xj/shared/formulas/industry';
import { loadStarMap } from '@xj/shared/world/starMap';
import { useUi } from '../../state/store';
import {
  blueprintOptions,
  clampRuns,
  clearIndustryBadge,
  fmtDuration,
  industryErrorText,
  initialRefineSelection,
  jobEtaS,
  jobPreview,
  jobRow,
  materialRows,
  newJobDoneNotes,
  oreStacks,
  refinePreview,
  sortJobs,
  stockOf,
  useIndustryBadge,
} from './industryState';

const pack = loadConfigPack();
const map = loadStarMap();
const STATION = Number(Object.values(map.stations).find((s) => pack.stations[s.stationType]?.services.includes('industry'))!.id);
const hangar = { kind: 'hangar' as const, stationId: STATION };
const item = (id: number, typeKey: string, quantity: number, location: ItemView['location'] = hangar): ItemView => ({
  id,
  typeKey,
  quantity,
  packaged: false,
  bound: false,
  unitVolume: 1,
  location,
});
const bp = (p: Partial<BlueprintView> = {}): BlueprintView => ({ itemId: 1, product: 'mining_ant', isOriginal: true, me: 0, te: 0, stationId: STATION, locked: false, ...p });

describe('industry window', () => {
  it('uses the two remaining blueprint-copy runs as the manufacturing limit', () => {
    const copy = bp({ product: 'command_link_mobility_anc', isOriginal: false, runsLeft: 2 });
    const preview = jobPreview(pack, { bp: copy, disabled: null }, 2, null, 1e9, 4);
    expect(preview).toMatchObject({ maxRuns: 2, runs: 2, outputQty: 2, blocked: null });
  });

  it('material list marks missing inputs', () => {
    const recipe = pack.recipes.mining_ant;
    const need = jobMaterials(recipe, 2, 0);
    const keys = Object.keys(need);
    // 第一种材料够，第二种差 5 个，第三种一个都没有，其余刚好够
    const stock: Record<string, number> = {};
    keys.forEach((k, i) => (stock[k] = i === 0 ? need[k] + 100 : i === 1 ? need[k] - 5 : i === 2 ? 0 : need[k]));
    delete stock[keys[2]];
    const { rows, missingKinds } = materialRows(pack, recipe, 2, 0, stock);
    expect(rows.map((r) => r.need)).toEqual(keys.map((k) => need[k]));
    expect(rows[0]).toMatchObject({ key: keys[0], name: pack.names[keys[0]], missing: 0 });
    expect(rows[1]).toMatchObject({ have: need[keys[1]] - 5, missing: 5 });
    expect(rows[2]).toMatchObject({ have: 0, missing: need[keys[2]] });
    expect(missingKinds).toBe(2);

    // 机库库存按种类合计多堆
    expect(stockOf([item(1, 'grey_iron', 10), item(2, 'grey_iron', 5), item(3, 'red_copper', 1)])).toEqual({ grey_iron: 15, red_copper: 1 });

    // 开工按钮：缺料时灰色并显示缺的种类数；材料齐全、余额够时可开工
    const opt = { bp: bp(), disabled: null };
    expect(jobPreview(pack, opt, 2, stock, 1e9, 3)?.blocked).toBe('缺 2 种材料');
    const full = Object.fromEntries(keys.map((k) => [k, need[k]]));
    const ok = jobPreview(pack, opt, 2, full, 1e9, 3)!;
    expect(ok.blocked).toBeNull();
    expect(ok.fee).toBe(facilityFee(pack.items.mining_ant.basePrice, 2, pack.economy));
    expect(ok.outputQty).toBe(2 * pack.recipes.mining_ant.outputQuantity);
    expect(jobPreview(pack, opt, 2, full, ok.fee - 1, 3)?.blocked).toBe('余额不足');

    // 远程（机库读不到）时不判缺料，交给服务器核对
    const remote = materialRows(pack, recipe, 2, 0, null);
    expect(remote.missingKinds).toBe(0);
    expect(remote.rows.every((r) => r.have === null)).toBe(true);

    // ME 取整按整单计算：每种至少 = 批数
    const me10 = materialRows(pack, recipe, 3, 10, null).rows;
    expect(me10.map((r) => r.need)).toEqual(Object.values(jobMaterials(recipe, 3, 10)));
  });

  it('job eta uses the character manufacturing level and shared jobTimeS', () => {
    for (const product of ['shuttle_spear', 'long_ji', 'miner_std']) {
      const recipe = pack.recipes[product];
      for (const [runs, te, level] of [
        [1, 0, 0],
        [3, 0, 1],
        [7, 4, 5],
      ]) {
        expect(jobEtaS(pack, recipe, runs, te, level)).toBe(jobTimeS(recipe, runs, te, level, pack.economy));
      }
    }
    // 长戟 18,000 s × 0.88 = 15,840 s = 4:24:00
    expect(jobEtaS(pack, pack.recipes.long_ji, 1, 0, 3)).toBe(15_840);
    expect(fmtDuration(15_840)).toBe('4:24:00');
    expect(fmtDuration(65)).toBe('1:05');
    expect(fmtDuration(90_061)).toBe('1天 01:01:01');
    const p = jobPreview(pack, { bp: bp({ product: 'long_ji', te: 2 }), disabled: null }, 2, null, 1e9, 3)!;
    expect(p.timeS).toBe(jobTimeS(pack.recipes.long_ji, 2, 2, M0_SKILL_LEVEL, pack.economy));
    const frigate = { bp: bp({ product: 'shuttle_spear' }), disabled: null };
    expect(jobPreview(pack, frigate, 1, null, 1e9, 1)?.timeS).toBe(3_456);
    expect(jobPreview(pack, frigate, 1, null, 1e9, null)?.timeS).toBeNull();

    // 批数输入：正整数；超过上限改为上限并提示
    expect(clampRuns('5', 10)).toEqual({ runs: 5, hint: null });
    expect(clampRuns('50', 10)).toEqual({ runs: 10, hint: '批数最多 10，已改为 10' });
    expect(clampRuns('0', 10).runs).toBe(1);
    expect(jobPreview(pack, { bp: bp({ product: 'long_ji' }), disabled: null }, 99, null, 1e9, 3)?.runs).toBe(10);

    // 任务队列：剩余时间、进度、到期后“交付中”、排序
    const job = (id: number, status: JobView['status'], startedAt: number, endsAt: number): JobView => ({
      id,
      stationId: STATION,
      product: 'mining_ant',
      runs: 1,
      startedAt,
      endsAt,
      status,
      materials: {},
      fee: 0,
    });
    const a = job(1, 'active', 0, 100_000);
    expect(jobRow(pack, map, a, 25_000)).toMatchObject({ progress: 0.25, remainingS: 75, statusText: '1:15', canCancel: true });
    expect(jobRow(pack, map, a, 100_500)).toMatchObject({ progress: 1, remainingS: 0, statusText: '交付中', canCancel: false });
    expect(jobRow(pack, map, job(2, 'delivered', 0, 10), 50).statusText).toBe('已完成');
    const sorted = sortJobs([job(3, 'delivered', 0, 10), job(4, 'active', 0, 500), job(5, 'active', 0, 200), job(6, 'cancelled', 0, 20)]);
    expect(sorted.map((j) => j.id)).toEqual([5, 4, 6, 3]);
  });

  it('refine preview equals shared refineOutputs', () => {
    const rate = refineYield(pack.economy, M0_SKILL_LEVEL);
    expect(rate).toBe(0.654);
    const ores = Object.values(pack.items).filter((i) => i.category === 'ore');
    const [o1, o2] = ores;
    // 同种矿石两堆合计 250 单位（2 批，留 50），另一种 99 单位（不足一批全部留下）
    const stacks = [item(10, o1.key, 180), item(11, o1.key, 70), item(12, o2.key, 99), item(13, 'grey_iron', 500)];
    const q = refinePreview(pack, stacks);
    const r1 = refineOutputs(o1, 250, rate);
    const r2 = refineOutputs(o2, 99, rate);
    expect(r2.batches).toBe(0);
    const expected: Record<string, number> = { ...r2.outputs };
    for (const [k, n] of Object.entries(r1.outputs)) expected[k] = (expected[k] ?? 0) + n;
    expect(q.rate).toBe(rate);
    expect(q.outputs).toEqual(expected);
    expect(q.fee).toBe(refineFee(expected, pack, pack.economy));
    // 编号小的堆先用：180 全用掉，70 里用 20、留 50；第二种 99 全部留下
    expect(q.leftovers).toEqual([
      { itemId: 11, units: 50 },
      { itemId: 12, units: 99 },
    ]);

    // 精炼页签只列机库里的矿石；右键“精炼”的预选只保留还在的矿石堆
    const listed = oreStacks(pack, [...stacks, item(14, o1.key, 5, { kind: 'cargo', shipId: 3 })]);
    expect(listed.map((i) => i.id)).toEqual([10, 11, 12]);
    expect(initialRefineSelection([12, 99, 10, 12], listed)).toEqual([12, 10]);
  });

  it('blueprint list and error texts', () => {
    const st = map.stations[STATION];
    const opts = blueprintOptions(pack, map, [bp({ itemId: 2, locked: true }), bp({ itemId: 3 })], { systemId: st.systemId, dockedStationId: STATION });
    // 可用的在前，作业中的灰色排在后面
    expect(opts.map((o) => o.bp.itemId)).toEqual([3, 2]);
    expect(opts[0]).toMatchObject({ here: true, jumps: 0, disabled: null });
    expect(opts[1].disabled).toBe('作业中');
    // 在太空中（未停靠）、同一星系：远程开工允许
    expect(blueprintOptions(pack, map, [bp()], { systemId: st.systemId, dockedStationId: null })[0].disabled).toBeNull();
    expect(industryErrorText(pack, 'OUT_OF_RANGE', { reason: 'remote', jumps: 12, maxJumps: 10 })).toBe('超出远程开工范围：相距 12 跳，最多 10 跳');
    expect(industryErrorText(pack, 'INVALID_INPUT', { reason: 'lines', lines: 4 })).toBe('制造线已满（4 条）');
    expect(industryErrorText(pack, 'INVALID_INPUT', { field: 'runs', max: 20 })).toBe('批数超出上限（最多 20）');
    expect(industryErrorText(pack, 'NOT_ENOUGH_MONEY', { need: 12345 })).toBe('余额不足：需要 12,345 币');
    expect(industryErrorText(pack, 'INVALID_INPUT', { reason: 'tooFew' })).toBe('每种矿石都不足一批，无法精炼');
  });

  it('job done notification raises side menu badge', () => {
    const n = (id: number, text: string) => ({ id, level: 'normal' as const, text, at: 0 });
    expect(newJobDoneNotes([n(1, '生产完成：掘蚁 × 1')], [n(1, '生产完成：掘蚁 × 1'), n(2, '生产完成：梭镖 × 2'), n(3, '别的')])).toBe(1);
    clearIndustryBadge();
    useUi.getState().set({ windows: { ...useUi.getState().windows, industry: false }, notifications: [n(100, '生产完成：掘蚁 × 1')] });
    expect(useIndustryBadge.getState().unseen).toBe(1);
    // 工业窗口开着时不加角标
    useUi.getState().set({ windows: { ...useUi.getState().windows, industry: true } });
    useUi.getState().set({ notifications: [n(100, '生产完成：掘蚁 × 1'), n(101, '生产完成：掘蚁 × 1')] });
    expect(useIndustryBadge.getState().unseen).toBe(1);
    clearIndustryBadge();
    expect(useIndustryBadge.getState().unseen).toBe(0);
  });
});
