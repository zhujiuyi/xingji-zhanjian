import type { GameServer } from '../game';
import { registerGovernance } from '../governance/index';
import { warOf } from '../war/index';
import { siegeOf } from '../siege/index';
import { StrategyAiService } from './aiService';
import { allocateFrontierFief } from './frontier';

export { StrategyAiService, type AiCandidate, type PunitiveDispatch } from './aiService';

/** 调度扫描间隔（战略轮 10 分钟、四个势力错开，扫描密一些） */
export const AI_SCAN_MS = 60_000;

interface StrategyAiModule {
  service: StrategyAiService;
  /** 等待挂着的易主连带处理做完（测试用） */
  idle(): Promise<void>;
}
const mods = new WeakMap<GameServer, StrategyAiModule>();

/** 取战略 AI 模块（测试、GM 用） */
export function strategyAiOf(game: GameServer): StrategyAiModule {
  const m = mods.get(game);
  if (!m) throw new Error('战略 AI 模块还没有登记');
  return m;
}

/**
 * 战略 AI 模块（M6 任务 18，工程决定 16～18、拍板 5）：每分钟扫描一次，四个势力错开跑 10 分钟一轮的战略轮和 6 小时一次的重大决策；
 * 每日维护时日结（战争储备、国力、实力评分快照）；监听 controlChanged 处理全面战争、迁都、亡国。详见 aiService.ts。
 * GM 子命令（ai-report、ai-pause、ai-resume、ai-round）写在本目录 gm.ts。
 */
export function register(game: GameServer): void {
  const service = new StrategyAiService(game);
  const pending = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => {
    pending.add(p);
    void p.catch((e: unknown) => game.log(`战略 AI 处理易主出错：${String(e)}`)).finally(() => pending.delete(p));
  };
  mods.set(game, {
    service,
    async idle() {
      // 事件监听在微任务里才开始：先让已发出的事件跑起来
      await new Promise((r) => setTimeout(r, 0));
      while (pending.size) await Promise.allSettled([...pending]);
    },
  });
  game.events.on('controlChanged', (e) => track(service.onControlChanged(e)));
  game.events.on('battleEnded', ({ reportId }) => track(service.settleThreatPatrol(reportId)));
  siegeOf(game).hooks.onNpcExpansion = (q, planetId, faction, now) => allocateFrontierFief(game, q, planetId, faction, now);
  game.onBoot('strategyAiInit', async ({ now }) => {
    await service.refillNobleVacancies(now);
    await service.loadWarnings();
  });
  registerGovernance(game);
  // 势力战争页签的讨伐预警
  warOf(game).diplomacy.viewHooks.punitiveWarnings = (warId) => (service.warnings.get(warId) ?? []).filter((x) => x.etaAt > game.now());
  game.scheduler.every('strategyAiTick', AI_SCAN_MS, async (at) => {
    await service.tick(at);
  });
  game.scheduler.daily('strategyAiDaily', 0, async (at) => {
    await service.daily(at);
  });
}
