import type { IndustryCancelPayload, IndustryStartPayload, RefinePayload, RelicJobStartPayload } from '@xj/shared/econ/types';
import { isRelicActivity } from '@xj/shared/formulas/relic';
import { MsgType } from '@xj/shared/protocol/messages';
import type { GameServer, Reply } from '../game';
import { JobService } from './jobService';
import { REFINE_MAX_STACKS, RefineService } from './refineService';

export { hasIndustry, RefineService } from './refineService';
export { JobService, jobView } from './jobService';

/** 到期作业的扫描间隔（工程决定 16：到期即触发，每 10 s 扫一次到期索引）。 */
export const JOB_SCAN_MS = 10_000;

/** 工业模块对其他模块（GM 命令、验收测试）提供的服务。 */
export interface Industry {
  refine: RefineService;
  jobs: JobService;
}

const mods = new WeakMap<GameServer, Industry>();

/** 取工业模块的服务（例：GM 命令 job-finish 调 `industryOf(game).jobs.completeDue(t)`）。 */
export function industryOf(game: GameServer): Industry {
  const m = mods.get(game);
  if (!m) throw new Error('工业模块还没有登记');
  return m;
}

const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const bad = (field: string): Reply => ({ err: { code: 'INVALID_INPUT', params: { field } } });
const reply = <T>(r: T): Reply => (r && typeof r === 'object' && 'code' in r ? { err: r as Reply['err'] } : { err: null, payload: r });

function itemIdsOf(p: Record<string, unknown>): number[] | null {
  const ids = (p as unknown as RefinePayload).itemIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > REFINE_MAX_STACKS || !ids.every(isId)) return null;
  return ids;
}

/**
 * 精炼与制造模块（M2 任务 5）：
 * - IndustryQuery = 340（只读）→ IndustryListView
 * - IndustryStart = 341 → JobView；IndustryCancel = 342 → null
 * - RefineQuote = 343（只读）/ RefineItems = 344 → RefineQuoteView
 * - 定时任务 industryDue：每 10 s 交付到期作业；开服时先交付一次停机期间到期的作业。
 */
export function register(game: GameServer): void {
  const mod: Industry = { refine: new RefineService(game), jobs: new JobService(game) };
  mods.set(game, mod);

  game.registerHandler(MsgType.IndustryQuery, async (s) => ({ err: null, payload: await mod.jobs.list(s.characterId) }), { readOnly: true });

  game.registerHandler(MsgType.IndustryStart, async (s, p) => {
    const request = (p ?? {}) as unknown as IndustryStartPayload | RelicJobStartPayload;
    if (isRelicActivity(request.activity)) {
      const q = request as RelicJobStartPayload;
      if (!isId(q.itemId)) return bad('itemId');
      const result = await mod.jobs.startRelic(s.characterId, { activity: q.activity, itemId: q.itemId, decryptor: q.decryptor });
      if (!('code' in result)) game.push(s.characterId, result.fee > 0 ? ['industry', 'inventory', 'wallet'] : ['industry', 'inventory']);
      return reply(result);
    }
    const q = request as IndustryStartPayload;
    if (!isId(q.blueprintItemId)) return bad('blueprintItemId');
    if (!Number.isSafeInteger(q.runs) || q.runs < 1) return bad('runs');
    const r = await mod.jobs.start(s.characterId, { blueprintItemId: q.blueprintItemId, runs: q.runs, activity: q.activity, decryptor: q.decryptor });
    if (!('code' in r)) game.push(s.characterId, r.fee > 0 ? ['industry', 'inventory', 'wallet'] : ['industry', 'inventory']);
    return reply(r);
  });

  game.registerHandler(MsgType.IndustryCancel, async (s, p) => {
    const q = p as unknown as IndustryCancelPayload;
    if (!isId(q.jobId)) return bad('jobId');
    const r = await mod.jobs.cancel(s.characterId, q.jobId);
    if (r == null) game.push(s.characterId, ['industry', 'inventory']);
    return reply(r);
  });

  game.registerHandler(
    MsgType.RefineQuote,
    async (s, p) => {
      const ids = itemIdsOf(p);
      return ids ? reply(await mod.refine.quote(s.characterId, ids)) : bad('itemIds');
    },
    { readOnly: true },
  );

  game.registerHandler(MsgType.RefineItems, async (s, p) => {
    const ids = itemIdsOf(p);
    if (!ids) return bad('itemIds');
    const r = await mod.refine.refine(s.characterId, ids);
    if (!('code' in r)) game.push(s.characterId, r.fee > 0 ? ['inventory', 'wallet'] : ['inventory']);
    return reply(r);
  });

  // at = 本次到期时刻；时钟跳过多个周期时只补跑一次，所以按“现在”交付全部积压
  game.scheduler.every('industryDue', JOB_SCAN_MS, async (at) => {
    await mod.jobs.completeDue(Math.max(at, game.now()));
  });
  game.onBoot('industryDue', async (info) => {
    await mod.jobs.completeDue(info.now);
  });
}
